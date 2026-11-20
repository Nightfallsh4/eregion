import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	projectTaskProgress,
	type TaskProgressContext,
} from "../extensions/eregion/factory/dashboard-progress.js";
import { createFactoryDashboard } from "../extensions/eregion/factory/dashboard.js";
import { buildDashboardView } from "../extensions/eregion/factory/dashboard-view-model.js";
import {
	ProjectRegistry,
	recipeBinding,
} from "../extensions/eregion/factory/projects.js";
import {
	candidateSetDigest,
	FactoryStore,
} from "../extensions/eregion/factory/store.js";
import { createTaskService } from "../extensions/eregion/factory/tasks.js";
import type {
	DecisionRequest,
	IntegrationRecipeConfig,
} from "../extensions/eregion/factory/contracts.js";

const job = (
	repoId: string,
	state: TaskProgressContext["jobs"][number]["state"],
	jobId = repoId,
) => ({ repoId, state, jobId });
const task = { id: "task", projectId: "alpha", state: "blocked" };
const twoJobs = [job("app", "completed"), job("api", "completed")];

test("all_children_green_does_not_complete_multirepo_task", () => {
	const progress = projectTaskProgress(task, {
		jobs: twoJobs,
		verificationRequired: true,
	});
	expect(progress.checkpoints.map(({ id, state }) => [id, state])).toEqual([
		["intake", "completed"],
		["repository", "completed"],
		["verification", "paused"],
		["outcome", "pending"],
	]);
	expect(progress).toMatchObject({
		completedJobs: 2,
		totalJobs: 2,
		holdReason: "Verification pending",
	});
	const partial = projectTaskProgress(
		{ ...task, state: "running" },
		{ jobs: [twoJobs[0], job("api", "queued")], verificationRequired: true },
	);
	expect(partial).toMatchObject({ completedJobs: 1, totalJobs: 2 });
});

test("single_repo_omits_inapplicable_integration", () => {
	const progress = projectTaskProgress(
		{ ...task, state: "completed" },
		{ jobs: [job("app", "completed")] },
	);
	expect(progress.checkpoints.map(({ id, state }) => [id, state])).toEqual([
		["intake", "completed"],
		["repository", "completed"],
		["outcome", "completed"],
	]);
});

test("claimed_and_fenced_verification_are_distinct", () => {
	for (const [verification, label, state] of [
		["claimed", "Verification slot claimed", "active"],
		["fenced", "Verification fenced", "paused"],
		["unknown", "Verification pending", "paused"],
	] as const) {
		const progress = projectTaskProgress(task, {
			jobs: twoJobs,
			verificationRequired: true,
			verification,
		});
		expect(progress.checkpoints[2]).toMatchObject({ label, state });
		expect(progress.active).toBe(false); // a claim is not a confirmed worker launch
	}
});

test("decision_holds_progress_after_work_even_with_current_evidence", () => {
	const progress = projectTaskProgress(
		{ ...task, state: "review-ready" },
		{
			jobs: twoJobs,
			verificationRequired: true,
			evidence: "passed",
			decisionPending: true,
		},
	);
	expect(progress.checkpoints.slice(2)).toMatchObject([
		{ id: "verification", state: "completed" },
		{ id: "outcome", state: "paused" },
	]);
	expect(progress.holdReason).toBe("Waiting for decision");
	expect(
		projectTaskProgress(
			{ ...task, state: "review-ready" },
			{ jobs: twoJobs, verificationRequired: true, evidence: "stale" },
		).checkpoints[2],
	).toMatchObject({ label: "Verification evidence stale", state: "paused" });
});

test("unknown_fields_never_render_running; retries count once and cancelled work stops", () => {
	const legacy = projectTaskProgress(
		{ ...task, state: "running" },
		{ jobs: [job("app", "running")] },
	);
	expect(legacy.active).toBe(false);
	expect(legacy.jobs[0].label).toBe("Starting");
	const project = (state: string) =>
		projectTaskProgress(
			{ ...task, state },
			{
				jobs: [
					job("app", "failed", "old"),
					{
						...job("app", "running", "new"),
						retryOf: "old",
						workerStartedAt: 123,
					},
				],
			},
		);
	expect(project("running")).toMatchObject({
		active: true,
		totalJobs: 1,
		completedJobs: 0,
	});
	expect(project("cancelled")).toMatchObject({
		active: false,
		holdReason: "Cancelled",
	});
	expect(project("invented").active).toBe(false);
});

test("an informational operator question does not park a running worker", () => {
	const request: DecisionRequest = {
		requestId: "question",
		version: 1,
		kind: "clarification",
		payload: { questions: [{ id: "status", text: "How is it going?" }] },
		requester: { id: "owner", role: "operator" },
		assignee: "manager",
		expiresAt: 2000,
		status: "pending",
		reason: "Status question",
		scope: { projectId: "alpha", taskId: "task" },
		thread: {
			stage: "project-manager",
			origin: {
				kind: "operator",
				requester: { id: "owner", role: "operator" },
			},
			turns: [],
		},
	};
	const view = buildDashboardView(
		{
			events: [],
			requests: [request],
			tasks: [
				{
					...task,
					state: "running",
					jobs: [
						{
							...job("app", "running"),
							workerStartedAt: 1000,
							runId: "run",
							branch: undefined,
							baseSha: undefined,
							cancelRequested: undefined,
							workflow: undefined,
							reviewCommitSha: undefined,
						},
					],
				},
			],
		},
		{ now: 1500, actorId: "owner" },
	);
	expect(view.runningProjects[0].tasks[0].progress.active).toBe(true);
	expect(view.counts.needsYou).toBe(0);
});

test("a claimed verification is only projected for a current recipe and visible completed jobs", () => {
	const dir = mkdtempSync(join(tmpdir(), "factory-binding-"));
	const store = FactoryStore.open(dir);
	const recipe: IntegrationRecipeConfig = {
		id: "pair",
		version: 1,
		repoIds: ["app", "api"],
		scenario: "Compare exports",
		executable: "/fixture/check",
		args: [],
		timeoutMs: 1000,
	};
	const registry = (current: IntegrationRecipeConfig) =>
		new ProjectRegistry(
			[
				{
					id: "alpha",
					version: 1,
					goals: ["Compare exports"],
					productContext: "Fixture",
					repos: recipe.repoIds.map((id) => ({ id })),
					workflows: ["b"],
					actions: ["create-branch"],
					integrationRecipes: [current],
				},
			],
			{
				version: 1,
				standingPreferences: ["Test exact outputs"],
				priorities: { alpha: 1 },
			},
		);
	try {
		const plan = registry(recipe);
		const t = createTaskService({ store, registry: plan }).submitTask({
			projectId: "alpha",
			title: "Test the pair",
			request: "Compare exports",
			source: { kind: "manual", externalId: "verification" },
		});
		const binding = recipeBinding(recipe);
		store.attachRepoPlan(
			t.id,
			{
				jobs: recipe.repoIds.map((repoId) => ({
					repoId,
					request: "Compare exports",
					dependsOn: [],
				})),
				acceptance: { repoIds: recipe.repoIds, scenario: recipe.scenario },
			},
			recipe.repoIds.map((repoId) => ({
				repoId,
				configFingerprint: "fixture",
				options: {
					workflow: "b",
					request: "Compare exports",
					qualityProfile: {
						required: ["unit"],
						commands: { unit: "true" },
						timeoutMs: 1000,
					},
				},
			})),
			100,
			binding,
		);
		store.reserveTask(t.id, 1, 101, 2);
		const candidates = recipe.repoIds.map((repoId) => ({
			repoId,
			baseSha: "a".repeat(40),
			headSha: "b".repeat(40),
		}));
		for (const { key } of store.jobsForTask(t.id)) {
			const lease = store.reserveJob(key, 102);
			if (!lease) throw new Error("Expected an admitted repository job");
			store.pinBase(lease, candidates[0].baseSha);
			store.reconcileJob(
				key,
				lease.version,
				"dead",
				{ status: "completed" },
				103,
			);
		}
		const attempt = store.claimVerification(t.id, candidates, binding, 2, 104);
		if (!attempt) throw new Error("Expected a verification claim");
		const snapshot = (r = plan, allowApi = true) =>
			createFactoryDashboard({
				store,
				registry: r,
				secret: "local",
				actor: { id: "owner", role: "operator" },
				allowsScope: ({ repoId }) => allowApi || repoId !== "api",
			}).snapshot().tasks[0].progress;
		expect(snapshot()?.checkpoints[2]).toMatchObject({
			label: "Verification slot claimed",
			state: "active",
		});
		expect(
			snapshot(registry({ ...recipe, version: 2 }))?.checkpoints[2],
		).toMatchObject({ label: "Verification pending", state: "paused" });
		expect(
			snapshot(plan, false)?.checkpoints.some(
				({ id }) => id === "verification",
			),
		).toBe(false);
		expect(
			store
				.observeVerification([
					{
						taskId: t.id,
						recipe: binding.digest,
						revisions: candidateSetDigest([
							{ ...candidates[0], headSha: "c".repeat(40) },
							candidates[1],
						]),
					},
				])
				.get(t.id),
		).toBe("unknown");
		store.blockVerification(t.id, "Exit unconfirmed", 105, {
			id: attempt,
			uncertain: true,
		});
		expect(snapshot()?.holdReason).toBe("Verification fenced");
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("job_progress_and_events_are_scope_filtered; start observation is lease fenced", () => {
	const dir = mkdtempSync(join(tmpdir(), "factory-progress-"));
	const store = FactoryStore.open(dir);
	try {
		const key = {
			projectId: "alpha",
			taskId: "shared",
			repoId: "app",
			jobId: "visible",
		};
		const other = { ...key, projectId: "beta", jobId: "other" };
		const hidden = { ...key, repoId: "private", jobId: "hidden" };
		for (let i = 0; i < 1002; i++)
			store.reserveJob({ ...other, jobId: `noise-${i}` }, i, undefined, 100) &&
				store.reconcileJob(
					{ ...other, jobId: `noise-${i}` },
					1,
					"dead",
					null,
					i,
				);
		const lease = store.reserveJob(key, 2000);
		if (!lease) throw new Error("Expected an admitted legacy job");
		const snapshot = createFactoryDashboard({
			store,
			secret: "local",
			actor: { id: "operator", role: "operator" },
			allowsScope: (scope) =>
				scope.projectId === "alpha" && scope.repoId !== "private",
		}).snapshot;
		expect(snapshot().tasks[0].progress).toMatchObject({
			active: false,
			totalJobs: 1,
		});
		expect(() => store.recordWorkerStarted(lease, 2001)).toThrow();
		store.pinBase(lease, "base");
		store.setWorkspace(lease, {
			branch: "local",
			path: "/never-show-this",
			baseSha: "base",
		});
		store.setWorker(lease, "expected");
		expect(snapshot().tasks[0].progress?.active).toBe(false);
		store.recordWorkerStarted(lease, 2002);
		store.recordWorkerStarted(lease, 2003);
		store.reserveJob(hidden, 2004, undefined, 3);
		expect(snapshot().tasks).toHaveLength(1);
		expect(snapshot().tasks[0].progress).toMatchObject({
			active: true,
			totalJobs: 1,
			lastObserved: { timestamp: 2002, label: "Repository worker started" },
		});
		expect(snapshot().tasks[0].progress?.lastObserved?.cursor).toBeGreaterThan(
			1000,
		);
		expect(JSON.stringify(snapshot())).not.toContain("/never-show-this");
		store.reconcileJob(key, lease.version, "dead", null, 2005);
		expect(() => store.recordWorkerStarted(lease, 2006)).toThrow(
			"Stale factory lease",
		);
		expect(
			store.recentEvents(20).filter((event) => event.type === "job.started"),
		).toHaveLength(1);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
