import { isDeepStrictEqual } from "node:util";
import { once } from "node:events";
import {
	chmodSync,
	lstatSync,
	readdirSync,
	realpathSync,
	unlinkSync,
} from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { dirname, isAbsolute, resolve } from "node:path";
import type { AgentResult } from "../one-for-all/types.js";
import type { PinnedAgentProfile, WorkerAgentId } from "./agent-catalog.js";
import type {
	HostedPhaseLease,
	JobLease,
	ProcessIdentity,
} from "./contracts.js";
import type { FactoryStore } from "./store.js";
import { factoryRoles } from "./workflow-policy.js";

export interface HostedPhaseRequest {
	runId: string;
	phaseId: string;
	role: WorkerAgentId;
	agentPath: string;
	task: string;
	sessionPath: string;
	profile: PinnedAgentProfile;
}
export type FactoryPhaseResult = AgentResult;
export type FactoryQualityResult = Awaited<
	ReturnType<typeof import("../one-for-all/quality.js").runQualityCommand>
>;
export interface FactoryPhaseLauncher {
	request(
		request: HostedPhaseRequest,
		signal: AbortSignal,
	): Promise<FactoryPhaseResult>;
	revoke(lease: HostedPhaseLease): Promise<void>;
}
export class HostedPhaseNotStarted extends Error {}
interface PhaseProcess {
	process?: ProcessIdentity;
	containerId?: string;
	result: Promise<{ result: FactoryPhaseResult; exitVerified: boolean }>;
	terminate(): Promise<void>;
}

const LAUNCH_REQUEST_LIMIT = 256 * 1024;
const LAUNCH_RESPONSE_LIMIT = 2 * 1024 * 1024;

/** Host-only coordination. `expected` is derived by trusted workflow state, never controller input. */
export function createFactoryPhaseLauncher(options: {
	store: FactoryStore;
	job: JobLease;
	expected(
		request: HostedPhaseRequest,
	): Omit<HostedPhaseRequest, "task"> | undefined;
	expectedTask(request: HostedPhaseRequest): string;
	isolatedImagePhases?: boolean;
	leasePhaseId?(request: HostedPhaseRequest): string;
	finished?: (result: FactoryPhaseResult, request: HostedPhaseRequest) => void;
	launch(
		lease: HostedPhaseLease,
		task: string,
		signal: AbortSignal,
		request: HostedPhaseRequest,
	): Promise<PhaseProcess>;
}): FactoryPhaseLauncher {
	const { store, job } = options;
	let active:
		| {
				lease: HostedPhaseLease;
				abort: AbortController;
				process?: PhaseProcess;
		  }
		| undefined;
	let busy = false;
	async function revoke(lease: HostedPhaseLease): Promise<void> {
		const current = store.hostedPhase(lease.id);
		if (!current || current.state === "finished") return;
		store.fenceHostedPhase(lease.id);
		if (active?.lease.id === lease.id) {
			active.abort.abort();
			await active.process?.terminate();
		}
	}
	return {
		revoke,
		async request(request, signal) {
			if (busy) throw new Error("A hosted phase is already active");
			busy = true;
			let lease: HostedPhaseLease | undefined;
			let child: PhaseProcess | undefined;
			let abort: AbortController | undefined;
			let cancelled: (() => void) | undefined;
			try {
				if (
					!request ||
					typeof request !== "object" ||
					Array.isArray(request) ||
					Object.keys(request).some(
						(key) =>
							![
								"runId",
								"phaseId",
								"role",
								"agentPath",
								"task",
								"sessionPath",
								"profile",
							].includes(key),
					)
				)
					throw new Error("Invalid hosted phase request");
				const expected = options.expected(request);
				const current = store.getJob(job.key);
				const pinned = current?.options?.agentProfiles;
				const profile = pinned?.profiles[request.role];
				if (
					!expected ||
					!current ||
					current.state !== "running" ||
					current.version !== job.version ||
					current.runId !== job.runId ||
					request.runId !== job.runId ||
					!pinned ||
					!factoryRoles(pinned.workflow).includes(request.role) ||
					!profile ||
					(!profile.hosted && !options.isolatedImagePhases) ||
					!isDeepStrictEqual(request.profile, profile) ||
					!isDeepStrictEqual(
						{
							runId: request.runId,
							phaseId: request.phaseId,
							role: request.role,
							agentPath: request.agentPath,
							sessionPath: request.sessionPath,
							profile: request.profile,
						},
						expected,
					) ||
					typeof request.task !== "string" ||
					!request.task.trim() ||
					request.task.includes("\0") ||
					Buffer.byteLength(request.task) > 128 * 1024 ||
					request.task !== options.expectedTask(request) ||
					current.cancelRequested ||
					signal.aborted
				)
					throw new Error(
						"Hosted phase request does not match the pinned workflow",
					);
				lease = store.reserveHostedPhase(
					{
						key: job.key,
						runId: job.runId,
						attempt: job.version,
						phaseId: options.leasePhaseId?.(request) ?? request.phaseId,
						role: request.role,
						profileRevision: profile.revision,
						budgetRevision: profile.hosted?.budgetRevision ?? 0,
						policyRevision: profile.policyVersion,
					},
					{ requireNew: true, isolatedImagePhase: options.isolatedImagePhases },
				);
				if (lease.state !== "reserved")
					throw new Error("Hosted phase cannot be replayed");
				abort = new AbortController();
				active = { lease, abort };
				cancelled = () => {
					if (lease) void revoke(lease).catch(() => {});
				};
				signal.addEventListener("abort", cancelled, { once: true });
				if (signal.aborted) {
					await revoke(lease);
					throw new Error("Hosted phase cancelled");
				}
				child = await options.launch(
					lease,
					request.task,
					abort.signal,
					request,
				);
				if (active) active.process = child;
				if (abort.signal.aborted) {
					await child.terminate();
					throw new Error("Hosted phase cancelled");
				}
				store.startHostedPhase(lease.id, child.process, child.containerId);
				const outcome = await child.result;
				if (!outcome.exitVerified || abort.signal.aborted) {
					await revoke(lease);
					throw new Error("Hosted phase exit is not verified");
				}
				store.finishHostedPhase(lease.id, true);
				options.finished?.(outcome.result, request);
				return outcome.result;
			} catch (error) {
				if (lease) {
					await revoke(lease).catch(() => {});
					if (child) await child.terminate().catch(() => {});
					if (error instanceof HostedPhaseNotStarted)
						store.finishHostedPhase(lease.id, true);
				}
				throw error;
			} finally {
				if (cancelled) signal.removeEventListener("abort", cancelled);
				active = undefined;
				busy = false;
			}
		},
	};
}

/** The socket is mounted only into one controller; no broker administration or host paths are accepted. */
export async function startFactoryPhaseLauncherSocket(options: {
	socketPath: string;
	launcher: FactoryPhaseLauncher;
	quality?: (
		name: string,
		signal: AbortSignal,
	) => Promise<FactoryQualityResult>;
}): Promise<{ stop(): Promise<void> }> {
	const { socketPath, launcher } = options;
	const dir = dirname(socketPath);
	if (
		!isAbsolute(socketPath) ||
		resolve(socketPath) !== socketPath ||
		Buffer.byteLength(socketPath) > 100 ||
		realpathSync(dir) !== dir
	)
		throw new Error("Invalid phase launcher socket path");
	const stat = lstatSync(dir);
	if (
		!stat.isDirectory() ||
		stat.uid !== process.getuid?.() ||
		(stat.mode & 0o077) !== 0 ||
		readdirSync(dir).length !== 0
	)
		throw new Error("Phase launcher requires an empty private directory");
	const controllers = new Set<AbortController>();
	let stopped = false;
	const server = createServer(
		{ requestTimeout: 5000, headersTimeout: 5000, maxHeaderSize: 4096 },
		(req, res) => {
			void (async () => {
				if (
					stopped ||
					req.method !== "POST" ||
					(req.url !== "/phase" && !(req.url === "/quality" && options.quality))
				)
					throw new Error("Invalid request");
				let bytes = 0;
				const chunks: Buffer[] = [];
				const timeout = setTimeout(() => req.destroy(), 5000);
				try {
					for await (const chunk of req.iterator({ destroyOnReturn: false })) {
						const part = Buffer.from(chunk);
						bytes += part.length;
						if (bytes > LAUNCH_REQUEST_LIMIT)
							throw new Error("Invalid request");
						chunks.push(part);
					}
				} finally {
					clearTimeout(timeout);
				}
				if (stopped) throw new Error("Unavailable");
				const input: unknown = JSON.parse(
					Buffer.concat(chunks).toString("utf8"),
				);
				const abort = new AbortController();
				controllers.add(abort);
				const disconnect = () => abort.abort();
				res.once("close", disconnect);
				try {
					const result =
						req.url === "/phase"
							? await launcher.request(
									input as HostedPhaseRequest,
									abort.signal,
								)
							: await options.quality?.(
									typeof input === "string" ? input : "",
									abort.signal,
								);
					const data = JSON.stringify({ result });
					if (Buffer.byteLength(data) > LAUNCH_RESPONSE_LIMIT)
						throw new Error("Invalid response");
					res.writeHead(200, {
						"content-type": "application/json",
						"cache-control": "no-store",
					});
					res.end(data);
				} finally {
					res.off("close", disconnect);
					controllers.delete(abort);
					abort.abort();
				}
			})().catch(() => {
				if (res.destroyed) return;
				if (!res.headersSent)
					res.writeHead(400, {
						"content-type": "application/json",
						"cache-control": "no-store",
					});
				res.end(JSON.stringify({ error: "hosted-phase-blocked" }));
			});
		},
	);
	server.maxConnections = 8;
	server.listen(socketPath);
	await once(server, "listening");
	chmodSync(socketPath, 0o600);
	const inode = lstatSync(socketPath).ino;
	return {
		async stop() {
			if (stopped) return;
			stopped = true;
			for (const controller of controllers) controller.abort();
			const closed = new Promise<void>((done) => server.close(() => done()));
			server.closeAllConnections();
			await closed;
			try {
				if (lstatSync(socketPath).ino === inode) unlinkSync(socketPath);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		},
	};
}

export function connectFactoryPhaseLauncher(socketPath: string): Pick<
	FactoryPhaseLauncher,
	"request"
> & {
	quality(name: string, signal: AbortSignal): Promise<FactoryQualityResult>;
} {
	async function call<T>(
		path: string,
		input: unknown,
		signal: AbortSignal,
	): Promise<T> {
		const body = JSON.stringify(input);
		if (Buffer.byteLength(body) > LAUNCH_REQUEST_LIMIT)
			throw new Error("Invalid hosted phase request");
		const response = await new Promise<import("node:http").IncomingMessage>(
			(resolve, reject) => {
				const req = httpRequest(
					{
						socketPath,
						path,
						method: "POST",
						agent: false,
						signal,
						headers: {
							"content-type": "application/json",
							"content-length": Buffer.byteLength(body),
						},
					},
					resolve,
				);
				req.on("error", () =>
					reject(new Error("Hosted phase launcher unavailable")),
				);
				req.end(body);
			},
		);
		try {
			let size = 0;
			const chunks: Buffer[] = [];
			for await (const chunk of response) {
				const part = Buffer.from(chunk);
				size += part.length;
				if (size > LAUNCH_RESPONSE_LIMIT)
					throw new Error("Invalid hosted phase response");
				chunks.push(part);
			}
			const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			if (
				response.statusCode !== 200 ||
				!data ||
				typeof data !== "object" ||
				!data.result
			)
				throw new Error("Hosted phase blocked");
			return data.result as T;
		} catch {
			throw new Error("Hosted phase blocked");
		} finally {
			response.destroy();
		}
	}
	return {
		request: (input, signal) => call("/phase", input, signal),
		quality: (name, signal) => call("/quality", name, signal),
	};
}
