import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { triageRun } from "../extensions/eregion/one-for-all/triage.js";

function snapshot(root: string): Map<string, { content: string; mtimeMs: number }> {
	const files = new Map<string, { content: string; mtimeMs: number }>();
	for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const absolute = path.join(entry.parentPath, entry.name);
		files.set(path.relative(root, absolute), { content: fs.readFileSync(absolute, "utf8"), mtimeMs: fs.statSync(absolute).mtimeMs });
	}
	return files;
}

function minimalState(runId: string) {
	return {
		workflowName: "pbt",
		workflowId: "pbt-simple",
		request: "Inspect prior run",
		runId,
		planPath: "acache/plans/plan.md",
		interactive: false,
		answers: [],
		questionRounds: 0,
		handoffs: [],
		iteration: 0,
		maxIterations: 5,
		status: "failed",
		startedAt: 1_700_000_000_000,
		completedAt: 1_700_000_001_000,
	};
}

test("triage reads a persisted run without modifying its artifacts", (t) => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "eregion-triage-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const runId = "run-read-only";
	const runDir = path.join(cwd, "acache", "workflow-runs", runId);
	fs.mkdirSync(runDir, { recursive: true });
	fs.writeFileSync(path.join(runDir, "state.json"), JSON.stringify(minimalState(runId), null, 2));
	const before = snapshot(cwd);

	const report = triageRun(cwd, runId);

	assert.equal(report.schemaVersion, 1);
	assert.equal(report.run.id, runId);
	assert.equal(report.sources.find((source) => source.kind === "state")?.path, path.join(runDir, "state.json"));
	assert.deepEqual(snapshot(cwd), before);
});

test("triage rejects unsafe IDs and state identity mismatches before reporting evidence", (t) => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "eregion-triage-unsafe-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	for (const runId of ["", "../state", "a/b", `a${String.fromCharCode(0)}b`]) {
		assert.throws(() => triageRun(cwd, runId), /run ID/i);
	}

	const requestedId = "run-requested";
	const runDir = path.join(cwd, "acache", "workflow-runs", requestedId);
	fs.mkdirSync(runDir, { recursive: true });
	fs.writeFileSync(path.join(runDir, "state.json"), JSON.stringify(minimalState("run-other")));
	assert.throws(() => triageRun(cwd, requestedId), /does not match/i);
});
