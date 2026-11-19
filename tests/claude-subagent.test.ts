import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
	buildClaudeSubagentArgs,
	createClaudeProfilePrompt,
	runClaudeSubagent,
	type ClaudeSubagentOptions,
} from "../extensions/eregion/one-for-all/claude-subagent.js";
import { createClaudePhaseLifecycle } from "../extensions/eregion/one-for-all/claude-phase-lifecycle.js";
import { requireHandoff } from "../extensions/eregion/one-for-all/handoffs.js";
import type { AgentSessionRecord } from "../extensions/eregion/one-for-all/execution.js";
import type {
	ProgressEvent,
	WorkflowState,
} from "../extensions/eregion/one-for-all/types.js";

function workflowState(): WorkflowState {
	return {
		workflowName: "b",
		request: "return a build handoff",
		runId: "run-claude-lifecycle",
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
	};
}

function fixturePath(): string {
	return path.join(
		path.dirname(new URL(import.meta.url).pathname),
		"claude-fixture.mjs",
	);
}

function options(
	cwd: string,
	sessionId?: string,
): {
	events: ProgressEvent[];
	sessions: AgentSessionRecord[];
	options: ClaudeSubagentOptions;
} {
	const events: ProgressEvent[] = [];
	const sessions: AgentSessionRecord[] = [];
	return {
		events,
		sessions,
		options: {
			cwd,
			agentPath: path.join(cwd, "agent.md"),
			task: "return a build handoff",
			signal: new AbortController().signal,
			agentName: "builder",
			phase: "build",
			activityLogPath: path.join(cwd, "activity.jsonl"),
			onProgress: (event: ProgressEvent) => events.push(event),
			onSession: (session: AgentSessionRecord) => sessions.push(session),
			execution: {
				executor: "claude" as const,
				claude: {
					model: "sonnet",
					effort: "high",
					permissionMode: "manual",
				} as const,
				...(sessionId
					? {
							session: {
								provider: "claude" as const,
								role: "builder" as const,
								sessionId,
								updatedAt: 1,
							},
						}
					: {}),
			},
		},
	};
}

test("creates a private role prompt usable by interactive and streamed children and cleans it up", (t) => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "claude-profile-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const agentPath = path.join(cwd, "builder.md");
	fs.writeFileSync(agentPath, "Builder agent instructions");
	const artifact = createClaudeProfilePrompt({
		cwd,
		agentPath,
		role: "builder",
		directory: cwd,
	});
	const text = fs.readFileSync(artifact.path, "utf8");
	assert.match(text, /Builder agent instructions/);
	assert.match(text, /Eregion role profile: builder/);
	assert.match(text, /not protected by Pi's runtime MCP gate/);
	artifact.cleanup();
	assert.equal(fs.existsSync(artifact.path), false);
});

test("builds a foreground streamed Claude invocation without unsafe switches", () => {
	const args = buildClaudeSubagentArgs({
		agentPath: "agents/builder.md",
		taskSchema: { type: "object" },
		sessionId: "11111111-1111-4111-8111-111111111111",
		claude: { model: "sonnet", effort: "high", permissionMode: "manual" },
	});
	assert.ok(args.includes("--print"));
	assert.ok(args.includes("--input-format"));
	assert.ok(args.includes("stream-json"));
	assert.ok(args.includes("--permission-prompts"));
	assert.ok(args.includes("host"));
	assert.ok(args.includes("--session-id"));
	assert.ok(args.includes("--append-system-prompt-file"));
	assert.ok(!args.includes("--bare"));
	assert.ok(!args.includes("--safe-mode"));
	assert.ok(!args.includes("--dangerously-skip-permissions"));
});

test("streams Claude progress, persists its generated session, and resumes it", async (t) => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "eregion-claude-runner-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	fs.writeFileSync(path.join(cwd, "agent.md"), "You are a test agent.");
	const previous = process.env.CLAUDE_CODE_BIN;
	fs.chmodSync(fixturePath(), 0o755);
	process.env.CLAUDE_CODE_BIN = fixturePath();
	try {
		const first = options(cwd);
		const firstResult = await runClaudeSubagent(first.options);
		assert.equal(firstResult.exitCode, 0);
		assert.deepEqual(JSON.parse(firstResult.output), {
			phase: "build",
			summary: "fixture handoff",
		});
		assert.ok(first.events.some((event) => event.kind === "assistant"));
		assert.ok(
			first.events.some(
				(event) => event.kind === "tool-start" && event.toolName === "Read",
			),
		);
		assert.ok(
			first.events.some(
				(event) => event.kind === "tool-end" && event.toolName === "Read",
			),
		);
		const session = first.sessions.at(-1);
		assert.ok(session?.sessionId);
		assert.equal(session.provider, "claude");
		assert.match(session.sessionId, /^[0-9a-f-]{36}$/i);

		const resumed = options(cwd, session.sessionId);
		const resumedResult = await runClaudeSubagent(resumed.options);
		assert.equal(resumedResult.exitCode, 0);
		assert.equal(resumed.sessions.at(-1)?.sessionId, session.sessionId);
		assert.match(
			fs.readFileSync(path.join(cwd, "claude-builder.events.jsonl"), "utf8"),
			/fixture handoff/,
		);
	} finally {
		if (previous === undefined) delete process.env.CLAUDE_CODE_BIN;
		else process.env.CLAUDE_CODE_BIN = previous;
	}
});

test("records a host Claude handoff as validated and completed only after the workflow accepts it", async (t) => {
	const cwd = fs.mkdtempSync(
		path.join(os.tmpdir(), "eregion-claude-lifecycle-"),
	);
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	fs.writeFileSync(path.join(cwd, "agent.md"), "You are a test agent.");
	const previous = process.env.CLAUDE_CODE_BIN;
	fs.chmodSync(fixturePath(), 0o755);
	process.env.CLAUDE_CODE_BIN = fixturePath();
	try {
		const workflow = workflowState();
		const lifecycle = createClaudePhaseLifecycle(workflow, () => {});
		const invocation = options(cwd);
		invocation.options.claudeLifecycle = lifecycle;
		const result = await runClaudeSubagent(invocation.options);
		const turn = Object.values(workflow.claudePhaseTurns || {})[0];
		assert.ok(turn);
		assert.equal(turn.state, "handoff-written");
		assert.equal(turn.submissionCount, 1);
		requireHandoff(result, "build", 1);
		assert.equal(
			workflow.claudePhaseTurns?.[turn.phaseTurnId]?.state,
			"completed",
		);
	} finally {
		if (previous === undefined) delete process.env.CLAUDE_CODE_BIN;
		else process.env.CLAUDE_CODE_BIN = previous;
	}
});

test("does not replay a persisted submitted host Claude phase", async (t) => {
	const cwd = fs.mkdtempSync(
		path.join(os.tmpdir(), "eregion-claude-no-replay-"),
	);
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	fs.writeFileSync(path.join(cwd, "agent.md"), "You are a test agent.");
	const previous = process.env.CLAUDE_CODE_BIN;
	fs.chmodSync(fixturePath(), 0o755);
	process.env.CLAUDE_CODE_BIN = fixturePath();
	try {
		const workflow = workflowState();
		const lifecycle = createClaudePhaseLifecycle(workflow, () => {});
		const prepared = lifecycle.prepare({
			role: "builder",
			phase: "build",
			task: "return a build handoff",
			mode: "host-streamed",
		});
		lifecycle.transition(prepared.turn.phaseTurnId, "Claude-started");
		lifecycle.transition(prepared.turn.phaseTurnId, "phase-prompt-submitted");
		const invocation = options(cwd);
		invocation.options.claudeLifecycle = lifecycle;
		const result = await runClaudeSubagent(invocation.options);
		assert.notEqual(result.exitCode, 0);
		assert.match(
			result.errorMessage || "",
			/already submitted|cannot be recovered|not replayed/i,
		);
		assert.equal(
			workflow.claudePhaseTurns?.[prepared.turn.phaseTurnId]?.state,
			"stopped",
		);
		assert.equal(
			workflow.claudePhaseTurns?.[prepared.turn.phaseTurnId]?.submissionCount,
			1,
		);
	} finally {
		if (previous === undefined) delete process.env.CLAUDE_CODE_BIN;
		else process.env.CLAUDE_CODE_BIN = previous;
	}
});
