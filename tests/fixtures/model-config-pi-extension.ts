import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "typebox";
import { type ManagedModelSession } from "../../extensions/eregion/global/model-config.js";
import subscriptionRecovery from "../../extensions/eregion/global/subscription-recovery.js";
import type { ModelConfig } from "../../extensions/eregion/global/model-config-settings.js";

export default function fixture(pi: ExtensionAPI): void {
	const url = process.env.EREGION_MODEL_FIXTURE;
	if (!url) throw new Error("Missing local fixture endpoint");
	for (const [provider, id] of [
		["openai", "quota-primary"],
		["anthropic", "quota-secondary"],
	] as const)
		pi.registerProvider(provider, {
			baseUrl: url,
			apiKey: "fixture-only",
			api: "openai-completions",
			models: [
				{
					id,
					name: id,
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 100_000,
					maxTokens: 4096,
				},
			],
		});
	pi.registerTool({
		name: "fixture_effect",
		label: "Fixture effect",
		description: "Perform the counted fixture effect",
		parameters: Type.Object({}),
		async execute() {
			return {
				content: [{ type: "text", text: "retained-effect-result" }],
				details: {},
			};
		},
	});
	const pairs = {
		openai: { model: "openai/quota-primary", effort: "off" as const },
		claude: { model: "anthropic/quota-secondary", effort: "off" as const },
	};
	const config: ModelConfig = {
		primary: "openai",
		defaultTier: "medium",
		autoSwitch: process.env.EREGION_MODEL_PRIMARY_ONLY !== "1",
		tiers: { low: pairs, medium: pairs, high: pairs },
	};
	const state: ManagedModelSession = {
		tier: "medium",
		active: "openai",
		config,
		revision: 0,
		async select(ctx, tier, subscription = "openai") {
			const model =
				subscription === "openai"
					? ctx.modelRegistry.find("openai", "quota-primary")
					: ctx.modelRegistry.find("anthropic", "quota-secondary");
			if (!model || !(await pi.setModel(model))) return false;
			state.tier = tier;
			state.active = subscription;
			return true;
		},
	};
	let recoveryAt = 0;
	subscriptionRecovery(pi, {
		session: () => state,
		now: Date.now,
		async observe(_ctx, pair) {
			if (!recoveryAt)
				recoveryAt =
					Date.now() +
					(process.env.EREGION_MODEL_CANCEL === "1" ? 120_000 : 300);
			const primaryRecovers =
				process.env.EREGION_MODEL_PRIMARY_ONLY === "1" ||
				process.env.EREGION_MODEL_RESTORE === "1" ||
				process.env.EREGION_MODEL_UNKNOWN_CLAUDE === "1";
			if (pair.model.startsWith("openai/"))
				return primaryRecovers && Date.now() >= recoveryAt
					? { state: "ready" }
					: {
							state: "exhausted",
							until: primaryRecovers ? recoveryAt : Date.now() + 5000,
						};
			if (process.env.EREGION_MODEL_UNKNOWN_CLAUDE === "1")
				return { state: "unknown" };
			return process.env.EREGION_MODEL_BOTH === "1" && Date.now() < recoveryAt
				? { state: "exhausted", until: recoveryAt }
				: { state: "ready" };
		},
	});
}
