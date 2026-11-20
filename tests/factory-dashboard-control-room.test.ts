import { expect, test } from "bun:test";
import type { DecisionRequest } from "../extensions/eregion/factory/contracts.js";
import {
	createDashboardHandler,
	type DashboardSnapshot,
} from "../extensions/eregion/factory/dashboard.js";

const origin = "http://localhost:8787";
const task = {
	id: "invoice",
	projectId: "atlas",
	title: "Audit exports",
	state: "running",
};
const job = (id: string, state: "completed" | "running") => ({
	jobId: id,
	repoId: id,
	state,
	runId: id,
	branch: undefined,
	baseSha: undefined,
	cancelRequested: undefined,
	workflow: undefined,
	reviewCommitSha: undefined,
	workerStartedAt: state === "running" ? Date.now() : undefined,
});
const request: DecisionRequest = {
	kind: "clarification",
	requestId: "invoice-choice",
	version: 1,
	status: "pending",
	requester: { id: "mate-atlas", role: "first-mate" },
	assignee: "operator",
	scope: { projectId: "atlas", taskId: "invoice" },
	reason: "Pick an export period",
	payload: { questions: [{ id: "period", text: "Which period?" }] },
	expiresAt: Date.now() + 60_000,
};
const busy = [
	{ ...task, jobs: [job("app", "completed"), job("api", "running")] },
	{
		...task,
		id: "alerts",
		projectId: "harbour",
		title: "Group alerts",
		jobs: [job("app", "running")],
	},
];
async function overview(snapshot: Partial<DashboardSnapshot>, path = "/") {
	const handle = createDashboardHandler(
		{
			secret: "local",
			actorId: "operator",
			snapshot: () => ({
				tasks: [],
				events: [],
				projects: [
					{ id: "atlas", repoIds: ["app", "api"], workflows: [], waiting: 0 },
					{ id: "harbour", repoIds: ["app"], workflows: [], waiting: 0 },
				],
				...snapshot,
			}),
		},
		() => origin,
	);
	const session = await handle(
		new Request(`${origin}/session`, {
			method: "POST",
			headers: { origin },
			body: new URLSearchParams({ secret: "local" }),
		}),
	);
	const response = await handle(
		new Request(`${origin}${path}`, {
			headers: { cookie: session.headers.get("set-cookie") ?? "" },
		}),
	);
	expect(response.status).toBe(200);
	return response.text();
}

test("attention_band_precedes_work_when_action_is_due", async () => {
	const html = await overview({
		tasks: [
			...busy,
			{ ...task, id: "blocked", state: "blocked", blocker: "Recipe missing" },
		],
		requests: [
			request,
			{ ...request, requestId: "later", expiresAt: request.expiresAt + 100 },
			{ ...request, requestId: "manager", assignee: "pm" },
		],
	});
	expect(html).toContain("2 decisions owed");
	expect(html).toContain("Pick an export period");
	expect(html).toContain("mate-atlas");
	expect(html.match(/>Review decision</g)).toHaveLength(1);
	expect(html.indexOf("Operator attention")).toBeLessThan(
		html.indexOf("Production line"),
	);
	expect(html).toContain("1 blocked or failed");
});

test("caught_up_does_not_crowd_out_production", async () => {
	const html = await overview({ tasks: busy });
	expect(html).toContain("No decisions owed");
	expect(html).not.toContain("Operator attention");
	expect(html).toContain("Production line");
	expect(html).not.toContain(">Review decision<");
});

test("work_lanes_distinguish_project_and_repo", async () => {
	const all = await overview({ tasks: busy });
	expect(all).toContain("1 / 2 repo jobs complete");
	expect(all).toContain("Repository work");
	expect(all).toContain("Group alerts");
	const scoped = await overview(
		{ tasks: busy, requests: [request] },
		"/?project=harbour",
	);
	expect(scoped).toContain("Group alerts");
	expect(scoped).not.toContain("Audit exports");
	expect(scoped).not.toContain("Pick an export period");
});

test("idle_and_first_run_show_different_useful_state", async () => {
	const first = await overview({});
	expect(first).toContain("Factory idle");
	expect(first).toContain("No work has been recorded");
	expect(first).not.toContain("data-milestone=");
	expect(first).toContain("/tasks/new");
	const idle = await overview({
		tasks: [
			{ ...task, state: "completed" },
			{ ...task, id: "queue", title: "Queued request", state: "queued" },
		],
	});
	expect(idle).toContain("1 queued");
	expect(idle).toContain("Latest completed");
	expect(idle).toContain("Audit exports");
});
