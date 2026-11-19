import type { ProgressEvent } from "./types.js";

const MAX_EVENT_TEXT = 4_000;
const SECRET_KEYS =
	/(?:api[_-]?key|token|password|secret|authorization|credential)/i;

export interface ClaudeStreamEvent {
	type: string;
	subtype?: string;
	session_id?: string;
	message?: { role?: string; content?: unknown[] };
	structured_output?: unknown;
	result?: string;
	is_error?: boolean;
	request_id?: string;
	request?: { subtype?: unknown; tool_name?: unknown; input?: unknown };
}

export interface ClaudeControlRequest {
	requestId: string;
	subtype: string;
	toolName: string;
	input: unknown;
}

export type ClaudePermissionResponse =
	| { behavior: "allow"; updatedInput: Record<string, unknown> }
	| { behavior: "deny"; message: string };

/** Extract a host-control request. Returns undefined for non-control frames or frames without a correlatable id. */
export function parseClaudeControlRequest(
	event: ClaudeStreamEvent,
): ClaudeControlRequest | undefined {
	if (
		event.type !== "control_request" ||
		typeof event.request_id !== "string" ||
		!event.request_id
	)
		return undefined;
	const request = event.request;
	return {
		requestId: event.request_id,
		subtype: typeof request?.subtype === "string" ? request.subtype : "",
		toolName: typeof request?.tool_name === "string" ? request.tool_name : "",
		input: request?.input,
	};
}

/** The exact control-response frame for a pending request ID (newline-terminated). */
export function encodeClaudeControlResponse(
	requestId: string,
	response: ClaudePermissionResponse,
): string {
	return `${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: requestId, response } })}\n`;
}

export function encodeClaudeControlError(
	requestId: string,
	error: string,
): string {
	return `${JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: requestId, error } })}\n`;
}

export function phaseHandoffJsonSchema(): Record<string, unknown> {
	return {
		type: "object",
		properties: {
			phase: { type: "string" },
			iteration: { type: "number" },
			summary: { type: "string" },
			artifacts: { type: "array" },
			decisions: { type: "array" },
		},
		required: ["phase", "summary"],
		additionalProperties: true,
	};
}

export function encodeClaudeUserPrompt(task: string): string {
	return `${JSON.stringify({ type: "user", message: { role: "user", content: `Task: ${task}` } })}\n`;
}

export function parseClaudeStreamEvent(
	line: string,
): ClaudeStreamEvent | undefined {
	try {
		const value = JSON.parse(line);
		return value && typeof value === "object" && typeof value.type === "string"
			? (value as ClaudeStreamEvent)
			: undefined;
	} catch {
		return undefined;
	}
}

type ClaudeContentPart = {
	type?: unknown;
	text?: unknown;
	name?: unknown;
	input?: unknown;
	content?: unknown;
};

function contentParts(value: unknown): ClaudeContentPart[] {
	return Array.isArray(value)
		? value.filter(
				(part): part is ClaudeContentPart =>
					typeof part === "object" && part !== null,
			)
		: [];
}

export function redactClaudeValue(value: unknown): unknown {
	if (typeof value === "string")
		return value.length > MAX_EVENT_TEXT
			? `${value.slice(0, MAX_EVENT_TEXT)}…`
			: value;
	if (Array.isArray(value)) return value.map(redactClaudeValue);
	if (!value || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value as Record<string, unknown>).map(([key, item]) => [
			key,
			SECRET_KEYS.test(key) ? "[redacted]" : redactClaudeValue(item),
		]),
	);
}

export function progressFromClaudeEvent(
	event: ClaudeStreamEvent,
	_agent: string,
	_phase: string,
): Omit<ProgressEvent, "timestamp" | "agent" | "phase">[] {
	if (event.type === "assistant") {
		const content = contentParts(event.message?.content);
		return content.flatMap<
			Omit<ProgressEvent, "timestamp" | "agent" | "phase">
		>((part) => {
			if (part.type === "text" && typeof part.text === "string")
				return [
					{
						kind: "assistant" as const,
						message: redactClaudeValue(part.text) as string,
					},
				];
			if (part.type === "tool_use")
				return [
					{
						kind: "tool-start" as const,
						toolName: typeof part.name === "string" ? part.name : undefined,
						message: `${part.name || "tool"} started`,
						details: JSON.stringify(redactClaudeValue(part.input)),
					},
				];
			return [];
		});
	}
	if (event.type === "user") {
		const content = contentParts(event.message?.content);
		return content
			.filter((part) => part.type === "tool_result")
			.map((part) => ({
				kind: "tool-end" as const,
				message: "tool completed",
				details:
					typeof part.content === "string"
						? (redactClaudeValue(part.content) as string)
						: undefined,
			}));
	}
	if (event.type === "result")
		return [
			{
				kind: event.is_error ? ("failed" as const) : ("completed" as const),
				message: event.is_error
					? "Claude Code result failed"
					: "Claude Code result completed",
			},
		];
	return [];
}
