import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadWorkflowDefinitions } from "../extensions/eregion/one-for-all/workflows.js";
import {
	buildPiSubagentArgs,
	PhaseBudget,
	selectWorkflowModelTier,
} from "../extensions/eregion/one-for-all/subagent.js";

test("workflow JSON phase tiers override agent tiers and leave legacy policies distinct", () => {
	const cwd = mkdtempSync(join(tmpdir(), "eregion-workflow-model-tier-"));
	try {
		const dir = join(cwd, ".pi/workflows");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "local.json"),
			JSON.stringify({
				name: "local",
				runner: "pbt",
				tier: "standard",
				build: { modelTier: "high" },
				plan: { modelTier: "invalid" },
			}),
		);
		const workflow = loadWorkflowDefinitions(cwd).find(
			({ id }) => id === "local",
		);
		expect(workflow?.tier).toBe("standard");
		expect(workflow?.modelTiers).toEqual({ builder: "high" });
		expect(
			selectWorkflowModelTier({
				defaultTier: "medium",
				phaseTier: workflow?.modelTiers?.builder,
				agentTier: "low",
				pinned: false,
			}),
		).toBe("high");
		expect(
			selectWorkflowModelTier({
				defaultTier: "medium",
				agentTier: "low",
				pinned: false,
			}),
		).toBe("low");
		expect(
			selectWorkflowModelTier({ defaultTier: "medium", pinned: false }),
		).toBe("medium");
		expect(
			selectWorkflowModelTier({ defaultTier: "medium", pinned: true }),
		).toBeUndefined();
		expect(
			selectWorkflowModelTier({
				defaultTier: "medium",
				phaseTier: "high",
				pinned: false,
				environmentOverride: true,
			}),
		).toBeUndefined();
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("workflow timeouts count active Pi work but not a confirmed quota wait", () => {
	const budget = new PhaseBudget(250, 0);
	budget.markQuotaWait(true, 100);
	expect(budget.expired(5000)).toBe(false);
	budget.markQuotaWait(false, 5000);
	expect(budget.expired(5149)).toBe(false);
	expect(budget.expired(5150)).toBe(true);
});

test("a headless child receives its requested tier independently of its initial model", () => {
	const args = buildPiSubagentArgs({
		agentPath: "builder.md",
		model: "openai/sol",
		effort: "medium",
		modelTier: "high",
		task: "test",
		tools: [],
	});
	expect(
		args.slice(args.indexOf("--model-tier"), args.indexOf("--model-tier") + 2),
	).toEqual(["--model-tier", "high"]);
	expect(args).toContain("openai/sol");
});
