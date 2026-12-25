import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	parseModelConfig,
	readModelConfig,
	writeModelConfig,
} from "../extensions/eregion/global/model-config-settings.js";

const config = {
	primary: "openai",
	defaultTier: "medium",
	autoSwitch: true,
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
			openai: { model: "openai-codex/sol", effort: "medium" },
			claude: { model: "anthropic/opus", effort: "low" },
		},
	},
} as const;

test("only complete, provider-qualified subscription tier mappings are accepted", () => {
	expect(parseModelConfig(config)).toEqual(config);
	expect(parseModelConfig({ ...config, autoSwitch: "true" })).toBeUndefined();
	expect(
		parseModelConfig({
			...config,
			tiers: { ...config.tiers, medium: config.tiers.medium.claude },
		}),
	).toBeUndefined();
	expect(
		parseModelConfig({
			...config,
			tiers: {
				...config.tiers,
				high: {
					...config.tiers.high,
					claude: { model: "openrouter/anthropic/opus", effort: "low" },
				},
			},
		}),
	).toBeUndefined();
});

test("saved config survives restart; absent and corrupt files retain legacy defaults", () => {
	const dir = mkdtempSync(join(tmpdir(), "eregion-model-config-"));
	try {
		expect(readModelConfig(dir)).toBeUndefined();
		writeModelConfig(dir, config);
		expect(readModelConfig(dir)).toEqual(config);
		expect(statSync(join(dir, "model-config.json")).mode & 0o777).toBe(0o600);
		writeFileSync(join(dir, "model-config.json"), "{");
		expect(readModelConfig(dir)).toBeUndefined();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
