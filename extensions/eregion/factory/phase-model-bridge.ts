import { once } from "node:events";
import { chmodSync, lstatSync, realpathSync, unlinkSync } from "node:fs";
import { createServer, request } from "node:http";
import { dirname, isAbsolute, resolve } from "node:path";
import type { Context } from "@mariozechner/pi-ai";
import {
	PiBrokerError,
	piBlockers,
	type PiBlocker,
	type PhaseTurnLimits,
	type PiStreamEvent,
	type PiTurnBinding,
	type PiTurnOptions,
} from "./pi-broker-protocol.js";
import type {
	BrokerCapability,
	PiBrokerClient,
} from "./pi-broker-transport.js";
import {
	MAX_PI_EVENT,
	MAX_PI_EVENTS,
	MAX_PI_REQUEST,
	MAX_PI_STREAM,
	validatePiContext,
} from "./pi-broker-validation.js";

export interface PhaseModelBridge {
	stop(reason: string): Promise<void>;
	audit(): { turns: number; active: number; stopped: boolean };
}
export interface PhaseBridgeClient {
	open(context: Context, options?: PiTurnOptions): AsyncIterable<PiStreamEvent>;
}

export async function startPhaseModelBridge(options: {
	socketPath: string;
	binding: PiTurnBinding;
	capability: BrokerCapability;
	limits: PhaseTurnLimits;
	broker: PiBrokerClient;
	blocked?: (reason: PiBlocker) => void;
}): Promise<PhaseModelBridge> {
	const { socketPath, capability, broker } = options;
	const binding = Object.freeze({ ...options.binding });
	const limits = Object.freeze({ ...options.limits });
	const expiresIn = binding.expiresAt - Date.now();
	if (expiresIn <= 0 || expiresIn > options.limits.maxPhaseMs)
		throw new PiBrokerError("capability-denied");
	const dir = dirname(socketPath);
	if (
		!isAbsolute(socketPath) ||
		resolve(socketPath) !== socketPath ||
		Buffer.byteLength(socketPath) > 100 ||
		realpathSync(dir) !== dir
	)
		throw new Error("Invalid phase bridge socket path");
	const stat = lstatSync(dir);
	if (
		!stat.isDirectory() ||
		stat.uid !== process.getuid?.() ||
		(stat.mode & 0o077) !== 0
	)
		throw new Error("Phase bridge directory must be private");
	const controllers = new Set<AbortController>();
	let turns = 0;
	let stopped = false;
	const server = createServer(
		{ requestTimeout: 5000, headersTimeout: 5000, maxHeaderSize: 4096 },
		(req, res) => {
			void (async () => {
				if (stopped || req.method !== "POST" || req.url !== "/open")
					throw new PiBrokerError("invalid-request");
				let bytes = 0;
				const chunks: Buffer[] = [];
				const bodyTimeout = setTimeout(() => req.destroy(), 5000);
				try {
					for await (const chunk of req.iterator({ destroyOnReturn: false })) {
						const part = Buffer.from(chunk);
						bytes += part.length;
						if (bytes > MAX_PI_REQUEST)
							throw new PiBrokerError("invalid-request");
						chunks.push(part);
					}
				} finally {
					clearTimeout(bodyTimeout);
				}
				if (stopped || Date.now() >= binding.expiresAt)
					throw new PiBrokerError("capability-denied");
				const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
				if (
					!input ||
					typeof input !== "object" ||
					Array.isArray(input) ||
					Object.keys(input).some(
						(key) => !["context", "reasoning"].includes(key),
					)
				)
					throw new PiBrokerError("invalid-request");
				const context = validatePiContext(input.context);
				if (
					turns >= limits.maxTurns ||
					controllers.size >= Math.min(1, limits.maxConcurrentTurns)
				)
					throw new PiBrokerError("capability-denied");
				const abort = new AbortController();
				controllers.add(abort);
				turns++;
				const disconnect = () => abort.abort();
				res.once("close", disconnect);
				try {
					res.writeHead(200, {
						"content-type": "application/x-ndjson",
						"cache-control": "no-store",
					});
					for await (const event of broker.openHostedPhase(
						capability,
						binding,
						context,
						{ signal: abort.signal, reasoning: input.reasoning },
					)) {
						if (!res.write(`${JSON.stringify({ event })}\n`))
							await once(res, "drain", { signal: abort.signal });
					}
					res.end();
				} catch (error) {
					if (!abort.signal.aborted)
						options.blocked?.(
							error instanceof PiBrokerError
								? error.code
								: "broker-unavailable",
						);
					throw error;
				} finally {
					res.off("close", disconnect);
					controllers.delete(abort);
					abort.abort();
				}
			})().catch((error) => {
				if (res.destroyed) return;
				const code =
					error instanceof PiBrokerError ? error.code : "invalid-request";
				if (!res.headersSent)
					res.writeHead(400, { "content-type": "application/x-ndjson" });
				res.end(`${JSON.stringify({ error: code })}\n`);
			});
		},
	);
	server.maxConnections = 32;
	server.listen(socketPath);
	await once(server, "listening");
	chmodSync(socketPath, 0o600);
	const inode = lstatSync(socketPath).ino;
	let stopping: Promise<void> | undefined;
	const timer = setTimeout(
		() => {
			void stop("expired").catch(() => {});
		},
		Math.max(1, binding.expiresAt - Date.now()),
	);
	timer.unref();
	function stop(_reason: string): Promise<void> {
		stopping ??= (async () => {
			stopped = true;
			clearTimeout(timer);
			for (const controller of controllers) controller.abort();
			const revoked = broker.revoke(binding).catch(() => {});
			const closed = new Promise<void>((done) => server.close(() => done()));
			server.closeAllConnections();
			await closed;
			try {
				if (lstatSync(socketPath).ino === inode) unlinkSync(socketPath);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			await revoked;
		})();
		return stopping;
	}
	return { audit: () => ({ turns, active: controllers.size, stopped }), stop };
}

export function connectPhaseModelBridge(socketPath: string): PhaseBridgeClient {
	return {
		async *open(context, options) {
			const controller = new AbortController();
			const signal = options?.signal
				? AbortSignal.any([controller.signal, options.signal])
				: controller.signal;
			const body = JSON.stringify({ context, reasoning: options?.reasoning });
			if (Buffer.byteLength(body) > MAX_PI_REQUEST)
				throw new PiBrokerError("invalid-request");
			const response = await new Promise<import("node:http").IncomingMessage>(
				(resolve, reject) => {
					const req = request(
						{
							socketPath,
							path: "/open",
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
						reject(new PiBrokerError("broker-unavailable")),
					);
					req.end(body);
				},
			);
			try {
				let buffer = "";
				let bytes = 0;
				let count = 0;
				response.setEncoding("utf8");
				for await (const chunk of response) {
					bytes += Buffer.byteLength(chunk);
					if (bytes > MAX_PI_STREAM) throw new PiBrokerError("invalid-request");
					buffer += chunk;
					for (
						let end = buffer.indexOf("\n");
						end >= 0;
						end = buffer.indexOf("\n")
					) {
						if (
							Buffer.byteLength(buffer.slice(0, end)) > MAX_PI_EVENT ||
							++count > MAX_PI_EVENTS
						)
							throw new PiBrokerError("invalid-request");
						const item = JSON.parse(buffer.slice(0, end));
						buffer = buffer.slice(end + 1);
						if (item.error)
							throw new PiBrokerError(
								typeof item.error === "string" &&
									Object.hasOwn(piBlockers, item.error)
									? (item.error as PiBlocker)
									: "broker-unavailable",
							);
						yield item.event as PiStreamEvent;
						if (item.event?.type === "done") return;
					}
					if (Buffer.byteLength(buffer) > MAX_PI_EVENT)
						throw new PiBrokerError("invalid-request");
				}
				throw new PiBrokerError("broker-unavailable");
			} finally {
				controller.abort();
				response.destroy();
			}
		},
	};
}
