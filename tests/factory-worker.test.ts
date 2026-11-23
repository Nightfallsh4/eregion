import { expect } from "bun:test";
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import {
	mkdtempSync,
	mkdirSync,
	linkSync,
	readFileSync,
	rmSync,
	writeFileSync,
	existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import type { WorkerInvocation } from "../extensions/eregion/factory/contracts.js";
import factoryWorker from "../extensions/eregion/factory/worker-extension.js";
import {
	readWorkerCheckpoint,
	runRepoJob,
} from "../extensions/eregion/factory/worker.js";
import { runWorkflow } from "../extensions/eregion/one-for-all/orchestrator.js";
import {
	loadState,
	stateFilePath,
} from "../extensions/eregion/one-for-all/state.js";

const child = `
import fs from 'node:fs';
const last = process.argv.at(-1);
const invocation = last === '--factory-phase' ? JSON.parse(fs.readFileSync(0, 'utf8')) : undefined;
const task = invocation?.task ?? last;
if (invocation?.resources) fs.appendFileSync('phase-resources.ndjson', JSON.stringify({ agentPath: invocation.agentPath, model: invocation.model, tools: invocation.tools, ...invocation.resources }) + '\\n');
const log = (name) => fs.appendFileSync('calls', name + '\\n');
let output;
if (/Plan this request|Continue planning/.test(task)) {
  log('plan');
  if (!task.includes('Continue planning')) {
    output = { type: 'clarification_request', phase: 'plan', questions: [{ id: 'q1', question: 'Choose an option?', options: ['Option A'], allowFreeform: false }] };
  } else {
    const builderPlanPath = process.env.TEST_BUILD_PLAN, testerPlanPath = process.env.TEST_TEST_PLAN;
    if (!builderPlanPath || !testerPlanPath) process.exit(2);\n    for (const p of [builderPlanPath, testerPlanPath]) fs.writeFileSync(p, 'Implement or test the fixture.');
    output = { phase: 'plan', summary: 'planned', builderPlanPath, testerPlanPath, artifacts: [builderPlanPath, testerPlanPath].map(path => ({path, action: 'created'})) };
  }
} else if (task.includes('Test authoring iteration')) {
  log('author');
  output = { phase: 'test', testStage: 'authoring', summary: 'authored', testStrategy: 'test fixture', artifacts: [{ path: 'fixture.test.ts', action: 'created' }] };
} else if (task.includes('Verification iteration')) {
  log('verify');
  output = { phase: 'test', testStage: 'verification', summary: 'verified', status: 'pass', issues: [], testRuns: [{ name: 'fixture', command: 'true', exitCode: 0, status: 'pass', output: 'ok' }], commands: ['true'], testerPlanClearance: [{ id: 'fixture', evidence: 'command passed', status: 'passed' }] };
} else {
  log('build');
  output = { phase: 'build', summary: 'built', artifacts: [{ path: 'fixture.ts', action: 'created' }] };
}
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify(output) }] } }));
`;

function fixture(t: { after(fn: () => void): void }) {
	const cwd = mkdtempSync(join(tmpdir(), "factory-worker-"));
	const script = join(cwd, "fake.mjs");
	const prior = process.argv[1];
	const herdr = process.env.PBT_FLOW_HERDR;
	const claude = process.env.CLAUDE_CODE_BIN;
	process.env.PBT_FLOW_HERDR = "0";
	process.env.CLAUDE_CODE_BIN = "/usr/bin/false";
	t.after(() => {
		process.argv[1] = prior;
		if (herdr === undefined) delete process.env.PBT_FLOW_HERDR;
		else process.env.PBT_FLOW_HERDR = herdr;
		if (claude === undefined) delete process.env.CLAUDE_CODE_BIN;
		else process.env.CLAUDE_CODE_BIN = claude;
		delete process.env.TEST_BUILD_PLAN;
		delete process.env.TEST_TEST_PLAN;
		rmSync(cwd, { recursive: true, force: true });
	});
	writeFileSync(script, child);
	process.argv[1] = script;
	mkdirSync(join(cwd, ".pi"));
	writeFileSync(
		join(cwd, ".pi", "quality.json"),
		JSON.stringify({
			commands: { unit: "touch unpinned" },
			required: ["unit"],
		}),
	);
	const input: WorkerInvocation = {
		key: { projectId: "proj", repoId: "repo", taskId: "task", jobId: "job" },
		runId: "run-fixture",
		workspace: { branch: "factory/job", path: cwd, baseSha: "a".repeat(40) },
		options: {
			request: "create a fixture",
			qualityProfile: {
				commands: { unit: "touch pinned" },
				required: ["unit"],
				timeoutMs: 1000,
			},
		},
	};
	const model = { provider: "fake", id: "fake" };
	const pi = { appendEntry() {}, sendMessage() {} } as never;
	const ctx = {
		cwd,
		hasUI: false,
		modelRegistry: {
			find: () => model,
			hasConfiguredAuth: () => true,
			getAvailable: () => [model],
		},
		sessionManager: { getSessionFile: () => undefined },
		ui: {},
	} as never;
	function prepare() {
		const state = loadState(cwd, input.runId);
		assert.ok(state);
		process.env.TEST_BUILD_PLAN = state.builderPlanPath;
		process.env.TEST_TEST_PLAN = state.testerPlanPath;
		return state;
	}
	return {
		cwd,
		input,
		pi,
		ctx,
		prepare,
		worker: (job: WorkerInvocation, version: number) =>
			runRepoJob(job, { pi, ctx, version, phaseEntrypoint: script }),
	};
}

test("restart_recovers_saved_worker_checkpoint", async (t) => {
	const { cwd, input, worker } = fixture(t);
	const result = await worker(input, 1);
	expect(result.status).toBe("paused");
	expect(readWorkerCheckpoint(input, 1)).toEqual(result);
	expect(readWorkerCheckpoint(input, 2)).toBeNull();
	expect(readFileSync(join(cwd, "calls"), "utf8")).toBe("plan\n");
});

test("resume_uses_same_pbt_run_and_validated_answers", async (t) => {
	const { cwd, input, worker, prepare } = fixture(t);
	const paused = await worker(input, 1);
	if (paused.status !== "paused")
		throw new Error(JSON.stringify(loadState(cwd, input.runId)));
	const state = prepare();
	// Engine files are untrusted: neither an executor override nor a guessed
	// historical answer persists authority across worker attempts.
	writeFileSync(
		stateFilePath(cwd, input.runId),
		JSON.stringify({
			...state,
			agentExecutors: { planner: "claude" },
			answers: [{ questionId: "injected", answer: "Unapproved", round: 1 }],
		}),
	);
	const response = {
		key: input.key,
		runId: input.runId,
		checkpointId: paused.checkpointId,
		answers: { q1: "Option A" },
	};
	expect(
		await worker(
			{
				...input,
				response: { ...response, key: { ...input.key, taskId: "another" } },
			},
			2,
		),
	).toEqual({ status: "failed" });
	expect(await worker({ ...input, response }, 2)).toEqual({
		status: "completed",
	});
	expect(loadState(cwd, input.runId)).toMatchObject({
		builderPlanPath: state.builderPlanPath,
		runId: input.runId,
		answers: [{ questionId: "q1", answer: "Option A" }],
	});
	expect(
		readFileSync(join(cwd, "calls"), "utf8").match(/^plan$/gm),
	).toHaveLength(2);
	expect(existsSync(join(cwd, "pinned"))).toBe(true);
	expect(existsSync(join(cwd, "unpinned"))).toBe(false);
});

test("a paused factory run gives the resumed phase the same pinned resources", async (t) => {
	const { cwd, input, worker, prepare } = fixture(t);
	const planner = {
		agentId: "planner-interactive",
		revision: 3,
		policyVersion: 2,
		digest: "planner-fixture",
		systemPrompt: "Resume with this exact planner guidance.",
		model: "fake/pinned",
		skills: [{ id: "pbt", digest: "installed-pbt" }],
		tools: ["read"],
	} as const;
	input.options.workflow = "pbt-interactive";
	input.options.agentProfiles = {
		protocol: 1,
		workflow: "pbt-interactive",
		profiles: {
			"planner-interactive": {
				...planner,
				skills: [...planner.skills],
				tools: [...planner.tools],
			},
			builder: { ...planner, agentId: "builder", skills: [], tools: ["write"] },
			tester: { ...planner, agentId: "tester", skills: [], tools: ["read"] },
		},
	};
	const paused = await worker(input, 1);
	expect(paused.status).toBe("paused");
	if (paused.status !== "paused") throw new Error("Planner did not pause");
	prepare();
	expect(
		await worker(
			{
				...input,
				response: {
					key: input.key,
					runId: input.runId,
					checkpointId: paused.checkpointId,
					answers: { q1: "Option A" },
				},
			},
			2,
		),
	).toEqual({ status: "completed" });
	const invocations = readFileSync(join(cwd, "phase-resources.ndjson"), "utf8")
		.trim()
		.split("\n")
		.map((row) => JSON.parse(row));
	const plannerCalls = invocations.filter((call) =>
		call.agentPath.endsWith("/planner-interactive.md"),
	);
	expect(plannerCalls).toHaveLength(2);
	for (const call of plannerCalls)
		expect(call).toMatchObject({
			protocol: 1,
			model: "fake/pinned",
			tools: ["read"],
			systemPrompt: "Resume with this exact planner guidance.",
			skills: [{ id: "pbt", digest: "installed-pbt" }],
		});
});

test("factory_missing_prompt_answer_never_becomes_assumption", async (t) => {
	const { cwd, input, worker } = fixture(t);
	await worker(input, 1);
	expect(await worker(input, 2)).toEqual({ status: "failed" });
	expect(loadState(cwd, input.runId)).toMatchObject({
		status: "awaiting-clarification",
		answers: [],
	});
	expect(readFileSync(join(cwd, "calls"), "utf8")).toBe("plan\n");
});

test("quality_profile_is_pinned", async (t) => {
	const { cwd, input, worker } = fixture(t);
	rmSync(join(cwd, ".pi", "quality.json"));
	expect((await worker(input, 1)).status).toBe("paused");
	expect(loadState(cwd, input.runId)?.qualityProfile).toEqual({
		commands: { unit: "touch pinned" },
		required: ["unit"],
	});
});

test("factory denies raw tool permission despite a project whitelist", (t) => {
	const { cwd, ctx } = fixture(t);
	const outside = `${cwd}-outside`;
	writeFileSync(
		join(cwd, ".pi", "guardrails.json"),
		JSON.stringify({ whitelist: [outside] }),
	);
	let toolCall:
		| ((
				event: { toolName: string; input: { path: string } },
				context: unknown,
		  ) => unknown)
		| undefined;
	const argv = process.argv;
	process.argv = [argv[0], argv[1], "--factory-phase"];
	try {
		factoryWorker({
			on: (event: string, callback: typeof toolCall) => {
				if (event === "tool_call") toolCall = callback;
			},
		} as never);
	} finally {
		process.argv = argv;
	}
	expect(
		toolCall?.(
			{ toolName: "read", input: { path: join(outside, "fixture") } },
			ctx,
		),
	).toMatchObject({ block: true });
});

test("hosted Get-Docs cannot write through a hard link to a file outside its library", (t) => {
	const { cwd, ctx } = fixture(t);
	const docs = join(cwd, "docs", "library");
	mkdirSync(docs, { recursive: true });
	writeFileSync(join(cwd, "other.md"), "outside the library");
	linkSync(join(cwd, "other.md"), join(docs, "linked.md"));
	const argv = process.argv;
	const original = {
		EREGION_FACTORY_DOCS_DIRECTORY: process.env.EREGION_FACTORY_DOCS_DIRECTORY,
		EREGION_FACTORY_PHASE_TOOLS: process.env.EREGION_FACTORY_PHASE_TOOLS,
	};
	const check = {
		toolCall: (
			_event: { toolName: string; input: { path: string } },
			_ctx: unknown,
		): unknown => undefined,
	};
	try {
		process.argv = [argv[0], argv[1], "--factory-hosted-phase"];
		process.env.EREGION_FACTORY_DOCS_DIRECTORY = docs;
		process.env.EREGION_FACTORY_PHASE_TOOLS = '["write"]';
		factoryWorker({
			on: (event: string, callback: typeof check.toolCall) => {
				if (event === "tool_call") check.toolCall = callback;
			},
		} as never);
		expect(
			check.toolCall(
				{ toolName: "write", input: { path: "docs/library/new.md" } },
				ctx,
			),
		).toBeUndefined();
		expect(
			check.toolCall(
				{ toolName: "write", input: { path: "docs/library/linked.md" } },
				ctx,
			),
		).toMatchObject({ block: true });
		expect(
			check.toolCall(
				{ toolName: "write", input: { path: "docs/library/lin\u00a0ked.md" } },
				ctx,
			),
		).toMatchObject({ block: true });
	} finally {
		process.argv = argv;
		for (const key of [
			"EREGION_FACTORY_DOCS_DIRECTORY",
			"EREGION_FACTORY_PHASE_TOOLS",
		] as const) {
			const previous = original[key];
			if (previous === undefined) delete process.env[key];
			else process.env[key] = previous;
		}
	}
});

test("ordinary_pi_clarification_unchanged", async (t) => {
	const { input, pi, ctx } = fixture(t);
	// Stop at the second planner dispatch: the original headless path must have
	// consumed one explicitly unresolved answer, not left a factory checkpoint.
	const result = await runWorkflow(pi, ctx, input.options.request, true, 1);
	expect(result.answers).toEqual([
		expect.objectContaining({ unresolved: true, questionId: "q1" }),
	]);
	expect(result.factory).toBeUndefined();
});
