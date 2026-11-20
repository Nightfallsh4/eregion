import { expect, test } from "bun:test";
import {
	classifyProgressSignal,
	createDashboardPoll,
	decisionUpdate,
	firstActiveRail,
	shouldShowActiveSweep,
	type ActiveSweepState,
	type ProgressSignalState,
} from "../extensions/eregion/factory/dashboard-client.js";

const rail: ProgressSignalState = {
	kind: "rail",
	identity: "project/task/repository",
	state: "pending",
	cursor: 5,
};
const job: ProgressSignalState = {
	kind: "job",
	identity: "project/task/job",
	state: "running",
	cursor: 5,
};
const decision: ProgressSignalState = {
	kind: "decision",
	identity: "request",
	state: "waiting",
	cursor: 5,
};

test("confirmed_milestone_and_decision_fire_once", () => {
	for (const [previous, state, signal] of [
		[rail, "active", "milestone"],
		[job, "completed", "completed"],
		[decision, "actionable", "decision"],
	] as const) {
		const next = { ...previous, state, cursor: 6 };
		expect(classifyProgressSignal(previous, next)).toBe(signal);
		expect(classifyProgressSignal(next, { ...next, cursor: 7 })).toBeNull();
	}
});

test("unchanged_or_replayed_poll_has_no_motion", () => {
	expect(
		classifyProgressSignal(undefined, { ...rail, state: "active" }),
	).toBeNull();
	expect(classifyProgressSignal(rail, { ...rail, state: "paused" })).toBeNull();
	expect(
		classifyProgressSignal(rail, { ...rail, state: "completed", cursor: 4 }),
	).toBeNull();
	expect(
		classifyProgressSignal(rail, {
			...rail,
			identity: "other-task",
			state: "active",
			cursor: 6,
		}),
	).toBeNull();
	expect(
		classifyProgressSignal(
			{ ...decision, state: "actionable" },
			{ ...decision, state: "history", cursor: 6 },
		),
	).toBeNull();
});

const active: ActiveSweepState = {
	workerActive: true,
	connection: "Live",
	documentVisible: true,
	reducedMotion: false,
	inViewport: true,
	eventTime: 1000,
	now: 60_999,
};
test("stale_or_hidden_view_stops_the_active_sweep", () => {
	expect(shouldShowActiveSweep(active)).toBe(true);
	for (const state of [
		{ now: 61_000 },
		{ documentVisible: false },
		{ connection: "Reconnecting" as const },
		{ connection: "Session expired" as const },
		{ reducedMotion: true },
		{ eventTime: undefined },
		{ workerActive: false },
		{ inViewport: false },
	])
		expect(shouldShowActiveSweep({ ...active, ...state })).toBe(false);
});

test("only_one_visible_active_rail_can_sweep", () => {
	expect(
		firstActiveRail([{ ...active, inViewport: false }, active, active]),
	).toBe(1);
	expect(firstActiveRail([{ ...active, workerActive: false }])).toBe(-1);
});

test("a filter or visibility resync establishes a silent baseline; subsequent completion is confirmed", async () => {
	let path = "/?project=atlas";
	let cursor = 6;
	const applied: Array<{ path: string; animate: boolean }> = [];
	const poll = createDashboardPoll({
		cursor,
		nextRefreshAt: Infinity,
		now: () => 0,
		path: () => path,
		async fetch(url) {
			return url.startsWith("/api/")
				? Response.json({ events: [], nextCursor: cursor })
				: new Response(url);
		},
		async readPage(response) {
			const path = await response.text();
			return {
				cursor,
				nextRefreshAt: Infinity,
				apply: ({ animate }) => applied.push({ path, animate }),
			};
		},
		connection() {},
	});
	path = "/?project=harbour";
	await poll();
	cursor++;
	await poll();
	poll.resync();
	await poll();
	expect(applied).toEqual([
		{ path, animate: false },
		{ path, animate: true },
		{ path, animate: false },
	]);
});

test("focus_drafts_and_stale_approval_guards_survive_animation", () => {
	const due = { state: "actionable", binding: "version-1" };
	expect(
		classifyProgressSignal(job, { ...job, state: "completed", cursor: 6 }),
	).toBe("completed");
	expect(decisionUpdate(due, due, true)).toBe("preserve");
	expect(decisionUpdate(due, { ...due, binding: "version-2" }, true)).toBe(
		"invalidate",
	);
});
