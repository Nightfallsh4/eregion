import { expect, test } from "bun:test";
import {
	createDashboardPoll,
	decisionUpdate,
	stateSignal,
} from "../extensions/eregion/factory/dashboard-client.js";

function transport() {
	const calls: string[] = [];
	const states: string[] = [];
	let updates = 0;
	let eventResponse = () => Response.json({ events: [], nextCursor: 5 });
	let pageResponse = () => new Response("6");
	let now = 0;
	const poll = createDashboardPoll({
		cursor: 5,
		nextRefreshAt: 30,
		now: () => now,
		path: () => "/decisions?project=alpha",
		async fetch(path) {
			calls.push(path);
			return path.startsWith("/api/events") ? eventResponse() : pageResponse();
		},
		async readPage(response) {
			return {
				cursor: Number(await response.text()),
				nextRefreshAt: Infinity,
				apply: () => {
					updates++;
				},
			};
		},
		connection: (state) => {
			states.push(state);
		},
	});
	return {
		poll,
		calls,
		states,
		get updates() {
			return updates;
		},
		setEvents: (f: typeof eventResponse) => {
			eventResponse = f;
		},
		setPage: (f: typeof pageResponse) => {
			pageResponse = f;
		},
		setNow: (value: number) => {
			now = value;
		},
	};
}

test("only_real_state_changes_receive_motion", () => {
	expect(stateSignal("running", "completed", false)).toBe("completed");
	expect(stateSignal("running", "waiting", false)).toBe("changed");
	expect(stateSignal("running", "running", false)).toBeUndefined();
	expect(stateSignal(undefined, "running", false)).toBeUndefined();
	expect(stateSignal("waiting", "actionable", true)).toBe("decision");
	expect(stateSignal("actionable", "actionable", true)).toBeUndefined();
});

test("unchanged_poll_keeps_nodes_and_focus", async () => {
	const service = transport();
	await service.poll();
	expect(service.calls).toEqual(["/api/events?after=5"]);
	expect(service.updates).toBe(0);
	expect(service.states).toEqual(["Live"]);
});

test("unrelated_rows_update_while_a_decision_draft_is_open", () => {
	const current = { state: "actionable", binding: "same-version" };
	expect(decisionUpdate(current, current, true)).toBe("preserve");
	expect(
		decisionUpdate(current, { ...current, binding: "new-version" }, false),
	).toBe("update");
});

test("expired_decision_disables_old_submission_without_erasing_draft", async () => {
	const service = transport();
	service.setNow(31);
	await service.poll();
	expect(service.updates).toBe(1);
	const current = { state: "actionable", binding: "same-version" };
	expect(decisionUpdate(current, undefined, true)).toBe("invalidate");
	expect(decisionUpdate(current, { ...current, state: "history" }, true)).toBe(
		"invalidate",
	);
	expect(
		decisionUpdate(current, { ...current, binding: "different-scope" }, true),
	).toBe("invalidate");
});

test("failed_poll_preserves_snapshot_and_recovery_clears_badge", async () => {
	const service = transport();
	service.setEvents(() => new Response(null, { status: 503 }));
	await service.poll();
	await service.poll();
	expect(service.states).toEqual(["Reconnecting"]);
	expect(service.updates).toBe(0);
	service.setEvents(() => Response.json({ events: [], nextCursor: 5 }));
	await service.poll();
	expect(service.updates).toBe(1);
	expect(service.states.at(-1)).toBe("Live");
});

test("filter_survives_gap_resync", async () => {
	const service = transport();
	service.setEvents(() =>
		Response.json({ events: [], nextCursor: 2, gap: true }),
	);
	service.setPage(() => new Response("2"));
	await service.poll();
	service.setEvents(() => Response.json({ events: [], nextCursor: 2 }));
	await service.poll();
	expect(service.calls).toEqual([
		"/api/events?after=5",
		"/decisions?project=alpha",
		"/api/events?after=2",
	]);
});

test("filtered_cursor_advance_requires_a_successful_refresh", async () => {
	const service = transport();
	service.setEvents(() => Response.json({ events: [], nextCursor: 6 }));
	service.setPage(() => new Response("5"));
	await service.poll();
	expect(service.updates).toBe(0);
	expect(service.states).toEqual([]);
	service.setPage(() => new Response("8"));
	await service.poll();
	service.setEvents(() => Response.json({ events: [], nextCursor: 8 }));
	await service.poll();
	expect(service.calls).toEqual([
		"/api/events?after=5",
		"/decisions?project=alpha",
		"/api/events?after=5",
		"/decisions?project=alpha",
		"/api/events?after=8",
	]);
});

test("authorization_failure_is_not_a_connection_failure", async () => {
	const service = transport();
	service.setEvents(() => new Response(null, { status: 401 }));
	await service.poll();
	expect(service.states).toEqual(["Session expired"]);
	expect(service.updates).toBe(0);
});

test("reduced_motion_leaves_readable_status", () => {
	expect(stateSignal("running", "completed", false, true)).toBeUndefined();
	expect(stateSignal("waiting", "actionable", true, true)).toBeUndefined();
});
