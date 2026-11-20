import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
	FactoryModelProvider,
	ModelRole,
} from "../extensions/eregion/factory/model-provider.js";
import { createManagementRuntime } from "../extensions/eregion/factory/management-runtime.js";
import { ProjectRegistry } from "../extensions/eregion/factory/projects.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import { createTaskService } from "../extensions/eregion/factory/tasks.js";

const owner = { id: "owner", role: "operator" } as const;
const questions = [
	{
		id: "colour",
		text: "Which colour?",
		options: ["green", "blue"],
		allowFreeform: false,
	},
];
const start = 10_000;

async function withFixture(
	reply: (role: ModelRole, input: unknown) => unknown,
	exercise: (f: ReturnType<typeof fixture>) => Promise<void>,
) {
	const f = fixture(reply);
	try {
		await exercise(f);
	} finally {
		f.store.close();
		rmSync(f.dir, { recursive: true, force: true });
	}
}

function fixture(reply: (role: ModelRole, input: unknown) => unknown) {
	const dir = mkdtempSync(join(tmpdir(), "manager-routing-"));
	const store = FactoryStore.open(join(dir, "state"));
	const registry = new ProjectRegistry(
		[
			{
				id: "alpha",
				productContext: "Only alpha",
				goals: ["green rollout"],
				version: 1,
				repos: [{ id: "app" }],
				workflows: ["pbt"],
				actions: ["create-branch", "add_one_retry"],
				retryCeiling: 1,
			},
		],
		{
			version: 4,
			standingPreferences: ["prefer stability"],
			priorities: { alpha: 2 },
		},
	);
	const task = createTaskService({
		store,
		registry,
		now: () => start,
	}).submitTask({
		projectId: "alpha",
		title: "New colour",
		request: "private task excerpt",
		source: { kind: "manual", externalId: "1" },
	});
	const key = {
		projectId: "alpha",
		repoId: "app",
		taskId: task.id,
		jobId: "job1",
	};
	const provider: FactoryModelProvider = {
		async complete(role, input, validate) {
			return validate(await reply(role, input));
		},
	};
	let now = start;
	const runtime = (otherStore = store) =>
		createManagementRuntime({
			store: otherStore,
			registry,
			provider,
			operatorId: owner.id,
			now: () => now,
		});
	function reserve() {
		store.reserveTask(task.id, 4, start, 2, () => ({
			repoId: "app",
			configFingerprint: "fixture",
			options: {
				request: "fixture",
				qualityProfile: {
					required: ["unit"],
					commands: { unit: "true" },
					timeoutMs: 1000,
				},
			},
		}));
		key.jobId = store.jobsForTask(task.id)[0].key.jobId;
		const lease = store.reserveJob(key, start);
		if (!lease) throw new Error("Fixture did not reserve a job");
		return lease;
	}
	function pause() {
		const lease = reserve();
		store.reconcileJob(
			key,
			lease.version,
			"dead",
			{
				status: "paused",
				checkpointId: "original",
				request: { kind: "clarification", payload: { questions } },
			},
			start,
			owner.id,
			{ routeClarification: true },
		);
		return store.decisions()[0];
	}
	return {
		store,
		dir,
		key,
		task,
		registry,
		runtime,
		reserve,
		pause,
		setNow: (value: number) => {
			now = value;
		},
	};
}

test("project_manager_answer_resumes_original_job", async () => {
	await withFixture(
		() => ({ kind: "answer", answers: { colour: "green" } }),
		async (f) => {
			const request = f.pause();
			expect(f.store.getJob(f.key)?.state).toBe("waiting");
			const runtime = f.runtime();
			await runtime.tick(start);
			expect(f.store.getJob(f.key)?.response).toMatchObject({
				checkpointId: "original",
				answers: { colour: "green" },
			});
			expect(
				f.store.getDecision(request.requestId)?.resolution?.actor.role,
			).toBe("project-manager");
			expect(f.store.decisions()).toHaveLength(1);
		},
	);
});

const escalate = {
	kind: "escalate",
	proposal: "Choose green",
	unresolvedQuestionIds: ["colour"],
	options: ["green", "blue"],
	recommendation: "green",
	costOfWaiting: "delay",
};

test("first_mate_resolves_with_versioned_goals_and_intent", async () => {
	await withFixture(
		(role, input) => {
			if (role === "project-manager") return escalate;
			expect(input).toMatchObject({
				project: { id: "alpha", version: 1, goals: ["green rollout"] },
				intent: { version: 4, standingPreferences: ["prefer stability"] },
			});
			expect(JSON.stringify(input)).not.toContain("private task excerpt");
			return { kind: "answer", answers: { colour: "blue" } };
		},
		async (f) => {
			f.pause();
			const runtime = f.runtime();
			await runtime.tick(start);
			await runtime.tick(start);
			expect(f.store.getJob(f.key)?.response?.answers).toEqual({
				colour: "blue",
			});
			expect(f.store.decisions()[0]?.resolution?.actor.role).toBe("first-mate");
		},
	);
});

test("unclear_escalation_reaches_operator_with_origin and rejects a forged grant", async () => {
	await withFixture(
		(role) =>
			role === "project-manager"
				? escalate
				: { kind: "request_permission", operation: "network" },
		async (f) => {
			const request = f.pause();
			const runtime = f.runtime();
			await runtime.tick(start);
			await runtime.tick(start);
			const current = f.store.getDecision(request.requestId);
			expect(current).toMatchObject({
				assignee: owner.id,
				status: "pending",
				thread: { origin: { checkpointId: "original" } },
			});
			expect(f.store.decisions()).toHaveLength(1);
			expect(() =>
				f.store.resolveDecision(
					{
						requestId: request.requestId,
						version: current?.version ?? 0,
						scope: f.key,
						decision: { action: "answer", answers: { colour: "purple" } },
					},
					owner,
					start,
				),
			).toThrow();
		},
	);
});

test("operator_can_ask_either_role_without_pausing_task and restart_does_not_reissue_requests", async () => {
	let turns = 0;
	await withFixture(
		() => {
			turns++;
			return { kind: "answer", answers: { operator: "Explanation" } };
		},
		async (f) => {
			f.reserve();
			const runtime = f.runtime();
			for (const target of ["first-mate", "project-manager"] as const) {
				const input = {
					taskId: f.task.id,
					target,
					question: "Why?",
					submissionId: target,
				};
				const request = runtime.askManager(input, owner);
				expect(f.runtime().askManager(input, owner).requestId).toBe(
					request.requestId,
				);
			}
			await Promise.all([runtime.tick(start), f.runtime().tick(start)]);
			await f.runtime().tick(start);
			expect(turns).toBe(2);
			expect(f.store.decisions().map(({ status }) => status)).toEqual([
				"resolved",
				"resolved",
			]);
			expect(f.store.getJob(f.key)?.state).toBe("running");
		},
	);
});

test("management_requests_have_bounded_concurrency_without_dropping_pending_questions", async () => {
	let active = 0;
	let peak = 0;
	await withFixture(
		async () => {
			peak = Math.max(peak, ++active);
			await delay(8);
			active--;
			return { kind: "answer", answers: { operator: "Scoped answer" } };
		},
		async (f) => {
			const runtime = f.runtime();
			for (let i = 0; i < 12; i++)
				runtime.askManager(
					{
						taskId: f.task.id,
						target: "first-mate",
						question: `Question ${i}`,
						submissionId: String(i),
					},
					owner,
				);
			for (let i = 0; i < 3; i++) await runtime.tick(start);
			expect(peak).toBe(4);
			expect(
				f.store.decisions().filter(({ status }) => status === "resolved"),
			).toHaveLength(12);
		},
	);
});

test("first_mate_can_request_one_retry_after_project_manager_declines", async () => {
	await withFixture(
		(role, input) => {
			if ((input as { purpose?: string }).purpose !== "retry-review")
				throw new Error("Unexpected turn");
			return role === "project-manager"
				? { kind: "block" }
				: {
						kind: "request_permission",
						operation: "add_one_retry",
						reason: "Known-safe fresh attempt",
					};
		},
		async (f) => {
			const lease = f.reserve();
			f.store.reconcileJob(
				f.key,
				lease.version,
				"dead",
				{ status: "failed" },
				start,
				owner.id,
				{ retryCeiling: 1 },
			);
			const runtime = f.runtime();
			for (let i = 0; i < 3; i++) await runtime.tick(start);
			expect(f.store.decisions()).toHaveLength(1);
			expect(f.store.decisions()[0]).toMatchObject({
				kind: "permission",
				requester: { role: "first-mate" },
				scope: f.key,
			});
			expect(f.store.jobs("queued")).toHaveLength(0);
		},
	);
});

test("retry_approval_consumed_once_and_denial_starts_nothing", async () => {
	for (const action of ["deny", "approve"] as const) {
		await withFixture(
			() => ({
				kind: "request_permission",
				operation: "add_one_retry",
				reason: "Known failed run",
			}),
			async (f) => {
				const lease = f.reserve();
				f.store.reconcileJob(
					f.key,
					lease.version,
					"dead",
					{ status: "failed" },
					start,
					owner.id,
					{ retryCeiling: 1 },
				);
				await f.runtime().tick(start);
				const request = f.store.decisions()[0];
				expect(request).toMatchObject({
					kind: "permission",
					scope: f.key,
					assignee: owner.id,
				});
				const input = {
					requestId: request.requestId,
					scope: f.key,
					version: request.version,
					decision: { action },
				};
				expect(() =>
					f.store.resolveDecision(
						{ ...input, scope: { ...f.key, taskId: "another-task" } },
						owner,
						start,
					),
				).toThrow();
				expect(() =>
					f.store.resolveDecision(
						input,
						{ role: "project-manager", id: owner.id },
						start,
					),
				).toThrow();
				expect(() =>
					f.store.resolveDecision(input, owner, request.expiresAt),
				).toThrow();
				for (let i = 0; i < 2; i++)
					f.store.resolveDecision(input, owner, start);
				expect(f.store.jobs("queued")).toHaveLength(
					action === "approve" ? 1 : 0,
				);
				expect(f.store.getJob(f.key)?.state).toBe("failed");
			},
		);
	}
});
