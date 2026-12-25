import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runReviewWorkflow } from "../extensions/eregion/one-for-all/review-orchestrator.js";
import {
	validateReviewFinalizeHandoff,
	validateReviewHandoff,
} from "../extensions/eregion/one-for-all/handoffs.js";
import {
	buildReviewFinalizeTask,
	buildReviewTask,
} from "../extensions/eregion/one-for-all/prompts.js";
import { runDirectory } from "../extensions/eregion/one-for-all/state.js";
import type {
	PhaseHandoff,
	WorkflowState,
} from "../extensions/eregion/one-for-all/types.js";

const projectRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);
const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
		cwd,
		encoding: "utf8",
	}).trim();

/**
 * A scripted fake Claude CLI. CLAUDE_REVIEW_SCRIPT maps a role (derived from the appended agent file)
 * to its ordered turns. A turn may ask for a Bash permission, and `commit` makes a real commit.
 */
function fakeClaude(directory: string): { bin: string; calls: string } {
	const bin = path.join(directory, "fake-claude.mjs");
	const calls = path.join(directory, "claude-calls.jsonl");
	fs.writeFileSync(
		bin,
		`#!/usr/bin/env node
import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
import * as path from "node:path";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("2.1.310-fake"); process.exit(0); }
const role = path.basename(args[args.indexOf("--append-system-prompt-file") + 1], ".md");
const id = args[args.indexOf("--resume") + 1] || args[args.indexOf("--session-id") + 1];
const log = ${JSON.stringify(calls)};
const index = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\\n").filter(Boolean).map((line) => JSON.parse(line)).filter((call) => call.role === role).length : 0;
const turn = JSON.parse(fs.readFileSync(process.env.CLAUDE_REVIEW_SCRIPT, "utf8"))[role][index];
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
let buffer = "";
let started = false;
function finish(denied) {
	const out = { ...turn.handoff };
	if (turn.commit && !denied) {
		if (turn.commit !== "none") execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-m", "review"], { cwd: process.cwd() });
		const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: process.cwd(), encoding: "utf8" }).trim();
		out.commitSha = turn.commit === "mismatch" ? "0".repeat(40) : head;
	}
	send({ type: "result", subtype: "success", session_id: id, result: JSON.stringify(out), structured_output: out, is_error: false });
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	const lines = buffer.split("\\n");
	buffer = lines.pop() || "";
	for (const line of lines) {
		if (!line.trim()) continue;
		const frame = JSON.parse(line);
		if (frame.type === "user" && !started) {
			started = true;
			fs.appendFileSync(log, JSON.stringify({ role, args, task: frame.message.content }) + "\\n");
			if (turn.permission) send({ type: "control_request", request_id: "p1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: turn.permission } } });
			else finish(false);
		} else if (frame.type === "control_response") {
			finish(frame.response?.response?.behavior !== "allow");
		}
	}
});
`,
	);
	fs.chmodSync(bin, 0o755);
	return { bin, calls };
}

const build = {
	phase: "build",
	iteration: 1,
	summary: "built",
	artifacts: [],
	decisions: [],
};
const quality = [{ command: "ok", exitCode: 0, stdout: "ok", stderr: "" }];
const review = (overrides: Record<string, unknown> = {}) => ({
	phase: "review",
	iteration: 1,
	summary: "reviewed",
	status: "pass",
	artifacts: [],
	decisions: [],
	issues: [],
	testRuns: quality,
	reviewedAcceptanceCriteria: ["Feature works — verified"],
	gitDiffSummary: "a.txt | 1 +",
	...overrides,
});
const finalize = (overrides: Record<string, unknown> = {}) => ({
	phase: "review-finalize",
	iteration: 1,
	summary: "committed",
	artifacts: [],
	decisions: [],
	...overrides,
});
const COMMIT_COMMAND =
	"git add -- a.txt && git commit -m 'review: approve feature'";

interface Scenario {
	reviewer: Array<{
		handoff: Record<string, unknown>;
		permission?: string;
		commit?: "head" | "mismatch" | "none";
	}>;
	qualityCommand?: string;
	choice?: string | undefined;
}

async function runScenario(
	t: { after(fn: () => void): void },
	scenario: Scenario,
) {
	const directory = fs.mkdtempSync(
		path.join(os.tmpdir(), "eregion-claude-review-"),
	);
	t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
	git(directory, "init", "-q");
	fs.writeFileSync(path.join(directory, "a.txt"), "one\n");
	fs.mkdirSync(path.join(directory, ".pi"), { recursive: true });
	fs.writeFileSync(
		path.join(directory, ".pi", "quality.json"),
		JSON.stringify({
			commands: { ok: scenario.qualityCommand ?? "true" },
			required: ["ok"],
		}),
	);
	git(directory, "add", "-A");
	git(directory, "commit", "-q", "-m", "initial");
	const baseline = git(directory, "rev-parse", "HEAD");
	const planPath = path.join("acache", "plans", "plan-feature.md");
	fs.mkdirSync(path.join(directory, "acache", "plans"), { recursive: true });
	fs.writeFileSync(
		path.join(directory, planPath),
		"# Plan\n\n## Acceptance Criteria\n\n- Feature works\n",
	);
	const script = path.join(directory, "script.json");
	fs.writeFileSync(
		script,
		JSON.stringify({ builder: [build], reviewer: scenario.reviewer }),
	);
	const { bin, calls } = fakeClaude(directory);
	const prompts: string[] = [];
	const ui = new Proxy(
		{
			select: async (title: string) => {
				prompts.push(title);
				return "choice" in scenario ? scenario.choice : "Allow this once";
			},
		} as Record<string, unknown>,
		{ get: (target, key: string) => target[key] ?? (() => undefined) },
	);
	const ctx = {
		cwd: directory,
		hasUI: true,
		mode: "tui",
		modelRegistry: {
			find: () => undefined,
			hasConfiguredAuth: () => false,
			getAvailable: () => [],
		},
		sessionManager: { getSessionFile: () => undefined },
		ui,
	};
	const pi = { appendEntry() {}, sendMessage() {} };
	const runDir = runDirectory(directory, "run-claude-review");
	fs.mkdirSync(runDir, { recursive: true });
	const plan: PhaseHandoff = {
		phase: "plan",
		iteration: 1,
		summary: "plan",
		artifacts: [{ path: planPath, action: "created", description: "plan" }],
		decisions: [],
		builderPlanPath: planPath,
		completedAt: 1,
	} as PhaseHandoff;
	const state = {
		workflowName: "pbr",
		workflowId: "pbr-simple",
		request: "add feature",
		runId: "run-claude-review",
		planPath,
		builderPlanPath: planPath,
		interactive: false,
		answers: [],
		questionRounds: 0,
		handoffs: [plan],
		iteration: 0,
		iterationCycle: 0,
		maxIterations: 1,
		status: "running",
		phase: "plan",
		startedAt: 1,
		completedAt: null,
		activityLogPath: path.join(runDir, "activity.jsonl"),
		eventCount: 0,
		agentExecutors: {
			designer: "pi",
			planner: "pi",
			builder: "claude",
			tester: "pi",
			reviewer: "claude",
			documentation: "pi",
			getDocs: "pi",
		},
		claudeOptions: {
			builder: { permissionMode: "manual" },
			reviewer: { permissionMode: "manual" },
		},
	} as unknown as WorkflowState;
	const previous = {
		CLAUDE_CODE_BIN: process.env.CLAUDE_CODE_BIN,
		CLAUDE_REVIEW_SCRIPT: process.env.CLAUDE_REVIEW_SCRIPT,
		PBT_FLOW_HERDR: process.env.PBT_FLOW_HERDR,
	};
	Object.assign(process.env, {
		CLAUDE_CODE_BIN: bin,
		CLAUDE_REVIEW_SCRIPT: script,
		PBT_FLOW_HERDR: "off",
	});
	try {
		const result = await runReviewWorkflow(
			pi as never,
			ctx as never,
			"add feature",
			false,
			1,
			undefined,
			state,
		);
		const log = fs.existsSync(calls)
			? fs
					.readFileSync(calls, "utf8")
					.trim()
					.split("\n")
					.filter(Boolean)
					.map(
						(line) =>
							JSON.parse(line) as {
								role: string;
								args: string[];
								task: string;
							},
					)
			: [];
		return {
			state: result,
			directory,
			baseline,
			head: git(directory, "rev-parse", "HEAD"),
			reviewerCalls: log.filter((call) => call.role === "reviewer"),
			prompts,
		};
	} finally {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];

test("a Claude review is read-only first, then the same session finalizes the commit after Pi's quality gate", async (t) => {
	const run = await runScenario(t, {
		reviewer: [
			{ handoff: review() },
			{ handoff: finalize(), permission: COMMIT_COMMAND, commit: "head" },
		],
	});
	assert.equal(run.state.status, "completed", run.state.failureReason ?? "");
	assert.equal(run.reviewerCalls.length, 2);
	const [first, second] = run.reviewerCalls;
	assert.equal(flag(first?.args, "--permission-mode"), "plan");
	assert.ok(first?.args.includes("--session-id"));
	assert.match(first?.task, /Do not (stage|commit)|must not commit/i);
	assert.doesNotMatch(first?.task, /under the reviewer commit exception/);
	assert.equal(flag(second?.args, "--permission-mode"), "manual");
	assert.equal(
		flag(second?.args, "--resume"),
		flag(first?.args, "--session-id"),
	);
	assert.match(second?.task, /review-finalize/);
	assert.equal(
		run.prompts.length,
		1,
		"the finalization commit goes through the visible permission bridge",
	);
	assert.match(run.prompts[0] ?? "", /git commit/);
	assert.notEqual(run.head, run.baseline);
	assert.equal(run.state.reviewCommitSha, run.head);
	assert.deepEqual(
		run.state.handoffs
			.filter((h) => h.phase === "review" || h.phase === "review-finalize")
			.map((h) => h.phase),
		["review", "review-finalize"],
	);
	assert.equal(
		run.state.handoffs.find((h) => h.phase === "review")?.commitSha,
		undefined,
	);
	assert.ok(run.state.qualityRuns?.some((q) => q.stage === "final-review"));
});

test("a passing Claude first turn that already reports a commit SHA is rejected before any quality or finalize step", async (t) => {
	const run = await runScenario(t, {
		reviewer: [{ handoff: review({ commitSha: "abcdef1" }) }],
	});
	assert.equal(run.state.status, "failed");
	assert.match(run.state.failureReason || "", /commit/i);
	assert.equal(run.reviewerCalls.length, 1);
	assert.equal(run.state.reviewCommitSha, undefined);
	assert.equal(run.head, run.baseline);
	assert.equal(run.state.qualityRuns?.length ?? 0, 0);
});

test("failed Pi final quality after a passing Claude review sends no finalize turn and never checks HEAD", async (t) => {
	const run = await runScenario(t, {
		qualityCommand: "false",
		reviewer: [
			{ handoff: review() },
			{ handoff: finalize(), permission: COMMIT_COMMAND, commit: "head" },
		],
	});
	assert.equal(run.state.status, "failed");
	assert.match(run.state.failureReason || "", /quality/i);
	assert.equal(run.reviewerCalls.length, 1);
	assert.equal(run.prompts.length, 0);
	assert.equal(run.head, run.baseline);
	assert.equal(run.state.reviewCommitSha, undefined);
});

test("a failed Claude review never runs quality, finalizes, or commits", async (t) => {
	const failed = review({
		status: "fail",
		issues: [
			{
				id: "review-1",
				description: "Missing test",
				test: "tests/a.test.ts",
				severity: "error",
			},
		],
	});
	const run = await runScenario(t, { reviewer: [{ handoff: failed }] });
	assert.equal(run.state.status, "max-iterations-reached");
	assert.equal(run.reviewerCalls.length, 1);
	assert.equal(run.head, run.baseline);
	assert.equal(run.state.reviewCommitSha, undefined);
	assert.equal(run.state.qualityRuns?.length ?? 0, 0);
});

test("malformed finalize output reports no commit success", async (t) => {
	const run = await runScenario(t, {
		reviewer: [
			{ handoff: review() },
			{ handoff: finalize(), permission: COMMIT_COMMAND, commit: "none" },
		],
	});
	// The finalize reply carries HEAD's baseline SHA because nothing was committed.
	assert.equal(run.state.status, "failed");
	assert.equal(run.state.reviewCommitSha, undefined);
	const missing = await runScenario(t, {
		reviewer: [
			{ handoff: review() },
			{ handoff: { ...finalize(), phase: "review" } },
		],
	});
	assert.equal(missing.state.status, "failed");
	assert.match(missing.state.failureReason || "", /commit/i);
	assert.equal(missing.state.reviewCommitSha, undefined);
	assert.equal(missing.head, missing.baseline);
});

test("a denied or unanswered staging/commit permission reports no commit success", async (t) => {
	for (const choice of ["Reject", undefined]) {
		const run = await runScenario(t, {
			choice,
			reviewer: [
				{ handoff: review() },
				{ handoff: finalize(), permission: COMMIT_COMMAND, commit: "head" },
			],
		});
		assert.equal(run.state.status, "failed", String(choice));
		assert.equal(run.state.reviewCommitSha, undefined);
		assert.equal(run.head, run.baseline);
		assert.equal(run.prompts.length, 1);
	}
});

test("a finalize SHA that differs from HEAD, or equals the baseline, is not a commit success", async (t) => {
	const mismatch = await runScenario(t, {
		reviewer: [
			{ handoff: review() },
			{ handoff: finalize(), permission: COMMIT_COMMAND, commit: "mismatch" },
		],
	});
	assert.equal(mismatch.state.status, "failed");
	assert.match(mismatch.state.failureReason || "", /HEAD/);
	assert.equal(mismatch.state.reviewCommitSha, undefined);
	const unchanged = await runScenario(t, {
		reviewer: [
			{ handoff: review() },
			{ handoff: finalize(), permission: COMMIT_COMMAND, commit: "none" },
		],
	});
	assert.equal(unchanged.state.status, "failed");
	assert.match(unchanged.state.failureReason || "", /HEAD/);
	assert.equal(unchanged.state.reviewCommitSha, undefined);
});

test("review handoff validation separates the Claude no-commit review from the finalize handoff", () => {
	const handoff = review({ completedAt: 1 }) as unknown as PhaseHandoff;
	assert.throws(() => validateReviewHandoff(handoff), /commit/i);
	assert.doesNotThrow(() =>
		validateReviewHandoff(handoff, { requireCommit: false }),
	);
	assert.throws(
		() =>
			validateReviewHandoff(
				{ ...handoff, commitSha: "abc1234" },
				{ requireCommit: false },
			),
		/commit/i,
	);
	assert.doesNotThrow(() =>
		validateReviewFinalizeHandoff({
			...finalize({ commitSha: "abc1234" }),
			completedAt: 1,
		} as unknown as PhaseHandoff),
	);
	assert.throws(
		() =>
			validateReviewFinalizeHandoff({
				...finalize(),
				completedAt: 1,
			} as unknown as PhaseHandoff),
		/commit/i,
	);
	assert.throws(
		() =>
			validateReviewFinalizeHandoff({
				...finalize({ commitSha: "abc1234" }),
				phase: "review",
				completedAt: 1,
			} as unknown as PhaseHandoff),
		/review-finalize/,
	);
});

test("Claude review prompts forbid committing; the Pi review prompt keeps its commit exception", () => {
	const buildHandoff = { ...build, completedAt: 1 } as unknown as PhaseHandoff;
	const pi = buildReviewTask("req", "plan.md", buildHandoff, 1, { ok: "true" });
	assert.match(pi, /reviewer commit exception/);
	assert.match(pi, /commitSha on pass/);
	const claude = buildReviewTask(
		"req",
		"plan.md",
		buildHandoff,
		1,
		{ ok: "true" },
		[],
		{ claudeReadOnly: true },
	);
	assert.doesNotMatch(claude, /reviewer commit exception|commitSha on pass/);
	assert.match(claude, /do not stage or commit/i);
	assert.match(claude, /omit commitSha/i);
	const finalizeTask = buildReviewFinalizeTask({
		...review(),
		completedAt: 1,
	} as unknown as PhaseHandoff);
	assert.match(finalizeTask, /phase=review-finalize/);
	assert.match(finalizeTask, /git add -- .*git commit/);
	assert.match(finalizeTask, /commitSha/);
	assert.match(finalizeTask, /do not edit|never modify/i);
});

test("an isolated review leaves quality execution and commit to the coordinator", () => {
	const task = buildReviewTask(
		"req",
		"plan.md",
		{ ...build, completedAt: 1 } as PhaseHandoff,
		1,
		{ ok: "bun run project-check" },
		[],
		{ isolatedQuality: true },
	);
	assert.match(task, /do not run project commands/i);
	assert.match(task, /coordinator.*quality/i);
	assert.match(task, /do not stage or commit/i);
	assert.match(task, /omit testRuns and commitSha/i);
	assert.doesNotMatch(task, /bun run project-check|separate finalization turn/);
});

test("the Pi reviewer path keeps its plan-only commit exception and one-turn commit check", () => {
	const source = fs.readFileSync(
		path.join(
			projectRoot,
			"extensions/eregion/one-for-all/review-orchestrator.ts",
		),
		"utf8",
	);
	assert.match(source, /planOnly: true,\s*reviewerCommitException: true/);
	assert.match(
		source,
		/Reviewer commit was not created or does not match HEAD/,
	);
});
