import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, realpathSync } from "node:fs";
import {
	createServer,
	request,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { dirname, isAbsolute, resolve } from "node:path";
import { once } from "node:events";
import { parseHostedWorkerProfile } from "./hosted-worker.js";
import {
	PI_BROKER_PROTOCOL,
	parsePiModel,
	PiBrokerError,
	piBlockers,
	type FactoryPiModel,
	type PiBlocker,
	type PhaseTurnLimits,
	type PiProviderBackend,
	type PiStreamEvent,
	type PiTurnBinding,
	type PiTurnClient,
	type PiTurnOptions,
} from "./pi-broker-protocol.js";
import {
	MAX_PI_EVENT,
	MAX_PI_EVENTS,
	MAX_PI_REQUEST,
	MAX_PI_STREAM,
	MAX_PI_TURN_MS,
	piRecord,
	validatePiBinding,
	validatePiContext,
	validateUsage,
} from "./pi-broker-validation.js";

const MAX_INVENTORY = 512 * 1024;
const MAX_CAPABILITIES = 4096;
const MAX_ACTIVE = 4;
const CONNECT_MS = 5000;
const levels = ["minimal", "low", "medium", "high", "xhigh"];
const frame = (value: unknown) => `${JSON.stringify(value)}\n`;
function brokerError(error: unknown): PiBrokerError {
	return error instanceof PiBrokerError
		? error
		: new PiBrokerError("provider-rejected");
}
function decodeError(value: unknown): PiBrokerError {
	return new PiBrokerError(
		typeof value === "string" && Object.hasOwn(piBlockers, value)
			? (value as PiBlocker)
			: "broker-unavailable",
	);
}
async function readJson(source: IncomingMessage, limit: number) {
	const size = source.headers["content-length"];
	if (size && Number(size) > limit) throw new PiBrokerError("invalid-request");
	const result: Buffer[] = [];
	let bytes = 0;
	for await (const chunk of source.iterator({ destroyOnReturn: false })) {
		const part = Buffer.from(chunk);
		bytes += part.length;
		if (bytes > limit) throw new PiBrokerError("invalid-request");
		result.push(part);
	}
	try {
		return piRecord(JSON.parse(Buffer.concat(result).toString("utf8")));
	} catch {
		throw new PiBrokerError("invalid-request");
	}
}
function envelope(value: Record<string, unknown>, keys: string[]) {
	if (
		value.version !== PI_BROKER_PROTOCOL ||
		Object.keys(value).some((key) => key !== "version" && !keys.includes(key))
	)
		throw new PiBrokerError("unsupported");
}
function socketDirectory(socketPath: string) {
	const dir = dirname(socketPath);
	if (
		!isAbsolute(socketPath) ||
		resolve(socketPath) !== socketPath ||
		Buffer.byteLength(socketPath) > 100 ||
		realpathSync(dir) !== dir
	)
		throw new Error("Broker requires an absolute protected Unix socket path");
	const stat = lstatSync(dir);
	if (
		!stat.isDirectory() ||
		stat.uid !== process.getuid?.() ||
		stat.mode & 0o027
	)
		throw new Error(
			"Broker socket directory must be owned by the broker with mode 0700 or 0750",
		);
}
interface Capability {
	binding: PiTurnBinding;
	token: string;
	used: boolean;
	controller?: AbortController;
	hosted?: {
		limits: PhaseTurnLimits;
		turns: number;
		input: number;
		output: number;
		cost: number;
		controllers: Set<AbortController>;
	};
}

const capabilityTokens = new WeakMap<BrokerCapability, string>();
export class BrokerCapability {
	private constructor() {}
	static create(token: string): BrokerCapability {
		const capability = new BrokerCapability();
		capabilityTokens.set(capability, token);
		return capability;
	}
	toJSON(): never {
		throw new Error("Broker capability is not serializable");
	}
}
export async function servePiBroker(options: {
	socketPath: string;
	installationId: string;
	allowedModels: readonly string[];
	backend: PiProviderBackend;
}): Promise<{ stop(): Promise<void> }> {
	const { socketPath, installationId, backend } = options;
	socketDirectory(socketPath);
	const allowed = new Set(options.allowedModels);
	const capabilities = new Map<string, Capability>();
	let active = 0;
	function prune() {
		const now = Date.now();
		for (const [id, cap] of capabilities)
			if (
				cap.binding.expiresAt <= now &&
				!cap.controller &&
				!cap.hosted?.controllers.size
			)
				capabilities.delete(id);
	}
	const server = createServer(
		{
			requestTimeout: CONNECT_MS,
			headersTimeout: CONNECT_MS,
			maxHeaderSize: 4096,
			connectionsCheckingInterval: 1000,
		},
		(req, res) => {
			void handle(req, res).catch((error) => {
				if (res.destroyed) return;
				const reply = { error: brokerError(error).code };
				if (res.headersSent) res.end(frame(reply));
				else send(res, reply, 400);
			});
		},
	);
	server.maxConnections = 32;
	server.keepAliveTimeout = 1;
	async function handle(req: IncomingMessage, res: ServerResponse) {
		if (
			req.method !== "POST" ||
			!["/inventory", "/issue", "/issue-hosted", "/revoke", "/open"].includes(
				req.url ?? "",
			)
		)
			throw new PiBrokerError("invalid-request");
		const bodyTimeout = setTimeout(() => req.destroy(), CONNECT_MS);
		let input: Record<string, unknown>;
		try {
			input = await readJson(req, MAX_PI_REQUEST);
		} finally {
			clearTimeout(bodyTimeout);
		}
		if (req.url === "/inventory") {
			envelope(input, []);
			const models = await backend.listFactoryPiModels();
			send(res, { installationId, models, allowed: [...allowed] });
			return;
		}
		envelope(
			input,
			req.url === "/open"
				? ["binding", "token", "context", "reasoning"]
				: req.url === "/issue-hosted"
					? ["binding", "limits"]
					: ["binding"],
		);
		const binding = validatePiBinding(input.binding);
		const now = Date.now();
		if (
			binding.installationId !== installationId ||
			binding.expiresAt <= now ||
			binding.expiresAt >
				now + (binding.budgetRevision ? 24 * 60 * 60_000 : MAX_PI_TURN_MS) ||
			!allowed.has(`${binding.provider}/${binding.model}`)
		)
			throw new PiBrokerError("capability-denied");
		prune();
		const cap = capabilities.get(binding.nonce);
		if (req.url === "/issue" || req.url === "/issue-hosted") {
			if (req.url === "/issue" && binding.budgetRevision !== undefined)
				throw new PiBrokerError("invalid-request");
			if (cap) throw new PiBrokerError("capability-denied");
			if (capabilities.size >= MAX_CAPABILITIES)
				throw new PiBrokerError("broker-busy");
			const token = randomBytes(32).toString("hex");
			let hosted: Capability["hosted"];
			if (req.url === "/issue-hosted") {
				if (!binding.budgetRevision || !binding.profileRevision)
					throw new PiBrokerError("invalid-request");
				let limits: PhaseTurnLimits;
				try {
					limits = parseHostedWorkerProfile({
						transport: "pi-broker",
						model: `${binding.provider}/${binding.model}`,
						budget: input.limits,
						budgetRevision: binding.budgetRevision,
					}).budget;
				} catch {
					throw new PiBrokerError("invalid-request");
				}
				if (binding.expiresAt > now + limits.maxPhaseMs)
					throw new PiBrokerError("invalid-request");
				const model = (await backend.listFactoryPiModels()).find(
					(model) =>
						model.provider === binding.provider && model.id === binding.model,
				);
				if (!model?.available)
					throw new PiBrokerError(model?.reason ?? "model-unavailable");
				if (model.hostedEligible === false)
					throw new PiBrokerError("unsupported");
				if (model.reportsCost && limits.maxReportedCost === undefined)
					throw new PiBrokerError("budget-required");
				// Inventory may yield to a concurrent issuer. Recheck before inserting.
				if (capabilities.has(binding.nonce) || binding.expiresAt <= Date.now())
					throw new PiBrokerError("capability-denied");
				if (capabilities.size >= MAX_CAPABILITIES)
					throw new PiBrokerError("broker-busy");
				hosted = {
					limits,
					turns: 0,
					input: 0,
					output: 0,
					cost: 0,
					controllers: new Set(),
				};
			}
			capabilities.set(binding.nonce, { binding, token, used: false, hosted });
			send(res, { token });
			return;
		}
		if (!cap || JSON.stringify(binding) !== JSON.stringify(cap.binding))
			throw new PiBrokerError("capability-denied");
		if (req.url === "/revoke") {
			cap.used = true;
			cap.controller?.abort(new PiBrokerError("capability-denied"));
			for (const controller of cap.hosted?.controllers ?? [])
				controller.abort(new PiBrokerError("capability-denied"));
			send(res, { revoked: true });
			return;
		}
		if (
			cap.used ||
			typeof input.token !== "string" ||
			!/^[a-f0-9]{64}$/.test(input.token) ||
			!timingSafeEqual(Buffer.from(cap.token), Buffer.from(input.token))
		)
			throw new PiBrokerError("capability-denied");
		const context = validatePiContext(input.context);
		if (
			input.reasoning !== undefined &&
			(typeof input.reasoning !== "string" || !levels.includes(input.reasoning))
		)
			throw new PiBrokerError("unsupported");
		if (active >= MAX_ACTIVE) throw new PiBrokerError("broker-busy");
		const hosted = cap.hosted;
		if (hosted) {
			// Image token accounting is provider-specific and cannot be safely
			// bounded from the encoded image size alone.
			if (
				context.messages.some(
					(message) =>
						Array.isArray(message.content) &&
						message.content.some((block) => block.type === "image"),
				)
			)
				throw new PiBrokerError("invalid-request");
			const estimate = Buffer.byteLength(JSON.stringify(context));
			if (
				hosted.turns >= hosted.limits.maxTurns ||
				hosted.controllers.size >= hosted.limits.maxConcurrentTurns ||
				// Serial turns reserve the entire remaining output and cost budget.
				hosted.controllers.size > 0 ||
				hosted.input + estimate > hosted.limits.maxInputTokens ||
				hosted.output >= hosted.limits.maxOutputTokens ||
				(hosted.limits.maxReportedCost !== undefined &&
					hosted.cost >= hosted.limits.maxReportedCost)
			)
				throw new PiBrokerError("capability-denied");
			hosted.turns++;
			hosted.input += estimate;
		} else cap.used = true;
		active++;
		const abort = new AbortController();
		if (hosted) hosted.controllers.add(abort);
		else cap.controller = abort;
		const timeout = setTimeout(
			() => abort.abort(new PiBrokerError("capability-denied")),
			Math.max(1, Math.min(MAX_PI_TURN_MS, binding.expiresAt - Date.now())),
		);
		const disconnect = () =>
			abort.abort(new PiBrokerError("capability-denied"));
		res.once("close", disconnect);
		let completed = false;
		try {
			res.writeHead(200, {
				"content-type": "application/x-ndjson",
				"cache-control": "no-store",
			});
			res.flushHeaders();
			let bytes = 0;
			let count = 0;
			for await (const event of backend.stream(binding, context, {
				signal: abort.signal,
				reasoning: input.reasoning as PiTurnOptions["reasoning"],
				maxOutputTokens: hosted
					? hosted.limits.maxOutputTokens - hosted.output
					: undefined,
				...(hosted?.limits.maxReportedCost !== undefined
					? {
							remainingReportedCost:
								hosted.limits.maxReportedCost - hosted.cost,
						}
					: {}),
			})) {
				abort.signal.throwIfAborted();
				if (event.type === "error")
					throw new PiBrokerError("provider-rejected");
				const message = event.type === "done" ? event.message : event.partial;
				if (
					message.provider !== binding.provider ||
					message.model !== binding.model
				)
					throw new PiBrokerError("provider-rejected");
				validateUsage(message.usage);
				if (hosted && event.type === "done") {
					if (message.usage.totalTokens === 0)
						throw new PiBrokerError("provider-rejected");
					hosted.input += Math.max(
						0,
						message.usage.input +
							message.usage.cacheRead +
							message.usage.cacheWrite -
							Buffer.byteLength(JSON.stringify(context)),
					);
					hosted.output += message.usage.output;
					hosted.cost += message.usage.cost.total;
					if (
						hosted.input > hosted.limits.maxInputTokens ||
						hosted.output > hosted.limits.maxOutputTokens ||
						(hosted.limits.maxReportedCost !== undefined &&
							hosted.cost > hosted.limits.maxReportedCost)
					) {
						cap.used = true;
						for (const controller of hosted.controllers)
							if (controller !== abort)
								controller.abort(new PiBrokerError("capability-denied"));
						throw new PiBrokerError("capability-denied");
					}
				}
				const line = frame({ event });
				const size = Buffer.byteLength(line);
				bytes += size;
				if (
					size > MAX_PI_EVENT ||
					bytes > MAX_PI_STREAM ||
					++count > MAX_PI_EVENTS
				)
					throw new PiBrokerError("invalid-request");
				if (!res.write(line))
					await once(res, "drain", { signal: abort.signal });
				if (event.type === "done") {
					completed = true;
					res.end();
					return;
				}
			}
			abort.signal.throwIfAborted();
			throw new PiBrokerError("provider-rejected");
		} catch (error) {
			throw abort.signal.aborted ? abort.signal.reason : error;
		} finally {
			clearTimeout(timeout);
			res.off("close", disconnect);
			abort.abort();
			if (hosted && !completed) cap.used = true;
			cap.controller = undefined;
			hosted?.controllers.delete(abort);
			active--;
		}
	}
	server.listen(socketPath);
	await once(server, "listening");
	chmodSync(socketPath, 0o660);
	return {
		async stop() {
			const closed = new Promise<void>((resolve) => {
				server.close(() => resolve());
			});
			for (const cap of capabilities.values()) {
				cap.controller?.abort(new PiBrokerError("broker-unavailable"));
				for (const controller of cap.hosted?.controllers ?? [])
					controller.abort(new PiBrokerError("broker-unavailable"));
			}
			server.closeAllConnections();
			await closed;
		},
	};
}
function send(res: ServerResponse, value: unknown, status = 200) {
	const data = frame(value);
	if (Buffer.byteLength(data) > MAX_INVENTORY)
		throw new PiBrokerError("invalid-request");
	res.writeHead(status, {
		"content-type": "application/json",
		"cache-control": "no-store",
		connection: "close",
	});
	res.end(data);
}

export interface PiBrokerClient extends PiTurnClient {
	issueHostedPhase(
		binding: PiTurnBinding,
		limits: PhaseTurnLimits,
	): Promise<BrokerCapability>;
	openHostedPhase(
		capability: BrokerCapability,
		binding: PiTurnBinding,
		context: Parameters<PiTurnClient["open"]>[1],
		options?: PiTurnOptions,
	): ReturnType<PiTurnClient["open"]>;
	issue(binding: PiTurnBinding, signal?: AbortSignal): Promise<string>;
	openWith(
		token: string,
		binding: PiTurnBinding,
		context: Parameters<PiTurnClient["open"]>[1],
		options?: PiTurnOptions,
	): ReturnType<PiTurnClient["open"]>;
	inventory(
		signal?: AbortSignal,
	): Promise<{ models: FactoryPiModel[]; allowed: string[] }>;
}
export function connectPiBroker(
	socketPath: string,
	installationId?: string,
): PiBrokerClient {
	function connect(path: string, input: object, signal: AbortSignal) {
		const body = JSON.stringify({ version: PI_BROKER_PROTOCOL, ...input });
		if (Buffer.byteLength(body) > MAX_PI_REQUEST)
			throw new PiBrokerError("invalid-request");
		return new Promise<IncomingMessage>((resolve, reject) => {
			const req = request(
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
				reject(
					signal.aborted
						? signal.reason
						: new PiBrokerError("broker-unavailable"),
				),
			);
			req.end(body);
		});
	}
	async function call(path: string, body: object, signal?: AbortSignal) {
		const timeout = AbortSignal.timeout(CONNECT_MS);
		const res = await connect(
			path,
			body,
			signal ? AbortSignal.any([signal, timeout]) : timeout,
		);
		try {
			const result = await readJson(res, MAX_INVENTORY);
			if (res.statusCode !== 200) throw decodeError(result.error);
			return result;
		} finally {
			res.destroy();
		}
	}
	const client: PiBrokerClient = {
		async inventory(signal) {
			const data = await call("/inventory", {}, signal);
			if (
				(installationId && data.installationId !== installationId) ||
				!Array.isArray(data.models) ||
				!Array.isArray(data.allowed)
			)
				throw new PiBrokerError("broker-unavailable");
			try {
				const allowed = data.allowed.map((entry: unknown) => {
					if (typeof entry !== "string") throw new Error();
					parsePiModel(entry);
					return entry;
				});
				const models = data.models.map((entry: unknown): FactoryPiModel => {
					const {
						provider,
						id,
						available,
						reason,
						reportsCost,
						hostedEligible,
					} = piRecord(entry);
					if (
						typeof provider !== "string" ||
						typeof id !== "string" ||
						typeof available !== "boolean" ||
						(reportsCost !== undefined && reportsCost !== true) ||
						(hostedEligible !== undefined && hostedEligible !== false) ||
						(reason !== undefined &&
							reason !== "unsupported" &&
							reason !== "not-authenticated")
					)
						throw new Error();
					const parsed = parsePiModel(`${provider}/${id}`);
					if (parsed.provider !== provider || parsed.model !== id)
						throw new Error();
					return {
						provider,
						id,
						available,
						...(reason ? { reason } : {}),
						...(reportsCost ? { reportsCost } : {}),
						...(hostedEligible === false ? { hostedEligible } : {}),
					};
				});
				return { models, allowed };
			} catch {
				throw new PiBrokerError("broker-unavailable");
			}
		},
		async issueHostedPhase(binding, limits) {
			const { token } = await call("/issue-hosted", { binding, limits });
			if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token))
				throw new PiBrokerError("broker-unavailable");
			return BrokerCapability.create(token);
		},
		async *openHostedPhase(capability, binding, context, options) {
			const token = capabilityTokens.get(capability);
			if (!token) throw new PiBrokerError("capability-denied");
			yield* client.openWith(token, binding, context, options);
		},
		async issue(binding, signal) {
			const { token } = await call("/issue", { binding }, signal);
			if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token))
				throw new PiBrokerError("broker-unavailable");
			return token;
		},
		async revoke(binding) {
			await call("/revoke", { binding });
		},
		async *open(binding, context, options) {
			yield* client.openWith(
				await client.issue(binding, options?.signal),
				binding,
				context,
				options,
			);
		},
		async *openWith(token, binding, context, options) {
			const controller = new AbortController();
			const deadline = AbortSignal.timeout(
				Math.max(1, Math.min(MAX_PI_TURN_MS, binding.expiresAt - Date.now())),
			);
			const signal = AbortSignal.any([
				controller.signal,
				deadline,
				...(options?.signal ? [options.signal] : []),
			]);
			const res = await connect(
				"/open",
				{ binding, token, context, reasoning: options?.reasoning },
				signal,
			);
			try {
				if (res.statusCode !== 200)
					throw decodeError((await readJson(res, MAX_INVENTORY)).error);
				let buffer = "";
				let bytes = 0;
				let count = 0;
				res.setEncoding("utf8");
				for await (const chunk of res) {
					bytes += Buffer.byteLength(chunk);
					if (bytes > MAX_PI_STREAM + 1024)
						throw new PiBrokerError("invalid-request");
					buffer += chunk;
					for (
						let end = buffer.indexOf("\n");
						end >= 0;
						end = buffer.indexOf("\n")
					) {
						if (
							Buffer.byteLength(buffer.slice(0, end)) >= MAX_PI_EVENT ||
							++count > MAX_PI_EVENTS
						)
							throw new PiBrokerError("invalid-request");
						const data = piRecord(JSON.parse(buffer.slice(0, end)));
						buffer = buffer.slice(end + 1);
						if (data.error) throw decodeError(data.error);
						const event = piRecord(data.event) as unknown as PiStreamEvent;
						yield event;
						if (event.type === "done") return;
					}
					if (Buffer.byteLength(buffer) >= MAX_PI_EVENT)
						throw new PiBrokerError("invalid-request");
				}
				throw new PiBrokerError("broker-unavailable");
			} catch (error) {
				if (signal.aborted) throw signal.reason;
				throw error instanceof PiBrokerError
					? error
					: new PiBrokerError("broker-unavailable");
			} finally {
				controller.abort();
				res.destroy();
			}
		},
	};
	return client;
}
