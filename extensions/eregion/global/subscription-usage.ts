import type { ExtensionContext } from "@mariozechner/pi-coding-agent";
import { hasSubscriptionAuth } from "./model-config-settings.js";

export const USAGE_REFRESH_MS = 60_000;
const STALE_AFTER_MS = 2 * USAGE_REFRESH_MS;
const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export type UsageWindow = {
	id: string;
	label: string;
	remainingPercent: number;
	resetAt: number;
	modelFamily?: string;
};
export type UsageObservation = {
	state: "available" | "logged-out" | "unknown";
	windows: UsageWindow[];
	observedAt: number;
};
const CLAUDE_WINDOWS = [
	["five_hour", "5h"],
	["seven_day", "Weekly"],
	["seven_day_sonnet", "Weekly (Sonnet)", "sonnet"],
	["seven_day_opus", "Weekly (Opus)", "opus"],
	["seven_day_haiku", "Weekly (Haiku)", "haiku"],
] as const;
function object(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}
export function parseClaudeUsage(value: unknown): UsageWindow[] | undefined {
	const usage = object(value);
	if (!usage) return;
	const windows: UsageWindow[] = [];
	for (const [id, label, modelFamily] of CLAUDE_WINDOWS) {
		const window = object(usage[id]);
		const utilization = window?.utilization;
		const resetAt =
			typeof window?.resets_at === "string"
				? Date.parse(window.resets_at)
				: utilization === 0 && window?.resets_at === null
					? 0
					: NaN;
		if (
			typeof utilization !== "number" ||
			!Number.isFinite(utilization) ||
			utilization < 0 ||
			!Number.isFinite(resetAt)
		)
			continue;
		windows.push({
			id,
			label,
			remainingPercent: Math.max(0, 100 - utilization),
			resetAt,
			...(modelFamily ? { modelFamily } : {}),
		});
	}
	return windows.length ? windows : undefined;
}

export async function readClaudeUsage(
	registry: ExtensionContext["modelRegistry"],
	request: (url: string, init?: RequestInit) => Promise<Response> = fetch,
	preferred?: ExtensionContext["model"],
): Promise<UsageObservation> {
	const missing = (state: "logged-out" | "unknown"): UsageObservation => ({
		state,
		observedAt: Date.now(),
		windows: [],
	});
	try {
		const model =
			preferred ??
			registry.getAll().find(({ provider }) => provider === "anthropic");
		if (!model || !(await hasSubscriptionAuth(registry, model)))
			return missing("logged-out");
		const resolved = await registry.getApiKeyAndHeaders(model);
		if (!resolved.ok) return missing("unknown");
		const headers = new Headers(resolved.headers);
		const token =
			resolved.apiKey ??
			headers.get("authorization")?.replace(/^Bearer\s+/i, "");
		if (!token?.startsWith("sk-ant-oat") || headers.has("x-api-key"))
			return missing("logged-out");
		const result = await request(CLAUDE_USAGE_URL, {
			redirect: "error",
			headers: {
				accept: "application/json",
				authorization: `Bearer ${token}`,
				"anthropic-beta": "oauth-2025-04-20",
			},
			signal: AbortSignal.timeout(10_000),
		});
		if (!result.ok) return missing("unknown");
		const windows = parseClaudeUsage(await result.json());
		return windows
			? { state: "available", observedAt: Date.now(), windows }
			: missing("unknown");
	} catch {
		return missing("unknown");
	}
}

function until(resetAt: number, now: number): string {
	const minutes = Math.ceil(Math.max(0, resetAt - now) / 60_000);
	const hours = Math.floor(minutes / 60);
	if (hours >= 24) return `${Math.floor(hours / 24)}D ${hours % 24}H`;
	return hours ? `${hours}H ${minutes % 60}M` : `${minutes}M`;
}
export function formatSubscriptionRows(
	openai: string,
	claude: UsageObservation | undefined,
	now = Date.now(),
): [string, string] {
	const first = openai.startsWith("OpenAI") ? openai : `OpenAI: ${openai}`;
	if (claude?.state === "logged-out")
		return [first, "Claude limits: log in with a Claude Pro/Max subscription"];
	if (
		claude?.state !== "available" ||
		now - claude.observedAt >= STALE_AFTER_MS
	)
		return [first, "Claude limits: unavailable"];
	return [
		first,
		`Claude: ${claude.windows.map((window) => `${window.label}: ${Math.round(window.remainingPercent)}%, ${window.resetAt ? `${until(window.resetAt, now)} till reset` : "no active reset timer"}`).join(" · ")}`,
	];
}

export function relevantWindows(
	usage: UsageObservation | undefined,
	model: string,
	now = Date.now(),
): UsageWindow[] {
	if (usage?.state !== "available" || now - usage.observedAt >= STALE_AFTER_MS)
		return [];
	return usage.windows.filter(
		(window) =>
			!window.modelFamily || model.toLowerCase().includes(window.modelFamily),
	);
}
