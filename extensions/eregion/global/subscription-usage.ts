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
export function parseClaudeResponseWindows(
	headers: Readonly<Record<string, string>>,
): UsageWindow[] {
	const windows: UsageWindow[] = [];
	for (const [id, label, prefix] of [
		["five_hour", "5h", "anthropic-ratelimit-unified-5h"],
		["seven_day", "Weekly", "anthropic-ratelimit-unified-7d"],
	] as const) {
		const utilization = headers[`${prefix}-utilization`]?.trim();
		const reset = headers[`${prefix}-reset`]?.trim();
		if (
			!utilization ||
			!/^\d+(?:\.\d+)?$/.test(utilization) ||
			!reset ||
			!/^\d+$/.test(reset)
		)
			continue;
		const used = Number(utilization);
		const resetAt = Number(reset) * 1_000;
		if (used > 1 || !Number.isSafeInteger(resetAt) || resetAt <= 0) continue;
		windows.push({ id, label, remainingPercent: 100 * (1 - used), resetAt });
	}
	return windows;
}

type ClaudePingResult =
	| { status: number; windows: UsageWindow[] }
	| { unavailable: string };
const CLAUDE_ORIGIN = "https://api.anthropic.com";

/** An explicit, isolated Haiku request through Pi's own authenticated provider. */
export async function pingClaudeUsage(
	registry: UsageRegistry,
): Promise<ClaudePingResult> {
	const { streamSimple } = registry as UsageRegistry & {
		streamSimple?: (
			model: NonNullable<ExtensionContext["model"]>,
			context: {
				messages: { role: "user"; content: string; timestamp: number }[];
			},
			options: {
				apiKey: string;
				maxTokens: number;
				maxRetries: number;
				timeoutMs: number;
				signal: AbortSignal;
				fetch: typeof fetch;
			},
		) => { result: () => Promise<unknown> };
	};
	if (!streamSimple)
		return {
			unavailable:
				"This Pi version does not support an isolated provider request.",
		};
	try {
		const model = registry
			.getAll()
			.find(
				(model) =>
					model.provider === "anthropic" &&
					model.api === "anthropic-messages" &&
					/^(?:claude-haiku-4-5)(?:-\d{8})?$/.test(model.id) &&
					model.baseUrl.replace(/\/$/, "") === CLAUDE_ORIGIN,
			);
		if (!model || !(await hasSubscriptionAuth(registry, model)))
			return {
				unavailable:
					"Claude Haiku requires a verified Pi Claude subscription login.",
			};
		const resolved = await registry.getApiKeyAndHeaders(model);
		if (!resolved.ok)
			return {
				unavailable: "Could not resolve Pi's Claude subscription login.",
			};
		const headers = new Headers(resolved.headers);
		const token =
			resolved.apiKey ??
			headers.get("authorization")?.replace(/^Bearer\s+/i, "");
		if (!token?.startsWith("sk-ant-oat") || headers.has("x-api-key"))
			return {
				unavailable: "Could not verify Pi's Claude subscription credential.",
			};
		let sent = false;
		let observed: ClaudePingResult | undefined;
		const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const req = new Request(input, init);
			const url = new URL(req.url);
			if (
				sent ||
				url.origin !== CLAUDE_ORIGIN ||
				url.pathname !== "/v1/messages" ||
				req.method !== "POST" ||
				req.headers.has("x-api-key") ||
				req.headers.get("authorization") !== `Bearer ${token}`
			)
				throw new Error("Claude ping blocked by request guard");
			sent = true;
			const response = await fetch(req, { redirect: "error" });
			observed = {
				status: response.status,
				windows: response.ok
					? parseClaudeResponseWindows(Object.fromEntries(response.headers))
					: [],
			};
			return response;
		}) as typeof fetch;
		await streamSimple
			.call(
				registry,
				model,
				{
					messages: [{ role: "user", content: "ping", timestamp: Date.now() }],
				},
				{
					apiKey: token,
					maxTokens: 16,
					maxRetries: 0,
					timeoutMs: 15_000,
					signal: AbortSignal.timeout(20_000),
					fetch: transport,
				},
			)
			.result();
		return (
			observed ?? { unavailable: "No Claude Haiku response was received." }
		);
	} catch {
		return { unavailable: "Claude Haiku request failed." };
	}
}

export function formatClaudeResponseUsage(
	windows: UsageWindow[],
	now = Date.now(),
): string {
	if (!windows.length) return "Claude limits: waiting for a Claude response";
	return `Claude (last response): ${windows.map(({ label, remainingPercent, resetAt }) => `${label}: ${Math.round(remainingPercent)}%, ${resetAt > now ? `${until(resetAt, now)} till reset` : "reset time passed"}`).join(" · ")}`;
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
