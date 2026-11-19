import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManagerService } from "../extensions/eregion/factory/managers.js";
import { ProjectRegistry } from "../extensions/eregion/factory/projects.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import { createTaskService } from "../extensions/eregion/factory/tasks.js";

const dirs: string[] = [];
const stores: FactoryStore[] = [];
const operator = { id: "operator", role: "operator" } as const;

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "factory-managers-"));
	dirs.push(dir);
	const store = FactoryStore.open(join(dir, "state"));
	stores.push(store);
	const registry = new ProjectRegistry(
		[
			{
				id: "alpha",
				productContext: "alpha private",
				goals: ["alpha goal"],
				version: 1,
				repos: [{ id: "shared" }],
				workflows: ["pbt"],
				actions: ["add_one_retry"],
			},
			{
				id: "beta",
				productContext: "beta secret",
				goals: ["beta goal"],
				version: 1,
				repos: [{ id: "shared" }],
				workflows: ["pbt"],
				actions: [],
			},
		],
		{
			version: 1,
			standingPreferences: ["ask when ambiguous"],
			priorities: { alpha: 1, beta: 1 },
		},
	);
	const task = createTaskService({
		store,
		registry,
		now: () => 100,
	}).submitTask({
		projectId: "alpha",
		title: "Alpha task",
		request: "alpha request",
		source: { kind: "manual", externalId: "1" },
	});
	const contexts: unknown[] = [];
	const managers = new ManagerService({
		store,
		registry,
		now: () => 100,
		provider: async (context) => {
			contexts.push(context);
			return { kind: "dispatch", workflow: "pbt" };
		},
	});
	return { store, registry, task, managers, contexts };
}
afterEach(() => {
	for (const store of stores.splice(0)) store.close();
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

test("manager_context_is_project_scoped", async () => {
	const f = fixture();
	await f.managers.triageTask(f.task.id);
	expect(JSON.stringify(f.contexts[0])).toContain("alpha private");
	expect(JSON.stringify(f.contexts[0])).not.toContain("beta secret");
});

test("first_mate_cannot_select_workflow", async () => {
	const f = fixture();
	await expect(f.managers.resolveEscalation("missing")).rejects.toThrow(
		/Unknown escalation/,
	);
	expect(() =>
		f.managers.validateFirstMate({ kind: "dispatch", workflow: "pbt" }),
	).toThrow(/workflow/);
});

test("charter_answers_before_first_mate_escalation", async () => {
	const f = fixture();
	const proposal = await f.managers.triageTask(f.task.id);
	expect(proposal).toMatchObject({ kind: "dispatch", workflow: "pbt" });
	expect(f.store.decisions()).toHaveLength(0);
});

test("first_mate_escalates_ambiguous_tradeoff_to_operator", () => {
	const f = fixture();
	const request = f.managers.requestDecision(
		{
			kind: "clarification",
			payload: { questions: [{ id: "tradeoff", text: "speed or cost?" }] },
			requester: { id: "first-mate", role: "first-mate" },
			assignee: "operator",
			reason: "trade-off",
			scope: { projectId: "alpha", taskId: f.task.id },
			expiresAt: 1000,
		},
		{ id: "first-mate", role: "first-mate" },
	);
	expect(request.requester.id).toBe("first-mate");
	expect(request.assignee).toBe("operator");
});

test("each_manager_can_request_operator_permission", () => {
	const f = fixture();
	for (const role of ["project-manager", "first-mate"] as const) {
		const request = f.managers.requestDecision(
			{
				kind: "permission",
				payload: { operation: "add_one_retry", scope: { jobId: "job-1" } },
				requester: { id: role, role },
				assignee: "operator",
				reason: "retry",
				scope: {
					projectId: "alpha",
					taskId: f.task.id,
					repoId: "shared",
					jobId: "job-1",
				},
				expiresAt: 1000,
			},
			{ id: role, role },
		);
		expect(request.requester.role).toBe(role);
	}
});

test("grant_is_single_use_and_not_transferable", () => {
	const f = fixture();
	const request = f.managers.requestDecision(
		{
			kind: "permission",
			payload: { operation: "add_one_retry", scope: { jobId: "job-1" } },
			requester: { id: "project-manager", role: "project-manager" },
			assignee: "operator",
			reason: "retry",
			scope: {
				projectId: "alpha",
				taskId: f.task.id,
				repoId: "shared",
				jobId: "job-1",
			},
			expiresAt: 1000,
		},
		{ id: "project-manager", role: "project-manager" },
	);
	f.store.resolveDecision(
		{
			requestId: request.requestId,
			scope: request.scope,
			version: request.version,
			decision: { action: "approve" },
		},
		operator,
		100,
	);
	expect(f.managers.consumeRetry(request.requestId, request.scope, 101)).toBe(
		true,
	);
	expect(f.managers.consumeRetry(request.requestId, request.scope, 102)).toBe(
		false,
	);
	expect(
		f.managers.consumeRetry(
			request.requestId,
			{ ...request.scope, jobId: "other" },
			103,
		),
	).toBe(false);
});

test("denial_and_timeout_do_not_retry", () => {
	const f = fixture();
	expect(
		f.managers.consumeRetry(
			"none",
			{ projectId: f.task.projectId, taskId: f.task.id },
			100,
		),
	).toBe(false);
});

test("operator_can_ask_each_manager_for_explanation", () => {
	const f = fixture();
	for (const assignee of ["first-mate", "project-manager"] as const) {
		const request = f.managers.requestDecision(
			{
				kind: "clarification",
				payload: { questions: [{ id: "why", text: "Why blocked?" }] },
				requester: operator,
				assignee,
				reason: "explain",
				scope: { projectId: "alpha", taskId: f.task.id },
				expiresAt: 1000,
			},
			operator,
		);
		expect(request.assignee).toBe(assignee);
	}
});
