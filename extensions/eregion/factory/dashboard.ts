import { randomUUID, timingSafeEqual } from "node:crypto";
import type {
	AuthenticatedActor,
	Decision,
	DecisionRequest,
	DecisionScope,
	FactoryJob,
} from "./contracts.js";
import { resolveOperatorDecision } from "./decision-service.js";
import type { FactoryStore } from "./store.js";
import type { TaskService } from "./tasks.js";

function jobSummary(job: FactoryJob) {
	return {
		jobId: job.key.jobId,
		repoId: job.key.repoId,
		runId: job.runId,
		state: job.state,
		branch: job.workspace?.branch,
		baseSha: job.baseSha,
		cancelRequested: job.cancelRequested,
	};
}

export interface DashboardSnapshot {
	tasks: Array<{
		id?: unknown;
		title?: unknown;
		state?: unknown;
		jobs?: ReturnType<typeof jobSummary>[];
	}>;
	events: Array<{ cursor?: unknown; summary?: unknown }>;
	requests?: DecisionRequest[];
}
export interface DashboardServices {
	secret: string;
	snapshot: () => DashboardSnapshot;
	submitTask?: (input: Record<string, unknown>) => unknown;
	requestQuestion?: (input: Record<string, unknown>) => unknown;
	resolveRequest?: (
		requestId: string,
		version: number,
		decision: Record<string, unknown>,
	) => unknown;
}
export function createFactoryDashboard(options: {
	secret: string;
	store: FactoryStore;
	tasks?: TaskService;
	actor: AuthenticatedActor;
	allowsScope: (scope: DecisionScope) => boolean;
}): DashboardServices {
	const { store, tasks, actor, allowsScope } = options;
	return {
		secret: options.secret,
		snapshot: () => {
			const jobs = new Map<string, FactoryJob[]>();
			for (const job of store.jobs()) {
				if (!allowsScope(job.key)) continue;
				const key = JSON.stringify([job.key.projectId, job.key.taskId]);
				const entries = jobs.get(key) ?? [];
				entries.push(job);
				jobs.set(key, entries);
			}
			const summaries = store
				.tasks()
				.filter((task) =>
					allowsScope({ projectId: task.projectId, taskId: task.id }),
				)
				.map((task) => {
					const key = JSON.stringify([task.projectId, task.id]);
					const entries = jobs.get(key) ?? [];
					jobs.delete(key);
					const { id, projectId, title, state, waitingReason } = task;
					return {
						id,
						projectId,
						title,
						state,
						waitingReason,
						jobs: entries.map(jobSummary),
					};
				});
			// Legacy CLI invocations predate the tasks table.
			for (const entries of jobs.values()) {
				const [job] = entries;
				summaries.push({
					id: job.key.taskId,
					projectId: job.key.projectId,
					title: job.title ?? job.key.taskId,
					state: job.state,
					waitingReason: undefined,
					jobs: entries.map(jobSummary),
				});
			}
			return {
				tasks: summaries,
				events: store
					.eventsAfter(0, 1000)
					.filter((event) => allowsScope(event.scope)),
				requests: store
					.decisions()
					.filter(
						(request) =>
							request.assignee === actor.id && allowsScope(request.scope),
					),
			};
		},
		submitTask:
			tasks &&
			((input) =>
				tasks.submitTask({
					projectId: input.projectId as string,
					title: input.title as string,
					request: input.request as string,
					source: { kind: "manual", externalId: randomUUID() },
				})),
		resolveRequest: (id, version, decision) =>
			resolveOperatorDecision(
				store,
				id,
				version,
				decision as Decision,
				actor,
				allowsScope,
			),
	};
}

const defaultOrigin = "http://127.0.0.1:4318";
const escapeHtml = (value: unknown) =>
	String(value ?? "")
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");

export function getDashboardSnapshot(
	services: DashboardServices,
): DashboardSnapshot {
	return services.snapshot();
}
function page(markup: string, status = 200): Response {
	return new Response(
		`<!doctype html><meta charset=utf-8><title>Eregion Factory</title><main>${markup}</main>`,
		{
			status,
			headers: {
				"content-type": "text/html; charset=utf-8",
				"cache-control": "no-store",
				"content-security-policy":
					"default-src 'none'; form-action 'self'; frame-ancestors 'none'",
			},
		},
	);
}

function decisionForm(request: DecisionRequest): string {
	const action = `/api/requests/${encodeURIComponent(request.requestId)}/resolve`;
	const fields =
		request.kind === "clarification"
			? `${request.payload.questions
					.map(({ id, text, options, allowFreeform }) => {
						const name = `answer.${escapeHtml(id)}`;
						const input =
							allowFreeform === false
								? `<select required name="${name}">${options?.map((value) => `<option>${escapeHtml(value)}</option>`).join("")}</select>`
								: `<input required name="${name}">${options?.length ? ` (${options.map(escapeHtml).join(", ")})` : ""}`;
						return `<p><label>${escapeHtml(text)} ${input}</label></p>`;
					})
					.join("")}<button name="action" value="answer">Answer</button>`
			: '<button name="action" value="approve">Approve</button> <button name="action" value="deny">Deny</button>';
	return `<form method="post" action="${action}"><input type="hidden" name="version" value="${request.version}">${fields}</form>`;
}

function portfolioPage(snapshot: DashboardSnapshot): Response {
	const tasks = snapshot.tasks
		.map(
			(task) =>
				`<li>${escapeHtml(task.title)}${task.state ? ` — ${escapeHtml(task.state)}` : ""}${task.jobs?.length ? `<ul>${task.jobs.map((job) => `<li>${escapeHtml(job.repoId)}: ${escapeHtml(job.state)}${job.branch ? ` · ${escapeHtml(job.branch)}` : ""}</li>`).join("")}</ul>` : ""}</li>`,
		)
		.join("");
	const requests = snapshot.requests
		?.filter(
			(request) =>
				request.status === "pending" && request.expiresAt > Date.now(),
		)
		.map(
			(request) =>
				`<li><p>${escapeHtml(request.kind)}: ${escapeHtml(request.reason)} · ${escapeHtml(request.requester.role)} (${escapeHtml(request.requester.id)}) · version ${request.version}</p><p>Scope: ${escapeHtml(JSON.stringify(request.scope))}</p>${request.kind === "permission" ? `<p>${escapeHtml(JSON.stringify(request.payload))}</p>` : ""}${decisionForm(request)}</li>`,
		)
		.join("");
	return page(
		`<h1>Portfolio</h1><ul>${tasks}</ul><h2>Decision inbox</h2><ul>${requests || "<li>No pending decisions.</li>"}</ul>`,
	);
}

export function createDashboardHandler(
	services: DashboardServices,
	origin: () => string = () => defaultOrigin,
): (request: Request) => Promise<Response> {
	const sessions = new Set<string>();
	const authenticated = (request: Request) =>
		(request.headers.get("cookie") ?? "")
			.split(/;\s*/)
			.some(
				(part) =>
					part.startsWith("eregion_session=") &&
					sessions.has(part.slice("eregion_session=".length)),
			);
	const json = (value: unknown, status = 200) =>
		new Response(JSON.stringify(value), {
			status,
			headers: {
				"content-type": "application/json",
				"cache-control": "no-store",
			},
		});
	return async (request) => {
		const url = new URL(request.url);
		if (url.origin !== origin())
			return new Response("Not found", { status: 404 });
		if (request.method !== "GET" && request.headers.get("origin") !== origin())
			return new Response("Forbidden", { status: 403 });
		const form = /^application\/x-www-form-urlencoded(?:;|$)/i.test(
			request.headers.get("content-type") ?? "",
		);
		if (url.pathname === "/session" && request.method === "POST") {
			const supplied = String(
				form
					? ((await request.formData().catch(() => null))?.get("secret") ?? "")
					: ((
							(await request.json().catch(() => null)) as {
								secret?: unknown;
							} | null
						)?.secret ?? ""),
			);
			const expected = Buffer.from(services.secret);
			const actual = Buffer.from(supplied);
			if (
				expected.length !== actual.length ||
				!timingSafeEqual(expected, actual)
			)
				return new Response("Unauthorized", { status: 401 });
			const token = randomUUID();
			sessions.add(token);
			return new Response(null, {
				status: form ? 303 : 204,
				headers: {
					"set-cookie": `eregion_session=${token}; HttpOnly; SameSite=Strict; Path=/`,
					"cache-control": "no-store",
					...(form ? { location: "/" } : {}),
				},
			});
		}
		if (!authenticated(request)) {
			if (url.pathname === "/" && request.method === "GET")
				return page(
					'<h1>Eregion Factory</h1><form method="post" action="/session"><label>Operator secret <input type="password" name="secret" required></label> <button>Sign in</button></form>',
					401,
				);
			return new Response("Unauthorized", { status: 401 });
		}
		const snapshot = services.snapshot();
		if (url.pathname === "/api/portfolio" && request.method === "GET")
			return json(snapshot);
		if (url.pathname.startsWith("/api/tasks/") && request.method === "GET") {
			const task = snapshot.tasks.find(
				(item) => item.id === url.pathname.slice("/api/tasks/".length),
			);
			return task ? json(task) : new Response("Not found", { status: 404 });
		}
		if (url.pathname === "/api/tasks" && request.method === "POST") {
			if (!services.submitTask)
				return new Response("Not implemented", { status: 501 });
			const input = (await request.json().catch(() => null)) as Record<
				string,
				unknown
			> | null;
			if (!input) return new Response("Invalid task", { status: 400 });
			try {
				return json(services.submitTask(input), 201);
			} catch {
				return new Response("Invalid task", { status: 400 });
			}
		}
		if (url.pathname === "/api/requests" && request.method === "GET")
			return json({ requests: snapshot.requests ?? [] });
		if (url.pathname === "/api/requests" && request.method === "POST") {
			if (!services.requestQuestion)
				return new Response("Not implemented", { status: 501 });
			const input = (await request.json().catch(() => null)) as Record<
				string,
				unknown
			> | null;
			if (!input) return new Response("Invalid request", { status: 400 });
			try {
				return json(services.requestQuestion(input), 201);
			} catch {
				return new Response("Invalid request", { status: 400 });
			}
		}
		const resolution = /^\/api\/requests\/([^/]+)\/resolve$/.exec(url.pathname);
		if (resolution && request.method === "POST") {
			if (!services.resolveRequest)
				return new Response("Not implemented", { status: 501 });
			const fields = form ? await request.formData().catch(() => null) : null;
			const input = (
				form
					? fields && {
							version: Number(fields.get("version")),
							decision: {
								action: fields.get("action"),
								answers: Object.fromEntries(
									[...fields.entries()]
										.filter(([name]) => name.startsWith("answer."))
										.map(([name, value]) => [
											name.slice("answer.".length),
											value,
										]),
								),
							},
						}
					: await request.json().catch(() => null)
			) as { version?: unknown; decision?: Record<string, unknown> } | null;
			const version = input?.version;
			if (
				!input ||
				typeof version !== "number" ||
				!Number.isSafeInteger(version) ||
				version < 1 ||
				!input.decision
			)
				return new Response("Invalid resolution", { status: 400 });
			try {
				const result = services.resolveRequest(
					resolution[1],
					version,
					input.decision,
				);
				return form
					? new Response(null, {
							status: 303,
							headers: { location: "/", "cache-control": "no-store" },
						})
					: json(result);
			} catch (error) {
				return new Response("Conflict", {
					status:
						error instanceof Error && /stale/i.test(error.message) ? 409 : 400,
				});
			}
		}
		if (url.pathname === "/api/events" && request.method === "GET") {
			const after = Number(url.searchParams.get("after") ?? "0");
			return json({
				events: snapshot.events
					.filter((event) => Number(event.cursor) > after)
					.sort((a, b) => Number(a.cursor) - Number(b.cursor)),
			});
		}
		if (url.pathname === "/" && request.method === "GET")
			return portfolioPage(snapshot);
		return new Response("Not found", { status: 404 });
	};
}
