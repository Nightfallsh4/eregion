import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { buildClaudeSubagentArgs, runClaudeSubagent } from "../extensions/eregion/one-for-all/claude-subagent.js";

function fixturePath(): string {
	return path.join(path.dirname(new URL(import.meta.url).pathname), "claude-fixture.mjs");
}

function options(cwd: string, sessionId?: string) {
	const events: any[] = [];
	const sessions: any[] = [];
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
			onProgress: (event: unknown) => events.push(event),
			onSession: (session: unknown) => sessions.push(session),
			execution: { executor: "claude" as const, claude: { model: "sonnet", effort: "high", permissionMode: "manual" }, ...(sessionId ? { session: { provider: "claude" as const, role: "builder" as const, sessionId, updatedAt: 1 } } : {}) },
		},
	};
}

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
		assert.deepEqual(JSON.parse(firstResult.output), { phase: "build", summary: "fixture handoff" });
		assert.ok(first.events.some((event) => event.kind === "assistant"));
		assert.ok(first.events.some((event) => event.kind === "tool-start" && event.toolName === "Read"));
		assert.ok(first.events.some((event) => event.kind === "tool-end" && event.toolName === "Read"));
		const session = first.sessions.at(-1)!;
		assert.equal(session.provider, "claude");
		assert.match(session.sessionId, /^[0-9a-f-]{36}$/i);

		const resumed = options(cwd, session.sessionId);
		const resumedResult = await runClaudeSubagent(resumed.options);
		assert.equal(resumedResult.exitCode, 0);
		assert.equal(resumed.sessions.at(-1).sessionId, session.sessionId);
		assert.match(fs.readFileSync(path.join(cwd, "claude-builder.events.jsonl"), "utf8"), /fixture handoff/);
	} finally {
		if (previous === undefined) delete process.env.CLAUDE_CODE_BIN;
		else process.env.CLAUDE_CODE_BIN = previous;
	}
});
