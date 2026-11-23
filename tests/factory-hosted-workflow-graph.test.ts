import { expect, test } from "bun:test";
import type { WorkerAgentId } from "../extensions/eregion/factory/agent-catalog.js";
import type { WorkerInvocation } from "../extensions/eregion/factory/contracts.js";
import { createHostedWorkflowGraph } from "../extensions/eregion/factory/hosted-workflow-graph.js";
import type { HostedPhaseRequest } from "../extensions/eregion/factory/phase-launcher.js";
import {
	factoryRoles,
	type FactoryWorkflowId,
} from "../extensions/eregion/factory/workflow-policy.js";

function fixture(workflow: FactoryWorkflowId) {
	const roles = factoryRoles(workflow);
	const profiles = Object.fromEntries(
		roles.map((agentId) => [
			agentId,
			{
				agentId,
				revision: 1,
				policyVersion: 1,
				digest: "fixture",
				tools: [],
				skills: [],
				systemPrompt: "Fixture role",
			},
		]),
	);
	const input: WorkerInvocation = {
		key: { projectId: "p", repoId: "r", taskId: "t", jobId: "j" },
		runId: "fixture",
		workspace: {
			path: "/fixture",
			branch: "factory/j",
			baseSha: "1".repeat(40),
		},
		options: {
			request: "Fixture task",
			workflow,
			agentProfiles: { workflow, profiles, protocol: 1 },
			qualityProfile: {
				required: ["unit"],
				commands: { unit: "true" },
				timeoutMs: 2000,
			},
		},
	};
	const graph = createHostedWorkflowGraph(input);
	const request = (
		role: WorkerAgentId,
		phaseId: string,
	): HostedPhaseRequest => ({
		runId: input.runId,
		role,
		phaseId,
		agentPath: `/opt/eregion/agents/${role}.md`,
		profile: profiles[role],
		task: "Trusted prompt",
		sessionPath: "/irrelevant-for-graph",
	});
	const finish = (request: HostedPhaseRequest, handoff: object) =>
		graph.finished(
			{
				exitCode: 0,
				output: JSON.stringify(handoff),
				stderr: "",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					cost: 0,
					turns: 1,
				},
			},
			request,
		);
	return { graph, request, finish };
}

test("the test graph neither starts a foreign role nor skips the builder, authoring, or quality barriers", () => {
	const { graph, request, finish } = fixture("pbt-simple");
	const plan = request("planner-simple", "plan");
	const build = request("builder", "build-1");
	const author = request("tester", "test-authoring-1");
	const verify = request("tester", "test-verification-1");
	expect(graph.expected(request("reviewer", "review-1"))).toBeUndefined();
	expect(graph.expected(build)).toBeUndefined();
	expect(graph.expected(plan)?.sessionPath).toBe(
		"/fixture/acache/workflow-runs/fixture/planner.jsonl",
	);
	finish(plan, { phase: "plan", summary: "plan without artifacts" });
	expect(graph.expected(build)).toBeUndefined();
	finish(plan, {
		phase: "plan",
		summary: "plan",
		builderPlanPath: "acache/plans/build.md",
		testerPlanPath: "acache/plans/test.md",
		artifacts: [
			{ path: "acache/plans/build.md", action: "created" },
			{ path: "acache/plans/test.md", action: "created" },
		],
	});
	expect(graph.expected(author)).toBeUndefined();
	expect(graph.expected(build)?.role).toBe("builder");
	finish(build, { phase: "build", summary: "build" });
	expect(graph.expected(verify)).toBeUndefined();
	finish(author, {
		phase: "test",
		summary: "tests",
		testStrategy: "fixture",
		artifacts: [{ path: "fixture.test.ts", action: "created" }],
	});
	expect(graph.expected(verify)).toBeUndefined();
	graph.qualityFinished(true);
	expect(graph.expected(verify)?.role).toBe("tester");
	finish(verify, {
		phase: "test",
		summary: "verified",
		status: "pass",
		testRuns: [{ name: "unit", command: "true", exitCode: 0 }],
		testerPlanClearance: [
			{ id: "unit", status: "passed", evidence: "command passed" },
		],
	});
	expect(graph.verified()).toBe(false);
	graph.qualityFinished(true);
	expect(graph.verified()).toBe(true);
});

test("design and clarification handoffs stop the current workflow graph", () => {
	const preview = fixture("dpbr");
	const designer = preview.request("designer", "design-1");
	const planner = preview.request("planner-simple", "plan");
	expect(preview.graph.expected(planner)).toBeUndefined();
	expect(preview.graph.expected(designer)?.role).toBe("designer");
	preview.finish(designer, { phase: "design", summary: "draft" });
	expect(preview.graph.expected(planner)).toBeUndefined();
	expect(preview.graph.expected(designer)).toBeUndefined();

	const clarifying = fixture("pbt-interactive");
	const plan = clarifying.request("planner-interactive", "plan");
	clarifying.finish(plan, {
		type: "clarification_request",
		phase: "plan",
		questions: [
			{
				id: "q1",
				question: "Which approach?",
				whyItMatters: "Implementation depends on it",
				options: ["A"],
				allowFreeform: false,
			},
		],
	});
	expect(clarifying.graph.expected(plan)).toBeUndefined();
});
