import { randomUUID, timingSafeEqual } from "node:crypto";
import type {
	AuthenticatedActor,
	Canary,
	Decision,
	DecisionRequest,
	DecisionScope,
	DesignPreview,
	RepoRunKey,
	FactoryJob,
	ReviewPacket,
	ReleaseAction,
	SourceStatus,
	Task,
} from "./contracts.js";
import {
	allowsDecisionScope,
	resolveOperatorDecision,
} from "./decision-service.js";
import type { ReleaseOutcome } from "./forge.js";
import type { ReleaseService } from "./release.js";
import type { FactoryStore } from "./store.js";
import type { TaskService } from "./tasks.js";
import type { SourceRegistry } from "./projects.js";
import { sameDesign } from "./design.js";
import type { FactoryWorkflowId } from "./workflow-policy.js";

function jobSummary(job: FactoryJob) {
	return {
		jobId: job.key.jobId,
		repoId: job.key.repoId,
		runId: job.runId,
		state: job.state,
		branch: job.workspace?.branch,
		baseSha: job.baseSha,
		cancelRequested: job.cancelRequested,
		workflow: job.options?.workflow,
		reviewCommitSha: job.reviewCommitSha,
	};
}

export interface DashboardSnapshot {
	tasks: Array<{
		id?: unknown;
		title?: unknown;
		state?: unknown;
		improvement?: Task["improvement"];
		sourceContext?: Task["sourceContext"];
		jobs?: ReturnType<typeof jobSummary>[];
		packet?: Pick<
			ReviewPacket,
			| "packetId"
			| "version"
			| "candidateSet"
			| "acceptance"
			| "linkedPrs"
			| "evidence"
			| "rolloutNotes"
			| "recoveryNotes"
		> & { stale: boolean };
		releases?: ReleaseOutcome[];
	}>;
	events: Array<{ cursor?: unknown; summary?: unknown }>;
	requests?: DecisionRequest[];
	canaries?: Canary[];
	sources?: (SourceStatus & { projectId: string; kind: string })[];
}
export interface DashboardServices {
	secret: string;
	snapshot: () => DashboardSnapshot;
	submitTask?: (input: Record<string, unknown>) => unknown;
	requestQuestion?: (input: Record<string, unknown>) => unknown;
	applyRelease?: (requestId: string) => Promise<ReleaseOutcome>;
	designPreview?: (requestId: string) => DesignPreview | undefined;
	setSourcePaused?: (sourceId: string, paused: boolean) => SourceStatus;
	publishDrafts?: (packetId: string) => Promise<unknown>;
	requestRelease?: (
		packetId: string,
		actions: ReleaseAction[],
	) => DecisionRequest;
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
	sources?: SourceRegistry;
	release?: ReleaseService;
	actor: AuthenticatedActor;
	allowsScope: (scope: DecisionScope) => boolean;
}): DashboardServices {
	const { store, tasks, actor, allowsScope, release, sources } = options;
	const allowedSources = sources
		?.bindings()
		.filter(
			({ projectId, repoId }) =>
				actor.role === "operator" &&
				allowsScope({ projectId, repoId, taskId: "" }),
		);
	const authorizePacket = (packetId: string) => {
		const packet = store.getReviewPacket(packetId);
		const task = packet && store.getTask(packet.taskId);
		if (
			actor.role !== "operator" ||
			!task ||
			!packet ||
			!allowsScope({ projectId: task.projectId, taskId: task.id }) ||
			!packet.candidateSet.every(({ repoId }) =>
				allowsScope({ projectId: task.projectId, taskId: task.id, repoId }),
			)
		)
			throw new Error("Unknown review packet in this enrollment");
	};
	return {
		secret: options.secret,
		designPreview: (requestId) => {
			const request = store.getDecision(requestId);
			if (
				actor.role !== "operator" ||
				request?.kind !== "permission" ||
				request.payload.operation !== "design_signoff" ||
				request.status !== "pending" ||
				request.assignee !== actor.id ||
				request.expiresAt <= Date.now() ||
				!allowsDecisionScope(request, allowsScope)
			)
				return;
			const job = store.getJob(request.scope as RepoRunKey);
			if (
				job?.state === "waiting" &&
				job.requestId === requestId &&
				job.preview &&
				sameDesign(request.payload.scope, job.preview.scope)
			)
				return job.preview;
		},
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
					const { id, projectId, title, state, waitingReason, improvement } =
						task;
					const packet = store.latestReviewPacket(task.id);
					const canViewPacket = packet?.candidateSet.every(({ repoId }) =>
						allowsScope({ projectId, taskId: id, repoId }),
					);
					return {
						id,
						projectId,
						title,
						state,
						waitingReason,
						improvement,
						sourceContext: task.sourceContext,
						jobs: entries.map(jobSummary),
						packet:
							packet && canViewPacket
								? { ...packet, stale: !store.isCurrentReviewPacket(packet) }
								: undefined,
						releases: store
							.releaseRuns(id)
							.flatMap(
								({ requestId, status, applied, reason, uncertainOrder }) => {
									const request = store.getDecision(requestId);
									return request?.assignee === actor.id &&
										allowsDecisionScope(request, allowsScope)
										? [{ requestId, status, applied, reason, uncertainOrder }]
										: [];
								},
							),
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
					improvement: undefined,
					sourceContext: undefined,
					jobs: entries.map(jobSummary),
					packet: undefined,
					releases: [],
				});
			}
			return {
				tasks: summaries,
				sources: allowedSources?.map(({ sourceId, projectId, kind }) => ({
					...store.sourceStatus(sourceId),
					projectId,
					kind,
				})),
				events: store
					.eventsAfter(0, 1000)
					.filter((event) => allowsScope(event.scope)),
				canaries: store.canaries().filter((canary) =>
					allowsScope({
						projectId: canary.projectId,
						taskId: `canary:${canary.resourceId}`,
					}),
				),
				requests: store
					.decisions()
					.filter(
						(request) =>
							request.assignee === actor.id &&
							allowsDecisionScope(request, allowsScope),
					),
			};
		},
		setSourcePaused:
			allowedSources &&
			((id, paused) => {
				if (!allowedSources.some(({ sourceId }) => sourceId === id))
					throw new Error("Unknown source");
				return store.setSourcePaused(id, paused);
			}),
		submitTask:
			tasks &&
			((input) =>
				tasks.submitTask({
					projectId: input.projectId as string,
					title: input.title as string,
					request: input.request as string,
					workflow: input.workflow as FactoryWorkflowId | undefined,
					source: { kind: "manual", externalId: randomUUID() },
				})),
		publishDrafts:
			release &&
			((id) => {
				authorizePacket(id);
				return release.publishDrafts(id);
			}),
		requestRelease:
			release &&
			((id, actions) => {
				authorizePacket(id);
				return release.requestRelease(id, actions);
			}),
		applyRelease:
			release &&
			((id) => {
				const request = store.getDecision(id);
				if (
					actor.role !== "operator" ||
					request?.kind !== "release" ||
					request.assignee !== actor.id ||
					!allowsDecisionScope(request, allowsScope)
				)
					throw new Error("Unknown release in this enrollment");
				authorizePacket(request.payload.packetId);
				return release.applyApprovedRelease(id);
			}),
		resolveRequest: (id, version, decision) =>
			resolveOperatorDecision(
				store,
				id,
				version,
				decision as Decision,
				actor,
				allowsScope,
				Date.now(),
				"dashboard",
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

const previewElements = new Set(
	"html head body title style main header footer nav section article aside div span p h1 h2 h3 h4 h5 h6 ul ol li dl dt dd table caption thead tbody tfoot tr th td strong em b i small pre code blockquote hr br figure figcaption img details summary label button input textarea a".split(
		" ",
	),
);
const previewAttributes = new Set(
	"id class style title alt width height colspan rowspan open disabled placeholder type value role lang dir".split(
		" ",
	),
);

function staticPreview(preview: DesignPreview): Response {
	const response = new Response(preview.html, {
		headers: {
			"content-type": "text/html; charset=utf-8",
			"content-security-policy":
				"sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
			"x-content-type-options": "nosniff",
			"referrer-policy": "no-referrer",
			"cache-control": "no-store",
			"x-eregion-preview-digest": preview.scope.previewDigest,
		},
	});
	return new HTMLRewriter()
		.on("*", {
			element(element) {
				if (!previewElements.has(element.tagName)) {
					element.remove();
					return;
				}
				for (const [name, value] of [...element.attributes]) {
					if (
						previewAttributes.has(name) ||
						/^aria-[a-z-]+$/.test(name) ||
						(element.tagName === "img" &&
							name === "src" &&
							/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i.test(
								value,
							))
					)
						continue;
					element.removeAttribute(name);
				}
			},
		})
		.transform(response);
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
			: request.kind === "permission" &&
					request.payload.operation === "design_signoff"
				? `<p><a href="/api/requests/${encodeURIComponent(request.requestId)}/preview" target="_blank" rel="noopener noreferrer">View static preview</a></p><button name="action" value="approve">Approve this preview</button> <button name="action" value="deny">Reject design</button> <label>Revision feedback <input name="feedback" maxlength="4096"></label> <button name="action" value="revise">Request revision</button>`
				: '<button name="action" value="approve">Approve</button> <button name="action" value="deny">Deny</button>';
	return `<form method="post" action="${action}"><input type="hidden" name="version" value="${request.version}">${fields}</form>`;
}

function releaseSummary(task: DashboardSnapshot["tasks"][number]): string {
	const packet = task.packet;
	const review = packet
		? `<p>Packet ${escapeHtml(packet.packetId)} v${packet.version}${packet.stale ? " (stale)" : ""}: ${escapeHtml(packet.acceptance.scenario)} — ${escapeHtml(packet.evidence.result)}</p><ul>${packet.candidateSet.map((candidate) => `<li>${escapeHtml(candidate.repoId)}: head ${escapeHtml(candidate.headSha)} · base ${escapeHtml(candidate.baseSha)}</li>`).join("")}</ul><ul>${packet.linkedPrs.map((pr) => `<li>${escapeHtml(pr.repoId)}: ${escapeHtml(pr.url)}</li>`).join("")}</ul>`
		: "";
	const releases = task.releases
		?.map(
			(release) =>
				`<li>${escapeHtml(release.status)}: ${escapeHtml(release.reason)}${release.uncertainOrder ? ` · uncertain action ${release.uncertainOrder}` : ""}<pre>${escapeHtml(JSON.stringify(release.applied, null, 2))}</pre></li>`,
		)
		.join("");
	return review + (releases ? `<ul>${releases}</ul>` : "");
}

function portfolioPage(
	snapshot: DashboardSnapshot,
	canApply: boolean,
): Response {
	const tasks = snapshot.tasks
		.map(
			(task) =>
				`<li>${escapeHtml(task.title)}${task.state ? ` — ${escapeHtml(task.state)}` : ""}${task.jobs?.length ? `<ul>${task.jobs.map((job) => `<li>${escapeHtml(job.repoId)}: ${escapeHtml(job.state)}${job.branch ? ` · ${escapeHtml(job.branch)}` : ""}</li>`).join("")}</ul>` : ""}${task.sourceContext ? `<details><summary>Untrusted source context</summary><pre>${escapeHtml(task.sourceContext.text)}</pre><p>${escapeHtml(task.sourceContext.url)}</p></details>` : ""}${releaseSummary(task)}</li>`,
		)
		.join("");
	const requests = snapshot.requests
		?.filter(
			(request) =>
				(request.status === "pending" && request.expiresAt > Date.now()) ||
				(canApply &&
					request.kind === "release" &&
					request.resolution?.decision.action === "approve"),
		)
		.map(
			(request) =>
				`<li><p>${escapeHtml(request.kind)}: ${escapeHtml(request.reason)} · ${escapeHtml(request.requester.role)} (${escapeHtml(request.requester.id)}) · version ${request.version}</p><p>Scope: ${escapeHtml(JSON.stringify(request.scope))}</p>${request.kind === "clarification" ? "" : `<pre>${escapeHtml(JSON.stringify(request.payload, null, 2))}</pre>`}${request.status === "pending" ? decisionForm(request) : `<form method="post" action="/api/requests/${encodeURIComponent(request.requestId)}/apply-release"><button>Apply approved release or reconcile</button></form>`}</li>`,
		)
		.join("");
	const canaries = snapshot.canaries
		?.map(
			(canary) =>
				`<li>${escapeHtml(canary.projectId)} / ${escapeHtml(canary.resourceId)} @ ${escapeHtml(canary.revision)} — ${escapeHtml(canary.state)}; ${canary.samples.passed + canary.samples.failed}/${canary.minimumSample} samples; known-good ${escapeHtml(canary.knownGoodRevision)}</li>`,
		)
		.join("");
	const sources = snapshot.sources
		?.map(
			(source) =>
				`<li>${escapeHtml(source.projectId)} / ${escapeHtml(source.sourceId)} (${escapeHtml(source.kind)}) — ${source.paused ? "paused" : "active"}; ignored ${source.ignored}, paused drops ${source.discardedPaused}, rate-limited ${source.rateLimited}, backlog-full ${source.backlogFull}, archived receipts ${source.archivedReceipts}. ${escapeHtml(source.lastReason)} <form method="post" action="/api/sources/${encodeURIComponent(source.sourceId)}/pause"><button name="paused" value="${!source.paused}">${source.paused ? "Resume" : "Pause"}</button></form></li>`,
		)
		.join("");
	return page(
		`<h1>Portfolio</h1><ul>${tasks}</ul>${canaries ? `<h2>Canaries</h2><ul>${canaries}</ul>` : ""}${sources ? `<h2>External sources</h2><ul>${sources}</ul>` : ""}<h2>Decision inbox</h2><ul>${requests || "<li>No pending decisions.</li>"}</ul>`,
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
		const pause = /^\/api\/sources\/([a-zA-Z0-9_-]{1,100})\/pause$/.exec(
			url.pathname,
		);
		if (pause && request.method === "POST") {
			if (!services.setSourcePaused)
				return new Response("Not found", { status: 404 });
			const body = form
				? (await request.formData().catch(() => null))?.get("paused")
				: (await request.json().catch(() => null))?.paused;
			const paused =
				form && (body === "true" || body === "false") ? body === "true" : body;
			if (typeof paused !== "boolean")
				return new Response("Invalid pause state", { status: 400 });
			try {
				const state = services.setSourcePaused(pause[1], paused);
				return form
					? new Response(null, {
							status: 303,
							headers: { location: "/", "cache-control": "no-store" },
						})
					: json(state);
			} catch {
				return new Response("Not found", { status: 404 });
			}
		}
		const previewRoute = /^\/api\/requests\/([^/]+)\/preview$/.exec(
			url.pathname,
		);
		if (previewRoute && request.method === "GET") {
			const preview = services.designPreview?.(previewRoute[1]);
			if (!preview) return new Response("Not found", { status: 404 });
			return staticPreview(preview);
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
								feedback: fields.get("feedback"),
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
		const packetAction = /^\/api\/packets\/([^/]+)\/(drafts|release)$/.exec(
			url.pathname,
		);
		if (packetAction && request.method === "POST") {
			const [, packetId, action] = packetAction;
			try {
				if (action === "drafts" && services.publishDrafts)
					return json(await services.publishDrafts(packetId));
				if (action === "release" && services.requestRelease) {
					const body = (await request.json().catch(() => null)) as {
						actions?: unknown;
					} | null;
					if (!Array.isArray(body?.actions))
						return new Response("Invalid actions", { status: 400 });
					return json(services.requestRelease(packetId, body.actions), 201);
				}
				return new Response("Not implemented", { status: 501 });
			} catch {
				return new Response("Review operation not authorized or not current", {
					status: 409,
				});
			}
		}
		const release = /^\/api\/requests\/([^/]+)\/apply-release$/.exec(
			url.pathname,
		);
		if (release && request.method === "POST") {
			if (!services.applyRelease)
				return new Response("Not implemented", { status: 501 });
			try {
				const result = await services.applyRelease(release[1]);
				return form
					? new Response(null, {
							status: 303,
							headers: { location: "/", "cache-control": "no-store" },
						})
					: json(result);
			} catch {
				return new Response("Release not authorized or not current", {
					status: 409,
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
			return portfolioPage(snapshot, Boolean(services.applyRelease));
		return new Response("Not found", { status: 404 });
	};
}
