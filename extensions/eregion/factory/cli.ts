import { createHash, randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import {
	type Decision,
	type EnrolledRepo,
	type FactoryJob,
	type RepoRunKey,
	sameScope,
	type WorkerInvocation,
	type WorkerOutcome,
	validQuestions,
} from "./contracts.js";
import { readBoundedJson, record } from "./files.js";
import {
	DEFAULT_RETENTION,
	indexJobArtifacts,
	sweepRetention,
} from "./retention.js";
import {
	BoundaryRejectedError,
	coordinatorIdentity,
	type LinuxSandboxProfile,
	processLiveness,
	WorkerSandbox,
} from "./sandbox.js";
import { assertPrivate, FactoryStore } from "./store.js";
import { loadProjectRegistry, type ProjectRegistry } from "./projects.js";
import { createTaskService } from "./tasks.js";
import { startDashboard } from "./http.js";
import { parsePinnedQuality, readWorkerCheckpoint } from "./worker.js";
import {
	safeComponent,
	safeMountPath,
	WorktreeProvisioner,
} from "./worktrees.js";

export interface FactoryConfig {
	stateDir: string;
	operatorId: string;
	repo: EnrolledRepo;
	sandbox: LinuxSandboxProfile;
	model?: string;
	projectRegistry?: ProjectRegistry;
	dashboard?: { secret: string; port: number };
}
function text(value: unknown, label: string, max: number): string {
	if (
		typeof value !== "string" ||
		!value.trim() ||
		value.length > max ||
		value.includes("\0")
	)
		throw new Error(`Invalid ${label}`);
	return value;
}
function component(value: unknown): string {
	if (typeof value !== "string" || !safeComponent(value))
		throw new Error("Invalid factory identifier");
	return value;
}
function privateJson(path: string): Record<string, unknown> {
	const absolute = resolve(path);
	assertPrivate(absolute, "file");
	return record(readBoundedJson(absolute, 512 * 1024));
}
export function loadFactoryConfig(path: string): FactoryConfig {
	const input = privateJson(path);
	const repo = record(input.repo);
	const sandbox = record(input.sandbox);
	const config: FactoryConfig = {
		stateDir: safeMountPath(
			text(
				input.stateDir ?? join(homedir(), ".local/state/eregion-factory"),
				"state directory",
				4096,
			),
		),
		operatorId: component(input.operatorId),
		repo: {
			projectId: component(repo.projectId),
			repoId: component(repo.repoId),
			clonePath: safeMountPath(text(repo.clonePath, "clone path", 4096)),
			workspaceRoot: safeMountPath(
				text(repo.workspaceRoot, "workspace root", 4096),
			),
			baseRef: text(repo.baseRef, "base ref", 1024),
			qualityProfile: parsePinnedQuality(repo.qualityProfile),
			worktrunkPolicy: "hooks-disabled",
		},
		sandbox: {
			runner: safeMountPath(text(sandbox.runner, "runner path", 4096)),
			image: text(sandbox.image, "image ID", 71),
		},
		model:
			input.model === undefined
				? undefined
				: text(input.model, "pinned provider/model", 512),
		projectRegistry:
			input.projects === undefined && input.intent === undefined
				? undefined
				: loadProjectRegistry(path),
		dashboard:
			input.dashboard === undefined
				? undefined
				: (() => {
						const dashboard = record(input.dashboard);
						const port = dashboard.port === undefined ? 4318 : dashboard.port;
						if (
							typeof port !== "number" ||
							!Number.isSafeInteger(port) ||
							port < 1 ||
							port > 65535
						)
							throw new Error("Invalid dashboard port");
						return {
							secret: text(dashboard.secret, "dashboard secret", 1024),
							port,
						};
					})(),
	};
	if (
		repo.worktrunkPolicy !== "hooks-disabled" ||
		!/^sha256:[a-f0-9]{64}$/.test(config.sandbox.image) ||
		(config.model && !/^[a-zA-Z0-9_.-]+\/[^\s]+$/.test(config.model))
	)
		throw new Error("Invalid Worktrunk or sandbox policy");
	const dirs = [
		config.stateDir,
		config.repo.clonePath,
		config.repo.workspaceRoot,
	];
	if (
		dirs.some((dir, i) =>
			dirs.some(
				(other, j) => i !== j && (dir === other || dir.startsWith(`${other}/`)),
			),
		)
	)
		throw new Error("Factory state, clone and workspaces must be separate");
	assertPrivate(config.repo.clonePath, "directory");
	assertPrivate(config.repo.workspaceRoot, "directory");
	return config;
}

function fingerprint(config: FactoryConfig): string {
	// Quality and model are stored directly on the job; changes to isolation or
	// enrollment cannot silently move an existing job into another context.
	const {
		projectId,
		repoId,
		clonePath,
		workspaceRoot,
		baseRef,
		worktrunkPolicy,
	} = config.repo;
	return createHash("sha256")
		.update(
			JSON.stringify([
				config.operatorId,
				projectId,
				repoId,
				clonePath,
				workspaceRoot,
				baseRef,
				worktrunkPolicy,
				config.sandbox.runner,
				config.sandbox.image,
			]),
		)
		.digest("hex");
}
function invocationFor(
	job: FactoryJob | undefined,
): WorkerInvocation | undefined {
	return job?.workspace && job.options
		? {
				key: job.key,
				runId: job.runId,
				workspace: job.workspace,
				options: job.options,
				response: job.response,
				priorResponses: job.answerHistory?.slice(0, -1),
			}
		: undefined;
}
function recoverOutcome(
	input: WorkerInvocation,
	version: number,
	exitCode: number | undefined,
	attempt: string,
): WorkerOutcome | null {
	const checkpoint = readWorkerCheckpoint(input, version);
	if (checkpoint) return checkpoint;
	if (exitCode !== 0) return null;
	try {
		const result = record(
			readBoundedJson(join(attempt, "result.json"), 512 * 1024),
		);
		if (
			result.version !== version ||
			result.runId !== input.runId ||
			!sameScope(result.key as RepoRunKey, input.key)
		)
			return null;
		const outcome = record(result.outcome);
		return outcome.status === "completed" ||
			outcome.status === "failed" ||
			outcome.status === "cancelled"
			? { status: outcome.status }
			: null;
	} catch {
		return null;
	}
}

type Provisioner = Pick<WorktreeProvisioner, "resolveBase" | "ensureWorktree">;
type Sandbox = Pick<
	WorkerSandbox,
	"identity" | "verify" | "launch" | "liveness" | "exitCode" | "cancel"
>;
interface CoordinatorOptions {
	ownerLiveness?: typeof processLiveness;
	readOutcome?: typeof recoverOutcome;
	now?: () => number;
}

export class FactoryCoordinator {
	private readonly owner = coordinatorIdentity();
	private readonly launched = new Set<string>();
	private ticking = false;
	constructor(
		private readonly store: FactoryStore,
		private readonly config: FactoryConfig,
		private readonly worktrees: Provisioner = new WorktreeProvisioner(),
		private readonly sandbox: Sandbox = new WorkerSandbox(
			config.sandbox,
			config.repo,
			store.stateDir,
		),
		private readonly options: CoordinatorOptions = {},
	) {}

	async tick(): Promise<void> {
		if (this.ticking) return;
		this.ticking = true;
		try {
			await this.advance();
		} finally {
			this.ticking = false;
		}
	}
	private async advance(): Promise<void> {
		const now = (this.options.now ?? Date.now)();
		const running = this.store.jobs("running")[0];
		if (running) {
			if (running.configFingerprint !== fingerprint(this.config)) return;
			const worker = running.workerId;
			const ownerLiveness = (this.options.ownerLiveness ?? processLiveness)(
				running.owner,
			);
			if ((!worker || !this.launched.has(worker)) && ownerLiveness !== "dead")
				return;
			if (!worker) {
				// Provisioning might have crossed an external boundary. Never retry an
				// unconfirmed invocation, including when its CLI child could still live.
				this.store.reconcileJob(
					running.key,
					running.version,
					"dead",
					null,
					now,
					this.config.operatorId,
				);
			} else {
				if (worker !== this.sandbox.identity(running)) return;
				const live = await this.sandbox.liveness(worker);
				if (live === "live" && running.cancelRequested)
					await this.sandbox.cancel(worker);
				if (live !== "dead") return;
				let input = invocationFor(running);
				if (input && !running.cancelRequested) {
					try {
						await this.worktrees.ensureWorktree(
							running.key,
							this.config.repo,
							input.workspace.baseSha,
							input.workspace,
						);
					} catch {
						input = undefined;
					}
				}
				const exit = await this.sandbox.exitCode(worker);
				if (exit === undefined) return;
				const attempt = join(
					this.store.stateDir,
					"jobs",
					running.key.jobId,
					String(running.version),
				);
				let outcome =
					input && !running.cancelRequested
						? (this.options.readOutcome ?? recoverOutcome)(
								input,
								running.version,
								exit,
								attempt,
							)
						: null;
				if (
					outcome?.status === "paused" &&
					(!validQuestions(outcome.request.payload.questions) ||
						outcome.checkpointId === running.response?.checkpointId)
				)
					outcome = null;
				try {
					this.store.reconcileJob(
						running.key,
						running.version,
						"dead",
						outcome,
						now,
						this.config.operatorId,
					);
				} catch (error) {
					if (outcome?.status !== "paused") throw error;
					this.store.reconcileJob(
						running.key,
						running.version,
						"dead",
						null,
						now,
						this.config.operatorId,
					);
				}
				this.launched.delete(worker);
				indexJobArtifacts(
					this.store,
					running.key,
					Boolean(input) && !running.cancelRequested,
				);
			}
		}
		const job = this.store
			.jobs("queued")
			.find((item) => item.configFingerprint === fingerprint(this.config));
		if (!job) return;
		await this.sandbox.verify();
		const lease = this.store.reserveJob(job.key, now, this.owner);
		if (!lease) return;
		let worker: string | undefined;
		try {
			const current = this.store.getJob(lease.key);
			if (!current) throw new Error("Reserved job is missing");
			const base =
				current.baseSha ?? (await this.worktrees.resolveBase(this.config.repo));
			this.store.pinBase(lease, base);
			const workspace = await this.worktrees.ensureWorktree(
				lease.key,
				this.config.repo,
				base,
				current.workspace,
			);
			this.store.setWorkspace(lease, workspace);
			const input = invocationFor(this.store.getJob(lease.key));
			if (!input) throw new Error("Job invocation has not been pinned");
			const identity = this.sandbox.identity(lease);
			this.store.setWorker(lease, identity);
			worker = identity;
			this.launched.add(identity);
			const process = await this.sandbox.launch(
				workspace,
				input,
				lease.version,
			);
			if (process.identity !== identity)
				throw new Error("Worker identity mismatch");
		} catch (error) {
			if (!worker || error instanceof BoundaryRejectedError) {
				if (worker) this.launched.delete(worker);
				this.store.reconcileJob(
					lease.key,
					lease.version,
					"dead",
					null,
					now,
					this.config.operatorId,
				);
			}
			// After an attempted `start`, even an error could leave a live worker.
			throw error;
		}
	}
}

const routes: Record<string, string[]> = {
	serve: [],
	submit: ["project", "title", "request"],
	status: [],
	cancel: ["task"],
	resolve: ["request", "version", "decision"],
};
export async function runFactoryCli(
	argv: string[],
	output: (line: string) => void = console.log,
): Promise<void> {
	const [route, ...args] = argv[0] === "--" ? argv.slice(1) : argv;
	if (!Object.hasOwn(routes, route))
		throw new Error(
			"Usage: factory <serve|submit|status|cancel|resolve> [--config FILE]",
		);
	const flags = new Map<string, string>();
	for (let index = 0; index < args.length; index += 2) {
		const name = args[index].slice(2);
		if (
			!args[index].startsWith("--") ||
			args[index + 1] === undefined ||
			flags.has(name) ||
			(name !== "config" &&
				!routes[route].includes(name) &&
				!(route === "submit" && name === "source"))
		)
			throw new Error("Invalid factory arguments");
		flags.set(name, args[index + 1]);
	}
	for (const required of routes[route])
		if (!flags.has(required)) throw new Error(`Missing --${required}`);
	const config = loadFactoryConfig(
		flags.get("config") ??
			process.env.EREGION_FACTORY_CONFIG ??
			join(homedir(), ".config/eregion-factory/config.json"),
	);
	const store = FactoryStore.open(config.stateDir);
	try {
		const actor = { id: config.operatorId, role: "operator" } as const;
		const now = Date.now();
		switch (route) {
			case "submit": {
				const project = flags.get("project") ?? "";
				const title = text(flags.get("title"), "title", 256);
				const request = text(flags.get("request"), "request", 24_000);
				if (config.projectRegistry) {
					const task = createTaskService({
						store,
						registry: config.projectRegistry,
					}).submitTask({
						projectId: project,
						title,
						request,
						source: {
							kind: "cli",
							externalId:
								flags.get("source") ??
								createHash("sha256")
									.update(`${project}\0${title}\0${request}`)
									.digest("hex"),
						},
					});
					output(
						JSON.stringify({ taskId: task.id, projectId: task.projectId }),
					);
					break;
				}
				if (project !== config.repo.projectId)
					throw new Error("Project is not enrolled");
				const key: RepoRunKey = {
					projectId: config.repo.projectId,
					repoId: config.repo.repoId,
					taskId: randomUUID(),
					jobId: randomUUID(),
				};
				store.submitJob(
					key,
					text(flags.get("title"), "title", 256),
					{
						request: text(flags.get("request"), "request", 24_000),
						qualityProfile: config.repo.qualityProfile,
						model: config.model,
					},
					fingerprint(config),
					now,
				);
				output(JSON.stringify(key));
				break;
			}
			case "status":
				output(
					JSON.stringify(
						store.jobs().map((job) => {
							const request =
								job.state === "waiting" && job.requestId
									? store.getDecision(job.requestId)
									: undefined;
							return {
								...job.key,
								title: job.title,
								state: job.state,
								cancelRequested: job.cancelRequested,
								workerId: job.state === "running" ? job.workerId : undefined,
								runId: job.runId,
								retention: store.artifactTotals(job.key.jobId),
								...(request
									? {
											request: {
												requestId: request.requestId,
												kind: request.kind,
												status: request.status,
												version: request.version,
												expiresAt: request.expiresAt,
												payload: request.payload,
											},
										}
									: {}),
							};
						}),
						null,
						2,
					),
				);
				break;
			case "cancel": {
				const job = store
					.jobs()
					.find(
						(job) =>
							job.key.projectId === config.repo.projectId &&
							job.key.taskId === flags.get("task"),
					);
				if (!job) throw new Error("Unknown task");
				store.cancelJob(job.key, now);
				break;
			}
			case "resolve": {
				const request = store.getDecision(flags.get("request") ?? "");
				if (
					!request ||
					request.scope.projectId !== config.repo.projectId ||
					(request.scope.repoId && request.scope.repoId !== config.repo.repoId)
				)
					throw new Error("Unknown decision in this enrollment");
				const version = flags.get("version") ?? "";
				if (!/^[1-9][0-9]*$/.test(version))
					throw new Error("Invalid displayed version");
				const decision = privateJson(flags.get("decision") ?? "") as Decision;
				const resolved = store.resolveDecision(
					{
						requestId: request.requestId,
						scope: request.scope,
						version: Number(version),
						decision,
					},
					actor,
					now,
				);
				output(
					JSON.stringify({
						requestId: resolved.requestId,
						status: resolved.status,
						version: resolved.version,
					}),
				);
				break;
			}
			case "serve":
				await serve(config, store, output);
				break;
		}
	} finally {
		store.close();
	}
}

async function serve(
	config: FactoryConfig,
	store: FactoryStore,
	output: (line: string) => void,
): Promise<void> {
	const sandbox = new WorkerSandbox(
		config.sandbox,
		config.repo,
		store.stateDir,
	);
	await sandbox.verify();
	const worktrees = new WorktreeProvisioner();
	const service = new FactoryCoordinator(store, config, worktrees, sandbox);
	const controller = new AbortController();
	const stop = () => controller.abort();
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	let dashboard: ReturnType<typeof startDashboard> | undefined;
	try {
		dashboard = config.dashboard
			? startDashboard(
					{
						secret: config.dashboard.secret,
						snapshot: () => ({
							tasks: store.tasks(),
							events: store.eventsAfter(0, 1000),
						}),
					},
					config.dashboard.port,
				)
			: undefined;
		output("Factory coordinator started");
		let nextSweep = 0;
		while (!controller.signal.aborted) {
			try {
				const now = Date.now();
				if (now >= nextSweep) {
					nextSweep = now + 86_400_000;
					for (const job of store.jobs()) {
						if (!job.closed || job.configFingerprint !== fingerprint(config))
							continue;
						let includeEngine = false;
						if (job.workspace) {
							try {
								await worktrees.validate(job.key, config.repo, job.workspace);
								includeEngine = true;
							} catch {
								/* Do not index engine paths from an unverified workspace. */
							}
						}
						indexJobArtifacts(store, job.key, includeEngine);
					}
					const report = await sweepRetention(store, now, DEFAULT_RETENTION);
					if (report.pressure)
						output("Factory retention quota exceeded; protected files kept");
				}
				await service.tick();
			} catch {
				output("Factory tick failed; inspect status and the configured runner");
			}
			await delay(500, undefined, { signal: controller.signal }).catch(
				() => {},
			);
		}
	} finally {
		dashboard?.stop(true);
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
	}
}

if (import.meta.main) {
	try {
		await runFactoryCli(process.argv.slice(2));
	} catch (error) {
		console.error(
			error instanceof Error ? error.message : "Factory command failed",
		);
		process.exitCode = 1;
	}
}
