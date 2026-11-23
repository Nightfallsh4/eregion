import type { Context } from "@mariozechner/pi-ai";
import {
	parsePiModel,
	PiBrokerError,
	type PiTurnBinding,
} from "./pi-broker-protocol.js";

export const MAX_PI_REQUEST = 512 * 1024;
export const MAX_PI_EVENT = 768 * 1024;
export const MAX_PI_STREAM = 16 * 1024 * 1024;
export const MAX_PI_EVENTS = 16_384;
export const MAX_PI_TURN_MS = 120_000;

export const piId = (value: unknown): value is string =>
	typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const text = (value: unknown, max: number): value is string =>
	typeof value === "string" && Buffer.byteLength(value) <= max;
const nonnegative = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value) && value >= 0;
const integer = (value: unknown): value is number =>
	nonnegative(value) && Number.isSafeInteger(value);
const positive = (value: unknown): value is number =>
	integer(value) && value >= 1;
export function piRecord(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new PiBrokerError("invalid-request");
	return value as Record<string, unknown>;
}
function only(row: Record<string, unknown>, keys: string[]) {
	if (Object.keys(row).some((key) => !keys.includes(key)))
		throw new PiBrokerError("unsupported");
}
export function validatePiBinding(value: unknown): PiTurnBinding {
	const row = piRecord(value);
	const {
		installationId,
		taskId,
		jobId,
		agentId,
		phaseId,
		nonce,
		attempt,
		policyRevision,
		profileRevision,
		budgetRevision,
		expiresAt,
		provider,
		model,
	} = row;
	only(row, [
		"installationId",
		"taskId",
		"jobId",
		"agentId",
		"phaseId",
		"nonce",
		"attempt",
		"policyRevision",
		"profileRevision",
		"budgetRevision",
		"expiresAt",
		"provider",
		"model",
	]);
	if (
		!piId(installationId) ||
		!piId(taskId) ||
		!piId(jobId) ||
		!piId(agentId) ||
		!piId(phaseId) ||
		!piId(nonce) ||
		nonce.length < 22 ||
		!positive(attempt) ||
		!positive(policyRevision) ||
		(profileRevision !== undefined && !positive(profileRevision)) ||
		(budgetRevision !== undefined && !positive(budgetRevision)) ||
		!positive(expiresAt) ||
		typeof provider !== "string" ||
		typeof model !== "string"
	)
		throw new PiBrokerError("invalid-request");
	try {
		const parsed = parsePiModel(`${provider}/${model}`);
		if (parsed.provider !== provider || parsed.model !== model)
			throw new Error();
	} catch {
		throw new PiBrokerError("invalid-request");
	}
	// Canonical order for comparing an untrusted claim to an issued capability.
	return {
		installationId,
		taskId,
		jobId,
		agentId,
		phaseId,
		nonce,
		attempt,
		policyRevision,
		...(profileRevision === undefined ? {} : { profileRevision }),
		...(budgetRevision === undefined ? {} : { budgetRevision }),
		expiresAt,
		provider,
		model,
	};
}
function validateBlock(value: unknown, assistant: boolean) {
	const row = piRecord(value);
	switch (row.type) {
		case "text":
			only(row, ["type", "text", ...(assistant ? ["textSignature"] : [])]);
			if (
				text(row.text, MAX_PI_REQUEST) &&
				(row.textSignature === undefined || text(row.textSignature, 16_384))
			)
				return;
			break;
		case "image":
			if (assistant) break;
			only(row, ["type", "mimeType", "data"]);
			if (
				typeof row.mimeType === "string" &&
				["image/jpeg", "image/png", "image/gif", "image/webp"].includes(
					row.mimeType,
				) &&
				text(row.data, MAX_PI_REQUEST) &&
				/^[A-Za-z0-9+/]+={0,2}$/.test(row.data)
			)
				return;
			break;
		case "thinking":
			if (!assistant) break;
			only(row, ["type", "thinking", "thinkingSignature", "redacted"]);
			if (
				text(row.thinking, MAX_PI_REQUEST) &&
				(row.thinkingSignature === undefined ||
					text(row.thinkingSignature, MAX_PI_REQUEST)) &&
				(row.redacted === undefined || typeof row.redacted === "boolean")
			)
				return;
			break;
		case "toolCall":
			if (!assistant) break;
			only(row, ["type", "id", "name", "arguments", "thoughtSignature"]);
			if (
				text(row.id, 512) &&
				text(row.name, 128) &&
				(row.thoughtSignature === undefined ||
					text(row.thoughtSignature, MAX_PI_REQUEST))
			) {
				piRecord(row.arguments);
				return;
			}
			break;
	}
	throw new PiBrokerError("invalid-request");
}
export function validatePiContext(value: unknown): Context {
	const row = piRecord(value);
	only(row, ["messages", "systemPrompt", "tools"]);
	if (
		!Array.isArray(row.messages) ||
		!row.messages.length ||
		row.messages.length > 256 ||
		(row.systemPrompt !== undefined && !text(row.systemPrompt, 128 * 1024))
	)
		throw new PiBrokerError("invalid-request");
	if (row.tools !== undefined) {
		if (!Array.isArray(row.tools) || row.tools.length > 64)
			throw new PiBrokerError("invalid-request");
		for (const entry of row.tools) {
			const tool = piRecord(entry);
			only(tool, ["name", "description", "parameters"]);
			if (!text(tool.name, 128) || !text(tool.description, 8192))
				throw new PiBrokerError("invalid-request");
			piRecord(tool.parameters);
		}
	}
	for (const entry of row.messages) {
		const message = piRecord(entry);
		if (!integer(message.timestamp)) throw new PiBrokerError("invalid-request");
		if (message.role === "user") {
			only(message, ["role", "timestamp", "content"]);
			if (text(message.content, MAX_PI_REQUEST)) continue;
		} else if (message.role === "toolResult") {
			only(message, [
				"role",
				"timestamp",
				"content",
				"toolName",
				"toolCallId",
				"isError",
				"details",
			]);
			if (
				!text(message.toolName, 128) ||
				!text(message.toolCallId, 512) ||
				typeof message.isError !== "boolean"
			)
				throw new PiBrokerError("invalid-request");
		} else if (message.role === "assistant") {
			only(message, [
				"role",
				"timestamp",
				"content",
				"api",
				"provider",
				"model",
				"usage",
				"stopReason",
				"responseModel",
				"responseId",
			]);
			if (
				!text(message.api, 128) ||
				!text(message.provider, 128) ||
				!text(message.model, 512) ||
				!["stop", "toolUse", "length"].includes(String(message.stopReason)) ||
				(message.responseModel !== undefined &&
					!text(message.responseModel, 512)) ||
				(message.responseId !== undefined && !text(message.responseId, 512))
			)
				throw new PiBrokerError("invalid-request");
			validateUsage(message.usage);
		} else throw new PiBrokerError("invalid-request");
		if (!Array.isArray(message.content) || message.content.length > 128)
			throw new PiBrokerError("invalid-request");
		for (const block of message.content)
			validateBlock(block, message.role === "assistant");
	}
	return row as unknown as Context;
}
export function validateUsage(value: unknown) {
	const usage = piRecord(value);
	for (const key of [
		"input",
		"output",
		"cacheRead",
		"cacheWrite",
		"totalTokens",
	])
		if (!integer(usage[key]) || usage[key] > 10_000_000)
			throw new PiBrokerError("invalid-request");
	const cost = piRecord(usage.cost);
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"])
		if (!nonnegative(cost[key])) throw new PiBrokerError("invalid-request");
}
