import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createDashboardHandler,
	createFactoryDashboard,
} from "../extensions/eregion/factory/dashboard.js";
import { createManagementRuntime } from "../extensions/eregion/factory/management-runtime.js";
import { ProjectRegistry } from "../extensions/eregion/factory/projects.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import { createTaskService } from "../extensions/eregion/factory/tasks.js";

const origin = "http://127.0.0.1:4318";
async function fixture(
	exercise: (f: {
		store: FactoryStore;
		get(path: string): Promise<Response>;
		post(
			path: string,
			body: Record<string, string>,
			from?: string,
		): Promise<Response>;
	}) => Promise<void>,
) {
	const root = mkdtempSync(join(tmpdir(), "dashboard-turnkey-"));
	const store = FactoryStore.open(join(root, "state"));
	try {
		const registry = new ProjectRegistry(
			[
				{
					id: "alpha",
					version: 1,
					goals: ["Test dashboard"],
					productContext: "Fixture",
					workflows: ["b"],
					actions: ["create-branch"],
					repos: [{ id: "app" }],
				},
			],
			{ version: 1, standingPreferences: ["test"], priorities: { alpha: 1 } },
		);
		const actor = { id: "owner", role: "operator" } as const;
		const handlers = createDashboardHandler(
			createFactoryDashboard({
				secret: "local-secret",
				store,
				tasks: createTaskService({ store, registry }),
				registry,
				management: createManagementRuntime({
					store,
					registry,
					operatorId: actor.id,
					provider: {
						async complete(_, __, validate) {
							return validate({
								kind: "answer",
								answers: { operator: "<b>because</b>" },
							});
						},
					},
				}),
				actor,
				allowsScope: ({ projectId, repoId }) =>
					projectId === "alpha" && (!repoId || repoId === "app"),
			}),
		);
		const auth = await handlers(
			new Request(`${origin}/session`, {
				method: "POST",
				headers: { origin },
				body: new URLSearchParams({ secret: "local-secret" }),
			}),
		);
		const cookie = auth.headers.get("set-cookie")?.split(";")[0] ?? "";
		await exercise({
			store,
			get: (path) =>
				handlers(new Request(`${origin}${path}`, { headers: { cookie } })),
			post: (path, body, from = origin) =>
				handlers(
					new Request(`${origin}${path}`, {
						method: "POST",
						headers: { origin: from, cookie },
						body: new URLSearchParams(body),
					}),
				),
		});
	} finally {
		store.close();
		rmSync(root, { recursive: true, force: true });
	}
}
const draft = {
	projectId: "alpha",
	repoIds: "app",
	workflow: "b",
	title: "<b>Fix title</b>",
	request: "Line one\nLine two",
	submissionId: "browser-form-1",
};

test("browser_can_submit_and_follow_created_task; reposted_form_creates_one_task", async () => {
	await fixture(async ({ store, get, post }) => {
		expect(await (await get("/")).text()).toContain("New task");
		const result = await post("/api/tasks", draft);
		const path = result.headers.get("location") ?? "";
		expect(result.status).toBe(303);
		expect(path).toMatch(/^\/tasks\//);
		expect((await post("/api/tasks", draft)).headers.get("location")).toBe(
			path,
		);
		const detail = await get(path);
		expect(await detail.text()).toContain("&lt;b&gt;Fix title&lt;/b&gt;");
		expect(store.tasks()).toHaveLength(1);
		const invalid = await post("/api/tasks", {
			...draft,
			projectId: "outside",
		});
		expect(invalid.status).toBe(400);
		expect(await invalid.text()).toContain("Line one\nLine two");
	});
});

test("event_after_1000_remains_visible", async () => {
	await fixture(async ({ store, get }) => {
		for (let i = 0; i < 1002; i++)
			store.openDecision(
				{
					kind: "clarification",
					payload: { questions: [{ id: "q", text: "Fixture" }] },
					scope: { projectId: "alpha", taskId: "event" },
					expiresAt: 9000,
					requester: { id: "factory", role: "coordinator" },
					assignee: "owner",
					reason: "Fixture",
				},
				i,
			);
		const response = await get("/api/events?after=1000");
		expect(await response.json()).toMatchObject({
			nextCursor: 1002,
			events: [{ cursor: 1001 }, { cursor: 1002 }],
		});
	});
});

test("shows_manager_origin_answers_and_decision_scope; forged origin or stale version is rejected", async () => {
	await fixture(async ({ store, get, post }) => {
		const created = await post("/api/tasks", draft);
		const path = created.headers.get("location") ?? "";
		const task = store.tasks()[0];
		expect(task?.id).toBeTruthy();
		const ask = {
			taskId: task.id,
			target: "first-mate",
			question: "Why?",
			submissionId: "question-1",
		};
		expect(
			(await post("/api/requests", ask, "https://outside.test")).status,
		).toBe(403);
		expect((await post("/api/requests", ask)).status).toBe(303);
		const req = store.decisions()[0];
		expect(
			(
				await post(`/api/requests/${req.requestId}/resolve`, {
					version: "999",
					action: "answer",
					"answer.operator": "forged",
				})
			).status,
		).not.toBe(303);
		store.routeManagerDecision(
			req.requestId,
			req.version,
			"owner",
			Date.now(),
			{
				answers: { operator: "<b>because</b>" },
				reason: "Answered the question",
			},
		);
		const html = await (await get(path)).text();
		expect(html).toContain("first-mate");
		expect(html).toContain("Scope:");
		expect(html).toContain("&lt;b&gt;because&lt;/b&gt;");
		expect(html).not.toContain("<b>because</b>");
	});
});
