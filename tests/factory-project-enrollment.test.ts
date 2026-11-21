import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	EnrolledRepo,
	ProjectCharter,
} from "../extensions/eregion/factory/contracts.js";
import {
	ProjectEnrollmentService,
	type EnrollmentRecord,
} from "../extensions/eregion/factory/project-enrollment.js";
import { RuntimeProjectRegistry } from "../extensions/eregion/factory/runtime-registry.js";
import { ProjectRegistry } from "../extensions/eregion/factory/projects.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import { createTaskService } from "../extensions/eregion/factory/tasks.js";

const dirs: string[] = [];
const stores: FactoryStore[] = [];
const qualityProfile = {
	required: ["unit"],
	commands: { unit: "true" },
	timeoutMs: 1_000,
};

function charter(id: string): ProjectCharter {
	return {
		id,
		version: 1,
		productContext: `${id} product`,
		goals: [`Ship ${id}`],
		repos: [{ id: "web" }],
		workflows: ["pbt-simple"],
		actions: ["create-branch"],
		integrationRecipes: [
			{
				id: "offline-web",
				version: 1,
				repoIds: ["web"],
				scenario: "offline web check",
				executable: "/opt/eregion/factory-agent/bin/check-web",
				args: [],
				timeoutMs: 1_000,
			},
		],
	};
}

function repo(projectId: string, root: string): EnrolledRepo {
	return {
		projectId,
		repoId: "web",
		clonePath: join(root, `${projectId}-clone`),
		workspaceRoot: join(root, `${projectId}-workspaces`),
		baseRef: "refs/heads/main",
		qualityProfile,
		worktrunkPolicy: "hooks-disabled",
	};
}

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "factory-enrollment-"));
	dirs.push(root);
	const store = FactoryStore.open(join(root, "state"));
	stores.push(store);
	const owner = charter("alpha");
	const registry = new ProjectRegistry([owner], {
		version: 1,
		standingPreferences: ["local only"],
		priorities: { alpha: 1 },
	});
	let reject = false;
	const service = new ProjectEnrollmentService({
		store,
		ownerRegistry: registry,
		ownerRepos: [repo("alpha", root)],
		prepare: (record) => {
			if (reject || record.preparedBase !== "a".repeat(40))
				throw new Error("Prepared checkout cannot be verified");
			return { workerContext: record.workerContext };
		},
	});
	const record = (projectId = "beta"): EnrollmentRecord => ({
		project: charter(projectId),
		repo: repo(projectId, root),
		preparedBase: "a".repeat(40),
		workerContext: `worker:${projectId}:web`,
		recipeId: "offline-web",
	});
	return {
		root,
		store,
		registry,
		service,
		record,
		setReject(value: boolean) {
			reject = value;
		},
	};
}

afterEach(() => {
	for (const store of stores.splice(0)) store.close();
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

test("existing_serve_admits_new_project_without_restart", () => {
	const f = fixture();
	const before = f.service.currentRuntime();
	const runningTasks = createTaskService({
		store: f.store,
		registry: new RuntimeProjectRegistry(f.service),
	});
	const alpha = runningTasks.submitTask({
		projectId: "alpha",
		title: "Keep running",
		request: "Do not redirect this task",
		source: { kind: "manual", externalId: "alpha-running" },
	});
	const revision = f.service.stage(f.record());
	const active = f.service.activateEnrollment(before.generation, revision);
	const after = f.service.currentRuntime();
	const beta = runningTasks.submitTask({
		projectId: "beta",
		title: "New project",
		request: "Admit after publication",
		source: { kind: "manual", externalId: "beta-new" },
	});

	expect(active).toBe(after);
	expect(after.generation).toBe(before.generation + 1);
	expect(after.registry.project("beta")?.id).toBe("beta");
	expect(
		after.workers.find(({ repo }) => repo.projectId === "beta")?.workerContext,
	).toBe("worker:beta:web");
	expect(f.store.getTask(alpha.id)?.projectId).toBe("alpha");
	expect(f.store.getTask(beta.id)?.projectId).toBe("beta");
});

test("activation_failure_preserves_running_generation", () => {
	const f = fixture();
	const before = f.service.currentRuntime();
	const revision = f.service.stage(f.record());
	f.setReject(true);

	expect(() =>
		f.service.activateEnrollment(before.generation, revision),
	).toThrow(/verified/);
	expect(f.service.currentRuntime()).toBe(before);
	expect(f.service.currentRuntime().registry.project("beta")).toBeUndefined();
});

test("activated_enrollment_is_reconciled_before_restart_admission", () => {
	const f = fixture();
	const revision = f.service.stage(f.record());
	f.service.activateEnrollment(0, revision);
	const reopened = new ProjectEnrollmentService({
		store: f.store,
		ownerRegistry: f.registry,
		ownerRepos: [repo("alpha", f.root)],
		prepare: (record) => ({ workerContext: record.workerContext }),
	});
	const runtime = reopened.currentRuntime();
	const tasks = createTaskService({
		store: f.store,
		registry: runtime.registry,
	});

	expect(runtime.generation).toBe(1);
	expect(runtime.registry.project("beta")?.id).toBe("beta");
	expect(
		tasks.submitTask({
			projectId: "beta",
			title: "Recovered enrollment",
			request: "Admission follows reconciliation",
			source: { kind: "manual", externalId: "beta-restart" },
		}).projectId,
	).toBe("beta");
});

test("overlays_cannot_shadow_owner_enrolled_ids", () => {
	const f = fixture();
	expect(() => f.service.stage(f.record("alpha"))).toThrow(/shadow/i);
	expect(() =>
		f.service.stage({ ...f.record(), repo: repo("alpha", f.root) }),
	).toThrow(/agree/);
});
