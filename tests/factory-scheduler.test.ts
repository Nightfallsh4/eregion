import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProjectRegistry } from "../extensions/eregion/factory/projects.js";
import { createScheduler } from "../extensions/eregion/factory/scheduler.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import { createTaskService } from "../extensions/eregion/factory/tasks.js";

const dirs: string[] = [];
const stores: FactoryStore[] = [];

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "factory-scheduler-"));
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
					repos: [{ id: "shared-repo" }],
					workflows: ["pbt"],
					actions: ["create-branch"],
				},
				{
					id: "beta",
					productContext: "Beta customers",
					goals: ["ship beta"],
					version: 1,
					repos: [{ id: "shared-repo" }],
					workflows: ["pbt"],
					actions: ["create-branch"],
				},
				{
					id: "gamma",
					productContext: "Gamma customers",
					goals: ["ship gamma"],
					version: 1,
					repos: [{ id: "gamma-repo" }],
					workflows: ["pbt"],
					actions: ["create-branch"],
				},
			],
			intent: {
				version: 1,
				standingPreferences: ["do not interrupt active work"],
				priorities: { alpha: 1, beta: 1, gamma: 1 },
			},
		}),
		{ mode: 0o600 },
	);
	chmodSync(configPath, 0o600);
	const registry = loadProjectRegistry(configPath);
	const store = FactoryStore.open(join(dir, "state"));
	stores.push(store);
	const tasks = createTaskService({ store, registry, now: () => 100 });
	const dispatched: string[] = [];
	const scheduler = createScheduler({
		store,
		registry,
		capacity: 2,
		dispatch: async (task) => {
			dispatched.push(task.id);
		},
	});
	return { store, registry, tasks, scheduler, dispatched };
}

function submit(
	f: ReturnType<typeof fixture>,
	projectId: "alpha" | "beta" | "gamma",
	externalId: string,
) {
	return f.tasks.submitTask({
		projectId,
		title: `${projectId} ${externalId}`,
		request: `Implement ${externalId}`,
		source: { kind: "manual", externalId },
	});
}

afterEach(() => {
	for (const store of stores.splice(0)) store.close();
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

test("duplicate_source_returns_same_task", () => {
	const f = fixture();
	const first = submit(f, "alpha", "ticket-1");
	const second = submit(f, "alpha", "ticket-1");
	expect(second).toEqual(first);
	expect(f.store.tasks()).toHaveLength(1);
	expect(f.store.eventsAfter(0, 20).map((event) => event.type)).toEqual([
		"task.queued",
	]);
});

test("unknown_project_is_rejected", () => {
	const f = fixture();
	expect(() =>
		f.tasks.submitTask({
			projectId: "unknown",
			title: "Unknown",
			request: "This must never enter a queue",
			source: { kind: "cli", externalId: "unknown-1" },
		}),
	).toThrow(/Unknown project/);
	expect(f.store.tasks()).toHaveLength(0);
});

test("two_projects_use_two_slots", async () => {
	const f = fixture();
	const alpha = submit(f, "alpha", "alpha-1");
	const beta = submit(f, "beta", "beta-1");
	await f.scheduler.tickScheduler(200);
	expect(f.dispatched).toEqual([alpha.id, beta.id]);
	expect(
		f.store
			.tasks("running")
			.map((task) => task.projectId)
			.sort(),
	).toEqual(["alpha", "beta"]);
});

test("waiting_for_decision_frees_slot", async () => {
	const f = fixture();
	const alpha = submit(f, "alpha", "alpha-1");
	const beta = submit(f, "beta", "beta-1");
	await f.scheduler.tickScheduler(200);
	f.store.setTaskState(alpha.id, "waiting", 201, "decision");
	const gamma = submit(f, "gamma", "gamma-1");
	await f.scheduler.tickScheduler(202);
	expect(f.store.getTask(alpha.id)?.waitingReason).toBe("decision");
	expect(f.store.getTask(beta.id)?.state).toBe("running");
	expect(f.store.getTask(gamma.id)?.state).toBe("running");
});

test("priority_update_selects_next_project_without_interrupting_a_worker", async () => {
	const f = fixture();
	const alpha = submit(f, "alpha", "alpha-1");
	const beta = submit(f, "beta", "beta-1");
	const gamma = submit(f, "gamma", "gamma-1");
	await f.scheduler.tickScheduler(200);
	f.registry.updateIntent({
		...f.registry.intent,
		version: 2,
		priorities: { alpha: 1, beta: 1, gamma: 9 },
	});
	f.store.setTaskState(beta.id, "waiting", 201, "decision");
	await f.scheduler.tickScheduler(202);
	expect(f.store.getTask(alpha.id)?.state).toBe("running");
	expect(f.store.getTask(gamma.id)?.state).toBe("running");
});

test("first_mate_recommends_project_but_cannot_override_operator_or_fairness", async () => {
	const f = fixture();
	const alpha = submit(f, "alpha", "recommended");
	const beta = submit(f, "beta", "operator-priority");
	const gamma = submit(f, "gamma", "equal");
	f.registry.updateIntent({
		...f.registry.intent,
		version: 2,
		priorities: { alpha: 1, beta: 2, gamma: 1 },
	});
	const scheduler = createScheduler({
		store: f.store,
		registry: f.registry,
		capacity: 1,
		recommendedProject: () => "alpha",
		async dispatch(task) {
			f.dispatched.push(task.id);
		},
	});
	await scheduler.tickScheduler(200);
	expect(f.dispatched).toEqual([beta.id]);
	f.store.setTaskState(beta.id, "completed", 201);
	await scheduler.tickScheduler(202);
	expect(f.dispatched).toEqual([beta.id, alpha.id]);
	f.store.setTaskState(alpha.id, "completed", 203);
	const nextAlpha = submit(f, "alpha", "newer");
	await scheduler.tickScheduler(204);
	expect(f.dispatched).toEqual([beta.id, alpha.id, gamma.id]);
	expect(f.store.getTask(nextAlpha.id)?.state).toBe("queued");
});

test("revoked_enrollment_blocks_reserved_but_unstarted_job_after_restart", async () => {
	const f = fixture();
	const task = submit(f, "alpha", "alpha-revoked");
	const scheduler = createScheduler({
		store: f.store,
		registry: f.registry,
		prepareJob: () => ({
			repoId: "shared-repo",
			configFingerprint: "prior-enrollment",
			options: {
				request: task.request,
				qualityProfile: {
					required: ["unit"],
					commands: { unit: "true" },
					timeoutMs: 1000,
				},
			},
		}),
	});
	await scheduler.tickScheduler(200);
	const [job] = f.store.dispatchableJobs();
	expect(job?.key.taskId).toBe(task.id);
	const reopened = FactoryStore.open(f.store.stateDir);
	stores.push(reopened);
	await createScheduler({
		store: reopened,
		registry: f.registry,
		prepareJob: () => null,
	}).tickScheduler(201);
	expect(reopened.getTask(task.id)?.state).toBe("blocked");
	expect(reopened.getJob(job.key)?.state).toBe("blocked");
	expect(reopened.reserveJob(job.key, 202)).toBeNull();
});

test("busy_project_cannot_starve_next_eligible_project", async () => {
	const f = fixture();
	const alphaOne = submit(f, "alpha", "alpha-1");
	submit(f, "alpha", "alpha-2");
	const beta = submit(f, "beta", "beta-1");
	await Promise.all([
		f.scheduler.tickScheduler(200),
		f.scheduler.tickScheduler(200),
	]);
	expect(f.dispatched.sort()).toEqual([alphaOne.id, beta.id].sort());
	expect(f.store.tasks("running")).toHaveLength(2);
	expect(
		new Set(f.store.tasks("running").map((task) => task.projectId)),
	).toEqual(new Set(["alpha", "beta"]));
});
