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
import { loadWorkflowDefinitions } from "../extensions/eregion/one-for-all/workflows.js";

test("bundled workflows configure high effort for every subagent by default", (t) => {
	const cwd = fs.mkdtempSync(
		path.join(os.tmpdir(), "eregion-workflow-effort-"),
	);
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const definitions = loadWorkflowDefinitions(cwd);
	for (const definition of definitions) {
		assert.equal(
			definition.efforts?.default,
			"high",
			`${definition.id} should default to high effort`,
		);
	}
});

test("bundled workflows pin a Get-Docs model and effort", (t) => {
	const cwd = fs.mkdtempSync(
		path.join(os.tmpdir(), "eregion-get-docs-workflow-effort-"),
	);
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	for (const definition of loadWorkflowDefinitions(cwd)) {
		assert.ok(
			definition.models?.getDocs,
			`${definition.id} configures a Get-Docs model`,
		);
		assert.equal(
			definition.efforts?.getDocs,
			"high",
			`${definition.id} configures high Get-Docs effort`,
		);
		assert.equal(
			resolveSubagentEfforts(definition.efforts).getDocs,
			"high",
			`${definition.id} resolves Get-Docs effort`,
		);
	}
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

test("bundled PBR and DPBR presets configure a Reviewer role", (t) => {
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
		assert.ok(definition.models?.reviewer, `${id} configures a Reviewer model`);
		assert.equal(
			resolveSubagentEfforts(definition.efforts).reviewer,
			"high",
			`${id} resolves Reviewer effort`,
		);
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
		definition.models?.planner,
		"openai/gpt-6.1-sol",
		"project overrides retain bundled model defaults",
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
