import { expect, test, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCron, MINUTE } from "../extensions/eregion/factory/cron.js";
import { ScheduleService } from "../extensions/eregion/factory/schedules.js";
import { FactoryMaintenance } from "../extensions/eregion/factory/maintenance.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import { createTaskService } from "../extensions/eregion/factory/tasks.js";
import { parseProjectRegistry } from "../extensions/eregion/factory/projects.js";

const base = Date.UTC(2026, 0, 1);
const owner = { id: "owner", role: "operator" } as const;
const mate = { id: "first-mate", role: "first-mate" } as const;
const template = { projectId: "project", title: "Scheduled", request: "Run" };
const close: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of close.splice(0)) cleanup();
});
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "factory-schedule-"));
	let store = FactoryStore.open(root),
		delegated = true,
		enrolled = true,
		fail = false,
		now = base;
	const registry = parseProjectRegistry({
		projects: [
			{
				id: "project",
				version: 1,
				productContext: "Fixture",
				goals: ["Verify"],
				repos: [{ id: "app" }],
				actions: ["create-branch"],
				workflows: ["b"],
			},
		],
		intent: { version: 1, priorities: {}, standingPreferences: ["Local only"] },
	});
	function service() {
		const tasks = createTaskService({
			store,
			registry,
			allowsRepo: () => enrolled,
		});
		return new ScheduleService({
			store,
			maintenance: new FactoryMaintenance(store),
			allowed: (actor) =>
				actor.id === owner.id || (actor.id === mate.id && delegated),
			now: () => now,
			tasks: {
				validateScheduleTemplate: (t) => tasks.validateScheduleTemplate(t),
				submitScheduleTask: (t, id) => {
					const task = tasks.submitScheduleTask(t, id);
					if (fail) throw new Error("injected after admission");
					return task;
				},
			},
		});
	}
	close.push(() => {
		store.close();
		rmSync(root, { recursive: true, force: true });
	});
	return {
		get store() {
			return store;
		},
		service,
		restart() {
			store.close();
			store = FactoryStore.open(root);
			return service();
		},
		revoke: () => {
			delegated = false;
		},
		unenroll: () => {
			enrolled = false;
		},
		fail: (value: boolean) => {
			fail = value;
		},
		now: (minute: number) => {
			now = base + minute * MINUTE;
			return now;
		},
	};
}
const proposal = {
	cron: "* * * * *",
	taskTemplate: template,
	submissionId: "create",
};

test("occurrence_is_dispatched_once_across_restart", async () => {
	const f = fixture(),
		service = f.service();
	const row = service.saveSchedule(owner, proposal);
	const [started] = await service.tickSchedules(f.now(1));
	expect(started).toMatchObject({
		scheduleId: row.scheduleId,
		status: "dispatched",
	});
	const reopened = f.restart();
	expect(await reopened.tickSchedules(f.now(1) + 500)).toEqual([]);
	expect(await reopened.tickSchedules(f.now(0))).toEqual([]);
	expect(f.store.tasks()).toHaveLength(1);
	expect(f.store.tasks()[0].source).toEqual({
		kind: "schedule",
		externalId: `${row.scheduleId}:2026-01-01T00:01:00.000Z`,
	});
});

test("downtime_skips_missed_intervals_without_burst", async () => {
	const f = fixture(),
		service = f.service();
	service.saveSchedule(owner, { ...proposal, cron: "*/5 * * * *" });
	const reopened = f.restart();
	const outcomes = await reopened.tickSchedules(f.now(60));
	expect(outcomes.map((r) => r.status)).toEqual(["skipped", "dispatched"]);
	expect(outcomes[0].scheduledAtUtc).toBe("2026-01-01T00:55:00.000Z");
	expect(await reopened.tickSchedules(f.now(55))).toEqual([]);
	expect(f.store.tasks()).toHaveLength(1);
});

test("same_schedule_never_overlaps_nonterminal_task", async () => {
	const f = fixture(),
		service = f.service();
	service.saveSchedule(owner, proposal);
	const [first] = await service.tickSchedules(f.now(1));
	expect(await service.tickSchedules(f.now(2))).toMatchObject([
		{
			status: "skipped",
			reason: "prior task nonterminal",
			taskId: first.taskId,
		},
	]);
	expect(f.store.tasks()).toHaveLength(1);
});

test("pause_or_edit_race_prevents_stale_start", async () => {
	const f = fixture(),
		service = f.service(),
		row = service.saveSchedule(owner, proposal);
	f.now(1);
	const paused = service.setSchedulePaused(owner, {
		scheduleId: row.scheduleId,
		expectedVersion: row.version,
		paused: true,
	});
	expect(() =>
		service.saveSchedule(owner, {
			...proposal,
			submissionId: "edit",
			scheduleId: row.scheduleId,
			expectedVersion: 1,
		}),
	).toThrow(/stale/i);
	service.setSchedulePaused(owner, {
		scheduleId: row.scheduleId,
		expectedVersion: paused.version,
		paused: false,
	});
	expect(await service.tickSchedules(f.now(1))).toEqual([]);
	expect(f.store.tasks()).toHaveLength(0);
});

test("schedule_rechecks_charter_and_delegation_at_dispatch", async () => {
	const f = fixture(),
		service = f.service();
	service.saveSchedule(mate, proposal);
	service.saveSchedule(owner, proposal);
	f.revoke();
	f.unenroll();
	expect((await service.tickSchedules(f.now(1))).map((r) => r.status)).toEqual([
		"blocked",
		"blocked",
	]);
	expect(service.list(owner).every((r) => r.blocked && !r.nextUtc)).toBe(true);
	expect(f.store.tasks()).toHaveLength(0);
});

test("task admission and occurrence rollback together", async () => {
	const f = fixture(),
		service = f.service();
	service.saveSchedule(owner, proposal);
	f.fail(true);
	await expect(service.tickSchedules(f.now(1))).rejects.toThrow(
		"injected after admission",
	);
	expect(f.store.tasks()).toHaveLength(0);
	f.fail(false);
	expect(await f.restart().tickSchedules(f.now(1))).toMatchObject([
		{ status: "dispatched" },
	]);
});

test("numeric cron uses UTC DOM/DOW OR matching and handles rare dates", () => {
	const cron = parseCron("0 12 1 * 1");
	expect(cron.matches(new Date("2026-01-05T12:00:00.000Z"))).toBe(true);
	expect(cron.matches(new Date("2026-02-01T12:00:00.000Z"))).toBe(true);
	expect(parseCron("0 0 29 2 *").next(Date.UTC(2096, 2))).toBe(
		Date.UTC(2104, 1, 29),
	);
	for (const invalid of [
		"0x1 * * * *",
		"1-2-3 * * * *",
		"1/2/3 * * * *",
		"* * * * 8",
	])
		expect(() => parseCron(invalid)).toThrow();
});
