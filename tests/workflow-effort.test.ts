import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { ExtensionContext } from "@mariozechner/pi-coding-agent";
import {
	getSubagentEffort,
	getSubagentModel,
	resolveSubagentEfforts,
} from "../extensions/eregion/one-for-all/subagent.js";
import {
	loadWorkflowDefinitions,
	loadWorkflowTiers,
	resolveWorkflowTier,
} from "../extensions/eregion/one-for-all/workflows.js";

test("bundled tiers assign the approved models and efforts to every role", (t) => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "eregion-workflow-tier-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const tiers = loadWorkflowTiers(cwd);
	assert.deepEqual(tiers.get("fast"), {
		name: "fast",
		models: { default: "openai/gpt-5.6-luna", planner: "openai/gpt-5.6-terra" },
		efforts: { default: "medium" },
	});
	assert.deepEqual(tiers.get("standard"), {
		name: "standard",
		models: {
			default: "openai/gpt-5.6-terra",
			documentation: "openai/gpt-5.6-luna",
			getDocs: "openai/gpt-5.6-luna",
		},
		efforts: { default: "medium", planner: "high", reviewer: "high" },
	});
	assert.deepEqual(tiers.get("critical"), {
		name: "critical",
		models: {
			default: "openai/gpt-5.6-terra",
			planner: "openai/gpt-6.1-sol",
			documentation: "openai/gpt-5.6-luna",
			getDocs: "openai/gpt-5.6-luna",
		},
		efforts: { default: "high" },
	});
});

test("bundled workflows select fast for focused builds and standard otherwise", (t) => {
	const cwd = fs.mkdtempSync(
		path.join(os.tmpdir(), "eregion-workflow-tier-default-"),
	);
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	for (const definition of loadWorkflowDefinitions(cwd)) {
		assert.equal(
			definition.tier,
			definition.id === "b" ? "fast" : "standard",
			`${definition.id} should select its bundled tier`,
		);
	}
});

test("project tiers merge role overrides and legacy workflows keep direct configuration", (t) => {
	const cwd = fs.mkdtempSync(
		path.join(os.tmpdir(), "eregion-workflow-tier-project-"),
	);
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const workflowDirectory = path.join(cwd, ".pi", "workflows");
	fs.mkdirSync(workflowDirectory, { recursive: true });
	fs.writeFileSync(
		path.join(workflowDirectory, "tiers.json"),
		JSON.stringify({
			standard: {
				models: { builder: "project/builder" },
				efforts: { builder: "low" },
			},
			maintenance: {
				models: { default: "project/maintenance" },
				efforts: { default: "minimal" },
			},
		}),
	);
	fs.writeFileSync(
		path.join(workflowDirectory, "pbt-simple.json"),
		JSON.stringify({
			name: "pbt-simple",
			workflow: "pbt",
			runner: "pbt",
			models: { builder: "legacy/builder" },
			efforts: { builder: "max" },
		}),
	);

	const tiers = loadWorkflowTiers(cwd);
	assert.deepEqual(tiers.get("standard")?.models, {
		default: "openai/gpt-5.6-terra",
		documentation: "openai/gpt-5.6-luna",
		getDocs: "openai/gpt-5.6-luna",
		builder: "project/builder",
	});
	assert.deepEqual(tiers.get("standard")?.efforts, {
		default: "medium",
		planner: "high",
		reviewer: "high",
		builder: "low",
	});
	assert.deepEqual(tiers.get("maintenance"), {
		name: "maintenance",
		models: { default: "project/maintenance" },
		efforts: { default: "minimal" },
	});

	const legacy = loadWorkflowDefinitions(cwd).find(
		(definition) => definition.id === "pbt-simple",
	);
	assert.ok(legacy);
	assert.equal(legacy.tier, undefined);
	assert.deepEqual(resolveWorkflowTier(cwd, legacy), {
		models: { builder: "legacy/builder" },
		efforts: { builder: "max" },
	});
	assert.match(
		resolveWorkflowTier(cwd, legacy, "missing").error || "",
		/unknown workflow tier/i,
	);
});

test("Get-Docs model and effort environment overrides take precedence", () => {
	const modelKey = "PBT_FLOW_MODEL_GET_DOCS";
	const effortKey = "PBT_FLOW_EFFORT_GET_DOCS";
	const previousModel = process.env[modelKey];
	const previousEffort = process.env[effortKey];
	const ctx = {
		modelRegistry: {
			find: (provider: string, id: string) => ({ provider, id }),
			hasConfiguredAuth: () => true,
			getAvailable: () => [{ provider: "test", id: "fallback" }],
		},
		cwd: os.tmpdir(),
	} as unknown as ExtensionContext;
	try {
		process.env[modelKey] = "context7/docs-model";
		process.env[effortKey] = "max";
		assert.equal(
			getSubagentModel(ctx, { getDocs: "workflow/docs-model" }, "getDocs"),
			"context7/docs-model",
		);
		assert.equal(getSubagentEffort({ getDocs: "low" }, "getDocs"), "max");
	} finally {
		if (previousModel === undefined) delete process.env[modelKey];
		else process.env[modelKey] = previousModel;
		if (previousEffort === undefined) delete process.env[effortKey];
		else process.env[effortKey] = previousEffort;
	}
});

test("bundled PBR and DPBR presets resolve the standard Reviewer policy", (t) => {
	const cwd = fs.mkdtempSync(
		path.join(os.tmpdir(), "eregion-review-workflow-effort-"),
	);
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const definitions = loadWorkflowDefinitions(cwd);
	for (const id of [
		"pbr-simple",
		"pbr-interactive",
		"dpbr",
		"dpbr-interactive",
	]) {
		const definition = definitions.find((candidate) => candidate.id === id);
		assert.ok(definition, `${id} is bundled`);
		assert.ok(
			definition.runner === "pbr" || definition.runner === "dpbr",
			`${id} uses a review runner`,
		);
		assert.deepEqual(resolveWorkflowTier(cwd, definition), {
			tier: "standard",
			models: {
				default: "openai/gpt-5.6-terra",
				documentation: "openai/gpt-5.6-luna",
				getDocs: "openai/gpt-5.6-luna",
			},
			efforts: { default: "medium", planner: "high", reviewer: "high" },
		});
	}
});

test("workflow effort configuration supports role and phase overrides", (t) => {
	const cwd = fs.mkdtempSync(
		path.join(os.tmpdir(), "eregion-workflow-effort-"),
	);
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const workflowDirectory = path.join(cwd, ".pi", "workflows");
	fs.mkdirSync(workflowDirectory, { recursive: true });
	fs.writeFileSync(
		path.join(workflowDirectory, "pbt-simple.json"),
		JSON.stringify({
			name: "pbt-simple",
			workflow: "pbt",
			runner: "pbt",
			efforts: { default: "low", planner: "xhigh" },
			build: { effort: "max" },
		}),
	);

	const definition = loadWorkflowDefinitions(cwd).find(
		(candidate) => candidate.id === "pbt-simple",
	);
	assert.ok(definition);
	assert.deepEqual(definition.efforts, {
		default: "low",
		planner: "xhigh",
		builder: "max",
	});
	assert.equal(
		definition.models?.default,
		"openai/gpt-5.6-terra",
		"project overrides retain the bundled standard tier model",
	);
	assert.deepEqual(resolveSubagentEfforts(definition.efforts), {
		designer: "low",
		planner: "xhigh",
		builder: "max",
		tester: "low",
		reviewer: "low",
		documentation: "low",
		getDocs: "low",
	});
});

test("environment effort overrides take precedence and invalid values preserve the high default", () => {
	const roleKey = "PBT_FLOW_EFFORT_BUILDER";
	const globalKey = "PBT_FLOW_EFFORT";
	const previousRole = process.env[roleKey];
	const previousGlobal = process.env[globalKey];
	try {
		delete process.env[roleKey];
		delete process.env[globalKey];
		assert.equal(getSubagentEffort({}, "builder"), "high");
		process.env[globalKey] = "medium";
		assert.equal(getSubagentEffort({}, "builder"), "medium");
		process.env[roleKey] = "xhigh";
		assert.equal(getSubagentEffort({ builder: "low" }, "builder"), "xhigh");
		process.env[roleKey] = "not-an-effort";
		process.env[globalKey] = "also-invalid";
		assert.equal(getSubagentEffort({}, "builder"), "high");
	} finally {
		if (previousRole === undefined) delete process.env[roleKey];
		else process.env[roleKey] = previousRole;
		if (previousGlobal === undefined) delete process.env[globalKey];
		else process.env[globalKey] = previousGlobal;
	}
});
