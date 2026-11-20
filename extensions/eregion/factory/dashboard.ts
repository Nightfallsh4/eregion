import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type {
	AuthenticatedActor,
	Canary,
	Decision,
	DecisionRequest,
	DecisionScope,
	DesignPreview,
	RepoRunKey,
	FactoryEvent,
	FactoryJob,
	LocalResourceEnrollment,
	LocalResourceState,
	OperatorQuestion,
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
import type { ProjectRegistry, SourceRegistry } from "./projects.js";
import type { ManagementCapability } from "./model-provider.js";
import { sameDesign } from "./design.js";
import {
	isFactoryWorkflow,
	type FactoryWorkflowId,
} from "./workflow-policy.js";
import { DASHBOARD_CLIENT } from "./dashboard-client.js";
import { DASHBOARD_STYLE } from "./dashboard-style.js";
import {
	renderDashboardPage,
	renderWorkboard,
	type DashboardPageOptions,
} from "./dashboard-layout.js";
import { buildDashboardView } from "./dashboard-view-model.js";
import { readIntegrationLog } from "./retention.js";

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
		projectId?: string;
		waitingReason?: Task["waitingReason"];
		blocker?: string;
		workflow?: string;
		source?: string;
		request?: string;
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
			| "recipe"
			| "rolloutNotes"
			| "recoveryNotes"
		> & { stale: boolean };
		releases?: ReleaseOutcome[];
	}>;
	events: Array<{ cursor?: unknown; summary?: unknown }>;
	recentActivity?: FactoryEvent[];
	cursor?: number;
	capabilities?: Record<string, ManagementCapability | "enabled">;
	projects?: {
		id: string;
		repoIds: string[];
		workflows: string[];
		waiting: number;
	}[];
	requests?: DecisionRequest[];
	canaries?: Canary[];
	resources?: LocalResourceState[];
	improvementReview?: ReturnType<FactoryStore["improvementReviewStatus"]>;
	proposals?: {
		proposalId: string;
		projectId: string;
		targetResource: string;
		observedPattern: string;
		canaryTargets: string[];
	}[];
	sources?: (SourceStatus & { projectId: string; kind: string })[];
}
export interface DashboardServices {
	secret: string;
	snapshot: () => DashboardSnapshot;
	submitTask?: (input: Record<string, unknown>) => unknown;
	requestQuestion?: (input: Record<string, unknown>) => DecisionRequest;
	eventsAfter?: (after: number) => {
		events: DashboardSnapshot["events"];
		nextCursor: number;
		gap?: boolean;
	};
	actorId?: string;
	packetArtifact?: (packetId: string, artifactId: number) => string;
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
	registry?: ProjectRegistry;
	management?: {
		askManager(
			input: OperatorQuestion,
			actor: AuthenticatedActor,
		): DecisionRequest;
	};
	capabilities?: DashboardSnapshot["capabilities"];
	localReview?: { validateApproval(request: DecisionRequest): Promise<void> };
	resources?: { validateApproval(request: DecisionRequest): Promise<void> };
	resourceEnrollments?: LocalResourceEnrollment[];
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
		actorId: actor.id,
		packetArtifact: (id, artifactId) => {
			authorizePacket(id);
			const packet = store.getReviewPacket(id);
			const artifact = store.getArtifact(artifactId);
			if (
				!packet?.recipe ||
				!packet.evidence.artifactIds.includes(artifactId) ||
				!artifact ||
				artifact.key.taskId !== packet.taskId ||
				!allowsScope(artifact.key)
			)
				throw new Error("Unknown packet artifact");
			return readIntegrationLog(artifact);
		},
		eventsAfter: (after) => {
			const cursor = store.eventCursor();
			const page = store.eventsAfter(after, 200);
			let nextCursor = after;
			let gap = after > cursor;
			for (const event of page) {
				gap ||= event.cursor !== nextCursor + 1;
				nextCursor = event.cursor;
			}
			if (!page.length && after !== cursor) {
				gap = true;
				nextCursor = cursor;
			}
			return {
				events: page.filter((event) => allowsScope(event.scope)),
				nextCursor,
				...(gap ? { gap } : {}),
			};
		},
		requestQuestion:
			options.management &&
			((input) => {
				const task =
					typeof input.taskId === "string" && store.getTask(input.taskId);
				if (
					!task ||
					!allowsScope({ projectId: task.projectId, taskId: task.id })
				)
					throw new Error("Unknown task");
				return options.management!.askManager(
					input as unknown as OperatorQuestion,
					actor,
				);
			}),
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
			const cursor = store.eventCursor();
			const jobs = new Map<string, FactoryJob[]>();
			for (const job of store.jobs()) {
				if (!allowsScope(job.key)) continue;
				const key = JSON.stringify([job.key.projectId, job.key.taskId]);
				const entries = jobs.get(key) ?? [];
				entries.push(job);
				jobs.set(key, entries);
			}
			const summaries: DashboardSnapshot["tasks"] = store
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
						blocker: task.blocker,
						workflow: task.workflow,
						source: task.source.kind,
						request: task.request,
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
				cursor,
				resources: store.localResourceStates().filter(
					(state) =>
						options.resourceEnrollments?.some(
							(entry) =>
								state.active.targetProjectId === entry.targetProjectId &&
								state.active.resourceId === entry.resourceId,
						) &&
						allowsScope({
							projectId: state.active.targetProjectId,
							taskId: "",
						}),
				),
				improvementReview: store.improvementReviewStatus(),
				proposals: store
					.improvementProposals()
					.filter((proposal) =>
						allowsScope({
							projectId: proposal.projectId,
							taskId: proposal.proposalId,
						}),
					)
					.map(
						({ proposalId, projectId, targetResource, observedPattern }) => ({
							proposalId,
							projectId,
							targetResource,
							observedPattern,
							canaryTargets:
								options.resourceEnrollments
									?.filter(
										(entry) =>
											entry.ownerProjectId === projectId &&
											entry.resourceId === targetResource &&
											allowsScope({
												projectId: entry.targetProjectId,
												taskId: "",
											}),
									)
									.map((entry) => entry.targetProjectId) ?? [],
						}),
					),
				capabilities: options.capabilities,
				projects:
					options.registry &&
					[...options.registry.projects.values()].flatMap(
						({ id, repos, workflows }) =>
							allowsScope({ projectId: id, taskId: "" })
								? [
										{
											id,
											repoIds: repos
												.map((repo) => repo.id)
												.filter((repoId) =>
													allowsScope({ projectId: id, taskId: "", repoId }),
												),
											workflows,
											waiting: summaries.filter(
												(task) =>
													task.projectId === id &&
													["queued", "waiting", "blocked"].includes(
														String(task.state),
													),
											).length,
										},
									]
								: [],
					),
				sources: allowedSources?.map(({ sourceId, projectId, kind }) => ({
					...store.sourceStatus(sourceId),
					projectId,
					kind,
				})),
				recentActivity: store
					.recentEvents(200)
					.filter((event) => allowsScope(event.scope)),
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
							(request.assignee === actor.id ||
								(actor.role === "operator" && Boolean(request.thread))) &&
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
			((input) => {
				const projectId = input.projectId;
				if (
					actor.role !== "operator" ||
					typeof projectId !== "string" ||
					!allowsScope({ projectId, taskId: "" })
				)
					throw new Error("Unknown project");
				const repoIds = input.repoIds as string[] | undefined;
				if (
					repoIds !== undefined &&
					(!Array.isArray(repoIds) ||
						repoIds.some(
							(repoId) =>
								typeof repoId !== "string" ||
								!allowsScope({ projectId, taskId: "", repoId }),
						))
				)
					throw new Error("Unknown repo");
				const params = {
					projectId,
					repoIds,
					title: input.title as string,
					request: input.request as string,
					workflow: input.workflow as FactoryWorkflowId | undefined,
				};
				const id = input.submissionId;
				const submit = () =>
					tasks.submitTask({
						...params,
						source: { kind: "manual", externalId: randomUUID() },
					});
				if (id === undefined) return submit();
				if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id))
					throw new Error("Invalid submission ID");
				return store.submitBrowserTask(
					actor.id,
					id,
					createHash("sha256").update(JSON.stringify(params)).digest("hex"),
					submit,
				);
			}),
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
		resolveRequest: async (id, version, decision) => {
			const request = store.getDecision(id);
			let verifiedPacketId: string | undefined;
			if (request?.kind === "local_review") {
				if (
					!options.localReview ||
					actor.role !== "operator" ||
					actor.id !== request.assignee
				)
					throw new Error("Local review is not authorised");
				if (request.version !== version && request.resolution === undefined)
					throw new Error("Stale decision version");
				authorizePacket(request.payload.packetId);
				await options.localReview.validateApproval(request);
				verifiedPacketId = request.payload.packetId;
			}
			let verifiedResource = false;
			if (
				request?.kind === "canary" &&
				decision.action === "approve" &&
				store.resourceDecision(id)
			) {
				if (
					!options.resources ||
					actor.role !== "operator" ||
					actor.id !== request.assignee ||
					!allowsDecisionScope(request, allowsScope)
				)
					throw new Error("Local resource decision is not authorised");
				if (request.version !== version && request.resolution === undefined)
					throw new Error("Stale decision version");
				await options.resources.validateApproval(request);
				verifiedResource = true;
			}
			return resolveOperatorDecision(
				store,
				id,
				version,
				decision as Decision,
				actor,
				allowsScope,
				Date.now(),
				"dashboard",
				verifiedPacketId,
				verifiedResource,
			);
		},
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
function page(
	markup: string,
	status = 200,
	cursor?: number,
	options: DashboardPageOptions = {},
): Response {
	return renderDashboardPage(markup, { ...options, status, cursor });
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

function taskPath(id: unknown): string {
	return `/tasks/${encodeURIComponent(String(id ?? ""))}`;
}

function decisionForm(request: DecisionRequest, detail = false): string {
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
				: request.kind === "local_review"
					? '<button name="action" value="approve">Accept exact packet</button> <button name="action" value="deny">Needs work</button>'
					: request.kind === "canary"
						? `<button name="action" value="approve">${{ activate_factory_resource: "Activate pilot canary", restore_factory_resource: "Restore known-good guidance", promote_factory_resource: "Promote measured guidance" }[request.payload.operation]}</button> <button name="action" value="deny">Deny</button>`
						: '<button name="action" value="approve">Approve</button> <button name="action" value="deny">Deny</button>';
	return `<form method="post" action="${action}"><input type="hidden" name="version" value="${request.version}">${detail ? '<input type="hidden" name="returnToTask" value="yes">' : ""}${fields}</form>`;
}

function releaseSummary(task: DashboardSnapshot["tasks"][number]): string {
	const packet = task.packet;
	const review = packet
		? `<p>Packet ${escapeHtml(packet.packetId)} v${packet.version}${packet.stale ? " (stale)" : ""}: ${escapeHtml(packet.acceptance.scenario)} — ${escapeHtml(packet.evidence.result)}${packet.recipe ? ` · ${escapeHtml(packet.recipe.id)} v${packet.recipe.version} · exit ${escapeHtml(packet.evidence.exitCode)} (local inspection only)` : ""}</p>${packet.recipe ? `<ul>${packet.evidence.artifactIds.map((id) => `<li><a href="/api/packets/${encodeURIComponent(packet.packetId)}/artifacts/${id}">Integration output ${id}</a></li>`).join("")}</ul>` : ""}<ul>${packet.candidateSet.map((candidate) => `<li>${escapeHtml(candidate.repoId)}: head ${escapeHtml(candidate.headSha)} · base ${escapeHtml(candidate.baseSha)}</li>`).join("")}</ul><ul>${packet.linkedPrs.map((pr) => `<li>${escapeHtml(pr.repoId)}: ${escapeHtml(pr.url)}</li>`).join("")}</ul>`
		: "";
	const releases = task.releases
		?.map(
			(release) =>
				`<li>${escapeHtml(release.status)}: ${escapeHtml(release.reason)}${release.uncertainOrder ? ` · uncertain action ${release.uncertainOrder}` : ""}<pre>${escapeHtml(JSON.stringify(release.applied, null, 2))}</pre></li>`,
		)
		.join("");
	return review + (releases ? `<ul>${releases}</ul>` : "");
}

function requestSummary(
	request: DecisionRequest,
	actorId?: string,
	detail = false,
): string {
	const thread = request.thread;
	const actionable =
		request.status === "pending" &&
		request.expiresAt > Date.now() &&
		(!thread || thread.stage === "operator") &&
		(actorId === undefined || request.assignee === actorId);
	const link = detail
		? ""
		: ` · <a href="${taskPath(request.scope.taskId)}">View task</a>`;
	const questions =
		request.kind === "clarification" && !actionable
			? `<ul>${request.payload.questions.map((q) => `<li>${escapeHtml(q.text)}</li>`).join("")}</ul>`
			: "";
	const history = thread
		? `<p>Origin: ${escapeHtml(thread.origin.kind)} (${escapeHtml(thread.origin.requester.role)})${thread.origin.checkpointId ? ` · ${escapeHtml(thread.origin.checkpointId)}` : ""} · Routed to ${escapeHtml(thread.stage)}</p><ul>${thread.turns.map((turn) => `<li>${escapeHtml(turn.role)}: ${escapeHtml(turn.reason)}</li>`).join("")}</ul>${thread.escalation ? `<pre>${escapeHtml(JSON.stringify(thread.escalation, null, 2))}</pre>` : ""}`
		: "";
	const outcome = request.resolution
		? `<p>Resolved by ${escapeHtml(request.resolution.actor.role)} (${escapeHtml(request.resolution.actor.id)})</p><pre>${escapeHtml(JSON.stringify(request.resolution.decision, null, 2))}</pre>`
		: "";
	return `<p>${escapeHtml(request.kind)}: ${escapeHtml(request.reason)} · ${escapeHtml(request.requester.role)} (${escapeHtml(request.requester.id)}) · ${escapeHtml(request.status)} · version ${request.version}${link}</p><p>Scope: ${escapeHtml(JSON.stringify(request.scope))}</p>${history}${questions}${request.kind === "clarification" ? "" : `<pre>${escapeHtml(JSON.stringify(request.payload, null, 2))}</pre>`}${outcome}${actionable ? decisionForm(request, detail) : ""}`;
}

function newTaskForm(
	snapshot: DashboardSnapshot,
	draft: Record<string, unknown> = {},
): string {
	if (!snapshot.projects?.length)
		return "<p>Browser task intake requires an enrolled project.</p>";
	const projects = snapshot.projects
		.map(
			({ id }) =>
				`<option${id === draft.projectId ? " selected" : ""}>${escapeHtml(id)}</option>`,
		)
		.join("");
	const workflows = [
		...new Set(
			snapshot.projects.flatMap((project) =>
				project.workflows
					.map((w) => (w === "pbt" ? "pbt-interactive" : w))
					.filter(isFactoryWorkflow),
			),
		),
	]
		.map(
			(w) =>
				`<option${w === draft.workflow ? " selected" : ""}>${escapeHtml(w)}</option>`,
		)
		.join("");
	return `<section><h2>New task</h2><form method="post" action="/api/tasks"><input type="hidden" name="submissionId" value="${escapeHtml(draft.submissionId || randomUUID())}"><p><label>Project <select name="projectId" required>${projects}</select></label></p><p><label>Repository hints (optional, comma-separated) <input name="repoIds" value="${escapeHtml(draft.repoIds)}"></label></p><p><label>Workflow hint (optional) <select name="workflow"><option value="">Manager selects</option>${workflows}</select></label></p><p><label>Title <input name="title" maxlength="256" required value="${escapeHtml(draft.title)}"></label></p><p><label>Request <textarea name="request" maxlength="24000" required>${escapeHtml(draft.request)}</textarea></label></p><button>Create task</button></form></section>`;
}

function taskDetail(
	snapshot: DashboardSnapshot,
	task: DashboardSnapshot["tasks"][number],
	services: DashboardServices,
	draft: Record<string, unknown> = {},
	invalid = false,
): Response {
	const requests =
		snapshot.requests?.filter(({ scope }) => scope.taskId === task.id) ?? [];
	const ask = services.requestQuestion
		? `<section><h2>Ask a manager</h2><form method="post" action="/api/requests"><input type="hidden" name="taskId" value="${escapeHtml(task.id)}"><input type="hidden" name="submissionId" value="${escapeHtml(draft.submissionId || randomUUID())}"><label>Question <textarea name="question" required maxlength="4096">${escapeHtml(draft.question)}</textarea></label><p><button name="target" value="first-mate">Ask First Mate</button> <button name="target" value="project-manager">Ask Project Manager</button></p></form></section>`
		: "<p>Manager questions require model-backed management.</p>";
	return page(
		`<nav><a href="/">Portfolio</a></nav><h1>${escapeHtml(task.title)}</h1>${invalid ? '<p role="alert">Question could not be submitted. Check the question and enrollment.</p>' : ""}<section id="task-status" data-live aria-live="polite"><p>Project: ${escapeHtml(task.projectId)} · ${escapeHtml(task.state)} · source ${escapeHtml(task.source)}${task.workflow ? ` · ${escapeHtml(task.workflow)}` : ""}</p>${task.waitingReason || task.blocker ? `<p>Waiting: ${escapeHtml(task.blocker ?? task.waitingReason)}</p>` : ""}<details><summary>Task request</summary><pre>${escapeHtml(task.request)}</pre></details><h2>Repository jobs</h2><ul>${task.jobs?.map((job) => `<li>${escapeHtml(job.repoId)}: ${escapeHtml(job.state)} · ${escapeHtml(job.workflow)}${job.branch ? ` · worktree ${escapeHtml(job.branch)} · base ${escapeHtml(job.baseSha)}` : ""}</li>`).join("") || "<li>No jobs started.</li>"}</ul>${releaseSummary(task)}</section>${ask}<section id="task-decisions" data-live><h2>Decision history</h2>${requests.map((request) => `<article>${requestSummary(request, services.actorId, true)}</article>`).join("") || "<p>No decisions yet.</p>"}</section>`,
		invalid ? 400 : 200,
		snapshot.cursor,
	);
}

function portfolioPage(
	snapshot: DashboardSnapshot,
	canApply: boolean,
	actorId?: string,
	draft?: Record<string, unknown>,
	projectId?: string,
): Response {
	const view = buildDashboardView(snapshot, {
		now: Date.now(),
		actorId,
		projectId,
	});
	const tasks = snapshot.tasks
		.filter((task) => projectId === undefined || task.projectId === projectId)
		.map(
			(task) =>
				`<li>${task.id ? `<a href="${taskPath(task.id)}">${escapeHtml(task.title)}</a>` : escapeHtml(task.title)}${task.projectId ? ` (${escapeHtml(task.projectId)})` : ""}${task.waitingReason || task.blocker ? ` · ${escapeHtml(task.blocker ?? task.waitingReason)}` : ""}${task.state ? ` — ${escapeHtml(task.state)}` : ""}${task.jobs?.length ? `<ul>${task.jobs.map((job) => `<li>${escapeHtml(job.repoId)}: ${escapeHtml(job.state)}${job.branch ? ` · ${escapeHtml(job.branch)}` : ""}</li>`).join("")}</ul>` : ""}${task.sourceContext ? `<details><summary>Untrusted source context</summary><pre>${escapeHtml(task.sourceContext.text)}</pre><p>${escapeHtml(task.sourceContext.url)}</p></details>` : ""}${releaseSummary(task)}</li>`,
		)
		.join("");
	const requests = snapshot.requests
		?.filter(
			(request) =>
				(projectId === undefined || request.scope.projectId === projectId) &&
				((request.status === "pending" && request.expiresAt > Date.now()) ||
					(canApply &&
						request.kind === "release" &&
						request.resolution?.decision.action === "approve")),
		)
		.map(
			(request) =>
				`<li>${requestSummary(request, actorId)}${request.status === "pending" ? "" : `<form method="post" action="/api/requests/${encodeURIComponent(request.requestId)}/apply-release"><button>Apply approved release or reconcile</button></form>`}</li>`,
		)
		.join("");
	const canaries = snapshot.canaries
		?.map(
			(canary) =>
				`<li>${escapeHtml(canary.projectId)} / ${escapeHtml(canary.resourceId)} @ ${escapeHtml(canary.revision)} — ${escapeHtml(canary.state)}; ${canary.samples.passed + canary.samples.failed}/${canary.minimumSample} samples · required gates ${canary.samples.passed} passed, ${canary.samples.failed} failed (baseline ${canary.baseline.passed} passed, ${canary.baseline.failed} failed) · known-good ${escapeHtml(canary.knownGoodRevision)}${canary.medianDurationMs !== undefined ? ` · median ${canary.medianDurationMs} ms (baseline ${canary.baselineMedianDurationMs ?? "unknown"} ms) · escalations ${canary.escalations ?? 0} (baseline ${canary.baselineEscalations ?? "unknown"})` : ""}</li>`,
		)
		.join("");
	const sources = snapshot.sources
		?.map(
			(source) =>
				`<li>${escapeHtml(source.projectId)} / ${escapeHtml(source.sourceId)} (${escapeHtml(source.kind)}) — ${source.paused ? "paused" : "active"}; ignored ${source.ignored}, paused drops ${source.discardedPaused}, rate-limited ${source.rateLimited}, backlog-full ${source.backlogFull}, archived receipts ${source.archivedReceipts}. ${escapeHtml(source.lastReason)} <form method="post" action="/api/sources/${encodeURIComponent(source.sourceId)}/pause"><button name="paused" value="${!source.paused}">${source.paused ? "Resume" : "Pause"}</button></form></li>`,
		)
		.join("");
	const capabilities = Object.entries(snapshot.capabilities ?? {})
		.map(([key, value]) => `<li>${escapeHtml(key)}: ${escapeHtml(value)}</li>`)
		.join("");
	const resources = snapshot.resources
		?.map(
			({ active, knownGood, canaryId }) =>
				`<li>${escapeHtml(active.targetProjectId)} / ${escapeHtml(active.resourceId)} · ${canaryId ? "Canary" : "Known-good"} ${escapeHtml(active.revision)} · restore ${escapeHtml(knownGood.revision)}</li>`,
		)
		.join("");
	const proposals = snapshot.proposals
		?.map(
			({ projectId, targetResource, observedPattern, canaryTargets }) =>
				`<li>${escapeHtml(projectId)} / ${escapeHtml(targetResource)} · ${canaryTargets.length ? `Local canary enrollment: ${canaryTargets.map(escapeHtml).join(", ")}` : "Manual-only (not locally activatable)"} · ${escapeHtml(observedPattern)}</li>`,
		)
		.join("");
	const cadence = snapshot.improvementReview;
	const improvement =
		proposals || cadence
			? `<h2>Improvement review</h2>${cadence ? `<p>${escapeHtml(cadence.status)} · last ${cadence.last ? new Date(cadence.last).toISOString() : "not yet"} · next ${new Date(cadence.next).toISOString()}</p>` : ""}<ul>${proposals ?? ""}</ul>`
			: "";
	const projects = snapshot.projects
		?.map(
			(project) =>
				`<li>${escapeHtml(project.id)} · ${project.waiting} waiting · repos ${project.repoIds.map(escapeHtml).join(", ")}</li>`,
		)
		.join("");
	return page(
		`<h1>Operations board</h1>${draft ? '<p class="alert" role="alert">Task could not be submitted. Check the project, repository hints and workflow.</p>' : ""}${renderWorkboard(view)}<section class="activity" id="queue"><h2>Queue and recent activity</h2>${view.queue.length ? view.queue.map((item) => `<p>${escapeHtml(item.task.title)} · ${escapeHtml(item.status.label)}</p>`).join("") : '<p class="empty">No queued tasks.</p>'}<p class="meta">${escapeHtml(view.recentActivityLabel)}</p></section>${newTaskForm(snapshot, draft)}<section id="portfolio-status" data-live aria-live="polite">${capabilities ? `<h2>Capabilities</h2><ul>${capabilities}</ul>` : ""}${projects ? `<h2>Projects</h2><ul>${projects}</ul>` : ""}<h2>Tasks</h2><ul>${tasks}</ul>${improvement}${resources ? `<h2>Planner resources</h2><ul>${resources}</ul>` : ""}${canaries ? `<h2>Canaries</h2><ul>${canaries}</ul>` : ""}${sources ? `<h2>External sources</h2><ul>${sources}</ul>` : ""}</section><section id="portfolio-inbox" data-live><h2>Decision inbox</h2><ul>${requests || "<li>No pending decisions.</li>"}</ul></section>`,
		draft ? 400 : 200,
		snapshot.cursor,
		{ projectId },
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
	const redirect = (location: string) =>
		new Response(null, {
			status: 303,
			headers: { location, "cache-control": "no-store" },
		});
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
				return form
					? page(
							'<h1>Sign in</h1><p class="alert" role="alert">The operator secret was not accepted.</p><form method="post" action="/session"><label>Operator secret <input type="password" name="secret" required></label> <button>Sign in</button></form>',
							401,
						)
					: new Response("Unauthorized", { status: 401 });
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
		if (url.pathname === "/assets/dashboard.css" && request.method === "GET")
			return new Response(DASHBOARD_STYLE, {
				headers: {
					"content-type": "text/css; charset=utf-8",
					"x-content-type-options": "nosniff",
					"cache-control": "public, max-age=3600",
				},
			});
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
		if (url.pathname === "/assets/dashboard.js" && request.method === "GET")
			return new Response(DASHBOARD_CLIENT, {
				headers: {
					"content-type": "text/javascript; charset=utf-8",
					"x-content-type-options": "nosniff",
					"cache-control": "no-store",
				},
			});
		if (
			url.pathname === "/api/events" &&
			request.method === "GET" &&
			services.eventsAfter
		) {
			const raw = url.searchParams.get("after") ?? "0";
			const after = Number(raw);
			if (!/^\d+$/.test(raw) || !Number.isSafeInteger(after))
				return new Response("Invalid cursor", { status: 400 });
			return json(services.eventsAfter(after));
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
		if (url.pathname.startsWith("/tasks/") && request.method === "GET") {
			const task = snapshot.tasks.find(
				(item) => taskPath(item.id) === url.pathname,
			);
			return task
				? taskDetail(snapshot, task, services)
				: new Response("Not found", { status: 404 });
		}
		if (url.pathname === "/api/tasks" && request.method === "POST") {
			if (!services.submitTask)
				return new Response("Not implemented", { status: 501 });
			const fields = form ? await request.formData().catch(() => null) : null;
			const draft = fields ? Object.fromEntries(fields.entries()) : undefined;
			const input = (
				form
					? draft && {
							...draft,
							repoIds:
								typeof draft.repoIds === "string" && draft.repoIds.trim()
									? draft.repoIds.split(",").map((id) => id.trim())
									: undefined,
							workflow: draft.workflow || undefined,
						}
					: await request.json().catch(() => null)
			) as Record<string, unknown> | null;
			if (!input || (form && typeof input.submissionId !== "string"))
				return new Response("Invalid task", { status: 400 });
			try {
				const result = services.submitTask(input);
				return form
					? redirect(taskPath((result as Task).id))
					: json(result, 201);
			} catch {
				return draft
					? portfolioPage(
							snapshot,
							Boolean(services.applyRelease),
							services.actorId,
							draft,
						)
					: new Response("Invalid task", { status: 400 });
			}
		}
		if (url.pathname === "/api/requests" && request.method === "GET")
			return json({ requests: snapshot.requests ?? [] });
		if (url.pathname === "/api/requests" && request.method === "POST") {
			if (!services.requestQuestion)
				return new Response("Not implemented", { status: 501 });
			const fields = form ? await request.formData().catch(() => null) : null;
			const input = (
				form
					? fields && Object.fromEntries(fields.entries())
					: await request.json().catch(() => null)
			) as Record<string, unknown> | null;
			if (!input) return new Response("Invalid request", { status: 400 });
			try {
				const result = services.requestQuestion(input);
				return form
					? redirect(taskPath(result.scope.taskId))
					: json(result, 201);
			} catch {
				const task =
					form && snapshot.tasks.find(({ id }) => id === input.taskId);
				return task
					? taskDetail(snapshot, task, services, input, true)
					: new Response("Invalid request", { status: 400 });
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
				const result = await services.resolveRequest(
					resolution[1],
					version,
					input.decision,
				);
				return form
					? redirect(
							fields?.get("returnToTask") === "yes"
								? taskPath((result as DecisionRequest).scope.taskId)
								: "/",
						)
					: json(result);
			} catch (error) {
				return new Response("Conflict", {
					status:
						error instanceof Error && /stale/i.test(error.message) ? 409 : 400,
				});
			}
		}
		const artifactRoute =
			/^\/api\/packets\/([a-zA-Z0-9_-]+)\/artifacts\/(\d+)$/.exec(url.pathname);
		if (artifactRoute && request.method === "GET") {
			try {
				const id = Number(artifactRoute[2]);
				const content =
					Number.isSafeInteger(id) &&
					services.packetArtifact?.(artifactRoute[1], id);
				if (typeof content !== "string") throw new Error("Unknown artifact");
				return new Response(content, {
					headers: {
						"content-type": "text/plain; charset=utf-8",
						"x-content-type-options": "nosniff",
						"content-security-policy": "default-src 'none'; sandbox",
						"cache-control": "no-store",
					},
				});
			} catch {
				return new Response("Not found", { status: 404 });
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
		if (url.pathname === "/" && request.method === "GET") {
			const projectId = url.searchParams.get("project") ?? undefined;
			if (
				projectId !== undefined &&
				!snapshot.projects?.some((project) => project.id === projectId)
			)
				return new Response("Unknown project", { status: 404 });
			return portfolioPage(
				snapshot,
				Boolean(services.applyRelease),
				services.actorId,
				undefined,
				projectId,
			);
		}
		return new Response("Not found", { status: 404 });
	};
}
