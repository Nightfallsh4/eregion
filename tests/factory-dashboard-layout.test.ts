import { expect, test } from "bun:test";
import {
	createDashboardHandler,
	type DashboardSnapshot,
} from "../extensions/eregion/factory/dashboard.js";

const origin = "http://127.0.0.1:4318";

async function dashboard(
	snapshot: DashboardSnapshot = { tasks: [], events: [] },
) {
	const handler = createDashboardHandler({
		secret: "secret",
		actorId: "owner",
		snapshot: () => snapshot,
	});
	const session = await handler(
		new Request(`${origin}/session`, {
			method: "POST",
			headers: { origin },
			body: new URLSearchParams({ secret: "secret" }),
		}),
	);
	return {
		handler,
		cookie: session.headers.get("set-cookie") ?? "",
	};
}

test("overview_leads_with_work_and_attention", async () => {
	const { handler, cookie } = await dashboard({
		events: [],
		tasks: [
			{
				id: "task-1",
				projectId: "alpha",
				title: "Compile release",
				state: "running",
				source: "manual",
			},
		],
		requests: [
			{
				requestId: "request-1",
				version: 1,
				kind: "clarification",
				payload: { questions: [{ id: "q", text: "Proceed?" }] },
				requester: { id: "worker", role: "coordinator" },
				assignee: "owner",
				reason: "Need approval",
				scope: { projectId: "alpha", taskId: "task-1" },
				expiresAt: Date.now() + 60_000,
				status: "pending",
			},
		],
	});
	const html = await (
		await handler(new Request(`${origin}/`, { headers: { cookie } }))
	).text();

	expect(html.indexOf("Running now")).toBeLessThan(
		html.indexOf("Queue and recent activity"),
	);
	expect(html).toContain("Needs your decision");
	expect(html).toContain("Compile release");
	expect(html).toContain("source manual");
	expect(html).toContain('aria-current="page"');
	expect(html).toContain('href="/assets/dashboard.css"');
});

test("signin_and_dashboard_share_safe_local_styles", async () => {
	const { handler, cookie } = await dashboard();
	const signIn = await handler(new Request(`${origin}/`));
	expect(signIn.status).toBe(401);
	expect(await signIn.text()).toContain('href="/assets/dashboard.css"');
	const css = await handler(
		new Request(`${origin}/assets/dashboard.css`, { headers: { cookie } }),
	);
	expect(css.headers.get("content-type")).toContain("text/css");
	expect(css.headers.get("x-content-type-options")).toBe("nosniff");
	expect(await css.text()).toContain(":root");
});

test("project_filter_survives_navigation_and_empty_states_help", async () => {
	const { handler, cookie } = await dashboard({
		events: [],
		tasks: [],
		projects: [{ id: "alpha", repoIds: [], workflows: [], waiting: 0 }],
	});
	const page = await handler(
		new Request(`${origin}/?project=alpha`, { headers: { cookie } }),
	);
	const html = await page.text();
	expect(html).toContain("No tasks are running");
	expect(html).toContain("You’re caught up");
	expect(html).toContain("project=alpha");
	expect(
		(
			await handler(
				new Request(`${origin}/?project=unknown`, { headers: { cookie } }),
			)
		).status,
	).toBe(404);
});

test("no_private_content_in_static_asset", async () => {
	const { handler, cookie } = await dashboard({
		events: [],
		tasks: [{ id: "sensitive-task", title: "Private title", state: "running" }],
	});
	const css = await (
		await handler(
			new Request(`${origin}/assets/dashboard.css`, { headers: { cookie } }),
		)
	).text();
	expect(css).not.toContain("Private title");
	expect(css).not.toContain("sensitive-task");
});
