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
	retryAt?: number;
	staleWindows?: UsageWindow[];
	failure?:
		| `HTTP ${number}`
		| "request timed out"
		| "request failed"
		| "no quota data in response"
		| "auth resolution failed";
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

type UsageRegistry = ExtensionContext["modelRegistry"];
type UsageRequest = (url: string, init?: RequestInit) => Promise<Response>;
type RefreshState = {
	token: string;
	inFlight?: Promise<UsageObservation>;
	limited?: UsageObservation;
	previous?: UsageWindow[];
	consecutive429s: number;
};
// Pi consumers sharing a registry share network requests and cooldowns. Credentials stay in memory.
const refreshStates = new WeakMap<UsageRegistry, RefreshState>();

function retryAfterMs(header: string | null, now: number): number | undefined {
	const value = header?.trim();
	if (!value) return;
	const delay = /^\d+$/.test(value)
		? Number(value) * 1_000
		: Date.parse(value) - now;
	if (Number.isFinite(delay) && delay > 0) return delay;
}

function missing(
	observedAt: number,
	failure?: UsageObservation["failure"],
): UsageObservation {
	return {
		state: failure ? "unknown" : "logged-out",
		observedAt,
		windows: [],
		failure,
	};
}

async function refreshClaudeUsage(
	state: RefreshState,
	request: UsageRequest,
	now: () => number,
): Promise<UsageObservation> {
	const timeout = AbortSignal.timeout(10_000);
	try {
		const result = await request(CLAUDE_USAGE_URL, {
			redirect: "error",
			headers: {
				accept: "application/json",
				authorization: `Bearer ${state.token}`,
				"anthropic-beta": "oauth-2025-04-20",
			},
			signal: timeout,
		});
		if (result.status === 429) {
			const observedAt = now();
			const fallback = Math.min(
				15 * USAGE_REFRESH_MS,
				USAGE_REFRESH_MS * 2 ** state.consecutive429s++,
			);
			state.limited = {
				...missing(observedAt, "HTTP 429"),
				retryAt:
					observedAt +
					(retryAfterMs(result.headers.get("retry-after"), observedAt) ??
						fallback),
				staleWindows: state.previous,
			};
			await result.body?.cancel().catch(() => undefined);
			return state.limited;
		}
		if (!result.ok) {
			await result.body?.cancel().catch(() => undefined);
			return missing(now(), `HTTP ${result.status}`);
		}
		let payload: unknown;
		try {
			payload = await result.json();
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
		}
		const windows = parseClaudeUsage(payload);
		if (!windows) return missing(now(), "no quota data in response");
		state.consecutive429s = 0;
		state.limited = undefined;
		state.previous = windows;
		return { state: "available", observedAt: now(), windows };
	} catch {
		return missing(
			now(),
			timeout.aborted ? "request timed out" : "request failed",
		);
	}
}

export async function readClaudeUsage(
	registry: UsageRegistry,
	request: UsageRequest = fetch,
	preferred?: ExtensionContext["model"],
	now = Date.now,
): Promise<UsageObservation> {
	try {
		const model =
			preferred ??
			registry.getAll().find(({ provider }) => provider === "anthropic");
		if (!model || !(await hasSubscriptionAuth(registry, model))) {
			refreshStates.delete(registry);
			return missing(now());
		}
		const resolved = await registry.getApiKeyAndHeaders(model);
		if (!resolved.ok) return missing(now(), "auth resolution failed");
		const headers = new Headers(resolved.headers);
		const token =
			resolved.apiKey ??
			headers.get("authorization")?.replace(/^Bearer\s+/i, "");
		if (!token?.startsWith("sk-ant-oat") || headers.has("x-api-key")) {
			refreshStates.delete(registry);
			return missing(now());
		}
		let state = refreshStates.get(registry);
		if (!state || state.token !== token) {
			state = { token, consecutive429s: 0 };
			refreshStates.set(registry, state);
		}
		if (state.limited?.retryAt && state.limited.retryAt > now())
			return state.limited;
		if (state.inFlight) return state.inFlight;
		state.inFlight = refreshClaudeUsage(state, request, now);
		try {
			return await state.inFlight;
		} finally {
			state.inFlight = undefined;
		}
	} catch {
		return missing(now(), "auth resolution failed");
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
	if (!claude) return [first, "Claude limits: checking…"];
	if (claude.state === "logged-out")
		return [first, "Claude limits: log in with a Claude Pro/Max subscription"];
	if (claude.retryAt !== undefined) {
		const retry =
			claude.retryAt > now ? `; retry in ${until(claude.retryAt, now)}` : "";
		const stale = claude.staleWindows
			?.map(
				(window) => `${window.label}: ${Math.round(window.remainingPercent)}%`,
			)
			.join(" · ");
		return [
			first,
			`Claude usage refresh rate-limited (HTTP 429${retry})${stale ? ` · stale: ${stale}` : ""}`,
		];
	}
	if (now - claude.observedAt >= STALE_AFTER_MS)
		return [first, "Claude limits: unavailable"];
	if (claude.state !== "available")
		return [
			first,
			`Claude limits: unavailable${claude.failure ? ` (${claude.failure})` : ""}`,
		];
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
