import { expect, test } from "bun:test";
import type { DecisionRequest } from "../extensions/eregion/factory/contracts.js";
import { createDashboardHandler } from "../extensions/eregion/factory/dashboard.js";

const origin = "http://127.0.0.1:4318";
async function fixture() {
	const decision: DecisionRequest = {
		requestId: "review",
		version: 3,
		kind: "local_review",
		payload: {
			packetId: "candidate-42",
			packetVersion: 4,
			candidateSetDigest: "test-digest",
		},
		status: "pending",
		reason: "Review the ledger",
		requester: { id: "mate-alex", role: "first-mate" },
		assignee: "owner",
		scope: { projectId: "alpha", taskId: "ledger" },
		expiresAt: Date.now() + 60_000,
		thread: {
			origin: {
				kind: "workflow",
				requester: { id: "workflow-ledger", role: "coordinator" },
			},
			stage: "operator",
			turns: [{ role: "project-manager", reason: "Route to owner" }],
		},
	};
	let approvals = 0;
	const handle = createDashboardHandler(
		{
			secret: "secret",
			actorId: "owner",
			snapshot: () => ({
				events: [],
				tasks: [
					{
						id: "ledger",
						title: "Ledger review",
						projectId: "alpha",
						state: "review-ready",
						request: "Private request text",
					},
				],
				requests: [decision],
				projects: [
					{ id: "alpha", repoIds: ["app"], waiting: 0, workflows: ["b"] },
				],
			}),
			resolveRequest: () => ++approvals,
			submitTask: (input) => {
				if (!input.request) throw new Error("Required");
				return { id: "ledger" };
			},
		},
		() => origin,
	);
	const post = (path: string, body: Record<string, string>, cookie = "") =>
		handle(
			new Request(origin + path, {
				method: "POST",
				headers: { origin, cookie },
				body: new URLSearchParams(body),
			}),
		);
	const session = await post("/session", { secret: "secret" });
	const cookie = session.headers.get("set-cookie") ?? "";
	return {
		get: (path: string, signed = true) =>
			handle(
				new Request(origin + path, {
					headers: { cookie: signed ? cookie : "" },
				}),
			),
		post: (path: string, body: Record<string, string>) =>
			post(path, body, cookie),
		approvals: () => approvals,
	};
}

test("each_route_uses_the_dark_shell", async () => {
	const { get } = await fixture();
	for (const [path, signed, status] of [
		["/", true, 200],
		["/decisions", true, 200],
		["/tasks/ledger", true, 200],
		["/tasks/new", true, 200],
		["/operations", true, 200],
		["/", false, 401],
		["/decisions", false, 401],
		["/tasks/absent", true, 404],
	] as const) {
		const page = await get(path, signed);
		expect(page.status).toBe(status);
		expect(await page.text()).toContain(
			'<meta name="color-scheme" content="dark">',
		);
	}
});

test("decision_priority_and_origin_are_visible_before_metadata", async () => {
	const f = await fixture();
	const html = await (await f.get("/decisions")).text();
	expect(html).toContain('class="decision-routing"');
	expect(html).toContain("From mate-alex");
	expect(html.indexOf("Via Workflow")).toBeLessThan(
		html.indexOf("Assigned to"),
	);
	expect(html.indexOf("Review the ledger")).toBeLessThan(
		html.indexOf("Accept exact packet"),
	);
	expect(html.indexOf("candidate-42")).toBeLessThan(
		html.indexOf('value="approve"'),
	);
	expect(html.indexOf('value="approve"')).toBeLessThan(
		html.indexOf("routing history"),
	);
	const stale = await f.post("/api/requests/review/resolve", {
		version: "2",
		action: "approve",
		returnToInbox: "yes",
	});
	expect(stale.status).toBe(409);
	expect(f.approvals()).toBe(0);
	expect(await stale.text()).toContain('role="alert"');
});

test("task_detail_leads_with_progress_before_diagnostics", async () => {
	const f = await fixture();
	const html = await (await f.get("/tasks/ledger")).text();
	expect(html).toContain("Waiting for decision");
	expect(html.indexOf("Accept exact packet")).toBeLessThan(
		html.indexOf('aria-label="Production checkpoints"'),
	);
	expect(html.indexOf('aria-label="Production checkpoints"')).toBeLessThan(
		html.indexOf("Repository jobs"),
	);
	expect(html.indexOf("Repository jobs")).toBeLessThan(
		html.indexOf("Integration evidence"),
	);
	expect(html).toContain("<details><summary>Task request");
});

test("forms_have_clear_error_disabled_and_focus_states", async () => {
	const f = await fixture();
	const attempt = {
		submissionId: "unique",
		projectId: "alpha",
		title: "Preserve this draft",
		request: "",
	};
	const failure = await f.post("/api/tasks", attempt);
	expect(failure.status).toBe(400);
	const html = await failure.text();
	expect(html).toContain('role="alert"');
	expect(html).toContain('value="Preserve this draft"');
	expect(html).toContain('value="unique"');
	const success = await f.post("/api/tasks", {
		...attempt,
		request: "Check the ledger",
	});
	expect(success.status).toBe(303);
	expect(success.headers.get("location")).toBe("/tasks/ledger");
	const css = await (await f.get("/assets/dashboard.css")).text();
	expect(css).toContain("button[aria-disabled=true]");
	expect(css).toContain(":focus-visible");
});
