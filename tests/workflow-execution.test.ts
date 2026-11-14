import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
	executionForRole,
	resolveExecution,
} from "../extensions/eregion/one-for-all/execution.js";
import { createClaudePhaseLifecycle } from "../extensions/eregion/one-for-all/claude-phase-lifecycle.js";
import {
	loadWorkflowDefinitions,
	type WorkflowDefinition,
} from "../extensions/eregion/one-for-all/workflows.js";
import type { WorkflowState } from "../extensions/eregion/one-for-all/types.js";
import type { AgentSessionRecord } from "../extensions/eregion/one-for-all/execution.js";

const roles = [
	"designer",
	"planner",
	"builder",
	"tester",
	"reviewer",
	"documentation",
	"getDocs",
] as const;

function definition(
	overrides: Partial<WorkflowDefinition> = {},
): WorkflowDefinition {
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
	const resolved = resolveExecution(
		definition({
			execution: { default: "claude", tester: "pi" },
			claude: {
				default: { model: "sonnet", effort: "high" },
				reviewer: { model: "opus" },
			},
		}),
		{ builder: "pi" },
	);

	assert.deepEqual(resolved.executors, {
		designer: "claude",
		planner: "claude",
		builder: "pi",
		tester: "pi",
		reviewer: "claude",
		documentation: "claude",
		getDocs: "claude",
	});
	assert.deepEqual(resolved.claude.designer, {
		model: "sonnet",
		effort: "high",
		permissionMode: "manual",
	});
	assert.deepEqual(resolved.claude.reviewer, {
		model: "opus",
		effort: "high",
		permissionMode: "manual",
	});
	assert.equal(resolved.claude.builder, undefined);
	assert.equal(resolved.claude.tester, undefined);
});

test("project-local automatic approvals retain Claude host permission mode for external guardrails", () => {
	const resolved = resolveExecution(
		definition({ execution: { default: "claude" } }),
		{ claudeAuto: true },
	);
	for (const role of roles)
		assert.equal(resolved.claude[role]?.permissionMode, "manual");
	assert.throws(
		() => resolveExecution(definition(), { claudeAuto: true }),
		/requires at least one Claude executor/i,
	);
});

test("uses Pi for every role when an older run has no executor state", () => {
	for (const role of roles) {
		assert.deepEqual(executionForRole({} as WorkflowState, role), {
			executor: "pi",
		});
	}
});

test("surfaces malformed workflow execution settings and rejects unsafe Claude permission modes", (t) => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "eregion-execution-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const workflowDirectory = path.join(cwd, ".pi", "workflows");
	fs.mkdirSync(workflowDirectory, { recursive: true });
	fs.writeFileSync(
		path.join(workflowDirectory, "pbt-simple.json"),
		JSON.stringify({
			name: "pbt-simple",
			workflow: "pbt",
			runner: "pbt",
			execution: { builder: "other" },
			claude: { default: { permissionMode: "bypassPermissions" } },
		}),
	);

	const invalid = loadWorkflowDefinitions(cwd).find(
		(item) => item.id === "pbt-simple",
	);
	assert.match(
		invalid?.configurationError || "",
		/execution\.builder.*pi.*claude/i,
	);
	assert.match(invalid?.configurationError || "", /bypassPermissions/i);
	assert.throws(
		() => resolveExecution(definition(), { default: "other" as never }),
		/provider/i,
	);
});

// ---- Task 4: role dispatch through resolved executors ----
import { runSubagent } from "../extensions/eregion/one-for-all/subagent.js";
import { runBuildWorkflow } from "../extensions/eregion/one-for-all/build-orchestrator.js";
import { runDocumentationPhase } from "../extensions/eregion/one-for-all/documentation.js";
import { cleanupRunResources } from "../extensions/eregion/one-for-all/cleanup.js";
import { buildFinalReport } from "../extensions/eregion/one-for-all/report.js";
import {
	loadState,
	runDirectory,
	summarizeState,
} from "../extensions/eregion/one-for-all/state.js";
import { fileURLToPath } from "node:url";

const fixtureRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);

/** A fake Claude CLI that records its argv and answers every turn with a handoff for CLAUDE_FAKE_PHASE. */
function fakeClaude(directory: string): { bin: string; calls: string } {
	const bin = path.join(directory, "fake-claude.mjs");
	const calls = path.join(directory, "claude-calls.jsonl");
	fs.writeFileSync(
		bin,
		`#!/usr/bin/env node
import * as fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("2.1.310-fake"); process.exit(0); }
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
const id = args[args.indexOf("--resume") + 1] || args[args.indexOf("--session-id") + 1];
process.stdin.setEncoding("utf8");
let buffer = "";
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	if (!buffer.includes("\\n")) return;
	const phase = process.env.CLAUDE_FAKE_PHASE || "build";
	if (process.env.CLAUDE_FAKE_STDERR) process.stderr.write(process.env.CLAUDE_FAKE_STDERR + "\\n");
	const out = { phase, iteration: 1, summary: "fake " + phase, artifacts: [], decisions: [] };
	process.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: id, result: JSON.stringify(out), structured_output: out, is_error: false }) + "\\n");
});
`,
	);
	fs.chmodSync(bin, 0o755);
	return { bin, calls };
}

function withEnv<T>(
	values: Record<string, string>,
	body: () => Promise<T>,
): Promise<T> {
	// Herdr tabs are Pi-only unless a test supplies an explicit terminal descriptor.
	values = { PBT_FLOW_HERDR: "off", ...values };
	const previous = Object.fromEntries(
		Object.keys(values).map((key) => [key, process.env[key]]),
	);
	Object.assign(process.env, values);
	return body().finally(() => {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
}

function subagentOptions(
	directory: string,
	execution: ReturnType<typeof executionForRole>,
	extra: Record<string, unknown> = {},
) {
	return {
		cwd: directory,
		agentPath: path.join(fixtureRoot, "agents", "builder.md"),
		task: "do it",
		tools: ["read"],
		signal: new AbortController().signal,
		agentName: "builder",
		phase: "build-1",
		activityLogPath: path.join(directory, "run", "activity.jsonl"),
		execution,
		...extra,
	};
}

test("runSubagent dispatches Claude executions to the Claude runner, reports sessions, and resumes them", async (t) => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "eregion-dispatch-"));
	t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
	const { bin, calls } = fakeClaude(directory);
	const records: Array<{ sessionId?: string; status?: string; role: string }> =
		[];
	await withEnv({ CLAUDE_CODE_BIN: bin }, async () => {
		const first = await runSubagent(
			subagentOptions(
				directory,
				{ executor: "claude", claude: { permissionMode: "manual" } },
				{ onSession: (record: never) => records.push(record) },
			) as never,
		);
		assert.equal(first.exitCode, 0);
		const sessionId = records[0]?.sessionId;
		assert.ok(sessionId);
		assert.deepEqual(
			records.map((record) => record.status),
			["running", "completed"],
		);
		const second = await runSubagent(
			subagentOptions(
				directory,
				{
					executor: "claude",
					claude: { permissionMode: "manual" },
					session: {
						provider: "claude",
						role: "builder",
						sessionId,
						updatedAt: 1,
					},
				},
				{ onSession: (record: never) => records.push(record) },
			) as never,
		);
		assert.equal(second.exitCode, 0);
		assert.equal(records.at(-1)?.sessionId, sessionId);
		const argv = fs
			.readFileSync(calls, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as string[]);
		assert.ok(argv[0]?.includes("--session-id"));
		assert.deepEqual(
			argv[1]?.slice(
				argv[1]?.indexOf("--resume"),
				argv[1]?.indexOf("--resume") + 2,
			),
			["--resume", sessionId],
		);
	});
});

test("runSubagent waits for the original Claude turn after workspace trust instead of submitting it again", async (t) => {
	const directory = fs.mkdtempSync(
		path.join(os.tmpdir(), "eregion-herdr-claude-"),
	);
	t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
	const { bin, calls } = fakeClaude(directory);
	const herdrBin = path.join(directory, "bin");
	const herdrCalls = path.join(directory, "herdr-calls.log");
	fs.mkdirSync(herdrBin);
	fs.writeFileSync(
		path.join(herdrBin, "herdr"),
		`#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(herdrCalls)}
case "$1 $2" in
  'tab create') printf '%s\\n' '{"result":{"tab":{"tab_id":"claude-tab"},"root_pane":{"pane_id":"claude-pane"}}}' ;;
  'agent start')
    marker=${JSON.stringify(path.join(directory, "shell-readiness-seen"))}
    if [ ! -f "$marker" ]; then touch "$marker"; printf '%s\\n' '{"error":{"message":"agent target pane claude-pane is not an available shell"}}' >&2; exit 1; fi
    printf '%s\\n' '{"result":{"agent":{}}}' ;;
  'agent prompt')
    marker=${JSON.stringify(path.join(directory, "trust-prompt-seen"))}
    task_marker=${JSON.stringify(path.join(directory, "trust-prompt-task"))}
    if [ ! -f "$marker" ]; then printf '%s' "$4" > "$task_marker"; touch "$marker"; printf '%s\\n' '{"result":{"agent":{"agent_status":"blocked"}}}'; exit 0; fi
    task="$4"
    handoff=$(printf '%s' "$task" | sed -n 's/.* to \\([^ ]*\\.handoff\\.json\\).*/\\1/p')
    nonce=$(printf '%s' "$task" | sed -n 's/.*"nonce":"\\([^"]*\\)".*/\\1/p')
    mkdir -p "$(dirname "$handoff")"
    printf '{"nonce":"%s","handoff":{"phase":"build","summary":"interactive fake"}}' "$nonce" > "$handoff"
    printf '%s\\n' '{"result":{"agent":{"agent_status":"idle"}}}' ;;
  'agent get')
    task_marker=${JSON.stringify(path.join(directory, "trust-prompt-task"))}
    if [ -f "$task_marker" ]; then
      task=$(cat "$task_marker")
      handoff=$(printf '%s' "$task" | sed -n 's/.* to \\([^ ]*\\.handoff\\.json\\).*/\\1/p')
      nonce=$(printf '%s' "$task" | sed -n 's/.*"nonce":"\\([^"]*\\)".*/\\1/p')
      mkdir -p "$(dirname "$handoff")"
      printf '{"nonce":"%s","handoff":{"phase":"build","summary":"interactive fake"}}' "$nonce" > "$handoff"
      rm "$task_marker"
    fi
    printf '%s\\n' '{"result":{"agent":{"agent_status":"idle"}}}' ;;
  'agent wait') printf '%s\\n' '{"error":{"message":"trust recovery must poll current state, not wait for a future lifecycle transition"}}' >&2; exit 1 ;;
  *) printf '%s\\n' '{"result":{"agent":{}}}' ;;
esac
`,
	);
	fs.chmodSync(path.join(herdrBin, "herdr"), 0o755);
	const records: AgentSessionRecord[] = [];
	const lifecycleState = {
		workflowName: "b",
		request: "r",
		runId: "run-visible",
		planPath: "-",
		interactive: false,
		answers: [],
		questionRounds: 0,
		handoffs: [],
		iteration: 1,
		maxIterations: 1,
		status: "running",
		startedAt: 1,
		completedAt: null,
	} as WorkflowState;
	const lifecycle = createClaudePhaseLifecycle(lifecycleState, () => {});
	await withEnv(
		{
			CLAUDE_CODE_BIN: bin,
			CLAUDE_FAKE_STDERR: "fixture Claude diagnostic",
			PATH: `${herdrBin}:${process.env.PATH}`,
		},
		async () => {
			const first = await runSubagent(
				subagentOptions(
					directory,
					{ executor: "claude", claude: { permissionMode: "manual" } },
					{
						tui: {
							runId: "run-visible",
							agentKey: "builder",
							tabLabel: "b build",
						},
						permissionContext: {
							hasUI: true,
							signal: new AbortController().signal,
							ui: { select: async () => "Reject" },
						},
						onSession: (record: AgentSessionRecord) => records.push(record),
						claudeLifecycle: lifecycle,
					},
				) as never,
			);
			const turn = Object.values(lifecycleState.claudePhaseTurns || {})[0];
			assert.equal(turn?.state, "handoff-written");
			assert.equal(turn?.mode, "interactive-herdr");
			assert.equal(turn?.submissionCount, 1);
			assert.equal(turn?.handoffNonce?.length, 36);
			assert.equal(first.exitCode, 0);
			const session = records.at(-1);
			assert.ok(session);
			assert.equal(session.herdrTabId, "claude-tab");
			const second = await runSubagent(
				subagentOptions(
					directory,
					{ executor: "claude", claude: { permissionMode: "manual" }, session },
					{
						tui: {
							runId: "run-visible",
							agentKey: "builder",
							tabLabel: "b build",
						},
						permissionContext: {
							hasUI: true,
							signal: new AbortController().signal,
							ui: { select: async () => "Reject" },
						},
						onSession: (record: AgentSessionRecord) => records.push(record),
					},
				) as never,
			);
			assert.equal(second.exitCode, 0);
		},
	);
	const log = fs.readFileSync(herdrCalls, "utf8");
	// The recorded tab/pane is stale when its Claude agent no longer exists; resume creates a replacement tab.
	assert.equal((log.match(/^tab create/gm) || []).length, 2);
	assert.equal((log.match(/^agent start .*--kind claude/gm) || []).length, 3);
	assert.match(log, /--resume [0-9a-f-]+/i);
	assert.doesNotMatch(log, /^agent wait /m);
	assert.equal((log.match(/^agent prompt /gm) || []).length, 2);
	assert.doesNotMatch(log, /--print|--background|--bg/);
	assert.equal(
		fs.existsSync(path.join(directory, "run", "claude-builder.events.jsonl")),
		false,
	);
	assert.equal(fs.existsSync(calls), false);
});

test("a live interactive Builder keeps its startup hook connected to Pi across a repair turn", async (t) => {
	const directory = fs.mkdtempSync(
		path.join(os.tmpdir(), "eregion-live-claude-reuse-"),
	);
	t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
	const { bin } = fakeClaude(directory);
	const herdrBin = path.join(directory, "bin");
	const startupFile = path.join(directory, "loaded-hook.json");
	const permissionLog = path.join(directory, "hook-results.jsonl");
	fs.mkdirSync(herdrBin);
	// Only Herdr/Claude are substituted. Each prompt runs the original loaded
	// hook command against Eregion's real socket relay and parent selector.
	fs.writeFileSync(
		path.join(herdrBin, "herdr"),
		`#!${process.execPath}
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const startupFile = ${JSON.stringify(startupFile)};
let agent = { agent_status: "idle", pane_id: "live-pane", tab_id: "live-tab" };
if (args[0] === "tab" && args[1] === "create") {
  console.log(JSON.stringify({ result: { tab: { tab_id: "live-tab" }, root_pane: { pane_id: "live-pane" } } }));
  process.exit(0);
}
if (args[0] === "agent" && args[1] === "get" && !fs.existsSync(startupFile)) agent = {};
if (args[0] === "agent" && args[1] === "start") {
  if (fs.existsSync(startupFile)) throw new Error("The live Claude process must not be restarted");
  const settings = JSON.parse(fs.readFileSync(args[args.indexOf("--settings") + 1], "utf8"));
  fs.writeFileSync(startupFile, JSON.stringify(settings.hooks.PermissionRequest[0].hooks[0].command));
}
if (args[0] === "agent" && args[1] === "prompt") {
  const command = JSON.parse(fs.readFileSync(startupFile, "utf8"));
  const result = spawnSync(command, { shell: true, encoding: "utf8", input: JSON.stringify({ hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "cat /etc/hosts" } }), timeout: 5000 });
  fs.appendFileSync(${JSON.stringify(permissionLog)}, JSON.stringify({ code: result.status, stdout: result.stdout }) + "\\n");
  const task = args[3];
  const handoff = task.match(/ to ([^ ]+\\.handoff\\.json)/)[1];
  const nonce = task.match(/"nonce":"([^"]+)"/)[1];
  fs.writeFileSync(handoff, JSON.stringify({ nonce, handoff: { phase: "build", summary: "interactive reuse fixture" } }));
}
console.log(JSON.stringify({ result: { agent } }));
`,
	);
	fs.chmodSync(path.join(herdrBin, "herdr"), 0o755);
	const records: AgentSessionRecord[] = [];
	const titles: string[] = [];
	const permissionContext = {
		hasUI: true,
		signal: new AbortController().signal,
		ui: {
			select: async (title: string) => {
				titles.push(title);
				return "Allow this once";
			},
		},
	};
	const extra = {
		tui: { runId: "run-live-reuse", agentKey: "builder", tabLabel: "builder" },
		permissionContext,
		onSession: (record: AgentSessionRecord) => records.push(record),
	};
	await withEnv(
		{ CLAUDE_CODE_BIN: bin, PATH: `${herdrBin}:${process.env.PATH}` },
		async () => {
			const first = await runSubagent(
				subagentOptions(
					directory,
					{ executor: "claude", claude: { permissionMode: "manual" } },
					extra,
				) as never,
			);
			assert.equal(first.exitCode, 0, first.errorMessage ?? "");
			const second = await runSubagent(
				subagentOptions(
					directory,
					{
						executor: "claude",
						claude: { permissionMode: "manual" },
						session: records.at(-1),
					},
					{ ...extra, phase: "build-1-lint-repair" },
				) as never,
			);
			assert.equal(second.exitCode, 0, second.errorMessage ?? "");
		},
	);
	assert.equal(
		titles.length,
		2,
		"each phase must reach the parent permission UI",
	);
	assert.match(titles[1], /builder · build-1-lint-repair\n/);
	const replies = fs
		.readFileSync(permissionLog, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert.deepEqual(
		replies.map((reply) => reply.code),
		[0, 0],
	);
	assert.deepEqual(
		replies.map(
			(reply) => JSON.parse(reply.stdout).hookSpecificOutput.decision.behavior,
		),
		["allow", "allow"],
	);
	assert.ok(records[0]);
	assert.ok(records.at(-1));
	assert.equal(records[0].sessionId, records.at(-1)?.sessionId);
});

function stubContext(cwd: string) {
	const pi = { appendEntry() {}, sendMessage() {} };
	const ctx = {
		cwd,
		hasUI: false,
		mode: "print",
		modelRegistry: {
			find: () => undefined,
			hasConfiguredAuth: () => false,
			getAvailable: () => [],
		},
		sessionManager: { getSessionFile: () => undefined },
		ui: {},
	};
	return { pi, ctx };
}

function configuredProject(
	directory: string,
	workflow: Record<string, unknown>,
): void {
	fs.mkdirSync(path.join(directory, ".pi", "workflows"), { recursive: true });
	fs.writeFileSync(
		path.join(directory, ".pi", "workflows", "b.json"),
		JSON.stringify(workflow),
	);
	fs.writeFileSync(
		path.join(directory, ".pi", "quality.json"),
		JSON.stringify({ commands: { ok: "true" }, required: ["ok"] }),
	);
}

test("a configured Claude /b run persists its execution, reuses the Builder session on resume, and never touches Pi for the Builder", async (t) => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "eregion-b-claude-"));
	t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
	const { bin, calls } = fakeClaude(directory);
	configuredProject(directory, {
		name: "b",
		workflow: "b",
		runner: "build",
		execution: { builder: "claude" },
		claude: { builder: { model: "sonnet" } },
	});
	const { pi, ctx } = stubContext(directory);
	await withEnv(
		{ CLAUDE_CODE_BIN: bin, CLAUDE_FAKE_PHASE: "build" },
		async () => {
			const state = await runBuildWorkflow(
				pi as never,
				ctx as never,
				"make it",
				2,
				undefined,
				undefined,
				false,
				"b",
			);
			assert.equal(state.status, "completed", state.failureReason ?? "");
			assert.equal(state.agentExecutors?.builder, "claude");
			assert.equal(state.agentExecutors?.getDocs, "pi");
			assert.deepEqual(state.claudeOptions?.builder, {
				model: "sonnet",
				permissionMode: "manual",
			});
			assert.equal(state.claudeCliVersion, "2.1.310-fake");
			const persisted = loadState(directory, state.runId);
			assert.ok(persisted);
			const sessionId = persisted.agentSessions?.builder?.sessionId;
			assert.ok(sessionId);
			assert.equal(persisted.agentSessions?.builder?.status, "completed");
			const phaseTurn = Object.values(persisted.claudePhaseTurns || {})[0];
			assert.equal(phaseTurn?.role, "builder");
			assert.equal(phaseTurn?.mode, "host-streamed");
			assert.equal(phaseTurn?.state, "completed");
			assert.equal(phaseTurn?.submissionCount, 1);
			assert.match(phaseTurn?.taskHash || "", /^[a-f0-9]{64}$/);

			persisted.handoffs = [];
			persisted.status = "failed";
			const resumed = await runBuildWorkflow(
				pi as never,
				ctx as never,
				"make it",
				2,
				undefined,
				persisted,
				false,
				"b",
			);
			assert.equal(resumed.status, "completed", resumed.failureReason ?? "");
			assert.equal(resumed.agentSessions?.builder?.sessionId, sessionId);
			const argv = fs
				.readFileSync(calls, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as string[]);
			assert.equal(argv.length, 2);
			assert.ok(argv[1]?.includes("--resume"));
			assert.equal(argv[1]?.[argv[1]?.indexOf("--resume") + 1], sessionId);
			assert.match(summarizeState(resumed), /executors:.*builder=claude/);
			assert.match(
				summarizeState(resumed),
				/Claude phase turns:.*host-streamed.*submission 1/,
			);
			assert.match(buildFinalReport(resumed), /builder: claude .*completed/);
			assert.match(
				buildFinalReport(resumed),
				/Claude phase turn: builder\/build-1: completed; host-streamed; submission 1; task [a-f0-9]{12}/,
			);
		},
	);
});

test("a persisted executor topology survives a later invalid workflow configuration on resume", async (t) => {
	const directory = fs.mkdtempSync(
		path.join(os.tmpdir(), "eregion-b-resume-topology-"),
	);
	t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
	const { bin } = fakeClaude(directory);
	configuredProject(directory, {
		name: "b",
		workflow: "b",
		runner: "build",
		execution: { builder: "claude" },
	});
	const { pi, ctx } = stubContext(directory);
	await withEnv(
		{ CLAUDE_CODE_BIN: bin, CLAUDE_FAKE_PHASE: "build" },
		async () => {
			const initial = await runBuildWorkflow(
				pi as never,
				ctx as never,
				"make it",
				1,
				undefined,
				undefined,
				false,
				"b",
			);
			assert.equal(initial.status, "completed", initial.failureReason ?? "");
			configuredProject(directory, {
				name: "b",
				workflow: "b",
				runner: "build",
				execution: { builder: "invalid-provider" },
			});
			initial.handoffs = [];
			initial.status = "failed";
			const resumed = await runBuildWorkflow(
				pi as never,
				ctx as never,
				"make it",
				1,
				undefined,
				initial,
				false,
				"b",
			);
			assert.equal(resumed.status, "completed", resumed.failureReason ?? "");
			assert.equal(resumed.agentExecutors?.builder, "claude");
		},
	);
});

test("an unconfigured /b run stays on Pi: no Claude probe, no executor session state", async (t) => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "eregion-b-pi-"));
	t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
	configuredProject(directory, { name: "b", workflow: "b", runner: "build" });
	const { pi, ctx } = stubContext(directory);
	// A Pi Builder would spawn `pi`; point PATH away so it fails fast, proving the Claude path was not used.
	await withEnv(
		{ CLAUDE_CODE_BIN: "/nonexistent/claude", PATH: "/nonexistent" },
		async () => {
			const state = await runBuildWorkflow(
				pi as never,
				ctx as never,
				"make it",
				1,
				undefined,
				undefined,
				false,
				"b",
			);
			assert.equal(state.status, "failed");
			assert.ok(
				Object.values(state.agentExecutors || {}).every(
					(executor) => executor === "pi",
				),
			);
			assert.equal(state.claudeCliVersion, undefined);
			assert.equal(state.agentSessions, undefined);
			assert.doesNotMatch(
				state.failureReason || "",
				/Claude Code is unavailable/,
			);
		},
	);
});

test("a configured Claude documentation phase runs through Claude and records its session", async (t) => {
	const directory = fs.mkdtempSync(
		path.join(os.tmpdir(), "eregion-docs-claude-"),
	);
	t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
	const { bin } = fakeClaude(directory);
	const { pi, ctx } = stubContext(directory);
	const state = {
		workflowName: "b",
		workflowId: "b",
		request: "r",
		runId: "run-docs-claude",
		planPath: "-",
		interactive: false,
		answers: [],
		questionRounds: 0,
		handoffs: [],
		iteration: 1,
		maxIterations: 1,
		status: "running",
		startedAt: 1,
		completedAt: null,
		activityLogPath: path.join(
			runDirectory(directory, "run-docs-claude"),
			"activity.jsonl",
		),
		eventCount: 0,
		agentExecutors: { documentation: "claude" },
		claudeOptions: { documentation: { permissionMode: "manual" } },
	} as unknown as WorkflowState;
	assert.ok(state.activityLogPath);
	fs.mkdirSync(path.dirname(state.activityLogPath), { recursive: true });
	await withEnv(
		{ CLAUDE_CODE_BIN: bin, CLAUDE_FAKE_PHASE: "documentation" },
		async () => {
			const handoff = await runDocumentationPhase(
				pi as never,
				ctx as never,
				state,
			);
			assert.equal(handoff.phase, "documentation");
			assert.equal(state.agentSessions?.documentation?.provider, "claude");
			assert.equal(state.agentSessions?.documentation?.status, "completed");
		},
	);
});

test("cleanup removes local Claude journals but keeps session IDs in state and never calls Claude", async (t) => {
	const directory = fs.mkdtempSync(
		path.join(os.tmpdir(), "eregion-claude-cleanup-"),
	);
	t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
	const runId = "run-claude-cleanup";
	const runDir = runDirectory(directory, runId);
	fs.mkdirSync(runDir, { recursive: true });
	fs.writeFileSync(path.join(runDir, "claude-builder.events.jsonl"), "{}\n");
	fs.writeFileSync(path.join(runDir, "claude-getDocs.events.jsonl"), "{}\n");
	fs.writeFileSync(path.join(runDir, "activity.jsonl"), "{}\n");
	const marker = path.join(directory, "claude-was-run");
	const bin = path.join(directory, "claude");
	fs.writeFileSync(bin, `#!/bin/sh\ntouch '${marker}'\n`);
	fs.chmodSync(bin, 0o755);
	const state = {
		workflowName: "pbt",
		request: "r",
		runId,
		planPath: "p",
		interactive: false,
		answers: [],
		questionRounds: 0,
		handoffs: [],
		iteration: 1,
		maxIterations: 1,
		status: "completed",
		startedAt: 1,
		completedAt: 2,
		agentSessions: {
			builder: {
				provider: "claude",
				role: "builder",
				sessionId: "11111111-1111-4111-8111-111111111111",
				updatedAt: 1,
			},
		},
	} as unknown as WorkflowState;
	await withEnv({ CLAUDE_CODE_BIN: bin }, async () => {
		const result = await cleanupRunResources(directory, state);
		assert.equal(result.sessionsRemoved, 2);
	});
	assert.equal(
		fs.existsSync(path.join(runDir, "claude-builder.events.jsonl")),
		false,
	);
	assert.equal(
		fs.existsSync(path.join(runDir, "claude-getDocs.events.jsonl")),
		false,
	);
	assert.equal(fs.existsSync(path.join(runDir, "activity.jsonl")), true);
	assert.equal(
		state.agentSessions?.builder?.sessionId,
		"11111111-1111-4111-8111-111111111111",
	);
	assert.equal(fs.existsSync(marker), false);
});

test("PBT/DPBT and review-independent orchestrators pass role execution and session persistence to every child", () => {
	const read = (name: string) =>
		fs.readFileSync(
			path.join(fixtureRoot, "extensions/eregion/one-for-all", name),
			"utf8",
		);
	const orchestrator = read("orchestrator.ts");
	assert.match(
		orchestrator,
		/const subagentExecution = \(role: SubagentRole\)\s*=>\s*executionForRole\(state, role\)/,
	);
	assert.match(orchestrator, /execution: subagentExecution\(agentName\)/);
	assert.match(orchestrator, /onSession: recordSession/);
	assert.match(orchestrator, /applyResolvedExecution\(/);
	const build = read("build-orchestrator.ts");
	assert.match(build, /execution: subagentExecution\(agentName\)/);
	assert.match(build, /applyResolvedExecution\(/);
	assert.match(
		read("documentation.ts"),
		/execution: executionForRole\(state, "documentation"\)/,
	);
});

test("resuming a run ignores provider overrides and keeps its persisted topology", async (t) => {
	const directory = fs.mkdtempSync(
		path.join(os.tmpdir(), "eregion-b-resume-overrides-"),
	);
	t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
	const { bin } = fakeClaude(directory);
	configuredProject(directory, {
		name: "b",
		workflow: "b",
		runner: "build",
		execution: { builder: "claude" },
	});
	const { pi, ctx } = stubContext(directory);
	await withEnv(
		{ CLAUDE_CODE_BIN: bin, CLAUDE_FAKE_PHASE: "build" },
		async () => {
			const initial = await runBuildWorkflow(
				pi as never,
				ctx as never,
				"make it",
				1,
				undefined,
				undefined,
				false,
				"b",
				undefined,
				false,
				undefined,
				{ default: "pi" },
			);
			assert.equal(
				initial.agentExecutors?.builder,
				"pi",
				"a new run honours the override",
			);
			initial.handoffs = [];
			initial.status = "failed";
			const resumed = await runBuildWorkflow(
				pi as never,
				ctx as never,
				"make it",
				1,
				undefined,
				initial,
				false,
				"b",
				undefined,
				false,
				undefined,
				{ default: "claude" },
			);
			assert.equal(
				resumed.agentExecutors?.builder,
				"pi",
				"a resume ignores overrides",
			);
		},
	);
});
