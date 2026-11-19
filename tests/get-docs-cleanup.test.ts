import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { cleanupRunResources } from "../extensions/eregion/one-for-all/cleanup.js";
import { runDirectory } from "../extensions/eregion/one-for-all/state.js";
import type { WorkflowState } from "../extensions/eregion/one-for-all/types.js";

function state(runId: string): WorkflowState {
	return {
		workflowName: "pbt",
		request: "test",
		runId,
		planPath: "plan.md",
		interactive: false,
		answers: [],
		questionRounds: 0,
		handoffs: [],
		iteration: 1,
		maxIterations: 5,
		status: "completed",
		startedAt: 1,
		completedAt: 2,
	};
}

test("cleanup removes the shared Get-Docs session and discovers its Herdr agent/tab", async (t) => {
	const cwd = fs.mkdtempSync(
		path.join(os.tmpdir(), "eregion-get-docs-cleanup-"),
	);
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const runId = "run-get-docs-cleanup";
	const suffix = "cleanup";
	const runDir = runDirectory(cwd, runId);
	fs.mkdirSync(runDir, { recursive: true });
	fs.writeFileSync(path.join(runDir, "get-docs.jsonl"), "{}\n");

	const bin = path.join(cwd, "bin");
	const calls = path.join(cwd, "herdr-calls.log");
	fs.mkdirSync(bin);
	fs.writeFileSync(
		path.join(bin, "herdr"),
		`#!/bin/sh
printf '%s\\n' "$*" >> '${calls}'
case "$1 $2" in
  'agent list') printf '%s\\n' '{"result":{"agents":[{"name":"pbt-get-docs-${suffix}","tab_id":"agent-tab"}]}}' ;;
  'tab list') printf '%s\\n' '{"result":{"tabs":[{"label":"✓ pbt get-docs ${suffix}","tab_id":"label-tab"}]}}' ;;
  'tab close') printf '%s\\n' '{"result":{}}' ;;
esac
`,
	);
	fs.chmodSync(path.join(bin, "herdr"), 0o755);
	const previousPath = process.env.PATH;
	const previousHerdr = process.env.HERDR_ENV;
	const previousWorkspace = process.env.HERDR_WORKSPACE_ID;
	try {
		process.env.PATH = `${bin}:${previousPath}`;
		process.env.HERDR_ENV = "1";
		delete process.env.HERDR_WORKSPACE_ID;
		const result = await cleanupRunResources(cwd, state(runId));
		assert.equal(result.sessionsRemoved, 1);
		assert.equal(result.tabsClosed, 2);
		assert.ok(!fs.existsSync(path.join(runDir, "get-docs.jsonl")));
		const log = fs.readFileSync(calls, "utf8");
		assert.match(log, /agent list/);
		assert.match(log, /tab list/);
		assert.match(log, /tab close agent-tab/);
		assert.match(log, /tab close label-tab/);
	} finally {
		process.env.PATH = previousPath;
		if (previousHerdr === undefined) delete process.env.HERDR_ENV;
		else process.env.HERDR_ENV = previousHerdr;
		if (previousWorkspace === undefined) delete process.env.HERDR_WORKSPACE_ID;
		else process.env.HERDR_WORKSPACE_ID = previousWorkspace;
	}
});
