import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
} from "@mariozechner/pi-coding-agent";
import oneForAllExtension from "../extensions/eregion/one-for-all/index.js";
import {
	renderTriageRunJson,
	renderTriageRunReport,
	triageRun,
} from "../extensions/eregion/one-for-all/triage.js";

function snapshot(
	root: string,
): Map<string, { content: string; mtimeMs: number }> {
	const files = new Map<string, { content: string; mtimeMs: number }>();
	for (const entry of fs.readdirSync(root, {
		recursive: true,
		withFileTypes: true,
	})) {
		if (!entry.isFile()) continue;
		const absolute = path.join(entry.parentPath, entry.name);
		files.set(path.relative(root, absolute), {
			content: fs.readFileSync(absolute, "utf8"),
			mtimeMs: fs.statSync(absolute).mtimeMs,
		});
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
	fs.writeFileSync(
		path.join(runDir, "state.json"),
		JSON.stringify(minimalState(runId), null, 2),
	);
	const before = snapshot(cwd);

	const report = triageRun(cwd, runId);

	assert.equal(report.schemaVersion, 1);
	assert.equal(report.run.id, runId);
	assert.equal(
		report.sources.find((source) => source.kind === "state")?.path,
		path.join(runDir, "state.json"),
	);
	assert.deepEqual(snapshot(cwd), before);
});

test("triage correlates durable state, activity, and role session evidence without exposing prompts", (t) => {
	const cwd = fs.mkdtempSync(
		path.join(os.tmpdir(), "eregion-triage-evidence-"),
	);
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const runId = "run-evidence";
	const runDir = path.join(cwd, "acache", "workflow-runs", runId);
	fs.mkdirSync(runDir, { recursive: true });
	const state = {
		...minimalState(runId),
		failureReason: "Herdr used a stale pane after a startup timeout",
		builderPlanPath: "acache/plans/builder.md",
		testerPlanPath: "acache/plans/tester.md",
		handoffs: [
			{
				phase: "plan",
				iteration: 1,
				summary: "planned",
				artifacts: [],
				decisions: [],
				completedAt: 1_700_000_010_000,
			},
			{
				phase: "test",
				testStage: "verification",
				iteration: 1,
				summary: "failed verification",
				artifacts: [],
				decisions: [],
				status: "fail",
				completedAt: 1_700_000_030_000,
			},
			{
				phase: "build",
				iteration: 2,
				summary: "fixed",
				artifacts: [],
				decisions: [],
				completedAt: 1_700_000_020_000,
			},
		],
		qualityRuns: [
			{
				name: "unit",
				stage: "build",
				iteration: 1,
				attempt: 1,
				exitCode: 0,
				command: "bun test",
				stdout: "",
				stderr: "",
				completedAt: 1_700_000_015_000,
			},
		],
		agentSessions: {
			planner: {
				provider: "pi",
				role: "planner",
				status: "completed",
				updatedAt: 1_700_000_025_000,
			},
		},
	};
	fs.writeFileSync(path.join(runDir, "state.json"), JSON.stringify(state));
	fs.writeFileSync(
		path.join(runDir, "activity.jsonl"),
		`${[
			JSON.stringify({
				timestamp: 1_700_000_040_000,
				agent: "planner",
				phase: "plan",
				kind: "stderr",
				message: "shell startup failed",
			}),
			JSON.stringify({
				timestamp: 1_700_000_005_000,
				agent: "planner",
				phase: "plan",
				kind: "started",
				message: "started",
			}),
		].join("\n")}\n`,
	);
	const prompt = "Task: inspect the implementation";
	fs.writeFileSync(
		path.join(runDir, "planner.jsonl"),
		`${[
			JSON.stringify({
				timestamp: 1_700_000_006_000,
				type: "message",
				message: { role: "user", content: prompt },
			}),
			JSON.stringify({
				timestamp: 1_700_000_007_000,
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: '{"summary":"incomplete plan"}' }],
				},
			}),
			JSON.stringify({
				timestamp: 1_700_000_008_000,
				type: "message",
				message: { role: "user", content: "Task: corrected plan" },
			}),
			"{malformed",
		].join("\n")}\n`,
	);

	const report = triageRun(cwd, runId);
	const expectedHash = createHash("sha256").update(prompt).digest("hex");
	assert.deepEqual(
		report.timeline.map((entry) => entry.timestamp),
		[...report.timeline.map((entry) => entry.timestamp)].sort(),
	);
	assert.ok(report.lastSuccessfulDurableBoundary);
	assert.equal(report.lastSuccessfulDurableBoundary.phase, "build");
	assert.equal(
		report.lastSuccessfulDurableBoundary.completedAt,
		"2023-11-14T22:13:40.000Z",
	);
	const expectedHashes = [
		expectedHash,
		createHash("sha256").update("Task: corrected plan").digest("hex"),
	]
		.sort()
		.map((hash) => ({ hash, count: 1 }));
	assert.deepEqual(report.submissions, [
		{
			role: "planner",
			path: path.join(runDir, "planner.jsonl"),
			available: true,
			submissionCount: 2,
			retries: 1,
			promptHashes: expectedHashes,
		},
	]);
	assert.match(JSON.stringify(report.failures), /stale-pane/);
	assert.match(JSON.stringify(report.failures), /startup/);
	assert.match(JSON.stringify(report.failures), /timeout/);
	assert.match(JSON.stringify(report.handoffFailures), /malformed.*JSONL/i);
	assert.match(
		JSON.stringify(report.handoffFailures),
		/Plan handoff must include builderPlanPath/,
	);
	assert.doesNotMatch(JSON.stringify(report), new RegExp(prompt));
	assert.equal(
		report.sources.find((source) => source.kind === "activity")?.path,
		path.join(runDir, "activity.jsonl"),
	);
});

test("triage pairs Claude journal permissions and reports unavailable Claude evidence without payloads", (t) => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "eregion-triage-claude-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const runId = "run-claude";
	const runDir = path.join(cwd, "acache", "workflow-runs", runId);
	fs.mkdirSync(runDir, { recursive: true });
	const state = {
		...minimalState(runId),
		agentSessions: {
			builder: {
				provider: "claude",
				role: "builder",
				status: "completed",
				updatedAt: 1_700_000_001_000,
			},
			tester: {
				provider: "claude",
				role: "tester",
				status: "failed",
				updatedAt: 1_700_000_002_000,
			},
		},
	};
	fs.writeFileSync(path.join(runDir, "state.json"), JSON.stringify(state));
	fs.writeFileSync(
		path.join(runDir, "activity.jsonl"),
		`${JSON.stringify({
			timestamp: 1_700_000_003_000,
			agent: "builder",
			phase: "build",
			kind: "tool-start",
			message: "Permission requested: Bash",
		})}\n`,
	);
	const builderJournal = path.join(runDir, "claude-builder.events.jsonl");
	fs.writeFileSync(
		builderJournal,
		`${[
			JSON.stringify({
				type: "permission-request",
				request_id: "p1",
				tool_name: "Bash",
				command: "secret-command",
			}),
			JSON.stringify({
				type: "permission-decision",
				request_id: "p1",
				tool_name: "Bash",
				decision: "allow",
			}),
			JSON.stringify({
				type: "permission-request",
				request_id: "p2",
				tool_name: "Read",
			}),
			JSON.stringify({ type: "stderr", message: "provider diagnostic" }),
			JSON.stringify({ type: "result", result: "secret-command" }),
		].join("\n")}\n`,
	);

	const first = triageRun(cwd, runId);
	const second = triageRun(cwd, runId);
	assert.deepEqual(first.permissions, [
		{
			role: "builder",
			requestId: "p1",
			toolName: "Bash",
			decision: "allow",
			available: true,
			path: builderJournal,
			timestamp: "2023-11-14T22:13:23.000Z",
		},
		{
			role: "builder",
			requestId: "p2",
			toolName: "Read",
			decision: null,
			available: true,
			path: builderJournal,
			timestamp: expectFileTimestamp(builderJournal),
		},
		{
			role: "tester",
			available: false,
			path: path.join(runDir, "claude-tester.events.jsonl"),
			note: "Claude journal is unavailable",
		},
	]);
	assert.deepEqual(
		first.submissions.find((entry) => entry.role === "builder"),
		{
			role: "builder",
			path: builderJournal,
			available: false,
			submissionCount: null,
			retries: null,
			promptHashes: [],
			note: "Claude journals do not persist submitted prompt text",
		},
	);
	assert.equal(
		first.sources.find((source) => source.path === builderJournal)?.kind,
		"claude-journal",
	);
	assert.equal(renderTriageRunJson(first), renderTriageRunJson(second));
	assert.equal(renderTriageRunReport(first), renderTriageRunReport(second));
	assert.doesNotMatch(renderTriageRunJson(first), /secret-command/);
	assert.doesNotMatch(renderTriageRunReport(first), /secret-command/);
});

function expectFileTimestamp(filePath: string): string {
	return new Date(fs.statSync(filePath).mtimeMs).toISOString();
}

test("triage command delivers a structured JSON report and rejects invalid syntax without writing", async (t) => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "eregion-triage-command-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const runId = "run-command";
	const runDir = path.join(cwd, "acache", "workflow-runs", runId);
	fs.mkdirSync(runDir, { recursive: true });
	fs.writeFileSync(
		path.join(runDir, "state.json"),
		JSON.stringify(minimalState(runId)),
	);
	const before = snapshot(cwd);
	type TriageCommand = {
		handler(args: string, ctx: ExtensionCommandContext): Promise<void>;
	};
	type TriageMessage = {
		customType?: string;
		details?: { run?: { id?: string } };
		content?: string;
	};
	const commands = new Map<string, TriageCommand>();
	const messages: TriageMessage[] = [];
	const notices: string[] = [];
	oneForAllExtension({
		registerCommand(name: string, command: TriageCommand) {
			commands.set(name, command);
		},
		registerMessageRenderer() {},
		registerTool() {},
		on() {},
		appendEntry() {},
		sendMessage(message: unknown) {
			if (typeof message === "object" && message !== null)
				messages.push(message as TriageMessage);
		},
	} as unknown as ExtensionAPI);
	const command = commands.get("triage-run");
	assert.ok(command);
	const ctx = {
		cwd,
		hasUI: true,
		ui: {
			notify(message: string) {
				notices.push(message);
			},
		},
	} as unknown as ExtensionCommandContext;
	await command.handler(`${runId} --json`, ctx);
	assert.equal(messages.at(-1)?.customType, "workflow-triage-report");
	assert.equal(messages.at(-1)?.details?.run?.id, runId);
	assert.match(messages.at(-1)?.content || "", /"schemaVersion": 1/);
	for (const invalid of ["", `${runId} extra`, `${runId} --wat`, "missing-run"])
		await command.handler(invalid, ctx);
	assert.equal(notices.length, 4);
	assert.deepEqual(snapshot(cwd), before);
});

test("triage names a cleaned Pi Get-Docs session using its persisted filename", (t) => {
	const cwd = fs.mkdtempSync(
		path.join(os.tmpdir(), "eregion-triage-get-docs-"),
	);
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const runId = "run-get-docs";
	const runDir = path.join(cwd, "acache", "workflow-runs", runId);
	fs.mkdirSync(runDir, { recursive: true });
	fs.writeFileSync(
		path.join(runDir, "state.json"),
		JSON.stringify({
			...minimalState(runId),
			agentSessions: {
				getDocs: {
					provider: "pi",
					role: "getDocs",
					status: "completed",
					updatedAt: 1_700_000_001_000,
				},
			},
		}),
	);

	const report = triageRun(cwd, runId);
	assert.equal(
		report.submissions[0]?.path,
		path.join(runDir, "get-docs.jsonl"),
	);
	assert.equal(report.submissions[0]?.available, false);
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
	fs.writeFileSync(
		path.join(runDir, "state.json"),
		JSON.stringify(minimalState("run-other")),
	);
	assert.throws(() => triageRun(cwd, requestedId), /does not match/i);
});
