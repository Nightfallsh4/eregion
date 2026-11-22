import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	FactoryMaintenance,
	MutationWithheldError,
} from "../extensions/eregion/factory/maintenance.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import { serviceFixture, waitFor } from "./fixtures/factory-service.js";
import { createDashboardHandler } from "../extensions/eregion/factory/dashboard.js";
import { runFactoryCli } from "../extensions/eregion/factory/cli.js";

const paths: string[] = [];
const stores: FactoryStore[] = [];
afterEach(() => {
	for (const store of stores.splice(0)) store.close();
	for (const path of paths.splice(0))
		rmSync(path, { recursive: true, force: true });
});

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "factory-maintenance-"));
	paths.push(root);
	const store = FactoryStore.open(join(root, "state"));
	stores.push(store);
	return { store, maintenance: new FactoryMaintenance(store, () => 1000) };
}

test("freeze_gates_dashboard_ingress_cli_timers_and_brokers", () => {
	const { maintenance } = fixture();
	for (const participant of ["dashboard", "ingress", "cli", "timer", "broker"])
		expect(maintenance.admit(participant).mode).toBe("normal");
	maintenance.requestDrain("settings-op");
	expect(() => maintenance.admit("ingress")).toThrow(MutationWithheldError);
	expect(maintenance.freeze("settings-op")).toMatchObject({ mode: "frozen" });
	expect(() => maintenance.admit("dashboard")).toThrow(/retry/i);
	maintenance.resume("settings-op");
	expect(maintenance.admit("cli").mode).toBe("normal");
});

test("unknown_worker_exit_keeps_slot_fenced", () => {
	const { maintenance } = fixture();
	maintenance.track("worker:job-1", "uncertain");
	maintenance.requestDrain("operation");
	expect(maintenance.freeze("operation")).toMatchObject({
		mode: "draining",
		blockers: ["worker:job-1"],
	});
	maintenance.settle("worker:job-1");
	expect(maintenance.freeze("operation").mode).toBe("frozen");
});

test("freeze_leaves_queued_work_and_pending_decisions_intact", () => {
	const { maintenance } = fixture();
	maintenance.track("worker:running", "active");
	maintenance.requestDrain("operation");
	maintenance.settle("worker:running");
	maintenance.freeze("operation");
	expect(maintenance.status()).toMatchObject({ mode: "frozen", blockers: [] });
	maintenance.resume("operation");
	expect(maintenance.status().mode).toBe("normal");
});

test("a dashboard mutation admitted before drain must settle before the checkpoint", async () => {
	const { maintenance, store } = fixture();
	const entered = Promise.withResolvers<void>(),
		finish = Promise.withResolvers<void>();
	const handler = createDashboardHandler(
		{
			secret: "fixture",
			maintenance,
			snapshot: () => ({ tasks: [], events: [] }),
			features: [
				async (request, url) => {
					if (request.method !== "POST" || url.pathname !== "/probe") return;
					entered.resolve();
					await finish.promise;
					store.recordCommandEvent(1000, "", "fixture", "applied");
					return Response.json({ done: true });
				},
			],
		},
		() => "http://127.0.0.1:4100",
	);
	const origin = "http://127.0.0.1:4100";
	const signed = await handler(
		new Request(`${origin}/session`, {
			method: "POST",
			headers: { origin },
			body: JSON.stringify({ secret: "fixture" }),
		}),
	);
	const cookie = signed.headers.get("set-cookie")?.split(";")[0] ?? "";
	const request = () =>
		handler(
			new Request(`${origin}/probe`, {
				method: "POST",
				headers: { origin, cookie },
			}),
		);
	const first = request();
	await entered.promise;
	expect(maintenance.freeze("op").mode).toBe("draining");
	const withheld = await request();
	expect(withheld.status).toBe(503);
	expect(withheld.headers.get("retry-after")).toBe("5");
	expect(store.eventCursor()).toBe(0);
	finish.resolve();
	expect((await first).status).toBe(200);
	expect(maintenance.freeze("op").mode).toBe("frozen");
	expect(store.eventCursor()).toBe(1);
});

test("writer_lock_survives_foreground_service_collision; actual CLI mutations and dashboard are fenced", async () => {
	const f = serviceFixture();
	const store = FactoryStore.open(f.stateDir);
	const key = {
		jobId: "prior",
		taskId: "prior-task",
		projectId: "project",
		repoId: "repo",
	};
	store.submitJob(
		key,
		"Prior",
		{ request: "retained", qualityProfile: f.repo.qualityProfile },
		"different binding",
		1,
	);
	const decision = store.openDecision({
		kind: "clarification",
		payload: { questions: [{ id: "q", text: "Which one?" }] },
		requester: { role: "coordinator", id: "factory" },
		assignee: "owner",
		reason: "fixture",
		scope: key,
		expiresAt: Date.now() + 60_000,
	});
	const running = f.start();
	try {
		const url = await running.url(),
			api = await f.signIn(url);
		await expect(runFactoryCli(["serve", "--config", f.file])).rejects.toThrow(
			/writer is already owned/,
		);
		const frozen = await waitFor(async () => {
			const status = await f.call(
				"maintenance-freeze",
				"--operation",
				"test-freeze",
			);
			return status.mode === "frozen" ? status : undefined;
		});
		expect(frozen.operationId).toBe("test-freeze");
		const before = store.eventCursor();
		const submit = () =>
			f.call(
				"submit",
				"--project",
				"project",
				"--title",
				"New",
				"--request",
				"Fixture",
			);
		await expect(submit()).rejects.toThrow(/retry/i);
		expect(
			(
				await api("/api/schedules/changes", {
					action: "schedule.archive",
					scheduleId: "none",
					expectedVersion: 1,
				})
			).status,
		).toBe(503);
		expect((await api("/api/service/status")).status).toBe(200);
		expect(f.launches()).toBe(0);
		expect(store.getJob(key)?.state).toBe("queued");
		expect(store.getDecision(decision.requestId)?.status).toBe("pending");
		expect(store.eventCursor()).toBe(before);
		await running.stop();
		await expect(submit()).rejects.toThrow(/retry/i);
		const reopened = f.start(false);
		try {
			await reopened.url();
			await expect(
				f.call("maintenance-resume", "--operation", "late"),
			).rejects.toThrow(/owning/);
			await f.call("maintenance-resume", "--operation", "test-freeze");
			expect(await submit()).toMatchObject({ projectId: "project" });
		} finally {
			await reopened.stop();
		}
	} finally {
		await running.stop();
		store.close();
		f.cleanup();
	}
}, 15000);

test("the supervised coordinator switches a healthy bind and rolls back a refused one", async () => {
	const f = serviceFixture();
	const busy = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => new Response("occupied"),
	});
	const running = f.start();
	try {
		const first = await f.signIn(await running.url());
		const stage = async (
			api: typeof first,
			expectedRevision: number,
			port: number,
			expectedStagedRevision?: number,
		) => {
			const response = await api("/api/settings/changes", {
				expectedRevision,
				expectedStagedRevision,
				submissionId: `stage-${port}`,
				patch: { "dashboard.port": port },
			});
			expect(response.status).toBeLessThan(300);
		};
		await stage(first, 1, busy.port ?? 0);
		await f.call("service-apply", "--revision", "1", "--staged", "2");
		await waitFor(async () => {
			const s = await f.call("service-status");
			return s.health === "healthy" &&
				s.maintenance.mode === "normal" &&
				s.activeRevision === 1 &&
				s.stagedRevision === 2
				? true
				: undefined;
		});
		busy.stop(true);
		const next = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => new Response("temporary"),
		});
		const nextPort = next.port ?? 0;
		await next.stop(true);
		const recovered = await f.signIn(await running.url());
		await stage(recovered, 1, nextPort, 2);
		await f.call("service-apply", "--revision", "1", "--staged", "3");
		await waitFor(async () => {
			const s = await f.call("service-status");
			return s.activeRevision === 3 &&
				s.health === "healthy" &&
				s.maintenance.mode === "normal"
				? true
				: undefined;
		});
		const active = await f.signIn(`http://127.0.0.1:${nextPort}`);
		expect(await (await active("/api/service/status")).json()).toMatchObject({
			activeRevision: 3,
			health: "healthy",
		});
	} finally {
		busy.stop(true);
		await running.stop();
		f.cleanup();
	}
}, 15000);

test("state relocation preserves SQLite state and leaves the prior root frozen for recovery", async () => {
	const f = serviceFixture();
	const old = FactoryStore.open(f.stateDir);
	const target = join(f.root, "moved-state");
	const key = {
		jobId: "retained",
		taskId: "retained-task",
		projectId: "project",
		repoId: "repo",
	};
	const decision = old.openDecision({
		kind: "clarification",
		payload: { questions: [{ id: "q", text: "Which one?" }] },
		requester: { id: "factory", role: "coordinator" },
		assignee: "owner",
		reason: "fixture",
		scope: key,
		expiresAt: Date.now() + 60_000,
	});
	const running = f.start();
	try {
		let api = await f.signIn(await running.url());
		const stage = async (
			submissionId: string,
			expectedStagedRevision?: number,
		) => {
			const result = await api("/api/settings/changes", {
				expectedRevision: 1,
				submissionId,
				expectedStagedRevision,
				patch: { stateDir: target },
			});
			expect(result.status).toBeLessThan(300);
		};
		const opaque = join(f.stateDir, "owner-backup.json");
		writeFileSync(opaque, "{}", { mode: 0o600 });
		await stage("incompatible");
		await f.call("service-apply", "--revision", "1", "--staged", "2");
		await waitFor(async () => {
			const s = await f.call("service-status");
			return s.activeRevision === 1 &&
				s.stagedRevision === 2 &&
				s.maintenance.mode === "normal"
				? true
				: undefined;
		});
		expect(existsSync(opaque)).toBe(true);
		expect(existsSync(target)).toBe(false);
		rmSync(opaque);
		api = await f.signIn(await running.url());
		await stage("compatible", 2);
		await f.call("service-apply", "--revision", "1", "--staged", "3");
		await waitFor(async () => {
			const s = await f.call("service-status");
			return s.activeRevision === 3 && s.maintenance.mode === "normal"
				? true
				: undefined;
		});
		await running.stop();
		const restarted = f.start();
		try {
			await restarted.url();
			expect(await f.call("service-status")).toMatchObject({
				activeRevision: 3,
				health: "healthy",
			});
			const moved = FactoryStore.readOnly(target);
			try {
				expect(moved?.getDecision(decision.requestId)?.status).toBe("pending");
			} finally {
				moved?.close();
			}
			expect(new FactoryMaintenance(old).mode).toBe("frozen");
			expect(old.settingsManifest()?.activeRevision).toBe(1);
		} finally {
			await restarted.stop();
		}
	} finally {
		await running.stop();
		old.close();
		f.cleanup();
	}
}, 15000);

test("a late operation cannot clear another operation freeze", () => {
	const { maintenance } = fixture();
	maintenance.requestDrain("first");
	maintenance.freeze("first");
	expect(() => maintenance.resume("late")).toThrow(/operation/i);
	expect(maintenance.status().mode).toBe("frozen");
});
