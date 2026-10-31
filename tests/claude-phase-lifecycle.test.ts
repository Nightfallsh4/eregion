import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorkflowState } from "../extensions/eregion/one-for-all/types.js";

type LifecycleApi =
	typeof import("../extensions/eregion/one-for-all/claude-phase-lifecycle.js");

async function lifecycleApi(): Promise<LifecycleApi> {
	const api = await import(
		"../extensions/eregion/one-for-all/claude-phase-lifecycle.js"
	).catch(() => undefined);
	assert.ok(api, "Claude phase lifecycle module must exist");
	return api;
}

function state(): WorkflowState {
	return {
		workflowName: "b",
		request: "implement it",
		runId: "run-phase-lifecycle",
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

const input = {
	role: "builder" as const,
	phase: "build-1",
	task: "implement it",
	mode: "host-streamed" as const,
};

test("hashes the exact phase task with SHA-256", async () => {
	const { taskHash } = await lifecycleApi();
	assert.equal(
		taskHash("implement it"),
		"99f74dcc8332d70a6d59bb358367a5f9a44997eba869ecea5045e5f7bfddd1f4",
	);
	assert.notEqual(taskHash("implement it"), taskHash("implement it again"));
});

test("creates one hash-addressed host-streamed turn and permits exactly one submission", async () => {
	const { createClaudePhaseLifecycle, taskHash } = await lifecycleApi();
	const workflow = state();
	let persisted = 0;
	const lifecycle = createClaudePhaseLifecycle(workflow, () => {
		persisted++;
	});

	const prepared = lifecycle.prepare(input);
	assert.equal(prepared.action, "submit");
	assert.equal(prepared.turn.state, "terminal-ready");
	assert.equal(prepared.turn.taskHash, taskHash(input.task));
	assert.equal(prepared.turn.submissionCount, 0);

	lifecycle.transition(prepared.turn.phaseTurnId, "Claude-started");
	const submitted = lifecycle.transition(
		prepared.turn.phaseTurnId,
		"phase-prompt-submitted",
	);
	assert.equal(submitted.submissionCount, 1);
	assert.ok(submitted.submittedAt);
	assert.throws(
		() =>
			lifecycle.transition(prepared.turn.phaseTurnId, "phase-prompt-submitted"),
		/submission/i,
	);
	assert.ok(persisted >= 2);
});

test("returns recovery for a matching submitted non-terminal turn after reload", async () => {
	const { createClaudePhaseLifecycle } = await lifecycleApi();
	const workflow = state();
	const first = createClaudePhaseLifecycle(workflow, () => {});
	const submitted = first.prepare(input).turn;
	first.transition(submitted.phaseTurnId, "Claude-started");
	first.transition(submitted.phaseTurnId, "phase-prompt-submitted");

	const resumed = createClaudePhaseLifecycle(workflow, () => {}).prepare(input);
	assert.equal(resumed.action, "recover");
	assert.equal(resumed.turn.phaseTurnId, submitted.phaseTurnId);
	assert.equal(resumed.turn.submissionCount, 1);
});

test("rejects transitions from terminal state and records bounded retry history", async () => {
	const { createClaudePhaseLifecycle } = await lifecycleApi();
	const workflow = state();
	const lifecycle = createClaudePhaseLifecycle(workflow, () => {});
	const turn = lifecycle.prepare(input).turn;
	lifecycle.transition(turn.phaseTurnId, "Claude-started");
	lifecycle.transition(turn.phaseTurnId, "phase-prompt-submitted");
	lifecycle.transition(turn.phaseTurnId, "working");
	lifecycle.transition(turn.phaseTurnId, "failed", {
		reason: "x".repeat(1_000),
	});

	assert.throws(
		() => lifecycle.transition(turn.phaseTurnId, "working"),
		/terminal/i,
	);
	const retry = lifecycle.prepare({
		...input,
		retryOf: turn.phaseTurnId,
		retryReason: "resume after operator review",
	});
	assert.equal(retry.action, "submit");
	assert.equal(retry.turn.retryOf, turn.phaseTurnId);
	assert.equal(
		retry.turn.retryHistory?.[0]?.reason,
		"resume after operator review",
	);
	assert.ok(
		(workflow.claudePhaseTurns?.[turn.phaseTurnId]?.terminalReason?.length ||
			0) < 600,
	);
});

test("links an automatic retry to its terminal prior turn with a timestamped reason", async () => {
	const { createClaudePhaseLifecycle } = await lifecycleApi();
	const workflow = state();
	const lifecycle = createClaudePhaseLifecycle(workflow, () => {});
	const first = lifecycle.prepare(input).turn;
	lifecycle.transition(first.phaseTurnId, "Claude-started");
	lifecycle.transition(first.phaseTurnId, "phase-prompt-submitted");
	lifecycle.transition(first.phaseTurnId, "failed", {
		reason: "fixture failure",
	});

	const retry = lifecycle.prepare(input).turn;
	assert.equal(retry.retryOf, first.phaseTurnId);
	assert.match(retry.retryHistory?.[0]?.reason || "", /retry after failed/i);
	assert.ok(retry.retryHistory?.[0]?.timestamp);
});

test("leaves legacy workflow state without a Claude ledger readable until a turn is prepared", async () => {
	const { createClaudePhaseLifecycle } = await lifecycleApi();
	const workflow = state();
	assert.equal(workflow.claudePhaseTurns, undefined);
	const lifecycle = createClaudePhaseLifecycle(workflow, () => {});
	assert.equal(workflow.claudePhaseTurns, undefined);
	lifecycle.prepare(input);
	assert.equal(Object.keys(workflow.claudePhaseTurns || {}).length, 1);
});
