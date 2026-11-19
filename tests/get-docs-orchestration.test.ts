import assert from "node:assert/strict";
import { test } from "node:test";
import { runRequesterWithGetDocs } from "../extensions/eregion/one-for-all/get-docs.js";
import type {
	AgentResult,
	WorkflowState,
} from "../extensions/eregion/one-for-all/types.js";

const request = {
	type: "get_docs_request",
	phase: "plan",
	requestId: "plan-zod-1",
	library: "zod",
	topic: "safeParse",
	problem: "Need error shape.",
	why: "Plan accuracy.",
};
const result = (output: string): AgentResult => ({
	exitCode: 0,
	output,
	stderr: "",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		turns: 0,
	},
});
const state = (): WorkflowState => ({
	workflowName: "pbt",
	request: "test",
	runId: "run-1",
	planPath: "plan.md",
	interactive: false,
	answers: [],
	questionRounds: 0,
	handoffs: [],
	iteration: 1,
	maxIterations: 5,
	status: "running",
	startedAt: 1,
	completedAt: null,
});

test("pauses a requester, records Context7 docs, and resumes with returned paths", async () => {
	const calls: string[] = [];
	const current = state();
	const final = await runRequesterWithGetDocs({
		requesterPhase: "plan",
		requesterRole: "planner",
		initialTask: "plan task",
		state: current,
		runRequester: async (task) => {
			calls.push(`requester:${task}`);
			return calls.length === 1
				? result(JSON.stringify(request))
				: result('{"summary":"done"}');
		},
		runGetDocs: async (task, options) => {
			calls.push(`docs:${task}`);
			assert.equal(options.sessionPath, "run/get-docs.jsonl");
			assert.equal(options.tui?.agentKey, "get-docs");
			return result(
				JSON.stringify({
					phase: "get-docs",
					status: "pass",
					requestId: request.requestId,
					requesterPhase: "plan",
					library: "zod",
					topic: "safeParse",
					summary: "done",
					artifacts: [
						{
							path: "docs/zod/safeparse.md",
							description: "doc",
							action: "created",
						},
					],
					decisions: [],
				}),
			);
		},
		runDir: "run",
		workflowPrefix: "pbt",
		persist() {},
		update() {},
	});
	assert.equal(final.output, '{"summary":"done"}');
	assert.equal(calls.length, 3);
	assert.match(calls[2], /docs\/zod\/safeparse\.md/);
	assert.equal(current.handoffs.length, 1);
	assert.equal(current.getDocsRequests?.[0].status, "completed");
});

test("fails closed without resuming when Get-Docs returns failure", async () => {
	let resumed = false;
	await assert.rejects(
		() =>
			runRequesterWithGetDocs({
				requesterPhase: "plan",
				requesterRole: "planner",
				initialTask: "plan",
				state: state(),
				runRequester: async () => {
					if (resumed) throw new Error("should not resume");
					resumed = true;
					return result(JSON.stringify(request));
				},
				runGetDocs: async () =>
					result(
						JSON.stringify({
							phase: "get-docs",
							status: "fail",
							requestId: request.requestId,
							requesterPhase: "plan",
							library: "zod",
							topic: "safeParse",
							summary: "unavailable",
							artifacts: [],
							decisions: [],
						}),
					),
				runDir: "run",
				workflowPrefix: "pbt",
				persist() {},
				update() {},
			}),
		/status=pass/,
	);
	assert.equal(resumed, true);
});
