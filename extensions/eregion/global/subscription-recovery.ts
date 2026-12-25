import { setTimeout as delay } from "node:timers/promises";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@mariozechner/pi-coding-agent";
import { matchesKey } from "@mariozechner/pi-tui";
import { getContinuationCoordinator } from "./continuation-coordinator.js";
import {
	managedModelSession,
	type ManagedModelSession,
} from "./model-config.js";
import {
	isModelTier,
	resolveSubscriptionModel,
	splitModel,
	subscriptionForProvider,
	SUBSCRIPTION_LABELS,
	type ModelPair,
	type Subscription,
} from "./model-config-settings.js";
import { fetchOpenAIUsage } from "./openai-usage.js";
import {
	readClaudeUsage,
	relevantWindows,
	USAGE_REFRESH_MS,
	type UsageWindow,
} from "./subscription-usage.js";

export const QUOTA_WAIT_ENTRY = "eregion-subscription-wait";
export const SETTLEMENT_ENTRY = "eregion-subscription-settled";
export type Capacity =
	| { state: "ready" | "unknown" | "unavailable" }
	| { state: "exhausted"; until: number };
type RoutingInput = { primary: Subscription; autoSwitch: boolean } & Record<
	Subscription,
	Capacity
>;
type Decision =
	| { kind: "select"; subscription: Subscription }
	| { kind: "wait"; until: number }
	| { kind: "unavailable" };
export function decideRecovery(input: RoutingInput): Decision {
	const choices: Subscription[] = [input.primary];
	if (input.autoSwitch)
		choices.push(input.primary === "openai" ? "claude" : "openai");
	const ready = choices.find(
		(subscription) => input[subscription].state === "ready",
	);
	if (ready) return { kind: "select", subscription: ready };
	const waits = choices.flatMap((subscription) => {
		const capacity = input[subscription];
		return capacity.state === "exhausted" ? [capacity.until] : [];
	});
	return waits.length
		? { kind: "wait", until: Math.min(...waits) }
		: { kind: "unavailable" };
}
export function quotaError(provider: string, message: string): boolean {
	if (provider === "openai")
		return /ChatGPT user has reached their Subscription Sharing usage limit/i.test(
			message,
		);
	if (provider === "openai-codex")
		return /\busage_limit_reached\b|\bChatGPT usage limit\b/i.test(message);
	if (provider === "anthropic")
		return /\b(?:subscription|session|weekly) (?:usage )?limit (?:reached|exceeded)\b|\bhit your (?:session|weekly|usage) limit\b/i.test(
			message,
		);
	return false;
}
export function quotaCapacity(
	windows: readonly UsageWindow[],
	now: number,
): Capacity {
	const exhausted = windows.filter(
		(window) => window.remainingPercent <= 0 && window.resetAt > now,
	);
	if (exhausted.length)
		return {
			state: "exhausted",
			until: Math.max(...exhausted.map((window) => window.resetAt)),
		};
	if (
		windows.some((window) => window.id === "five_hour") &&
		windows.some((window) => window.id === "seven_day") &&
		windows.every(
			(window) =>
				window.remainingPercent > 0 &&
				(window.resetAt > now ||
					(window.resetAt === 0 && window.remainingPercent === 100)),
		)
	)
		return { state: "ready" };
	return { state: "unknown" };
}

async function observe(
	ctx: ExtensionContext,
	pair: ModelPair,
): Promise<Capacity> {
	const [provider, id] = splitModel(pair.model);
	const model = await resolveSubscriptionModel(ctx.modelRegistry, pair);
	if (!model) return { state: "unavailable" };
	if (provider === "anthropic") {
		const usage = await readClaudeUsage(ctx.modelRegistry, fetch, model);
		return quotaCapacity(relevantWindows(usage, id), Date.now());
	}
	if (provider === "openai-codex") {
		const usage = await fetchOpenAIUsage(ctx).catch(() => undefined);
		if (usage)
			return quotaCapacity(
				[
					{ id: "five_hour", label: "5h", ...usage.fiveHour },
					{ id: "seven_day", label: "Weekly", ...usage.weekly },
				],
				Date.now(),
			);
	}
	// Codex and Subscription Sharing report different allowances. A Codex
	// snapshot cannot prove a regular openai model's subscription has reset.
	return { state: "unknown" };
}

type FailedMessage = {
	role: "assistant";
	provider: string;
	model: string;
	stopReason: "error";
	errorMessage?: string;
	content?: { type: string }[];
};
function failedMessage(value: unknown): FailedMessage | undefined {
	const candidate = value as Partial<FailedMessage> | undefined;
	return candidate?.role === "assistant" &&
		candidate.stopReason === "error" &&
		typeof candidate.provider === "string" &&
		typeof candidate.model === "string" &&
		!candidate.content?.some(({ type }) => type === "toolCall")
		? (candidate as FailedMessage)
		: undefined;
}
type BoundaryDraft = {
	type: "context_edit";
	targetId: string;
	replacement: null;
};
type Boundary = {
	outcome: string;
	entries: unknown[];
	continue: boolean;
	context: {
		llmMessages: Array<{ role: string }>;
		pendingMessages: unknown[];
		contextEntries: Array<{
			sourceEntry: { id: string; type: string };
			messages: unknown[];
		}>;
	};
};
type BoundaryResult = { entries: unknown[]; continue: true };
type SettlementAPI = {
	on(
		name: "agent_before_settle",
		handler: (
			event: Boundary,
			ctx: ExtensionContext,
		) => Promise<BoundaryResult | undefined>,
	): void;
	on(
		name: "agent_settled",
		handler: (event: { aborted: boolean }) => void,
	): void;
};
type Dependencies = {
	session: () => ManagedModelSession | undefined;
	observe: typeof observe;
	now: () => number;
};

export default function subscriptionRecovery(
	pi: ExtensionAPI,
	deps: Dependencies = {
		session: () => managedModelSession(pi),
		observe,
		now: Date.now,
	},
): void {
	const coordinator = getContinuationCoordinator(pi);
	const blocked = new Map<string, { until: number; observed: boolean }>();
	let saw429 = false;
	let waiting: AbortController | undefined;
	let disposeKeys: (() => void) | undefined;
	let lastFailed: FailedMessage | undefined;
	let submitted = false;
	let mayRestoreAt = 0;
	const cancel = () => waiting?.abort();
	pi.on("session_start", (_event, ctx) => {
		cancel();
		blocked.clear();
		mayRestoreAt = 0;
		disposeKeys?.();
		disposeKeys = ctx.hasUI
			? ctx.ui.onTerminalInput((input) => {
					if (matchesKey(input, "escape")) cancel();
					return undefined;
				})
			: undefined;
	});
	pi.on("session_shutdown", () => {
		cancel();
		disposeKeys?.();
	});
	pi.on("session_before_tree", cancel);
	pi.on("session_before_switch", cancel);
	pi.on("session_before_fork", cancel);
	pi.on("input", (event) => {
		if (event.source !== "extension") cancel();
	});
	pi.on("before_agent_start", async (_event, ctx) => {
		const session = deps.session();
		const { tier, config, active } = session ?? {};
		submitted = !!tier || isModelTier(pi.getFlag?.("model-tier"));
		if (
			!session ||
			!tier ||
			!config ||
			!active ||
			active === config.primary ||
			deps.now() < mayRestoreAt
		)
			return;
		const primary = config.tiers[tier][config.primary];
		const known = blocked.get(primary.model);
		if (known?.until && known.until > deps.now()) return;
		mayRestoreAt = deps.now() + USAGE_REFRESH_MS;
		if (
			(await deps.observe(ctx, primary)).state === "ready" &&
			(await session.select(ctx, tier, config.primary))
		) {
			blocked.delete(primary.model);
			ctx.ui.setStatus(
				"subscription-route",
				`Using ${SUBSCRIPTION_LABELS[config.primary]} · ${tier}`,
			);
		}
	});
	pi.on("turn_start", () => {
		saw429 = false;
		lastFailed = undefined;
	});
	pi.on("after_provider_response", (event) => {
		saw429 = event.status === 429;
	});
	pi.on("agent_end", (event) => {
		lastFailed = failedMessage(event.messages.at(-1));
	});

	const api = pi as unknown as SettlementAPI;
	api.on("agent_before_settle", async (event, ctx) => {
		const session = deps.session();
		const { tier, config, revision, active } = session ?? {};
		const failed = lastFailed;
		if (
			!session ||
			!tier ||
			!config ||
			!active ||
			!failed ||
			event.outcome !== "error" ||
			event.context.pendingMessages.length ||
			event.continue
		)
			return;
		const pairs = config.tiers[tier];
		const current = pairs[active];
		if (
			subscriptionForProvider(failed.provider) !== active ||
			current.model !== `${failed.provider}/${failed.model}`
		)
			return;
		const target = [...event.context.contextEntries]
			.reverse()
			.find(({ messages }) =>
				messages.some((message) => {
					const error = failedMessage(message);
					return (
						error?.provider === failed.provider &&
						error.model === failed.model &&
						error.errorMessage === failed.errorMessage
					);
				}),
			);
		// Removing only the failed assistant must leave either the user's prompt
		// or a tool result as the final model message. Never redo a tool turn.
		const messages = event.context.llmMessages;
		const last = messages.at(-1);
		const predecessor = failedMessage(last) ? messages.at(-2) : last;
		if (
			!target ||
			target.sourceEntry.type !== "message" ||
			(predecessor?.role !== "user" && predecessor?.role !== "toolResult")
		)
			return;
		const lease = coordinator.claim("subscription-quota");
		if (!lease) return;
		const controller = new AbortController();
		waiting = controller;
		const stillCurrent = () =>
			!controller.signal.aborted &&
			revision === session.revision &&
			coordinator.isCurrent(lease) &&
			!ctx.hasPendingMessages();
		let announced = false;
		try {
			const explicit = quotaError(failed.provider, failed.errorMessage ?? "");
			if (!explicit && !saw429) return;
			const capacity = await deps.observe(ctx, current);
			if (
				!stillCurrent() ||
				capacity.state === "unavailable" ||
				(!explicit && capacity.state !== "exhausted")
			)
				return;
			// Only a provider-specific positive observation can clear a failed pair.
			blocked.set(current.model, {
				until:
					capacity.state === "exhausted"
						? capacity.until
						: deps.now() + USAGE_REFRESH_MS,
				observed: capacity.state === "exhausted",
			});
			const assess = async (subscription: Subscription): Promise<Capacity> => {
				const pair = pairs[subscription];
				const block = blocked.get(pair.model);
				if (block && block.until > deps.now())
					return { state: "exhausted", until: block.until };
				if (!block && subscription === active) return { state: "unknown" };
				const usage = await deps.observe(ctx, pair);
				if (usage.state === "ready") {
					blocked.delete(pair.model);
					return usage;
				}
				if (usage.state === "exhausted") {
					blocked.set(pair.model, { until: usage.until, observed: true });
					return usage;
				}
				if (usage.state === "unavailable") return usage;
				// Never use a model request to discover whether subscription capacity
				// is available: the provider can spill the request into paid usage.
				if (!block) return usage;
				return block.observed || splitModel(pair.model)[0] !== "openai"
					? { state: "exhausted", until: deps.now() + USAGE_REFRESH_MS }
					: { state: "unknown" };
			};
			while (stillCurrent()) {
				const [openai, claude] = await Promise.all([
					config.autoSwitch || config.primary === "openai"
						? assess("openai")
						: ({ state: "unavailable" } as const),
					config.autoSwitch || config.primary === "claude"
						? assess("claude")
						: ({ state: "unavailable" } as const),
				]);
				if (!stillCurrent()) return;
				const decision = decideRecovery({
					primary: config.primary,
					autoSwitch: config.autoSwitch,
					openai,
					claude,
				});
				if (decision.kind === "unavailable") {
					ctx.ui.notify(
						"Subscription quota reached; Pi cannot confirm a reset for the configured model.",
						"warning",
					);
					return;
				}
				if (decision.kind === "select") {
					if (
						!(await session.select(ctx, tier, decision.subscription)) ||
						!stillCurrent()
					)
						return;
					ctx.ui.setStatus(
						"subscription-route",
						`Continuing on ${SUBSCRIPTION_LABELS[decision.subscription]} · ${tier}`,
					);
					const draft: BoundaryDraft = {
						type: "context_edit",
						targetId: target.sourceEntry.id,
						replacement: null,
					};
					return { entries: [...event.entries, draft], continue: true };
				}
				if (!announced) {
					announced = true;
					pi.appendEntry(QUOTA_WAIT_ENTRY, { waiting: true });
					ctx.ui.setStatus(
						"subscription-route",
						`Waiting for ${tier} subscription quota · Esc to stop`,
					);
				}
				await delay(
					Math.min(
						USAGE_REFRESH_MS,
						Math.max(100, decision.until - deps.now()),
					),
					undefined,
					{ signal: controller.signal },
				).catch(() => undefined);
			}
		} finally {
			if (announced) {
				pi.appendEntry(QUOTA_WAIT_ENTRY, { waiting: false });
				ctx.ui.setStatus("subscription-route", undefined);
			}
			coordinator.release(lease);
			if (waiting === controller) waiting = undefined;
		}
		return undefined;
	});
	api.on("agent_settled", ({ aborted }) => {
		if (submitted) pi.appendEntry(SETTLEMENT_ENTRY, { aborted });
		submitted = false;
	});
}
