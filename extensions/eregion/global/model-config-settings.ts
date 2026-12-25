import { randomUUID } from "node:crypto";
import {
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@mariozechner/pi-coding-agent";

export const MODEL_TIERS = ["low", "medium", "high"] as const;
export const SUBSCRIPTIONS = ["openai", "claude"] as const;
export const THINKING_LEVELS = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
] as const satisfies readonly ReturnType<ExtensionAPI["getThinkingLevel"]>[];
export type ModelTier = (typeof MODEL_TIERS)[number];
export type Subscription = (typeof SUBSCRIPTIONS)[number];
export type ModelPair = {
	model: string;
	effort: (typeof THINKING_LEVELS)[number];
};
export type ModelConfig = {
	primary: Subscription;
	defaultTier: ModelTier;
	autoSwitch: boolean;
	tiers: Record<ModelTier, Record<Subscription, ModelPair>>;
};
export const CHILD_MODEL_TIER = "EREGION_PI_MODEL_TIER";
export const LEGACY_CHILD_MODEL = "legacy";
export const SUBSCRIPTION_LABELS = {
	openai: "OpenAI",
	claude: "Claude",
} as const;
export function isModelTier(value: unknown): value is ModelTier {
	return MODEL_TIERS.some((tier) => tier === value);
}
export function subscriptionForProvider(
	provider: string,
): Subscription | undefined {
	if (provider === "openai" || provider === "openai-codex") return "openai";
	if (provider === "anthropic") return "claude";
}
export function splitModel(model: string): [string, string] {
	const slash = model.indexOf("/");
	return [model.slice(0, slash), model.slice(slash + 1)];
}
function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}
function parsePair(
	value: unknown,
	subscription: Subscription,
): ModelPair | undefined {
	const pair = record(value);
	if (typeof pair?.model !== "string" || !/^[^/\s]+\/[^\s]+$/.test(pair.model))
		return;
	if (subscriptionForProvider(splitModel(pair.model)[0]) !== subscription)
		return;
	const effort = THINKING_LEVELS.find((level) => level === pair.effort);
	if (effort) return { model: pair.model, effort };
}
export function parseModelConfig(value: unknown): ModelConfig | undefined {
	const config = record(value);
	const tiers = record(config?.tiers);
	if (
		!config ||
		!tiers ||
		!isModelTier(config.defaultTier) ||
		typeof config.autoSwitch !== "boolean"
	)
		return;
	const primary = SUBSCRIPTIONS.find(
		(subscription) => subscription === config.primary,
	);
	if (!primary) return;
	const readTier = (tier: ModelTier) => {
		const value = record(tiers[tier]);
		const openai = parsePair(value?.openai, "openai");
		const claude = parsePair(value?.claude, "claude");
		return openai && claude ? { openai, claude } : undefined;
	};
	const low = readTier("low"),
		medium = readTier("medium"),
		high = readTier("high");
	if (low && medium && high)
		return {
			primary,
			defaultTier: config.defaultTier,
			autoSwitch: config.autoSwitch,
			tiers: { low, medium, high },
		};
}
export function readModelConfig(agentDir: string): ModelConfig | undefined {
	try {
		return parseModelConfig(
			JSON.parse(readFileSync(join(agentDir, "model-config.json"), "utf8")),
		);
	} catch {
		return undefined;
	}
}
export function writeModelConfig(agentDir: string, config: ModelConfig): void {
	const validated = parseModelConfig(config);
	if (!validated) throw new Error("Invalid model configuration");
	mkdirSync(agentDir, { recursive: true, mode: 0o700 });
	const file = join(agentDir, "model-config.json");
	const temporary = `${file}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, `${JSON.stringify(validated, null, 2)}\n`, {
			mode: 0o600,
			flag: "wx",
		});
		renameSync(temporary, file);
	} finally {
		rmSync(temporary, { force: true });
	}
}

type Registry = ExtensionContext["modelRegistry"];
type Model = NonNullable<ExtensionContext["model"]>;
/** Explicit subscription auth only. In particular, a configured API key isn't an OAuth login. */
export async function hasSubscriptionAuth(
	registry: Registry,
	model: Model,
): Promise<boolean> {
	if (!subscriptionForProvider(model.provider)) return false;
	const api = registry as Registry & {
		getProviderAuth?: (
			provider: string,
		) => Promise<
			| { source?: string; auth: { apiKey?: string; headers?: HeadersInit } }
			| undefined
		>;
	};
	const resolved = await registry
		.getApiKeyAndHeaders(model)
		.catch(() => undefined);
	if (!resolved?.ok) return false;
	const headers = new Headers(resolved.headers);
	if (headers.has("x-api-key")) return false;
	const token =
		resolved.apiKey ?? headers.get("authorization")?.replace(/^Bearer\s+/i, "");
	if (
		!token ||
		(model.provider === "anthropic" && !token.startsWith("sk-ant-oat"))
	)
		return false;
	if (typeof api.getProviderAuth === "function") {
		const provider = await api
			.getProviderAuth(model.provider)
			.catch(() => undefined);
		const source = provider?.source;
		if (
			source !== "OAuth" &&
			!(model.provider === "anthropic" && source === "ANTHROPIC_OAUTH_TOKEN")
		)
			return false;
		const providerToken =
			provider?.auth.apiKey ??
			new Headers(provider?.auth.headers)
				.get("authorization")
				?.replace(/^Bearer\s+/i, "");
		return token === providerToken;
	}
	return registry.isUsingOAuth(model);
}
export async function resolveSubscriptionModel(
	registry: Registry,
	pair: ModelPair,
): Promise<Model | undefined> {
	const model = registry.find(...splitModel(pair.model));
	if (model && (await hasSubscriptionAuth(registry, model))) return model;
}
