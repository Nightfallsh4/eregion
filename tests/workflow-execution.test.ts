import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { executionForRole, resolveExecution } from "../extensions/eregion/one-for-all/execution.js";
import { loadWorkflowDefinitions, type WorkflowDefinition } from "../extensions/eregion/one-for-all/workflows.js";
import type { WorkflowState } from "../extensions/eregion/one-for-all/types.js";

const roles = ["designer", "planner", "builder", "tester", "reviewer", "documentation", "getDocs"] as const;

function definition(overrides: Partial<WorkflowDefinition> = {}): WorkflowDefinition {
	return {
		id: "test-workflow",
		workflowName: "pbt",
		description: "test",
		runner: "pbt",
		interactive: false,
		maxIterations: 5,
		...overrides,
	};
}

test("resolves a default executor, role override, Claude options, and command override", () => {
	const resolved = resolveExecution(definition({
		execution: { default: "claude", tester: "pi" },
		claude: { default: { model: "sonnet", effort: "high" }, reviewer: { model: "opus" } },
	}), { builder: "pi" });

	assert.deepEqual(resolved.executors, {
		designer: "claude",
		planner: "claude",
		builder: "pi",
		tester: "pi",
		reviewer: "claude",
		documentation: "claude",
		getDocs: "claude",
	});
	assert.deepEqual(resolved.claude.designer, { model: "sonnet", effort: "high", permissionMode: "manual" });
	assert.deepEqual(resolved.claude.reviewer, { model: "opus", effort: "high", permissionMode: "manual" });
	assert.equal(resolved.claude.builder, undefined);
	assert.equal(resolved.claude.tester, undefined);
});

test("uses Pi for every role when an older run has no executor state", () => {
	for (const role of roles) {
		assert.deepEqual(executionForRole({} as WorkflowState, role), { executor: "pi" });
	}
});

test("surfaces malformed workflow execution settings and rejects unsafe Claude permission modes", (t) => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "eregion-execution-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const workflowDirectory = path.join(cwd, ".pi", "workflows");
	fs.mkdirSync(workflowDirectory, { recursive: true });
	fs.writeFileSync(path.join(workflowDirectory, "pbt-simple.json"), JSON.stringify({
		name: "pbt-simple",
		workflow: "pbt",
		runner: "pbt",
		execution: { builder: "other" },
		claude: { default: { permissionMode: "bypassPermissions" } },
	}));

	const invalid = loadWorkflowDefinitions(cwd).find((item) => item.id === "pbt-simple");
	assert.match(invalid?.configurationError || "", /execution\.builder.*pi.*claude/i);
	assert.match(invalid?.configurationError || "", /bypassPermissions/i);
	assert.throws(() => resolveExecution(definition(), { default: "other" as never }), /provider/i);
});
