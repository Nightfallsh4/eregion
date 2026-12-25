import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@mariozechner/pi-coding-agent";
import { matchesKey } from "@mariozechner/pi-tui";
import {
	type ContinuationLease,
	getContinuationCoordinator,
} from "./continuation-coordinator.js";
import { managedModelSession } from "./model-config.js";
import { hasSubscriptionAuth } from "./model-config-settings.js";
import {
	formatClaudeResponseUsage,
	parseClaudeResponseWindows,
	pingClaudeUsage,
	type UsageWindow as ClaudeUsageWindow,
} from "./subscription-usage.js";

const OPENAI_CODEX_PROVIDER = "openai-codex";
const OPENAI_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const REFRESH_INTERVAL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const RESET_TIMER_MAX_MS = 2_147_000_000;
const JWT_AUTH_CLAIM = "https://api.openai.com/auth";

type UsageWindow = {
	remainingPercent: number;
	resetAt: number;
};

export type OpenAIUsage = {
	fiveHour: UsageWindow;
	weekly: UsageWindow;
};

type JsonRecord = Record<string, unknown>;

type UsageContext = ExtensionContext | ExtensionCommandContext;
type QuotaWindow = keyof OpenAIUsage;

function isRecord(value: unknown): value is JsonRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
}

function usageWindow(value: unknown): UsageWindow | undefined {
	if (!isRecord(value)) return undefined;
	const usedPercent = finiteNumber(value.used_percent ?? value.usedPercent);
	const resetAt = finiteNumber(value.reset_at ?? value.resetAt);
	if (usedPercent === undefined || resetAt === undefined) return undefined;
	return {
		remainingPercent: Math.max(0, Math.min(100, 100 - usedPercent)),
		resetAt: resetAt < 1_000_000_000_000 ? resetAt * 1_000 : resetAt,
	};
}

/** Parse the two rolling usage windows returned by ChatGPT's Codex endpoint. */
export function parseOpenAIUsage(value: unknown): OpenAIUsage | undefined {
	if (!isRecord(value)) return undefined;
	const rateLimit = isRecord(value.rate_limit)
		? value.rate_limit
		: isRecord(value.rateLimit)
			? value.rateLimit
			: undefined;
	if (!rateLimit) return undefined;
	const fiveHour = usageWindow(
		rateLimit.primary_window ?? rateLimit.primaryWindow ?? rateLimit.primary,
	);
	const weekly = usageWindow(
		rateLimit.secondary_window ??
			rateLimit.secondaryWindow ??
			rateLimit.secondary,
	);
	return fiveHour && weekly ? { fiveHour, weekly } : undefined;
}

function extractAccountId(token: string): string | undefined {
	try {
		const payload = token.split(".")[1];
		if (!payload) return undefined;
		const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
		const decoded = Buffer.from(base64, "base64").toString("utf8");
		const claims = JSON.parse(decoded) as JsonRecord;
		const auth = claims[JWT_AUTH_CLAIM];
		return isRecord(auth) && typeof auth.chatgpt_account_id === "string"
			? auth.chatgpt_account_id
			: undefined;
	} catch {
		return undefined;
	}
}

function formatRemainingTime(resetAt: number, now: number): string {
	const totalMinutes = Math.ceil(Math.max(0, resetAt - now) / 60_000);
	const days = Math.floor(totalMinutes / (24 * 60));
	const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
	const minutes = totalMinutes % 60;
	if (days > 0) return `${days}D ${hours}H`;
	if (hours > 0) return `${hours}H ${minutes}M`;
	return `${minutes}M`;
}

/** Format footer text without terminal control sequences or credential data. */
export function formatOpenAIUsage(
	usage: OpenAIUsage,
	now = Date.now(),
): string {
	return [
		`5h: ${Math.round(usage.fiveHour.remainingPercent)}%, ${formatRemainingTime(usage.fiveHour.resetAt, now)} till reset`,
		`Weekly: ${Math.round(usage.weekly.remainingPercent)}%, ${formatRemainingTime(usage.weekly.resetAt, now)} till reset`,
	].join(" · ");
}

export async function fetchOpenAIUsage(
	ctx: UsageContext,
): Promise<OpenAIUsage> {
	const registry = ctx.modelRegistry;
	if (typeof registry.getAll === "function") {
		const model = registry
			.getAll()
			.find(({ provider }) => provider === OPENAI_CODEX_PROVIDER);
		if (!model || !(await hasSubscriptionAuth(registry, model)))
			throw new Error("OpenAI Codex is not logged in");
	}
	const token = await ctx.modelRegistry.getApiKeyForProvider(
		OPENAI_CODEX_PROVIDER,
	);
	if (!token) {
		throw new Error("OpenAI Codex is not logged in");
	}

	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
	try {
		const headers = new Headers({
			accept: "application/json",
			authorization: `Bearer ${token}`,
			originator: "pi",
		});
		const accountId = extractAccountId(token);
		if (accountId) headers.set("chatgpt-account-id", accountId);
		const response = await fetch(OPENAI_USAGE_URL, {
			headers,
			signal: controller.signal,
		});
		if (!response.ok)
			throw new Error(`OpenAI usage request failed (${response.status})`);
		const usage = parseOpenAIUsage((await response.json()) as unknown);
		if (!usage)
			throw new Error("OpenAI returned an unrecognised usage response");
		return usage;
	} finally {
		clearTimeout(timeout);
	}
}

function statusMessage(error: unknown): string {
	if (
		error instanceof Error &&
		error.message === "OpenAI Codex is not logged in"
	)
		return "OpenAI limits: log in with /login (OpenAI Codex)";
	return "OpenAI limits: unavailable";
}

function exhaustedWindows(usage: OpenAIUsage): QuotaWindow[] {
	return (["fiveHour", "weekly"] as const).filter(
		(window) => usage[window].remainingPercent <= 0,
	);
}

function quotaStatus(windows: QuotaWindow[], resetAt: number): string {
	const label = windows.includes("weekly") ? "weekly" : "5-hour";
	return `OpenAI ${label} quota reached — resuming in ${formatRemainingTime(resetAt, Date.now())}`;
}

/** Show remaining ChatGPT subscription capacity and resume Codex after quota resets. */
export default function openAIUsageExtension(pi: ExtensionAPI): void {
	const coordinator = getContinuationCoordinator(pi);
	let lease: ContinuationLease | undefined;
	let unsubscribeKeys: (() => void) | undefined;
	let refreshTimer: ReturnType<typeof setInterval> | undefined;
	let resetTimer: ReturnType<typeof setTimeout> | undefined;
	let refreshInFlight = false;
	let currentContext: ExtensionContext | undefined;
	let waitingForQuota = false;
	let waitingResetAt = 0;
	let waitingWindows: QuotaWindow[] = [];
	let generation = 0;
	let waitingProvider = OPENAI_CODEX_PROVIDER;
	let awaitingResetLookup = false;
	let claudeWindows: ClaudeUsageWindow[] = [];
	let claudePingInFlight = false;
	let lastOpenAILine = "OpenAI limits: checking…";

	function render(ctx: UsageContext, text = lastOpenAILine): void {
		lastOpenAILine = text;
		if (typeof ctx.ui.setWidget === "function") {
			ctx.ui.setWidget(
				"subscription-usage",
				[
					text.startsWith("OpenAI") ? text : `OpenAI: ${text}`,
					formatClaudeResponseUsage(claudeWindows),
				],
				{ placement: "belowEditor" },
			);
		} else {
			ctx.ui.setStatus("openai-usage", text);
		}
	}

	function clearQuotaWait(): void {
		if (lease) coordinator.release(lease);
		lease = undefined;
		generation++;
		if (resetTimer) clearTimeout(resetTimer);
		resetTimer = undefined;
		waitingForQuota = false;
		waitingResetAt = 0;
		waitingWindows = [];
		awaitingResetLookup = false;
	}

	async function refresh(ctx: UsageContext): Promise<OpenAIUsage | undefined> {
		if (refreshInFlight) return undefined;
		refreshInFlight = true;
		const session = currentContext;
		try {
			return await fetchOpenAIUsage(ctx)
				.then((result) => {
					if (session === currentContext)
						render(
							ctx,
							waitingForQuota
								? quotaStatus(waitingWindows, waitingResetAt)
								: formatOpenAIUsage(result),
						);
					return result;
				})
				.catch((error: unknown) => {
					if (session === currentContext) render(ctx, statusMessage(error));
					return undefined;
				});
		} finally {
			refreshInFlight = false;
		}
	}

	function scheduleResume(ctx: ExtensionContext, resetAt: number): void {
		const scheduledLease = lease;
		if (
			!waitingForQuota ||
			currentContext !== ctx ||
			!scheduledLease ||
			!coordinator.isCurrent(scheduledLease)
		)
			return;
		waitingResetAt = resetAt;
		render(ctx, quotaStatus(waitingWindows, resetAt));
		const scheduledGeneration = generation;
		resetTimer = setTimeout(
			async () => {
				resetTimer = undefined;
				if (
					!waitingForQuota ||
					currentContext !== ctx ||
					generation !== scheduledGeneration ||
					!coordinator.isCurrent(scheduledLease)
				)
					return;
				const usage = await fetchOpenAIUsage(ctx).catch(() => undefined);
				if (
					!waitingForQuota ||
					currentContext !== ctx ||
					generation !== scheduledGeneration ||
					!coordinator.isCurrent(scheduledLease)
				)
					return;
				if (!usage) {
					scheduleResume(ctx, Date.now() + REFRESH_INTERVAL_MS);
					return;
				}
				const exhausted = exhaustedWindows(usage);
				if (
					awaitingResetLookup &&
					!exhausted.length &&
					usage.fiveHour.resetAt > Date.now()
				) {
					awaitingResetLookup = false;
					waitingWindows = ["fiveHour"];
					scheduleResume(ctx, usage.fiveHour.resetAt);
					return;
				}
				awaitingResetLookup = false;
				if (exhausted.length) {
					waitingWindows = exhausted;
					scheduleResume(
						ctx,
						Math.max(
							Date.now() + REFRESH_INTERVAL_MS,
							...exhausted.map((window) => usage[window].resetAt),
						),
					);
					return;
				}
				clearQuotaWait();
				render(ctx, formatOpenAIUsage(usage));
				if (
					(typeof ctx.isIdle === "function" && !ctx.isIdle()) ||
					ctx.hasPendingMessages?.()
				)
					return;
				pi.sendMessage(
					{
						customType: "openai-quota-resume",
						content:
							"The OpenAI subscription quota has reset. Resume the interrupted task from the conversation above; do not restart or repeat completed work.",
						display: true,
					},
					{ triggerTurn: true, deliverAs: "followUp" },
				);
			},
			Math.min(RESET_TIMER_MAX_MS, Math.max(0, resetAt - Date.now())),
		);
	}

	pi.on("after_provider_response", async (event, ctx) => {
		if (ctx.model?.provider === "anthropic") {
			const session = currentContext;
			if (!session?.hasUI || event.status < 200 || event.status >= 300) return;
			const windows = parseClaudeResponseWindows(event.headers);
			if (
				!windows.length ||
				!(await hasSubscriptionAuth(ctx.modelRegistry, ctx.model).catch(
					() => false,
				))
			)
				return;
			if (currentContext !== session) return;
			claudeWindows = windows;
			render(session);
			return;
		}
		if (
			managedModelSession(pi)?.tier ||
			event.status !== 429 ||
			ctx.model?.provider !== OPENAI_CODEX_PROVIDER
		)
			return;
		const requestGeneration = generation;
		const session = currentContext;
		if (!session) return;
		const usage = await fetchOpenAIUsage(ctx).catch(() => undefined);
		if (
			!usage ||
			currentContext !== session ||
			generation !== requestGeneration
		)
			return;
		const exhausted = exhaustedWindows(usage);
		if (!exhausted.length) return;
		const resetAt = Math.max(
			...exhausted.map((window) => usage[window].resetAt),
		);
		clearQuotaWait();
		lease = coordinator.claim("openai-quota");
		if (!lease) return;
		waitingForQuota = true;
		waitingProvider = OPENAI_CODEX_PROVIDER;
		waitingWindows = exhausted;
		render(ctx, quotaStatus(exhausted, resetAt));
		scheduleResume(session, resetAt);
	});

	pi.on("agent_end", async (event, ctx) => {
		if (managedModelSession(pi)?.tier) return;
		const message = event.messages.at(-1);
		if (message?.role === "assistant" && message.stopReason !== "error") {
			if (waitingForQuota) clearQuotaWait();
			return;
		}
		if (
			message?.role !== "assistant" ||
			message.provider !== "openai" ||
			message.stopReason !== "error" ||
			!message.errorMessage?.includes(
				"ChatGPT user has reached their Subscription Sharing usage limit",
			) ||
			!currentContext
		)
			return;
		clearQuotaWait();
		const requestGeneration = generation;
		const session = currentContext;
		lease = coordinator.claim("openai-quota");
		if (!lease) return;
		waitingForQuota = true;
		waitingProvider = "openai";
		waitingWindows = ["fiveHour"];
		render(ctx, "OpenAI subscription quota reached — checking reset time");
		const usage = await fetchOpenAIUsage(ctx).catch(() => undefined);
		if (
			!waitingForQuota ||
			generation !== requestGeneration ||
			currentContext !== session
		)
			return;
		if (!usage) {
			awaitingResetLookup = true;
			scheduleResume(session, Date.now() + REFRESH_INTERVAL_MS);
			return;
		}
		const exhausted = exhaustedWindows(usage);
		waitingWindows = exhausted.length ? exhausted : ["fiveHour"];
		const resetAt = Math.max(
			...waitingWindows.map((window) => usage[window].resetAt),
		);
		scheduleResume(
			session,
			resetAt > Date.now() ? resetAt : Date.now() + REFRESH_INTERVAL_MS,
		);
	});

	pi.on("agent_start", () => {
		clearQuotaWait();
	});

	pi.on("input", (event) => {
		if (event.source !== "extension") clearQuotaWait();
	});
	pi.on("session_before_tree", clearQuotaWait);
	pi.on("session_before_switch", clearQuotaWait);
	pi.on("session_before_fork", clearQuotaWait);
	pi.on("model_select", (event, ctx) => {
		clearQuotaWait();
		// Applying the saved model can emit model_select before this extension's
		// session_start. Let startup own the first refresh in that case.
		if (event.model.provider !== waitingProvider && ctx.hasUI && currentContext)
			void refresh(currentContext);
	});

	pi.on("session_start", (_event, ctx) => {
		currentContext = ctx;
		claudeWindows = [];
		if (!ctx.hasUI) return;
		render(ctx);
		unsubscribeKeys?.();
		unsubscribeKeys = ctx.ui.onTerminalInput?.((data) => {
			if (matchesKey(data, "escape")) clearQuotaWait();
			return undefined;
		});
		void refresh(ctx);
		refreshTimer = setInterval(() => {
			if (currentContext) void refresh(currentContext);
		}, REFRESH_INTERVAL_MS);
	});

	pi.on("session_shutdown", () => {
		unsubscribeKeys?.();
		unsubscribeKeys = undefined;
		if (refreshTimer) clearInterval(refreshTimer);
		refreshTimer = undefined;
		clearQuotaWait();
		currentContext = undefined;
	});

	pi.registerCommand("update-usage", {
		description:
			"Refresh OpenAI usage, or send one Haiku ping with /update-usage claude",
		handler: async (args, ctx) => {
			const target = args.trim();
			if (!target) {
				await refresh(ctx);
				return;
			}
			if (target !== "claude") {
				ctx.ui.notify?.("Usage: /update-usage [claude]", "warning");
				return;
			}
			const session = currentContext;
			if (!session?.hasUI || typeof ctx.ui.confirm !== "function") return;
			if (claudePingInFlight || !ctx.isIdle()) {
				ctx.ui.notify(
					"Wait for Pi to finish before sending a Claude usage ping.",
					"warning",
				);
				return;
			}
			claudePingInFlight = true;
			try {
				if (
					!(await ctx.ui.confirm(
						"Send one Claude Haiku ping?",
						"Continue only if usage credits (extra usage) are off for Pi’s Claude subscription.",
					)) ||
					currentContext !== session ||
					!ctx.isIdle()
				)
					return;
				const result = await pingClaudeUsage(ctx.modelRegistry);
				if (currentContext !== session) return;
				if ("unavailable" in result)
					ctx.ui.notify(result.unavailable, "warning");
				else if (!result.windows.length)
					ctx.ui.notify(
						`Claude Haiku returned HTTP ${result.status} without usable quota headers.`,
						"warning",
					);
				else {
					claudeWindows = result.windows;
					render(session);
				}
			} finally {
				claudePingInFlight = false;
			}
		},
	});
}
