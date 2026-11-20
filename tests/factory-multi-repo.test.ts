import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManagerService } from "../extensions/eregion/factory/managers.js";
import { createRepoPlanService } from "../extensions/eregion/factory/repo-plan.js";
import { loadProjectRegistry } from "../extensions/eregion/factory/projects.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import { createTaskService } from "../extensions/eregion/factory/tasks.js";

const dirs: string[] = [];
const stores: FactoryStore[] = [];

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "factory-multi-repo-"));
	dirs.push(dir);
	const configPath = join(dir, "projects.json");
	writeFileSync(
		configPath,
		JSON.stringify({
			projects: [
				{
					id: "alpha",
					productContext: "Alpha customers",
					goals: ["ship alpha"],
					version: 1,
					repos: [{ id: "frontend" }, { id: "backend" }],
					workflows: ["pbt"],
					actions: ["create-branch"],
				},
			],
			intent: {
				version: 1,
				standingPreferences: ["prove the real integration"],
				priorities: { alpha: 1 },
			},
		}),
		{ mode: 0o600 },
	);
	chmodSync(configPath, 0o600);
	const registry = loadProjectRegistry(configPath);
	const store = FactoryStore.open(join(dir, "state"));
	stores.push(store);
	const tasks = createTaskService({ store, registry, now: () => 100 });
	const repoPlans = createRepoPlanService({
		store,
		registry,
		now: () => 100,
		prepareJob: (_projectId, repoId, request) => ({
			repoId,
			configFingerprint: `enrollment-${repoId}`,
			options: {
				request,
				qualityProfile: {
					required: ["unit"],
					commands: { unit: "true" },
					timeoutMs: 1_000,
				},
			},
		}),
	});
	const task = tasks.submitTask({
		projectId: "alpha",
		title: "Ship the linked feature",
		request: "Coordinate frontend and backend",
		source: { kind: "manual", externalId: "linked-feature" },
	});
	const plan = {
		jobs: [
			{ repoId: "frontend", request: "Render the new contract", dependsOn: [] },
			{
				repoId: "backend",
				request: "Serve the new contract",
				dependsOn: ["frontend"],
			},
		],
		acceptance: {
			scenario: "A browser reads the API response rendered by the frontend",
			repoIds: ["frontend", "backend"],
		},
	};
	return { store, registry, task, plan, repoPlans };
}

function attach(f: ReturnType<typeof fixture>) {
	const parent = f.repoPlans.attachRepoPlan(f.task.id, f.plan, {
		id: "manager-alpha",
		role: "project-manager",
	});
	f.store.setTaskState(parent.id, "running", 101);
	return parent;
}

function reserve(
	f: ReturnType<typeof fixture>,
	repoId: "frontend" | "backend",
	time: number,
) {
	const job = f.store
		.jobsForTask(f.task.id)
		.find((entry) => entry.key.repoId === repoId);
	if (!job) throw new Error(`Missing ${repoId} job`);
	const lease = f.store.reserveJob(job.key, time, undefined, 2);
	if (!lease) throw new Error(`Could not reserve ${repoId}`);
	return { job, lease };
}

afterEach(() => {
	for (const store of stores.splice(0)) store.close();
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

test("project_registry_scopes_repository_membership", () => {
	const f = fixture();
	expect(f.registry.allowsRepo("alpha", "frontend")).toBe(true);
	expect(f.registry.allowsRepo("alpha", "outside")).toBe(false);
});

test("project_manager_delegates_a_scoped_repository_plan", () => {
	const f = fixture();
	const manager = new ManagerService({
		store: f.store,
		registry: f.registry,
		provider: async () => ({
			kind: "block",
			reason: "not used for delegation",
		}),
		repoPlans: f.repoPlans,
	});
	expect(
		manager.attachRepoPlan(f.task.id, f.plan, {
			id: "manager-alpha",
			role: "project-manager",
		}),
	).toMatchObject({ id: f.task.id, repoPlan: f.plan });
});

test("parent_children_use_separate_worktrees", () => {
	const f = fixture();
	const parent = attach(f);
	const children = f.store.jobsForTask(parent.id);
	expect(children).toHaveLength(2);
	expect(children.map((job) => job.key.repoId).sort()).toEqual([
		"backend",
		"frontend",
	]);
	expect(new Set(children.map((job) => job.key.jobId)).size).toBe(2);
	expect(f.repoPlans.readyRepoJobs(parent.id).map((key) => key.repoId)).toEqual(
		["frontend"],
	);

	const reopened = FactoryStore.open(f.store.stateDir);
	stores.push(reopened);
	expect(reopened.getTask(parent.id)?.repoPlan).toEqual(f.plan);
	expect(reopened.jobsForTask(parent.id)).toHaveLength(2);
});

test("cycles_and_out_of_project_repos_are_rejected", () => {
	const f = fixture();
	expect(() =>
		f.repoPlans.attachRepoPlan(
			f.task.id,
			{
				...f.plan,
				jobs: [
					{ repoId: "frontend", request: "one", dependsOn: ["backend"] },
					{ repoId: "backend", request: "two", dependsOn: ["frontend"] },
				],
			},
			{ id: "manager-alpha", role: "project-manager" },
		),
	).toThrow(/cycle/i);
	expect(() =>
		f.repoPlans.attachRepoPlan(
			f.task.id,
			{
				...f.plan,
				jobs: [{ repoId: "outside", request: "escape", dependsOn: [] }],
				acceptance: { scenario: "escape", repoIds: ["outside"] },
			},
			{ id: "manager-alpha", role: "project-manager" },
		),
	).toThrow(/repository|charter/i);
});

test("dependent_child_waits_for_contract_or_success", () => {
	const f = fixture();
	attach(f);
	expect(f.repoPlans.readyRepoJobs(f.task.id).map((key) => key.repoId)).toEqual(
		["frontend"],
	);
	const frontend = reserve(f, "frontend", 110);
	f.store.recordJobOutcome(
		frontend.job.key,
		frontend.lease.version,
		{
			status: "completed",
		},
		120,
	);
	expect(f.repoPlans.readyRepoJobs(f.task.id).map((key) => key.repoId)).toEqual(
		["backend"],
	);
});

test("failed_child_blocks_parent", () => {
	const f = fixture();
	attach(f);
	const frontend = reserve(f, "frontend", 110);
	f.store.recordJobOutcome(
		frontend.job.key,
		frontend.lease.version,
		{
			status: "failed",
		},
		120,
	);
	expect(f.store.getTask(f.task.id)).toMatchObject({
		state: "blocked",
		waitingReason: "blocker",
	});
	expect(f.repoPlans.readyRepoJobs(f.task.id)).toEqual([]);
});

test("child_runs_count_against_global_capacity", () => {
	const f = fixture();
	attach(f);
	const frontend = reserve(f, "frontend", 110);
	expect(frontend.job.state).toBe("queued");
	const backend = f.store
		.jobsForTask(f.task.id)
		.find((job) => job.key.repoId === "backend");
	if (!backend) throw new Error("Missing backend job");
	// The dependency remains the primary gate; capacity is nevertheless global
	// and must refuse a third concurrent child from any parent.
	const third = {
		...backend.key,
		jobId: "independent-child",
		repoId: "frontend",
		taskId: "other-task",
	};
	f.store.submitJob(
		third,
		"Another child",
		{
			request: "Independent work",
			qualityProfile: {
				required: ["unit"],
				commands: { unit: "true" },
				timeoutMs: 1_000,
			},
		},
		"another-enrollment",
		111,
	);
	expect(f.store.reserveJob(third, 112, undefined, 1)).toBeNull();
});
