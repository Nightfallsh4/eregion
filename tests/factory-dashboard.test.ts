import { expect, test } from "bun:test";
import { createDashboardHandler } from "../extensions/eregion/factory/dashboard.js";

test("dashboard_requires_authentication_and_origin", async () => {
	const handler = createDashboardHandler({
		secret: "secret",
		snapshot: () => ({ tasks: [], events: [] }),
	});
	expect(
		(await handler(new Request("http://127.0.0.1:4318/api/portfolio"))).status,
	).toBe(401);
	const signed = await handler(
		new Request("http://127.0.0.1:4318/session", {
			method: "POST",
			headers: { origin: "http://127.0.0.1:4318" },
			body: JSON.stringify({ secret: "secret" }),
		}),
	);
	const cookie = signed.headers.get("set-cookie") ?? "";
	expect(signed.status).toBe(204);
	expect(
		(
			await handler(
				new Request("http://127.0.0.1:4318/api/portfolio", {
					headers: { cookie },
				}),
			)
		).status,
	).toBe(200);
	expect(
		(
			await handler(
				new Request("http://127.0.0.1:4318/api/portfolio", {
					method: "POST",
					headers: { cookie, origin: "http://evil.test" },
				}),
			)
		).status,
	).toBe(403);
});

test("portfolio_updates_from_ordered_event_cursor", async () => {
	const handler = createDashboardHandler({
		secret: "secret",
		snapshot: () => ({
			tasks: [],
			events: [
				{ cursor: 2, summary: "later" },
				{ cursor: 1, summary: "first" },
			],
		}),
	});
	const session = await handler(
		new Request("http://127.0.0.1:4318/session", {
			method: "POST",
			headers: { origin: "http://127.0.0.1:4318" },
			body: JSON.stringify({ secret: "secret" }),
		}),
	);
	const response = await handler(
		new Request("http://127.0.0.1:4318/api/events?after=0", {
			headers: { cookie: session.headers.get("set-cookie") ?? "" },
		}),
	);
	expect(await response.json()).toEqual({
		events: [
			{ cursor: 1, summary: "first" },
			{ cursor: 2, summary: "later" },
		],
	});
});

test("manual_dashboard_task_reaches_common_queue_and_resolution_is_versioned", async () => {
	const calls: string[] = [];
	const handler = createDashboardHandler({
		secret: "secret",
		snapshot: () => ({ tasks: [{ id: "task-1", title: "Task" }], events: [] }),
		submitTask: (input) => {
			calls.push(`task:${input.title}`);
			return { id: "task-2" };
		},
		resolveRequest: (id, version, decision) => {
			if (version !== 1) throw new Error("Stale decision version");
			calls.push(`resolve:${id}:${decision.action}`);
			return { status: "resolved" };
		},
	});
	const session = await handler(
		new Request("http://127.0.0.1:4318/session", {
			method: "POST",
			headers: { origin: "http://127.0.0.1:4318" },
			body: JSON.stringify({ secret: "secret" }),
		}),
	);
	const headers = {
		cookie: session.headers.get("set-cookie") ?? "",
		origin: "http://127.0.0.1:4318",
		"content-type": "application/json",
	};
	expect(
		(
			await handler(
				new Request("http://127.0.0.1:4318/api/tasks", {
					method: "POST",
					headers,
					body: JSON.stringify({
						projectId: "alpha",
						title: "From dashboard",
						request: "do it",
						source: { kind: "manual", externalId: "ui-1" },
					}),
				}),
			)
		).status,
	).toBe(201);
	expect(
		(
			await handler(
				new Request("http://127.0.0.1:4318/api/requests/request-1/resolve", {
					method: "POST",
					headers,
					body: JSON.stringify({ version: 2, decision: { action: "deny" } }),
				}),
			)
		).status,
	).toBe(409);
	expect(
		(
			await handler(
				new Request("http://127.0.0.1:4318/api/requests/request-1/resolve", {
					method: "POST",
					headers,
					body: JSON.stringify({ version: 1, decision: { action: "deny" } }),
				}),
			)
		).status,
	).toBe(200);
	expect(calls).toEqual(["task:From dashboard", "resolve:request-1:deny"]);
});

test("task_content_is_not_rendered_as_html", async () => {
	const handler = createDashboardHandler({
		secret: "secret",
		snapshot: () => ({ tasks: [{ title: "<img src=x>" }], events: [] }),
	});
	const session = await handler(
		new Request("http://127.0.0.1:4318/session", {
			method: "POST",
			headers: { origin: "http://127.0.0.1:4318" },
			body: JSON.stringify({ secret: "secret" }),
		}),
	);
	const page = await handler(
		new Request("http://127.0.0.1:4318/", {
			headers: { cookie: session.headers.get("set-cookie") ?? "" },
		}),
	);
	expect(await page.text()).toContain("&lt;img src=x&gt;");
});
