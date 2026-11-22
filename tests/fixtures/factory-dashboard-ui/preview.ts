import { randomUUID } from "node:crypto";
import type {
	DecisionRequest,
	FactoryEvent,
	ThreadPage,
} from "../../../extensions/eregion/factory/contracts.js";
import {
	createDashboardHandler,
	type DashboardSnapshot,
} from "../../../extensions/eregion/factory/dashboard.js";

type TaskSummary = DashboardSnapshot["tasks"][number];
type JobSummary = NonNullable<TaskSummary["jobs"]>[number];
const secret = `fixture-only-${randomUUID()}`;
const now = Date.now();
const scene = Bun.argv[2] ?? "busy";
if (
	![
		"busy",
		"working",
		"waiting",
		"idle",
		"fresh",
		"disconnected",
		"stale",
	].includes(scene)
)
	throw new Error(
		"Choose a scene: busy, working, waiting, idle, fresh, disconnected, or stale",
	);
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
		workerStartedAt:
			state === "running"
				? scene === "stale"
					? now - 65_000
					: now
				: undefined,
	};
}
const invoice: TaskSummary = {
	id: "invoice-export",
	title: "Make invoice exports easier to audit",
	projectId: "atlas",
	source: "manual",
	workflow: "dpbr",
	state: "waiting",
	waitingReason: "decision",
	jobs: [
		job("app", "invoice-web", "waiting", "dpbr"),
		job("api", "invoice-api", "queued", "b"),
	],
	request:
		"Show the period and currency on each export and compare invoice totals against the ledger.",
};
const dock: TaskSummary = {
	id: "dock-alerts",
	title: "Group duplicate dock alerts",
	projectId: "harbour",
	source: "monitoring",
	workflow: "pbr-simple",
	state: "running",
	jobs: [job("app", "dock-app", "running", "pbr-simple")],
};
const locales: TaskSummary = {
	id: "locale-rules",
	title: "Check locale rules for statements",
	projectId: "atlas",
	source: "manual",
	state: "triage",
};
const tokens: TaskSummary = {
	id: "token-expiry",
	title: "Document token expiry",
	projectId: "atlas",
	source: "support",
	state: "queued",
};
const adapter: TaskSummary = {
	id: "adapter-snapshot",
	title: "Verify settlement adapter",
	projectId: "atlas",
	source: "manual",
	state: "blocked",
	blocker: "The enrolled recipe could not find a compatible adapter snapshot.",
};
const history: TaskSummary = {
	id: "historical-index",
	title: "Rebuild the incident index",
	projectId: "harbour",
	source: "manual",
	state: "completed",
	jobs: [
		job("app", "worker-repository-identifier-".repeat(8), "completed", "b"),
	],
};
const tax: TaskSummary = {
	id: "tax-labels",
	title: "Normalize tax labels",
	projectId: "atlas",
	state: "running",
	jobs: [
		{ ...job("api", "tax-api", "running", "b"), workerStartedAt: undefined },
	],
};
const tasks =
	scene === "fresh"
		? []
		: scene === "idle"
			? [locales, tokens, history]
			: scene === "waiting"
				? [invoice, locales, tokens, adapter, history]
				: [invoice, dock, locales, tokens, adapter, history, tax];

function question(
	requestId: string,
	task: TaskSummary,
	reason: string,
	expiresAt: number,
	stage: "operator" | "project-manager" = "operator",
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
			questions: [{ id: "choice", text: reason }],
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
const requests: DecisionRequest[] = [];
if (["busy", "waiting", "disconnected"].includes(scene))
	requests.push(
		question(
			"invoice-period",
			invoice,
			"Which statement period should exports use?",
			now + 60 * 60_000,
		),
		{
			requestId: "settlement-retry",
			version: 1,
			status: "pending",
			kind: "permission",
			requester: { role: "project-manager", id: "pm-atlas" },
			assignee: owner.id,
			reason: "Retry the unavailable settlement adapter snapshot.",
			scope: {
				projectId: "atlas",
				taskId: "adapter-snapshot",
				repoId: "api",
				jobId: "settlement-api",
			},
			payload: {
				operation: "add_one_retry",
				scope: { jobId: "settlement-api" },
			},
			expiresAt: now + 90 * 60_000,
		},
		question(
			"manager-locales",
			locales,
			"The Project Manager is checking the default locale.",
			now + 20 * 60_000,
			"project-manager",
		),
	);
if (scene === "working" || scene === "stale") {
	invoice.state = "running";
	invoice.waitingReason = undefined;
	invoice.jobs = [
		job("app", "invoice-web", "completed", "dpbr"),
		job("api", "invoice-api", "running", "b"),
	];
}
const events: FactoryEvent[] = [];
function record(
	task: TaskSummary,
	type: string,
	summary: string,
	options: { job?: JobSummary; at?: number } = {},
): void {
	events.push({
		cursor: events.length + 1,
		timestamp: options.at ?? Date.now(),
		scope: {
			projectId: String(task.projectId),
			taskId: String(task.id),
			...(options.job
				? { jobId: options.job.jobId, repoId: options.job.repoId }
				: {}),
		},
		type,
		summary,
	});
}
if (tasks.includes(history))
	record(history, "task.completed", "Incident index completed", {
		at: now - 3_600_000,
	});
if (tasks.includes(invoice)) {
	if (invoice.state === "waiting")
		record(
			invoice,
			"decision.opened",
			"Export period clarification sent to the operator",
		);
	else
		record(invoice, "job.started", "Export API job started", {
			job: invoice.jobs?.[1],
			at: invoice.jobs?.[1]?.workerStartedAt,
		});
}
if (tasks.includes(dock))
	record(dock, "job.started", "Alert grouping started", {
		job: dock.jobs?.[0],
		at: dock.jobs?.[0]?.workerStartedAt,
	});
if (tasks.includes(adapter))
	record(adapter, "task.blocked", "Adapter snapshot unavailable");
if (tasks.includes(tax))
	record(tax, "job.reserved", "Tax labels worker slot reserved", {
		job: tax.jobs?.[0],
	});
let nextTask = 1;
let connection = scene === "disconnected" ? 503 : 200;
const submissions = new Map<string, TaskSummary>();
const source = {
	sourceId: "fixture-monitor",
	kind: "monitoring",
	projectId: "harbour",
	paused: false,
	ignored: 0,
	discardedPaused: 0,
	rateLimited: 0,
	backlogFull: 0,
	archivedReceipts: 0,
};
const topicId = "fixture-export-topic";
const chatMessages: ThreadPage["items"] = [
	{
		id: "fixture-chat-1",
		cursor: 1,
		threadId: topicId,
		role: "operator",
		actorId: owner.id,
		text: "Let's discuss including the currency on each export.",
		at: now,
	},
	{
		id: "fixture-chat-2",
		cursor: 2,
		threadId: topicId,
		role: "first-mate",
		actorId: "first-mate",
		text: "I’ll bring the Atlas Project Manager into this topic.",
		at: now,
	},
	{
		id: "fixture-chat-3",
		cursor: 3,
		threadId: topicId,
		role: "project-manager",
		actorId: "project-manager:atlas",
		text: "The Atlas app is the target. Compare the exported totals against the ledger.",
		at: now,
	},
];
const chatTopic: ThreadPage["topic"] = {
	id: topicId,
	title: "Invoice exports",
	version: 1,
	projectId: "atlas",
};
const chat: NonNullable<
	import("../../../extensions/eregion/factory/dashboard.js").DashboardServices["chat"]
> = {
	enabled: true,
	projectRecipes: [],
	updateInstallationIds: [],
	getConversation: () => ({
		id: "fixture-conversation",
		topics: [chatTopic],
		items: chatMessages,
		nextCursor: chatMessages.length,
		resetRequired: false,
		enabled: true,
		projects,
	}),
	getThread(id, after) {
		if (id !== topicId) throw new Error("Unknown fixture topic");
		return {
			topic: chatTopic,
			items: chatMessages.filter(({ cursor }) => cursor > (after ?? 0)),
			nextCursor: chatMessages.length,
			resetRequired: false,
			turnStatus: "idle",
			provision: undefined,
			decisions: [],
			briefs: [
				{
					threadId: topicId,
					version: 1,
					projectId: "atlas",
					repoIds: ["app"],
					title: "Add currency to exports",
					request: "Display the currency and period on invoice exports.",
					acceptanceCriteria: ["Export contains the currency and period"],
					workflow: "b",
				},
			],
		};
	},
	getStatus: () => "Queued",
	mutate(action, input) {
		if (
			action === "messages" &&
			input.threadId === topicId &&
			typeof input.text === "string"
		) {
			const message = {
				id: randomUUID(),
				cursor: chatMessages.length + 1,
				threadId: topicId,
				role: "operator",
				actorId: owner.id,
				text: input.text,
				at: Date.now(),
			} as const;
			chatMessages.push(message);
			return message;
		}
		if (
			action === "start" &&
			input.threadId === topicId &&
			input.briefVersion === 1
		) {
			chatTopic.taskId = String(invoice.id);
			return { threadId: topicId, taskId: chatTopic.taskId, status: "Queued" };
		}
		throw new Error("Unsupported fixture action");
	},
};
const handle = createDashboardHandler(
	{
		secret,
		actorId: owner.id,
		chat,
		activity(taskId, after, repoId) {
			const task = tasks.find(({ id }) => id === taskId);
			if (!task) throw new Error("Unknown fixture task");
			const items = events
				.filter(
					({ scope, cursor }) =>
						scope.taskId === taskId &&
						cursor > (after ?? 0) &&
						(!repoId || scope.repoId === repoId),
				)
				.map(({ cursor, timestamp, type, scope, summary }) => ({
					cursor,
					timestamp,
					type,
					repoId: scope.repoId,
					role: "coordinator",
					stage: undefined,
					attempt: undefined,
					expired: undefined,
					text: summary,
				}));
			return {
				items,
				nextCursor: items.at(-1)?.cursor ?? after ?? 0,
				resetRequired: false,
				status: String(task.state),
			};
		},
		snapshot: () => ({
			projects,
			tasks,
			requests,
			events,
			cursor: events.length,
			recentActivity: events.slice(-200).reverse(),
			capabilities: { dashboard: "enabled", management: "model-backed" },
			sources: [source],
		}),
		eventsAfter: (after) => ({
			events: events.slice(after, after + 200),
			nextCursor: Math.min(after + 200, events.length),
			...(after > events.length ? { gap: true } : {}),
		}),
		setSourcePaused(id, paused) {
			if (id !== source.sourceId) throw new Error("Unknown fixture source");
			source.paused = paused;
			return { ...source };
		},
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
			const existing = submissions.get(submissionId);
			if (existing) return existing;
			const id = `fixture-task-${nextTask++}`;
			const task: TaskSummary = {
				id,
				title: input.title,
				request: input.request,
				projectId: String(input.projectId),
				state: "waiting",
				waitingReason: "decision",
				source: "manual",
				workflow: "b",
				jobs: [job("app", `${id}-app`, "waiting", "b")],
			};
			tasks.push(task);
			submissions.set(submissionId, task);
			requests.push(
				question(
					`${id}-question`,
					task,
					"The workflow needs an exact fixture choice before continuing.",
					Date.now() + 60 * 60_000,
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
				Date.now() + 60 * 60_000,
				"project-manager",
			);
			if (request.thread)
				request.thread.origin = { kind: "operator", requester: owner };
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
				if (String(task.id).startsWith("fixture-task-")) finish(task);
				else if (
					task === invoice &&
					!requests.some(
						(r) =>
							r.scope.taskId === invoice.id &&
							r.status === "pending" &&
							r.expiresAt > Date.now() &&
							r.thread?.stage === "operator",
					)
				) {
					task.state = "running";
					task.waitingReason = undefined;
					for (const child of task.jobs ?? []) {
						if (child.state === "completed") continue;
						child.state = "running";
						child.workerStartedAt = Date.now();
						record(task, "job.started", "Repository worker started", {
							job: child,
						});
					}
				}
			}
			return request;
		},
	},
	() => origin,
);
function finish(task: TaskSummary) {
	task.state = "completed";
	task.waitingReason = undefined;
	for (const child of task.jobs ?? []) {
		child.state = "completed";
		record(task, "job.completed", "Repository job completed", { job: child });
	}
	record(task, "task.completed", "Fixture work completed");
}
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
				case "/fixture/milestone": {
					const child = tax.jobs?.[0];
					if (tasks.includes(tax) && child && !child.workerStartedAt) {
						child.workerStartedAt = Date.now();
						record(tax, "job.started", "Tax labels worker started", {
							job: child,
						});
					}
					break;
				}
				case "/fixture/decision":
					if (
						tasks.includes(invoice) &&
						!requests.some(({ requestId }) => requestId === "export-rounding")
					) {
						requests.push(
							question(
								"export-rounding",
								invoice,
								"Choose the display rounding for the invoice totals.",
								Date.now() + 45 * 60_000,
							),
						);
						record(invoice, "decision.opened", "New export decision opened");
					}
					break;
				case "/fixture/complete":
					if (tasks.includes(dock) && dock.state === "running") finish(dock);
					break;
				case "/fixture/expire": {
					const prior = requests.find(
						({ requestId }) => requestId === "invoice-period",
					);
					if (prior && prior.expiresAt > Date.now()) {
						prior.expiresAt = Date.now() - 1;
						record(
							invoice,
							"decision.expired",
							"The previous invoice choice expired",
						);
					}
					break;
				}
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
console.log(
	`Dashboard fixture: ${origin}\nFixture-only secret: ${secret}\nScene: ${scene}`,
);
