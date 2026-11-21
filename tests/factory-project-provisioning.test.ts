import { expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
	readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { staticWebScaffold } from "../extensions/eregion/factory/project-recipes.js";
import { ProjectProvisioningService } from "../extensions/eregion/factory/provisioning.js";
import { ProjectEnrollmentService } from "../extensions/eregion/factory/project-enrollment.js";
import { ProjectRegistry } from "../extensions/eregion/factory/projects.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";

const actor = { role: "operator", id: "owner" } as const;
async function fixture(body: (f: ReturnType<typeof setup>) => Promise<void>) {
	const f = setup();
	try {
		await body(f);
	} finally {
		f.store.close();
		rmSync(f.dir, { recursive: true, force: true });
	}
}
function setup() {
	const dir = mkdtempSync(join(tmpdir(), "managed-project-"));
	const managedRoot = join(dir, "managed");
	mkdirSync(managedRoot, { mode: 0o700 });
	const store = FactoryStore.open(join(dir, "state"));
	const owner = new ProjectRegistry(
		[
			{
				id: "owner",
				version: 1,
				goals: ["local"],
				productContext: "Owner",
				actions: ["create-branch"],
				workflows: ["b"],
				repos: [{ id: "web" }],
			},
		],
		{ version: 1, standingPreferences: ["offline"], priorities: {} },
	);
	const enrollment = new ProjectEnrollmentService({
		store,
		ownerRegistry: owner,
		ownerRepos: [],
		prepare: (record) => ({ workerContext: record.workerContext }),
	});
	const threadId = store.conversations.createTopic(actor, {
		title: "New site",
		submissionId: "topic",
	});
	const brief = store.conversations.proposeNewProjectBrief(actor, threadId, 0, {
		title: "Site",
		request: "Add a counter",
		goals: ["Offline"],
		acceptanceCriteria: ["Counter increments"],
	});
	const input = {
		threadId,
		briefVersion: brief.version,
		recipeId: "static-web-v1",
		slug: "new-site",
		submissionId: "create",
	};
	let checks = 0;
	let crash = false;
	let unsafe = false;
	let admissionInterrupted = false;
	const service = () =>
		new ProjectProvisioningService({
			store,
			operatorId: actor.id,
			managedRoot,
			enrollment,
			async scaffold() {
				return unsafe
					? { ...staticWebScaffold, "../outside": "unapproved" }
					: staticWebScaffold;
			},
			async verify() {
				checks++;
				if (crash) throw new Error("interrupted");
				return undefined;
			},
			enqueue(row, draft) {
				if (admissionInterrupted) throw new Error("admission interrupted");
				return store.submitTask(
					{
						id: row.requestId,
						source: { kind: "manual", externalId: row.requestId },
						projectId: row.slug,
						title: draft.title,
						request: draft.request,
						charterVersion: 1,
						version: 0,
						createdAt: 1,
						state: "queued",
					},
					1,
				).id;
			},
		});
	return {
		dir,
		managedRoot,
		store,
		service,
		enrollment,
		input,
		checks: () => checks,
		unsafe: () => {
			unsafe = true;
		},
		interruptAdmission(value: boolean) {
			admissionInterrupted = value;
		},
		crash(value: boolean) {
			crash = value;
		},
	};
}

test("approved_brief_enrolls_and_starts_once", () =>
	fixture(async (f) => {
		const service = f.service();
		const row = service.requestProject(actor, f.input);
		expect(f.store.tasks()).toHaveLength(0);
		const done = await service.reconcileProvision(row.requestId);
		expect(done.phase).toBe("implementation-queued");
		expect(
			f.enrollment.currentRuntime().registry.project(f.input.slug)?.goals,
		).toEqual(["Offline"]);
		expect(
			f.service().requestProject(actor, { ...f.input, submissionId: "again" })
				.taskId,
		).toBe(done.taskId);
		expect(f.store.tasks()).toHaveLength(1);
	}));

test("crash_after_scaffold_reuses_owned_staging", () =>
	fixture(async (f) => {
		const service = f.service();
		const row = service.requestProject(actor, f.input);
		f.crash(true);
		await expect(service.reconcileProvision(row.requestId)).rejects.toThrow(
			"interrupted",
		);
		const index = join(row.stagingRoot, "repo", "public", "index.html");
		const before = readFileSync(index, "utf8");
		f.crash(false);
		expect((await f.service().reconcileProvision(row.requestId)).phase).toBe(
			"implementation-queued",
		);
		expect(readFileSync(index, "utf8")).toBe(before);
	}));

test("slug_collision_never_adopts_existing_repo", () =>
	fixture(async (f) => {
		const service = f.service();
		mkdirSync(join(f.managedRoot, f.input.slug));
		const sentinel = join(f.managedRoot, f.input.slug, "existing");
		writeFileSync(sentinel, "keep");
		const row = service.requestProject(actor, f.input);
		expect((await service.reconcileProvision(row.requestId)).blocker).toMatch(
			/collision/i,
		);
		expect(readFileSync(sentinel, "utf8")).toBe("keep");
		expect(f.checks()).toBe(0);
	}));

test("unavailable_recipe_blocks_without_network_fallback", () =>
	fixture(async (f) => {
		const service = f.service();
		expect(() =>
			service.requestProject(actor, { ...f.input, slug: "../outside" }),
		).toThrow();
		const row = service.requestProject(actor, {
			...f.input,
			recipeId: "unavailable",
		});
		expect((await service.reconcileProvision(row.requestId)).blocker).toMatch(
			/unsupported/i,
		);
		expect(f.checks()).toBe(0);
	}));

test("unapproved recipe output cannot write outside staging", () =>
	fixture(async (f) => {
		f.unsafe();
		const service = f.service(),
			row = service.requestProject(actor, f.input);
		expect((await service.reconcileProvision(row.requestId)).blocker).toMatch(
			/manifest/,
		);
		expect(f.checks()).toBe(0);
	}));

test("crash after enrollment recovers the task outbox exactly once", () =>
	fixture(async (f) => {
		const service = f.service(),
			row = service.requestProject(actor, f.input);
		f.interruptAdmission(true);
		await expect(service.reconcileProvision(row.requestId)).rejects.toThrow(
			"admission interrupted",
		);
		expect(f.store.provisionForThread(row.threadId)?.phase).toBe("enrolled");
		expect(f.store.tasks()).toHaveLength(0);
		f.interruptAdmission(false);
		expect((await f.service().reconcileProvision(row.requestId)).phase).toBe(
			"implementation-queued",
		);
		expect((await f.service().reconcileProvision(row.requestId)).phase).toBe(
			"implementation-queued",
		);
		expect(f.store.tasks()).toHaveLength(1);
	}));

test("symlinked staging is never followed", () =>
	fixture(async (f) => {
		const service = f.service();
		const row = service.requestProject(actor, f.input);
		symlinkSync(f.dir, row.stagingRoot);
		expect((await service.reconcileProvision(row.requestId)).phase).toBe(
			"blocked",
		);
		expect(f.checks()).toBe(0);
	}));
