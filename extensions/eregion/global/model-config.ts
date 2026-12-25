import {
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
} from "@mariozechner/pi-coding-agent";
import {
	fuzzyFilter,
	Input,
	SelectList,
	truncateToWidth,
} from "@mariozechner/pi-tui";
import {
	CHILD_MODEL_TIER,
	isModelTier,
	LEGACY_CHILD_MODEL,
	MODEL_TIERS,
	parseModelConfig,
	readModelConfig,
	resolveSubscriptionModel,
	SUBSCRIPTIONS,
	SUBSCRIPTION_LABELS,
	subscriptionForProvider,
	THINKING_LEVELS,
	writeModelConfig,
	type ModelConfig,
	type ModelPair,
	type ModelTier,
	type Subscription,
} from "./model-config-settings.js";

export interface ManagedModelSession {
	tier?: ModelTier;
	config?: ModelConfig;
	active?: Subscription;
	revision: number;
	select(
		ctx: ExtensionContext,
		tier: ModelTier,
		subscription?: Subscription,
	): Promise<boolean>;
}
const TIER_ENTRY = "eregion-model-tier";
const sessions = new WeakMap<ExtensionAPI, ManagedModelSession>();
export function managedModelSession(
	pi: ExtensionAPI,
): ManagedModelSession | undefined {
	return sessions.get(pi);
}

type RegistrationOptions = {
	agentDir: string;
	argv: readonly string[];
	childTier?: string;
};
const tierLabel = (tier: ModelTier) => tier[0]?.toUpperCase() + tier.slice(1);
const bare = (model: NonNullable<ExtensionContext["model"]>) =>
	`${model.provider}/${model.id}`;
function effortOptions(
	model: NonNullable<ExtensionContext["model"]>,
): readonly ModelPair["effort"][] {
	const levels = (model as { thinkingLevels?: unknown }).thinkingLevels;
	if (Array.isArray(levels))
		return THINKING_LEVELS.filter(
			(level) => level === "off" || levels.includes(level),
		);
	return model.reasoning
		? THINKING_LEVELS.filter((level) => level !== "xhigh")
		: ["off"];
}

function pickModel(
	ctx: ExtensionContext,
	title: string,
	models: NonNullable<ExtensionContext["model"]>[],
): Promise<string | undefined> {
	const items = models.map((model) => ({
		value: bare(model),
		label: bare(model),
		description: model.name,
	}));
	return ctx.ui.custom<string | undefined>((tui, theme, keys, done) => {
		const input = new Input();
		const buildList = (query: string) =>
			new SelectList(
				query.trim()
					? fuzzyFilter(
							items,
							query.trim(),
							(item) => `${item.label} ${item.description}`,
						)
					: items,
				8,
				{
					selectedPrefix: (text) => theme.fg("accent", text),
					selectedText: (text) => theme.fg("accent", text),
					description: (text) => theme.fg("muted", text),
					scrollInfo: (text) => theme.fg("dim", text),
					noMatch: () => theme.fg("muted", "  No matching models"),
				},
				{ maxPrimaryColumnWidth: 64 },
			);
		let list = buildList("");
		return {
			get focused() {
				return input.focused;
			},
			set focused(value: boolean) {
				input.focused = value;
			},
			render(width) {
				return [
					truncateToWidth(theme.fg("accent", title), width),
					truncateToWidth(
						theme.fg(
							"dim",
							"Type to filter · ↑/↓ move · Enter selects · Esc goes back",
						),
						width,
					),
					...input.render(width),
					...list.render(width).map((line) => truncateToWidth(line, width)),
				];
			},
			handleInput(data) {
				if (keys.matches(data, "tui.select.cancel")) return done(undefined);
				if (keys.matches(data, "tui.select.confirm")) {
					const selected = list.getSelectedItem();
					if (selected) done(selected.value);
					return;
				}
				if (
					keys.matches(data, "tui.select.up") ||
					keys.matches(data, "tui.select.down")
				)
					list.handleInput(data);
				else {
					const previous = input.getValue();
					input.handleInput(data);
					if (input.getValue() !== previous) list = buildList(input.getValue());
				}
				tui.requestRender();
			},
			invalidate() {
				input.invalidate();
				list.invalidate();
			},
		};
	});
}

export default function modelConfigExtension(
	pi: ExtensionAPI,
	options: RegistrationOptions = {
		agentDir: getAgentDir(),
		argv: process.argv.slice(2),
		childTier: process.env[CHILD_MODEL_TIER],
	},
): void {
	let applying = false;
	let childRequired = false;
	const state: ManagedModelSession = {
		config: readModelConfig(options.agentDir),
		revision: 0,
		async select(ctx, tier, subscription = state.config?.primary) {
			const pair = subscription && state.config?.tiers[tier][subscription];
			if (!pair) return false;
			const revision = state.revision;
			const model = await resolveSubscriptionModel(ctx.modelRegistry, pair);
			if (!model || revision !== state.revision || applying) return false;
			applying = true;
			try {
				if (!(await pi.setModel(model))) return false;
				pi.setThinkingLevel(pair.effort);
				state.tier = tier;
				state.active = subscription;
				pi.appendEntry?.(TIER_ENTRY, { tier, subscription, model: pair.model });
				if (pi.getThinkingLevel() !== pair.effort)
					ctx.ui.notify(
						`Pi limited ${pair.model} to ${pi.getThinkingLevel()} reasoning.`,
						"warning",
					);
				return true;
			} finally {
				applying = false;
			}
		},
	};
	sessions.set(pi, state);
	pi.registerFlag?.("model-tier", {
		type: "string",
		description: "Model tier assigned to an Eregion Pi workflow child",
	});
	const invalidate = () => {
		state.revision++;
		state.tier = undefined;
		state.active = undefined;
	};
	pi.on("model_select", () => {
		if (applying) return;
		if (state.tier) pi.appendEntry?.(TIER_ENTRY, {});
		invalidate();
	});
	pi.on("session_shutdown", invalidate);
	pi.on("session_start", async (event, ctx) => {
		invalidate();
		state.config = readModelConfig(options.agentDir);
		const requested = options.childTier ?? pi.getFlag?.("model-tier");
		const child = isModelTier(requested) ? requested : undefined;
		childRequired = !!child;
		if (!state.config || requested === LEGACY_CHILD_MODEL) return;
		const pinned = options.argv.some(
			(arg) =>
				arg === "--model" ||
				arg.startsWith("--model=") ||
				arg === "--provider" ||
				arg.startsWith("--provider="),
		);
		if (!child && pinned) return;
		if (
			event.reason === "resume" ||
			(event.reason === "startup" &&
				ctx.sessionManager
					?.getBranch()
					.some((entry) => entry.type === "message"))
		) {
			const last = [...(ctx.sessionManager?.getBranch() ?? [])]
				.reverse()
				.find(
					(entry) => entry.type === "custom" && entry.customType === TIER_ENTRY,
				);
			if (last?.type === "custom" && last.data && ctx.model) {
				const { tier, subscription, model } = last.data as {
					tier?: unknown;
					subscription?: unknown;
					model?: unknown;
				};
				const provider = SUBSCRIPTIONS.find((item) => item === subscription);
				if (
					isModelTier(tier) &&
					provider &&
					(!child || child === tier) &&
					state.config.tiers[tier][provider].model === model &&
					bare(ctx.model) === model
				) {
					state.tier = tier;
					state.active = provider;
					return;
				}
			}
			if (!child) return;
		}
		if (!child && !["new", "fork", "startup"].includes(event.reason)) return;
		const tier = child ?? state.config.defaultTier;
		if (!(await state.select(ctx, tier)))
			ctx.ui.notify(
				`Cannot select ${tierLabel(tier)}: its primary model or subscription login is unavailable.`,
				"warning",
			);
	});
	pi.on("before_agent_start", async (_event, ctx) => {
		if (!childRequired && !state.tier) return;
		const pair =
			state.tier &&
			state.active &&
			state.config?.tiers[state.tier][state.active];
		if (
			pair &&
			ctx.model &&
			bare(ctx.model) === pair.model &&
			(await resolveSubscriptionModel(ctx.modelRegistry, pair))
		)
			return;
		ctx.ui.notify(
			"The selected model tier has no effective subscription login. Refusing to start a billed or unconfigured model.",
			"error",
		);
		ctx.abort();
	});
	for (const tier of MODEL_TIERS)
		pi.registerCommand(tier, {
			description: `Use the ${tierLabel(tier)} model tier for this session`,
			async handler(_args, ctx) {
				if (!ctx.isIdle()) {
					ctx.ui.notify(
						"Wait for the current response before changing tiers.",
						"warning",
					);
					return;
				}
				state.config = readModelConfig(options.agentDir);
				state.revision++;
				if (!state.config) {
					ctx.ui.notify(
						"Set up your model tiers with /model-config first.",
						"warning",
					);
					return;
				}
				if (!(await state.select(ctx, tier))) {
					ctx.ui.notify(
						`Cannot select ${tierLabel(tier)}: its primary model or subscription login is unavailable.`,
						"warning",
					);
					return;
				}
				const primary = state.config.primary;
				const pair = state.config.tiers[tier][primary];
				ctx.ui.notify(
					`${tierLabel(tier)} · ${SUBSCRIPTION_LABELS[primary]} · ${pair.model} / ${pair.effort}`,
					"info",
				);
			},
		});
	pi.registerCommand("model-config", {
		description:
			"Set model tiers, primary subscription and automatic switching",
		async handler(_args, ctx) {
			if (!ctx.hasUI || !ctx.isIdle()) {
				ctx.ui.notify(
					"Open /model-config in an idle interactive session.",
					"warning",
				);
				return;
			}
			const saved = readModelConfig(options.agentDir);
			let primary: Subscription = saved?.primary ?? "openai";
			let defaultTier: ModelTier = saved?.defaultTier ?? "medium";
			let autoSwitch = saved?.autoSwitch ?? false;
			const tiers = structuredClone(
				saved?.tiers ?? { low: {}, medium: {}, high: {} },
			) as Record<ModelTier, Partial<Record<Subscription, ModelPair>>>;
			for (;;) {
				const primaryRow = `Primary: ${SUBSCRIPTION_LABELS[primary]}`;
				const defaultRow = `Default: ${tierLabel(defaultTier)}`;
				const autoRow = `Auto-switch: ${autoSwitch ? "On" : "Off"}`;
				const mappings = MODEL_TIERS.flatMap((tier) =>
					SUBSCRIPTIONS.map((subscription) => {
						const pair = tiers[tier][subscription];
						return {
							tier,
							subscription,
							label: `${tierLabel(tier)} · ${SUBSCRIPTION_LABELS[subscription]}: ${pair ? `${pair.model} / ${pair.effort}` : "Not set"}`,
						};
					}),
				);
				const selected = await ctx.ui.select("Model Config", [
					primaryRow,
					defaultRow,
					autoRow,
					...mappings.map(({ label }) => label),
					"Save",
					"Cancel",
				]);
				if (!selected || selected === "Cancel") return;
				if (selected === primaryRow) {
					const value = await ctx.ui.select(
						"Primary subscription",
						SUBSCRIPTIONS.map(
							(subscription) => SUBSCRIPTION_LABELS[subscription],
						),
					);
					primary =
						SUBSCRIPTIONS.find(
							(subscription) => SUBSCRIPTION_LABELS[subscription] === value,
						) ?? primary;
				} else if (selected === defaultRow) {
					const value = await ctx.ui.select(
						"Default tier for new Pi sessions",
						MODEL_TIERS.map(tierLabel),
					);
					defaultTier =
						MODEL_TIERS.find((tier) => tierLabel(tier) === value) ??
						defaultTier;
				} else if (selected === autoRow) autoSwitch = !autoSwitch;
				else if (selected === "Save") {
					const config = parseModelConfig({
						primary,
						defaultTier,
						autoSwitch,
						tiers,
					});
					if (!config) {
						ctx.ui.notify(
							"Set a model and effort for all six tier pairings before saving.",
							"warning",
						);
						continue;
					}
					try {
						writeModelConfig(options.agentDir, config);
					} catch {
						ctx.ui.notify(
							"Could not save model-config.json in the Pi agent directory.",
							"error",
						);
						return;
					}
					state.config = config;
					state.revision++;
					if (state.tier && !(await state.select(ctx, state.tier)))
						invalidate();
					ctx.ui.notify("Model configuration saved.", "info");
					return;
				} else {
					const row = mappings.find(({ label }) => label === selected);
					if (!row) continue;
					const models = ctx.modelRegistry
						.getAll()
						.filter(
							(model) =>
								subscriptionForProvider(model.provider) === row.subscription,
						);
					if (!models.length) {
						ctx.ui.notify(
							`No ${SUBSCRIPTION_LABELS[row.subscription]} models in the Pi registry.`,
							"warning",
						);
						continue;
					}
					const value = await pickModel(
						ctx,
						`${tierLabel(row.tier)} · ${SUBSCRIPTION_LABELS[row.subscription]}`,
						models,
					);
					const model = models.find((model) => bare(model) === value);
					if (!model) continue;
					const effort = await ctx.ui.select("Reasoning effort", [
						...effortOptions(model),
					]);
					const level = THINKING_LEVELS.find((level) => level === effort);
					if (level)
						tiers[row.tier][row.subscription] = {
							model: bare(model),
							effort: level,
						};
				}
			}
		},
	});
}
