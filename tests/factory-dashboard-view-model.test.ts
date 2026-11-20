import { expect, test } from "bun:test";
import type {
	DecisionRequest,
	FactoryEvent,
} from "../extensions/eregion/factory/contracts.js";
import type { DashboardSnapshot } from "../extensions/eregion/factory/dashboard.js";
import {
	buildDashboardView,
	describeStatus,
	isOperatorDecision,
} from "../extensions/eregion/factory/dashboard-view-model.js";

const now = 1_700_000_000_000;

function request(overrides: Partial<DecisionRequest> = {}): DecisionRequest {
	return {
		requestId: "request-1",
		version: 1,
		kind: "clarification",
		payload: { questions: [{ id: "q", text: "Choose a path" }] },
		requester: { id: "worker-1", role: "coordinator" },
		assignee: "operator-1",
		reason: "A decision is needed",
		scope: { projectId: "alpha", taskId: "task-1" },
		expiresAt: now + 60_000,
		status: "pending",
		...overrides,
	};
}

function snapshot(
	overrides: Partial<DashboardSnapshot> = {},
): DashboardSnapshot {
	return {
		tasks: [],
		events: [],
		projects: [
			{ id: "alpha", repoIds: ["app"], workflows: ["pbt"], waiting: 0 },
			{ id: "beta", repoIds: ["app"], workflows: ["pbt"], waiting: 0 },
		],
		...overrides,
	};
}

test("running_is_actual_work_and_all_projects_are_visible", () => {
	const view = buildDashboardView(
		snapshot({
			tasks: [
				{
					id: "task-1",
					projectId: "alpha",
					title: "Parent running",
					state: "running",
				},
				{
					id: "task-2",
					projectId: "beta",
					title: "Child running",
					state: "waiting",
					jobs: [
						{ jobId: "job-2", repoId: "app", runId: "run-2", state: "running" },
					],
				},
				{ id: "task-3", projectId: "alpha", title: "Queued", state: "queued" },
				{ id: "task-4", projectId: "beta", title: "Triaging", state: "triage" },
				{
					id: "task-5",
					projectId: "alpha",
					title: "Blocked",
					state: "blocked",
				},
				{ id: "task-6", projectId: "beta", title: "Failed", state: "failed" },
			],
		}),
		{ now, actorId: "operator-1" },
	);

	expect(view.counts).toEqual({
		running: 2,
		queued: 2,
		blocked: 2,
		needsYou: 0,
	});
	expect(view.runningProjects.map((group) => group.projectId)).toEqual([
		"alpha",
		"beta",
	]);
	expect(view.queue.map((item) => item.status.label)).toEqual([
		"Queued",
		"Triaging",
	]);
	expect(view.highlights.map((item) => item.status.label)).toEqual([
		"Blocked",
		"Failed",
	]);
	expect(describeStatus("mystery")).toEqual({
		label: "Unknown status",
		tone: "neutral",
	});
});

test("attention_excludes_expired_resolved_and_manager_routed_requests", () => {
	const direct = request({ requestId: "direct" });
	const view = buildDashboardView(
		snapshot({
			requests: [
				direct,
				request({ requestId: "expired", expiresAt: now }),
				request({
					requestId: "resolved",
					status: "resolved",
					resolution: {
						actor: { id: "operator-1", role: "operator" },
						decision: { action: "answer", answers: { q: "yes" } },
					},
				}),
				request({
					requestId: "manager",
					thread: {
						origin: {
							kind: "workflow",
							requester: { id: "worker", role: "coordinator" },
						},
						stage: "project-manager",
						turns: [],
					},
				}),
			],
		}),
		{ now, actorId: "operator-1" },
	);

	expect(isOperatorDecision(direct, now, "operator-1")).toBe(true);
	expect(view.counts.needsYou).toBe(1);
	expect(view.actionableRequests.map((item) => item.request.requestId)).toEqual(
		["direct"],
	);
	expect(
		view.nonActionableRequests.map((item) => item.request.requestId),
	).toEqual(["expired", "resolved", "manager"]);
});

test("request_origin_and_task_scope_are_not_conflated", () => {
	const improvement = request({
		requestId: "improvement",
		kind: "improvement",
		payload: {
			proposalId: "proposal-1",
			proposalVersion: 2,
			targetResource: "planner",
		},
		scope: { projectId: "alpha", taskId: "proposal-1" },
		thread: {
			origin: {
				kind: "workflow",
				requester: { id: "workflow-1", role: "coordinator" },
			},
			stage: "operator",
			turns: [{ role: "project-manager", reason: "Escalated for approval" }],
		},
	});
	const view = buildDashboardView(snapshot({ requests: [improvement] }), {
		now,
		actorId: "operator-1",
	});

	expect(view.actionableRequests[0]).toMatchObject({
		projectId: "alpha",
		taskId: undefined,
		origin: "Workflow → Project Manager",
		scope: "planner",
	});
});

test("project_filter_is_strict", () => {
	const view = buildDashboardView(
		snapshot({
			tasks: [
				{
					id: "alpha-task",
					projectId: "alpha",
					title: "Alpha",
					state: "running",
				},
				{ id: "beta-task", projectId: "beta", title: "Beta", state: "running" },
			],
			requests: [
				request({ requestId: "alpha-request" }),
				request({
					requestId: "beta-request",
					scope: { projectId: "beta", taskId: "beta-task" },
				}),
			],
		}),
		{ now, actorId: "operator-1", projectId: "beta" },
	);

	expect(view.runningProjects.map((group) => group.projectId)).toEqual([
		"beta",
	]);
	expect(view.actionableRequests.map((item) => item.request.requestId)).toEqual(
		["beta-request"],
	);
	expect(view.counts.running).toBe(1);
});

test("activity_is_recent_bounded_and_scope_filtered", () => {
	const events: FactoryEvent[] = Array.from({ length: 25 }, (_, index) => ({
		cursor: index + 1,
		timestamp: now - index,
		scope: { projectId: index % 2 ? "alpha" : "beta", taskId: `task-${index}` },
		type: "task.updated",
		summary: `Event ${index}`,
	}));
	const view = buildDashboardView(snapshot({ recentActivity: events }), {
		now,
		projectId: "alpha",
	});

	expect(view.recentActivity).toHaveLength(12);
	expect(
		view.recentActivity.every((event) => event.scope.projectId === "alpha"),
	).toBe(true);
	expect(view.recentActivity[0]?.cursor).toBe(2);
	expect(buildDashboardView(snapshot(), { now }).recentActivity).toEqual([]);
	expect(buildDashboardView(snapshot(), { now }).recentActivityLabel).toBe(
		"No recent recorded activity",
	);
});
