import { randomUUID } from "node:crypto";
import type {
	DecisionRequest,
	FactoryEvent,
} from "../../../extensions/eregion/factory/contracts.js";
import {
	createDashboardHandler,
	type DashboardSnapshot,
} from "../../../extensions/eregion/factory/dashboard.js";

type TaskSummary = DashboardSnapshot["tasks"][number];
type JobSummary = NonNullable<TaskSummary["jobs"]>[number];
const secret = `fixture-only-${randomUUID()}`;
const now = Date.now();
const owner = { role: "operator", id: "fixture-operator" } as const;
const projects = [
	{
		id: "atlas",
		repoIds: ["app", "api"],
		workflows: ["dpbr", "b"],
		waiting: 2,
	},
	{
		id: "harbour",
		repoIds: ["app"],
		workflows: ["pbr-simple", "b"],
		waiting: 0,
	},
];
function job(
	repoId: string,
	jobId: string,
	state: JobSummary["state"],
	workflow: JobSummary["workflow"],
): JobSummary {
	return {
		repoId,
		jobId,
		state,
		workflow,
		runId: `run-${jobId}`,
		branch: `fixture/${jobId}`,
		baseSha: "a".repeat(40),
		reviewCommitSha: undefined,
		cancelRequested: undefined,
	};
}
const tasks: TaskSummary[] = [
	{
		id: "invoice-export",
		title: "Make invoice exports easier to audit",
		projectId: "atlas",
		source: "manual",
		workflow: "dpbr",
		state: "running",
		jobs: [
			job("app", "invoice-web", "running", "dpbr"),
			job("api", "invoice-api", "running", "b"),
		],
		request:
			"Show the period and currency on each export and compare invoice totals against the ledger.",
	},
	{
		id: "dock-alerts",
		title: "Group duplicate dock alerts",
		projectId: "harbour",
		source: "monitoring",
		workflow: "pbr-simple",
		state: "running",
		jobs: [job("app", "dock-app", "running", "pbr-simple")],
	},
	{
		id: "locale-rules",
		title: "Check locale rules for statements",
		projectId: "atlas",
		source: "manual",
		state: "triage",
	},
	{
		id: "token-expiry",
		title: "Document token expiry",
		projectId: "atlas",
		source: "support",
		state: "queued",
	},
	{
		id: "adapter-snapshot",
		title: "Verify settlement adapter",
		projectId: "atlas",
		source: "manual",
		state: "blocked",
		blocker:
			"The enrolled recipe could not find a compatible adapter snapshot.",
	},
	{
		id: "historical-index",
		title: "Rebuild the incident index",
		projectId: "harbour",
		source: "manual",
		state: "completed",
		jobs: [
			job("app", "worker-repository-identifier-".repeat(8), "completed", "b"),
		],
	},
];

function question(
	requestId: string,
	task: TaskSummary,
	reason: string,
	expiresAt: number,
	stage: NonNullable<DecisionRequest["thread"]>["stage"] = "operator",
): Extract<DecisionRequest, { kind: "clarification" }> {
	return {
		requestId,
		version: 1,
		status: "pending",
		kind: "clarification",
		requester: { id: "mate-atlas", role: "first-mate" },
		assignee: stage === "operator" ? owner.id : "pm-atlas",
		reason,
		expiresAt,
		scope: {
			projectId: String(task.projectId),
			taskId: String(task.id),
			repoId: "app",
		},
		payload: {
			questions: [{ id: "choice", text: "What should this task use?" }],
		},
		thread: {
			stage,
			origin: {
				kind: "workflow",
				requester: { id: "workflow-reviewer", role: "coordinator" },
				checkpointId: "scope-choice",
			},
			turns:
				stage === "operator"
					? [
							{
								role: "project-manager",
								reason: "The project charter does not settle the trade-off.",
							},
							{
								role: "first-mate",
								reason: "Ask the operator before changing the output.",
							},
						]
					: [],
		},
	};
}
const requests: DecisionRequest[] = [
	question(
		"invoice-period",
		tasks[0],
		"Which statement period should exports use?",
		now + 60 * 60_000,
	),
	{
		requestId: "dock-retry",
		version: 1,
		status: "pending",
		kind: "permission",
		requester: { role: "project-manager", id: "pm-harbour" },
		assignee: owner.id,
		reason:
			"One retry would distinguish the alert fixture from a transient failure.",
		scope: {
			projectId: "harbour",
			taskId: "dock-alerts",
			repoId: "app",
			jobId: "dock-app",
		},
		payload: { operation: "add_one_retry", scope: { jobId: "dock-app" } },
		expiresAt: now + 90 * 60_000,
	},
	question(
		"manager-locales",
		tasks[2],
		"The Project Manager is checking the default locale.",
		now + 20 * 60_000,
		"project-manager",
	),
];
const events: FactoryEvent[] = [];
function record(task: TaskSummary, type: string, summary: string): void {
	events.push({
		cursor: events.length + 1,
		timestamp: now + events.length,
		scope: { projectId: String(task.projectId), taskId: String(task.id) },
		type,
		summary,
	});
}
record(tasks[5], "task.completed", "Incident index completed");
record(tasks[0], "job.running", "Export verification started");
record(tasks[1], "job.running", "Alert grouping started");
record(tasks[4], "task.blocked", "Adapter snapshot unavailable");
let nextTask = 1;
let advanced = false;
let connection = 200;
const submissions = new Map<string, TaskSummary>();
const handle = createDashboardHandler(
	{
		secret,
		actorId: owner.id,
		snapshot: () => ({
			projects,
			tasks,
			requests,
			events,
			cursor: events.length,
			recentActivity: events.slice(-200).reverse(),
			capabilities: { dashboard: "enabled", management: "model-backed" },
		}),
		eventsAfter: (after) => ({
			events: events.slice(after, after + 200),
			nextCursor: Math.min(after + 200, events.length),
			...(after > events.length ? { gap: true } : {}),
		}),
		submitTask(input) {
			if (
				!projects.some(({ id }) => id === input.projectId) ||
				typeof input.title !== "string" ||
				!input.title.trim() ||
				typeof input.request !== "string" ||
				!input.request.trim()
			)
				throw new Error("Invalid fixture task");
			const submissionId = String(input.submissionId);
			const previous = submissions.get(submissionId);
			if (previous) return previous;
			const id = `fixture-task-${nextTask++}`;
			const task = {
				id,
				title: input.title,
				request: input.request,
				projectId: String(input.projectId),
				state: "waiting",
				waitingReason: "decision",
				source: "manual",
				workflow: "b",
				jobs: [job("app", `${id}-app`, "waiting", "b")],
			} as const satisfies Omit<TaskSummary, "jobs"> & { jobs: JobSummary[] };
			tasks.push(task);
			submissions.set(submissionId, task);
			requests.push(
				question(
					`${id}-question`,
					task,
					"The workflow needs an exact fixture choice before continuing.",
					now + 60 * 60_000,
				),
			);
			record(
				task,
				"decision.opened",
				"Workflow clarification routed to the operator",
			);
			return task;
		},
		requestQuestion(input) {
			const task = tasks.find(({ id }) => id === input.taskId);
			if (!task || typeof input.question !== "string" || !input.question.trim())
				throw new Error("Invalid fixture question");
			const request = question(
				`question-${nextTask++}`,
				task,
				input.question,
				now + 60 * 60_000,
				"project-manager",
			);
			requests.push(request);
			record(task, "decision.routed", "Operator question routed to a manager");
			return request;
		},
		resolveRequest(id, version, decision) {
			const request = requests.find(({ requestId }) => requestId === id);
			if (
				!request ||
				request.status !== "pending" ||
				request.version !== version ||
				request.assignee !== owner.id ||
				request.expiresAt <= Date.now()
			)
				throw new Error("Stale decision version");
			if (request.kind === "clarification") {
				const answers = decision.answers as { choice?: unknown } | undefined;
				if (
					decision.action !== "answer" ||
					typeof answers?.choice !== "string" ||
					!answers.choice.trim()
				)
					throw new Error("Choose an answer");
				request.resolution = {
					actor: owner,
					decision: { action: "answer", answers: { choice: answers.choice } },
				};
			} else {
				if (decision.action !== "approve" && decision.action !== "deny")
					throw new Error("Choose approve or deny");
				request.resolution = {
					actor: owner,
					decision: { action: decision.action },
				};
			}
			request.status = "resolved";
			const task = tasks.find(({ id }) => id === request.scope.taskId);
			if (task) {
				record(task, "decision.resolved", "Operator response recorded");
				if (String(task.id).startsWith("fixture-task-")) {
					task.state = "completed";
					task.waitingReason = undefined;
					for (const job of task.jobs ?? []) job.state = "completed";
					record(task, "task.completed", "Fixture work completed");
				}
			}
			return request;
		},
	},
	() => origin,
);
const server = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	fetch(request) {
		const url = new URL(request.url);
		if (url.pathname.startsWith("/fixture/")) {
			if (
				request.method !== "POST" ||
				url.origin !== origin ||
				request.headers.get("origin") !== origin ||
				request.headers.get("x-fixture-secret") !== secret
			)
				return new Response("Not found", { status: 404 });
			switch (url.pathname) {
				case "/fixture/advance":
					if (!advanced) {
						advanced = true;
						if (tasks[0].jobs) tasks[0].jobs[0].state = "completed";
						record(
							tasks[0],
							"job.completed",
							"Export interface verification completed",
						);
						requests.push(
							question(
								"export-rounding",
								tasks[0],
								"Choose the display rounding for the invoice totals.",
								now + 45 * 60_000,
							),
						);
						record(tasks[0], "decision.opened", "New export decision opened");
					}
					break;
				case "/fixture/expire":
					requests[0].expiresAt = Date.now() - 1;
					record(
						tasks[0],
						"decision.expired",
						"The previous invoice choice expired",
					);
					break;
				case "/fixture/offline":
					connection = 503;
					break;
				case "/fixture/session-expired":
					connection = 401;
					break;
				case "/fixture/recover":
					connection = 200;
					break;
				default:
					return new Response("Not found", { status: 404 });
			}
			return new Response(null, { status: 204 });
		}
		if (connection !== 200 && url.pathname === "/api/events")
			return new Response(null, { status: connection });
		return handle(request);
	},
});
const origin = `http://127.0.0.1:${server.port}`;
console.log(`Dashboard fixture: ${origin}\nFixture-only secret: ${secret}`);
