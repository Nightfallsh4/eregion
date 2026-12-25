import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@mariozechner/pi-coding-agent";
import { getKeybindings } from "@mariozechner/pi-tui";
import register, {
	managedModelSession,
} from "../extensions/eregion/global/model-config.js";
import {
	readModelConfig,
	writeModelConfig,
	type ModelConfig,
} from "../extensions/eregion/global/model-config-settings.js";

const config: ModelConfig = {
	primary: "openai",
	defaultTier: "medium",
	autoSwitch: false,
	tiers: {
		low: {
			openai: { model: "openai/luna", effort: "high" },
			claude: { model: "anthropic/haiku", effort: "high" },
		},
		medium: {
			openai: { model: "openai/terra", effort: "high" },
			claude: { model: "anthropic/sonnet", effort: "medium" },
		},
		high: {
			openai: { model: "openai/sol", effort: "medium" },
			claude: { model: "anthropic/opus", effort: "low" },
		},
	},
};
function fixture(
	agentDir: string,
	options: {
		argv?: string[];
		auth?: boolean;
		ui?: string[];
		providerOAuthToken?: string;
		pickerKeys?: string[];
	} = {},
) {
	const handlers = new Map<
		string,
		(event: Record<string, unknown>, ctx: ExtensionContext) => unknown
	>();
	const commands = new Map<
		string,
		{ handler: (args: string, ctx: ExtensionContext) => Promise<void> }
	>();
	const changes: string[] = [];
	const notices: string[] = [];
	const pickerFrames: string[][] = [];
	let aborted = false;
	const ctx = {
		model: undefined as { provider: string; id: string } | undefined,
		abort: () => {
			aborted = true;
		},
		hasUI: true,
		isIdle: () => true,
		ui: {
			select: async () => options.ui?.shift(),
			custom: async (
				factory: Parameters<ExtensionContext["ui"]["custom"]>[0],
			) => {
				let result: unknown;
				let finished = false;
				const component = await factory(
					{ requestRender() {} } as Parameters<typeof factory>[0],
					{ fg: (_color: string, text: string) => text } as Parameters<
						typeof factory
					>[1],
					getKeybindings() as Parameters<typeof factory>[2],
					(value) => {
						result = value;
						finished = true;
					},
				);
				for (const key of options.pickerKeys ?? []) {
					pickerFrames.push(component.render(72));
					component.handleInput?.(key);
					if (finished) break;
				}
				return result;
			},
			notify: (text: string) => notices.push(text),
		},
		modelRegistry: {
			getAll: () => [
				{
					provider: "openai",
					id: "opus-wrong-provider",
					name: "Opus other",
					reasoning: true,
				},
				{
					provider: "anthropic",
					id: "sonnet-current",
					name: "Sonnet",
					reasoning: true,
				},
				{
					provider: "anthropic",
					id: "opus-next",
					name: "Claude Flagship",
					reasoning: true,
				},
			],
			find: (provider: string, id: string) => ({
				provider,
				id,
				reasoning: true,
			}),
			isUsingOAuth: () => options.auth ?? true,
			...(options.providerOAuthToken
				? {
						getProviderAuth: async () => ({
							source: "OAuth",
							auth: { apiKey: options.providerOAuthToken },
						}),
					}
				: {}),
			getApiKeyAndHeaders: async ({ provider }: { provider: string }) => ({
				ok: true,
				apiKey:
					provider === "anthropic" ? "sk-ant-oat01-fixture" : "fixture-secret",
			}),
		},
	} as unknown as ExtensionContext;
	const pi = {
		on: (name: string, callback: never) => handlers.set(name, callback),
		registerCommand: (name: string, command: never) =>
			commands.set(name, command),
		setModel: async (model: { provider: string; id: string }) => {
			changes.push(model.id);
			ctx.model = { ...ctx.model, ...model } as NonNullable<
				ExtensionContext["model"]
			>;
			await handlers.get("model_select")?.({ model }, ctx);
			return true;
		},
		getThinkingLevel: () => changes.at(-1),
		setThinkingLevel: (level: string) => changes.push(level),
	} as unknown as ExtensionAPI;
	register(pi, { agentDir, argv: options.argv ?? [], childTier: undefined });
	return {
		pi,
		ctx,
		wasAborted: () => aborted,
		pickerFrames,
		changes,
		notices,
		emit: (name: string, event: Record<string, unknown>) =>
			handlers.get(name)?.(event, ctx),
		run: (name: string) => commands.get(name)?.handler("", ctx),
	};
}
async function withConfig(run: (dir: string) => Promise<void>) {
	const dir = mkdtempSync(join(tmpdir(), "eregion-model-session-"));
	try {
		writeModelConfig(dir, config);
		await run(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("a new session selects its default tier; tier shortcuts do not change the saved default", () =>
	withConfig(async (dir) => {
		const f = fixture(dir);
		await f.emit("session_start", { reason: "new" });
		await f.run("low");
		expect(f.changes).toEqual(["terra", "high", "luna", "high"]);
		expect(readModelConfig(dir)?.defaultTier).toBe("medium");
		await f.emit("model_select", { model: { id: "manual" } });
		expect(managedModelSession(f.pi)?.tier).toBeUndefined();
		await f.run("high");
		expect(managedModelSession(f.pi)?.tier).toBe("high");
	}));

test("CLI pins and resumed sessions are not overwritten, and a billed API key is refused", () =>
	withConfig(async (dir) => {
		const pinned = fixture(dir, { argv: ["--model=openai/explicit"] });
		await pinned.emit("session_start", { reason: "new" });
		const resumed = fixture(dir);
		await resumed.emit("session_start", { reason: "resume" });
		const apiKey = fixture(dir, { auth: false });
		await apiKey.run("medium");
		expect([...pinned.changes, ...resumed.changes, ...apiKey.changes]).toEqual(
			[],
		);
		expect(apiKey.notices.at(-1)).toContain("subscription login");
	}));

test("provider OAuth does not authorise a different effective model credential", () =>
	withConfig(async (dir) => {
		const f = fixture(dir, { providerOAuthToken: "fixture-subscription" });
		await f.run("medium");
		expect(f.changes).toEqual([]);
		expect(f.notices.at(-1)).toContain("subscription login");
	}));

test("an ordinary managed session stops if auth changes to an API key before the next prompt", () =>
	withConfig(async (dir) => {
		const auth = { auth: true };
		const f = fixture(dir, auth);
		await f.emit("session_start", { reason: "new" });
		await f.emit("before_agent_start", {});
		expect(f.wasAborted()).toBe(false);
		auth.auth = false;
		await f.emit("before_agent_start", {});
		expect(f.wasAborted()).toBe(true);
	}));

test("routing the same tier through Claude applies Claude's configured effort", () =>
	withConfig(async (dir) => {
		const f = fixture(dir);
		await f.run("medium");
		const managed = managedModelSession(f.pi);
		await managed?.select(f.ctx, "medium", "claude");
		expect(f.changes).toEqual(["terra", "high", "sonnet", "medium"]);
	}));

test("saving the toggle persists it for the next session", () =>
	withConfig(async (dir) => {
		const f = fixture(dir, { ui: ["Auto-switch: Off", "Save"] });
		await f.run("model-config");
		expect(readModelConfig(dir)?.autoSwitch).toBe(true);
	}));

test("typing in a tier picker filters by display name without offering models from the other subscription", () =>
	withConfig(async (dir) => {
		const f = fixture(dir, {
			ui: ["High · Claude: anthropic/opus / low", "medium", "Save"],
			pickerKeys: [..."FLAGSHIP", "\r"],
		});
		await f.run("model-config");
		expect(f.pickerFrames.length).toBeGreaterThan(0);
		expect(f.pickerFrames[0]?.join(" ")).not.toContain("opus-wrong-provider");
		expect(f.pickerFrames.at(-1)?.join(" ")).toContain("anthropic/opus-next");
		expect(f.pickerFrames.at(-1)?.join(" ")).not.toContain("sonnet-current");
		expect(readModelConfig(dir)?.tiers.high.claude).toEqual({
			model: "anthropic/opus-next",
			effort: "medium",
		});
	}));

test("a no-match search cannot select a model, and Escape leaves the mapping unchanged", () =>
	withConfig(async (dir) => {
		const f = fixture(dir, {
			ui: ["High · Claude: anthropic/opus / low", "Save"],
			pickerKeys: [..."zzz", "\r", "\x1b"],
		});
		await f.run("model-config");
		expect(f.pickerFrames.length).toBeGreaterThan(0);
		expect(f.pickerFrames.at(-1)?.join(" ")).toContain("No matching models");
		expect(f.pickerFrames).toHaveLength(5);
		expect(readModelConfig(dir)?.tiers.high.claude).toEqual({
			model: "anthropic/opus",
			effort: "low",
		});
	}));

test("cancelling the editor does not write its draft", () =>
	withConfig(async (dir) => {
		const f = fixture(dir, { ui: ["Primary: OpenAI", "Claude"] });
		await f.run("model-config");
		expect(readModelConfig(dir)?.primary).toBe("openai");
	}));
