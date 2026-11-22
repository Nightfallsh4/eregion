import {
	packagedManagementPrompt,
	type PinnedAgentProfile,
} from "./agent-catalog.js";

import { randomUUID } from "node:crypto";
import type { Context } from "@mariozechner/pi-ai";
import {
	parsePiModel,
	PiBrokerError,
	type PiTurnBinding,
	type PiTurnClient,
} from "./pi-broker-protocol.js";

const MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

export type ModelRole = "first-mate" | "project-manager" | "improvement";
export type ManagementCapability =
	| "model-backed"
	| "legacy rule-based"
	| "disabled";

export interface ManagementConfig {
	endpoint: string;
	models: {
		firstMate: string;
		projectManager: string;
		improvement?: string;
	};
	timeoutMs?: number;
}

export type ManagementTurnIdentity = Pick<
	PiTurnBinding,
	"taskId" | "jobId" | "attempt" | "phaseId"
>;

export interface FactoryModelProvider {
	complete<T>(
		role: ModelRole,
		context: unknown,
		validate: (input: unknown) => T,
		signal?: AbortSignal,
		profile?: PinnedAgentProfile,
		identity?: ManagementTurnIdentity,
	): Promise<T>;
}

function boundedText(value: unknown, label: string, max: number): string {
	if (
		typeof value !== "string" ||
		!value.trim() ||
		value.length > max ||
		value.includes("\0")
	)
		throw new Error(`Invalid management ${label}`);
	return value;
}

function endpoint(value: unknown): string {
	const raw = boundedText(value, "endpoint", 2_048);
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		throw new Error("Invalid management endpoint");
	}
	if (
		(parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
		!/^https?:\/\/127\.0\.0\.1(?::[0-9]+)?\//.test(raw) ||
		parsed.hostname !== "127.0.0.1" ||
		parsed.username ||
		parsed.password ||
		!parsed.pathname ||
		parsed.pathname === "/" ||
		parsed.hash
	)
		throw new Error(
			"Management endpoint must be a full http(s) URL on literal 127.0.0.1 without credentials",
		);
	return parsed.toString();
}

/** Parse owner-enrolled coordinator transport without consulting the environment. */
export function parseManagementConfig(value: unknown): ManagementConfig {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Invalid management configuration");
	const input = value as Record<string, unknown>;
	const models = input.models;
	if (!models || typeof models !== "object" || Array.isArray(models))
		throw new Error("Invalid management models");
	const configured = models as Record<string, unknown>;
	const timeout = input.timeoutMs;
	if (
		timeout !== undefined &&
		(typeof timeout !== "number" ||
			!Number.isSafeInteger(timeout) ||
			timeout < 1 ||
			timeout > DEFAULT_TIMEOUT_MS)
	)
		throw new Error("Invalid management timeout");
	return {
		endpoint: endpoint(input.endpoint),
		models: {
			firstMate: boundedText(configured.firstMate, "first-mate model", 512),
			projectManager: boundedText(
				configured.projectManager,
				"project-manager model",
				512,
			),
			improvement:
				configured.improvement === undefined
					? undefined
					: boundedText(configured.improvement, "improvement model", 512),
		},
		timeoutMs: timeout,
	};
}

export function managementCapability(
	management: ManagementConfig | undefined,
	enabled: boolean,
): ManagementCapability {
	return !enabled
		? "disabled"
		: management
			? "model-backed"
			: "legacy rule-based";
}

function roleModel(config: ManagementConfig, role: ModelRole): string {
	const model =
		role === "first-mate"
			? config.models.firstMate
			: role === "project-manager"
				? config.models.projectManager
				: config.models.improvement;
	if (!model) throw new Error(`No enrolled model for ${role}`);
	return model;
}

function json(value: unknown, label: string): string {
	let encoded: string | undefined;
	try {
		encoded = JSON.stringify(value);
	} catch {
		throw new Error(`Invalid ${label}`);
	}
	if (encoded === undefined || Buffer.byteLength(encoded) > MAX_BODY_BYTES)
		throw new Error(`${label} exceeds 256 KiB`);
	return encoded;
}

async function readBoundedJson(response: Response): Promise<unknown> {
	const length = response.headers.get("content-length");
	if (length && (!/^\d+$/.test(length) || Number(length) > MAX_BODY_BYTES))
		throw new Error("Model response exceeds 256 KiB");
	if (
		response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
		"application/json"
	)
		throw new Error("Model response must be JSON");
	if (!response.body) throw new Error("Missing model response body");
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > MAX_BODY_BYTES) {
				await reader.cancel();
				throw new Error("Model response exceeds 256 KiB");
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	try {
		return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
	} catch {
		throw new Error("Model response is not valid JSON");
	}
}

function responseContent(value: unknown): unknown {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Invalid model response");
	const choices = (value as { choices?: unknown }).choices;
	if (!Array.isArray(choices) || choices.length !== 1)
		throw new Error("Invalid model response choices");
	const message = choices[0]?.message;
	if (!message || typeof message !== "object" || Array.isArray(message))
		throw new Error("Invalid model response message");
	if ("tool_calls" in message || "function_call" in message)
		throw new Error("Model response cannot invoke tools or functions");
	const content = (message as { content?: unknown }).content;
	if (
		typeof content !== "string" ||
		Buffer.byteLength(content) > MAX_BODY_BYTES
	)
		throw new Error("Invalid model response content");
	try {
		return JSON.parse(content);
	} catch {
		throw new Error("Model response content is not valid JSON");
	}
}

export function createPiManagementProvider(
	broker: PiTurnClient,
	options: {
		timeoutMs?: number;
		installationId?: string;
	} = {},
): FactoryModelProvider {
	return {
		async complete<T>(
			role: ModelRole,
			context: unknown,
			validate: (input: unknown) => T,
			signal?: AbortSignal,
			profile?: PinnedAgentProfile,
			identity?: ManagementTurnIdentity,
		) {
			if (profile?.agentId !== role || !profile.model)
				throw new PiBrokerError("model-unavailable");
			let model: ReturnType<typeof parsePiModel>;
			try {
				model = parsePiModel(profile.model);
			} catch {
				throw new PiBrokerError("model-unavailable");
			}
			if (options.installationId && !identity)
				throw new PiBrokerError("capability-denied");
			const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
			const timeoutSignal = AbortSignal.timeout(timeout);
			const abort = signal
				? AbortSignal.any([signal, timeoutSignal])
				: timeoutSignal;
			const request: Context = {
				systemPrompt: profile.systemPrompt,
				messages: [
					{
						role: "user",
						content: json(context, "management context"),
						timestamp: Date.now(),
					},
				],
			};
			const nonce = randomUUID();
			const expiresAt = Date.now() + timeout;
			const binding = {
				installationId: options.installationId ?? "management",
				...(identity ?? {
					taskId: nonce,
					jobId: nonce,
					attempt: 1,
					phaseId: "management",
				}),
				agentId: role,
				...model,
				policyRevision: profile.policyVersion,
				expiresAt,
				nonce,
			};
			try {
				let result: string | undefined;
				abort.throwIfAborted();
				for await (const event of broker.open(binding, request, {
					signal: abort,
				})) {
					if (event.type === "error")
						throw new Error("Pi provider rejected the selected turn");
					if (event.type !== "done") continue;
					if (
						event.reason !== "stop" ||
						event.message.content.some((block) => block.type === "toolCall")
					)
						throw new Error(
							"Management requires a complete JSON response without tool calls",
						);
					result = event.message.content
						.map((block) => (block.type === "text" ? block.text : ""))
						.join("");
				}
				abort.throwIfAborted();
				if (result === undefined || Buffer.byteLength(result) > MAX_BODY_BYTES)
					throw new Error("Invalid model response size");
				let parsed: unknown;
				try {
					parsed = JSON.parse(result);
				} catch {
					throw new Error("Model response content is not valid JSON");
				}
				return validate(parsed);
			} catch (error) {
				if (timeoutSignal.aborted) throw new Error("Model turn timeout");
				if (signal?.aborted) throw new Error("Model turn aborted");
				throw error;
			}
		},
	};
}

export function createFactoryModelProvider(
	input: ManagementConfig,
): FactoryModelProvider {
	const config = parseManagementConfig(input);
	const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	return {
		async complete<T>(
			role: ModelRole,
			context: unknown,
			validate: (input: unknown) => T,
			signal?: AbortSignal,
			profile?: PinnedAgentProfile,
		) {
			if (profile && profile.agentId !== role)
				throw new Error("Management profile role mismatch");
			const controller = new AbortController();
			let timedOut = false;
			const timeout = setTimeout(() => {
				timedOut = true;
				controller.abort();
			}, timeoutMs);
			const abort = () => controller.abort();
			signal?.addEventListener("abort", abort, { once: true });
			if (signal?.aborted) abort();
			try {
				const payload = json(
					{
						model: profile?.model ?? roleModel(config, role),
						messages: [
							{
								role: "system",
								content:
									profile?.systemPrompt ?? packagedManagementPrompt(role),
							},
							{ role: "user", content: json(context, "management context") },
						],
					},
					"model request",
				);
				const response = await fetch(config.endpoint, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						accept: "application/json",
					},
					body: payload,
					redirect: "manual",
					proxy: false,
					signal: controller.signal,
				});
				try {
					if (!response.ok)
						throw new Error(
							`Model request failed with HTTP ${response.status}`,
						);
					return validate(responseContent(await readBoundedJson(response)));
				} finally {
					void response.body?.cancel().catch(() => {});
				}
			} catch (error) {
				if (timedOut) throw new Error("Model turn timeout");
				if (controller.signal.aborted) throw new Error("Model turn aborted");
				throw error;
			} finally {
				clearTimeout(timeout);
				signal?.removeEventListener("abort", abort);
			}
		},
	};
}
