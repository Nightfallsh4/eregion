import { randomUUID } from "node:crypto";
import { renderDecisionInbox } from "./dashboard-decisions.js";
import {
	escapeHtml,
	renderDashboardPage,
	renderWorkboard,
	scopedPath,
	taskPath,
	type DashboardPageOptions,
} from "./dashboard-layout.js";
import {
	buildDashboardView,
	describeStatus,
	isOperatorDecision,
	projectDashboardTask,
} from "./dashboard-view-model.js";
import type { DashboardServices, DashboardSnapshot } from "./dashboard.js";
import { renderProductionLine } from "./dashboard-production-line.js";
import { decisionHoldsWork, describeRepoJob } from "./dashboard-progress.js";
import { isFactoryWorkflow } from "./workflow-policy.js";
import { renderTaskActivity } from "./dashboard-activity.js";
import { renderPacketPreview } from "./dashboard-previews.js";

type TaskSummary = DashboardSnapshot["tasks"][number];
type DashboardViewEvent = NonNullable<
	DashboardSnapshot["recentActivity"]
>[number];
interface Context {
	snapshot: DashboardSnapshot;
	services: DashboardServices;
	now: number;
	projectId?: string;
	activityRepo?: string;
	activityAfter?: number;
}

function projectFilter({ snapshot, projectId }: Context, path: string): string {
	if (!snapshot.projects?.length) return "";
	return `<form class="project-filter" method="get" action="${path}"><label>Project <select name="project"><option value="">All projects</option>${snapshot.projects.map(({ id }) => `<option${id === projectId ? " selected" : ""}>${escapeHtml(id)}</option>`).join("")}</select></label><button>Filter</button></form>`;
}

function page(
	markup: string,
	context: Context,
	currentPath: DashboardPageOptions["currentPath"],
	status = 200,
): Response {
	const { snapshot, services, now, projectId } = context;
	const eligible = (snapshot.requests ?? []).filter((request) =>
		isOperatorDecision(request, now, services.actorId),
	);
	const nextExpiry = eligible.reduce(
		(earliest, request) => Math.min(earliest, request.expiresAt),
		Infinity,
	);
	return renderDashboardPage(markup, {
		currentPath,
		status,
		projectId,
		now,
		cursor:
			status === 200 && services.eventsAfter ? snapshot.cursor : undefined,
		globalNeedsYou: eligible.length,
		nextExpiry: Number.isFinite(nextExpiry) ? nextExpiry : undefined,
	});
}

export function signInPage(invalid = false): Response {
	return renderDashboardPage(
		`<section class="sign-in"><p class="eyebrow">Local operations</p><h1>Sign in to Eregion Factory</h1><p>Use the operator secret configured for this factory.</p>${invalid ? '<p class="alert" role="alert">The operator secret was not accepted. Check it and try again.</p>' : ""}<form method="post" action="/session"><label>Operator secret <input type="password" name="secret" required></label><button>Sign in</button></form></section>`,
		{ status: 401, signIn: true },
	);
}

export function overviewPage(context: Context): Response {
	const { snapshot, projectId, now, services } = context;
	const view = buildDashboardView(snapshot, {
		projectId,
		now,
		actorId: services.actorId,
	});
	const activityTasks = new Map(
		snapshot.tasks.map((task) => [
			JSON.stringify([task.projectId, task.id]),
			task,
		]),
	);
	const eventRow = (event: DashboardViewEvent) => {
		const task = activityTasks.get(
			JSON.stringify([event.scope.projectId, event.scope.taskId]),
		);
		const completed =
			task && event.type === "job.completed" && event.scope.jobId;
		const completionMarker = completed
			? ` data-activity-completion data-progress-job="${escapeHtml(JSON.stringify([task.projectId, task.id, event.scope.jobId]))}" data-event-cursor="${event.cursor}" data-job-state="completed"`
			: "";
		return `<li data-live-key="activity-${event.cursor}"${completionMarker}><p class="meta">${timestamp(event.timestamp)} · ${escapeHtml(event.scope.projectId || "Factory")}</p>${task ? `<a href="${scopedPath(taskPath(task.id), projectId)}">${escapeHtml(task.title)}</a>` : ""}<p${completed ? ' class="status status--success"' : ""}>${escapeHtml(event.summary)}</p></li>`;
	};
	const activity = `<aside class="activity" aria-labelledby="activity-heading"><p class="instrument-label">Event log</p><h2 id="activity-heading">Activity</h2><ol data-live-list="activity-events">${view.recentActivity.slice(0, 8).map(eventRow).join("") || `<li class="empty">${view.recentActivityLabel}</li>`}</ol></aside>`;
	return page(
		`<div class="page-heading"><h1>Control room</h1>${projectFilter(context, "/")}</div>${renderWorkboard(view, projectId, activity)}`,
		context,
		"/",
	);
}

export function decisionsPage(context: Context): Response {
	const view = buildDashboardView(context.snapshot, {
		now: context.now,
		actorId: context.services.actorId,
		projectId: context.projectId,
	});
	return page(
		`<div class="page-heading"><div><p class="eyebrow">Operator inbox</p><h1>Decisions</h1></div>${projectFilter(context, "/decisions")}</div>${renderDecisionInbox(view, context.services, context.projectId)}`,
		context,
		"/decisions",
	);
}

export function newTaskPage(
	context: Context,
	draft?: Record<string, unknown>,
): Response {
	const { snapshot, projectId, services } = context;
	const selected = draft?.projectId ?? projectId;
	const projects = snapshot.projects ?? [];
	const selectedIsKnown = projects.some(({ id }) => id === selected);
	const projectOptions = `<option value=""${selectedIsKnown ? "" : " selected"}>Choose an enrolled project</option>${projects.map(({ id }) => `<option${id === selected ? " selected" : ""}>${escapeHtml(id)}</option>`).join("")}`;
	const workflows = [
		...new Set(
			projects.flatMap((project) =>
				project.workflows
					.map((w) => (w === "pbt" ? "pbt-interactive" : w))
					.filter(isFactoryWorkflow),
			),
		),
	];
	const workflowOptions = workflows
		.map(
			(w) =>
				`<option${w === draft?.workflow ? " selected" : ""}>${escapeHtml(w)}</option>`,
		)
		.join("");
	const invalidWorkflow =
		typeof draft?.workflow === "string" &&
		draft.workflow &&
		!workflows.some((w) => w === draft.workflow);
	const form =
		projects.length && services.submitTask
			? `<form method="post" action="/api/tasks"><input type="hidden" name="submissionId" value="${escapeHtml(draft?.submissionId ?? randomUUID())}">${projectId === undefined ? "" : `<input type="hidden" name="returnProject" value="${escapeHtml(projectId)}">`}<p><label>Project (required) <select name="projectId" required>${projectOptions}</select></label></p><p><label>Title (required) <input name="title" maxlength="256" required value="${escapeHtml(draft?.title)}"></label></p><p><label>Request (required) <textarea name="request" maxlength="24000" required>${escapeHtml(draft?.request)}</textarea></label></p><details${draft && (draft.repoIds || draft.workflow) ? " open" : ""}><summary>Advanced options</summary><p><label>Repository hints (optional, comma-separated) <input name="repoIds" value="${escapeHtml(draft?.repoIds)}"></label></p><p><label>Workflow hint (optional) <select name="workflow"><option value="">Manager selects</option>${invalidWorkflow ? `<option selected value="${escapeHtml(draft?.workflow)}">${escapeHtml(draft?.workflow)} (unavailable)</option>` : ""}${workflowOptions}</select></label></p></details><button>Create task</button></form>`
			: '<p class="empty">Browser task intake requires an enrolled project and enabled task intake.</p>';
	return page(
		`<section class="task-intake"><p class="eyebrow">Task intake</p><h1>New task</h1>${draft ? '<p class="alert" role="alert">Task could not be submitted. Check the required fields, project, repository hints and workflow.</p>' : ""}${draft?.projectId && !selectedIsKnown ? `<p>Project <code>${escapeHtml(draft.projectId)}</code> is unavailable. Choose an enrolled project.</p>` : ""}${form}</section>`,
		context,
		"/tasks/new",
		draft ? 400 : 200,
	);
}

function timestamp(value: number): string {
	const iso = new Date(value).toISOString();
	return `<time datetime="${iso}">${iso.replace("T", " ").slice(0, 16)} UTC</time>`;
}

function webLink(value: string): string {
	try {
		const url = new URL(value);
		if (url.protocol === "https:" || url.protocol === "http:")
			return `<a href="${escapeHtml(url.href)}" rel="noreferrer">${escapeHtml(value)}</a>`;
	} catch {
		/* Plain text for invalid links. */
	}
	return escapeHtml(value);
}

function evidence(task: TaskSummary): string {
	const criteria = task.acceptanceCriteria?.length
		? `<h3>Product acceptance criteria</h3><p>The pinned recipe below does not by itself prove these criteria. Review the candidate revisions and <a href="#workflow-activity">test and quality activity</a>.</p><ul>${task.acceptanceCriteria.map((criterion) => `<li>${escapeHtml(criterion)}</li>`).join("")}</ul>`
		: "";
	const packet = task.packet;
	const review = packet
		? `<p>Packet <code>${escapeHtml(packet.packetId)}</code> v${packet.version}${packet.stale ? " (stale)" : ""} · ${escapeHtml(packet.evidence.result)}</p><p>${escapeHtml(packet.acceptance.scenario)}</p>${packet.recipe ? `<p>Recipe ${escapeHtml(packet.recipe.id)} v${packet.recipe.version} · exit ${escapeHtml(packet.evidence.exitCode)} (local inspection only)</p><ul>${packet.evidence.artifactIds.map((id) => (packet.missingArtifactIds?.includes(id) ? `<li>Integration output ${id} is unavailable or expired.</li>` : `<li><a href="/api/packets/${encodeURIComponent(packet.packetId)}/artifacts/${id}">Integration output ${id}</a></li>`)).join("")}</ul>` : ""}${packet.linkedPrs.length ? `<ul>${packet.linkedPrs.map((pr) => `<li>${escapeHtml(pr.repoId)}: ${webLink(pr.url)}</li>`).join("")}</ul>` : ""}<details><summary>Candidate refs and evidence details</summary><ul>${packet.candidateSet.map(({ repoId, headSha, baseSha }) => `<li>${escapeHtml(repoId)}: head <code>${escapeHtml(headSha)}</code> · base <code>${escapeHtml(baseSha)}</code></li>`).join("")}</ul><pre>${escapeHtml(JSON.stringify({ evidence: packet.evidence, rollout: packet.rolloutNotes, recovery: packet.recoveryNotes }, null, 2))}</pre></details>`
		: '<p class="empty">No integration packet recorded.</p>';
	return `${criteria}${review}${packet?.previewEnabled ? renderPacketPreview(packet.packetId, packet.version, packet.preview, packet.stale) : ""}${task.releases?.map((release) => `<details><summary>${escapeHtml(release.status)}${release.uncertainOrder ? ` · uncertain action ${release.uncertainOrder}` : ""}</summary><p>${escapeHtml(release.reason)}</p><pre>${escapeHtml(JSON.stringify(release.applied, null, 2))}</pre></details>`).join("") ?? ""}`;
}

export function taskDetail(
	context: Context,
	task: TaskSummary,
	draft?: Record<string, unknown>,
): Response {
	const { snapshot, services, projectId, now } = context;
	const scoped = {
		...snapshot,
		tasks: [task],
		requests: snapshot.requests?.filter(
			(request) =>
				request.kind !== "improvement" &&
				request.scope.taskId === task.id &&
				request.scope.projectId === task.projectId,
		),
		recentActivity: snapshot.recentActivity?.filter(
			({ scope }) =>
				scope.projectId === task.projectId && scope.taskId === task.id,
		),
	};
	const view = buildDashboardView(scoped, { now, actorId: services.actorId });
	const event = view.recentActivity[0];
	let activity:
		| ReturnType<NonNullable<DashboardServices["activity"]>>
		| undefined;
	try {
		if (typeof task.id === "string")
			activity = services.activity?.(
				task.id,
				context.activityAfter,
				context.activityRepo,
			);
	} catch {
		return page(
			'<h1>Unknown activity scope</h1><p><a href="/">Return to Overview</a></p>',
			context,
			"detail",
			404,
		);
	}
	const activityPath = (after?: number) => {
		const search = new URLSearchParams();
		if (projectId !== undefined) search.set("project", projectId);
		if (context.activityRepo !== undefined)
			search.set("repo", context.activityRepo);
		if (after !== undefined) search.set("after", String(after));
		return `${taskPath(task.id)}${search.size ? `?${escapeHtml(search.toString())}` : ""}#workflow-activity`;
	};
	const activityHistory = activity
		? context.activityAfter === undefined || activity.resetRequired
			? activity.items.length === 50
				? `<a href="${activityPath(0)}">Read activity from the beginning</a>`
				: ""
			: `<a href="${activityPath()}">Latest activity</a>${activity.items.length === 50 ? ` · <a href="${activityPath(activity.nextCursor)}">Next activity page</a>` : ""}`
		: "";
	const repos = [...new Set(task.jobs?.map(({ repoId }) => repoId))];
	const activityFilter =
		activity && repos.length
			? `<nav aria-label="Filter workflow activity"><a href="${scopedPath(taskPath(task.id), projectId)}#workflow-activity">All repositories</a>${repos.map((repo) => ` · <a href="${scopedPath(taskPath(task.id), projectId)}${projectId === undefined ? "?" : "&amp;"}repo=${encodeURIComponent(repo)}#workflow-activity"${repo === context.activityRepo ? ' aria-current="page"' : ""}>${escapeHtml(repo)}</a>`).join("")}</nav>`
			: "";
	const { status, progress } = projectDashboardTask(
		task,
		event,
		scoped.requests?.some((request) => decisionHoldsWork(request, now)),
	);
	const ask = services.requestQuestion
		? `<form method="post" action="/api/requests"><input type="hidden" name="taskId" value="${escapeHtml(task.id)}"><input type="hidden" name="submissionId" value="${escapeHtml(draft?.submissionId ?? randomUUID())}">${projectId === undefined ? "" : `<input type="hidden" name="returnProject" value="${escapeHtml(projectId)}">`}<label>Question <textarea name="question" required maxlength="4096">${escapeHtml(draft?.question)}</textarea></label><p><button class="button--secondary" name="target" value="first-mate">Ask First Mate</button> <button class="button--secondary" name="target" value="project-manager">Ask Project Manager</button></p></form>`
		: '<p class="empty">Manager questions require model-backed management.</p>';
	return page(
		`<header class="task-heading"><nav class="breadcrumb" aria-label="Breadcrumb"><a href="${scopedPath("/", projectId)}">Overview</a>${task.projectId ? ` / <a href="${scopedPath("/", task.projectId)}">${escapeHtml(task.projectId)}</a>` : ""}</nav><h1>${escapeHtml(task.title)}</h1>${draft ? '<p class="alert" role="alert">Question could not be submitted. Check the question and enrollment.</p>' : ""}<div data-live-key="task-headline"><p class="status status--${status.tone}">${status.label}</p>${progress.holdReason && progress.holdReason !== status.label ? `<p>${escapeHtml(progress.holdReason)}</p>` : ""}</div></header>${renderDecisionInbox(view, services, projectId, true, "current")}<section class="task-line" aria-labelledby="task-line-heading"><h2 id="task-line-heading">Production line</h2>${renderProductionLine(progress, "detail")}</section><section class="detail-section"><h2>Repository jobs</h2><div data-live-list="detail-jobs">${
			task.jobs
				?.map((job) => {
					const label = describeRepoJob(job);
					const tone =
						job.state === "running" && label !== "Running"
							? "neutral"
							: describeStatus(job.state).tone;
					const identity = escapeHtml(
						JSON.stringify([task.projectId, task.id, job.jobId]),
					);
					return `<article class="work-row" data-live-key="detail-job-${identity}" data-progress-job="${identity}" data-job-state="${escapeHtml(job.state)}" data-event-cursor="${progress.lastObserved?.cursor ?? ""}"><div class="work-row__title"><strong>${escapeHtml(job.repoId)}</strong><span class="status status--${tone}">${label}</span></div><span class="meta">Workflow ${escapeHtml(job.workflow || "not recorded")}</span><details><summary>Repository refs</summary><p>Run <code>${escapeHtml(job.runId)}</code>${job.branch ? ` · branch <code>${escapeHtml(job.branch)}</code>` : ""}${job.baseSha ? ` · base <code>${escapeHtml(job.baseSha)}</code>` : ""}${job.reviewCommitSha ? ` · candidate <code>${escapeHtml(job.reviewCommitSha)}</code>` : ""}</p></details></article>`;
				})
				.join("") || '<p class="empty">No jobs started.</p>'
		}</div></section>${task.chatBrief ? `<p><a href="/chat?thread=${encodeURIComponent(task.chatBrief.threadId)}">Open conversation brief v${task.chatBrief.version}</a></p>` : ""}${activityFilter}${renderTaskActivity(activity)}<p data-live-key="workflow-history-navigation">${activityHistory}</p><section class="detail-section" id="integration-evidence"><h2>Integration evidence</h2><div data-live-key="task-evidence">${evidence(task)}</div></section><section class="detail-section"><h2>Decision and activity history</h2><div data-live-key="task-activity">${event ? `<p>${timestamp(event.timestamp)} · ${escapeHtml(event.summary)}</p><details><summary>Recent event history (newest first)</summary><ol>${view.recentActivity.map((item) => `<li>${timestamp(item.timestamp)} · ${escapeHtml(item.summary)}</li>`).join("")}</ol></details>` : '<p class="empty">No recent recorded activity</p>'}</div>${renderDecisionInbox(view, services, projectId, true, "history")}</section><details><summary>Task request${task.sourceContext ? " and source context" : ""}</summary><p class="meta">Task <code>${escapeHtml(task.id)}</code> · source ${escapeHtml(task.source || "not recorded")}${task.workflow ? ` · workflow ${escapeHtml(task.workflow)}` : ""}</p><pre>${escapeHtml(task.request)}</pre>${task.sourceContext ? `<p>Untrusted source context:</p><pre>${escapeHtml(task.sourceContext.text)}</pre><p>${escapeHtml(task.sourceContext.url)}</p>` : ""}</details><section class="detail-section"><h2>Ask a manager</h2>${ask}</section>`,
		context,
		"detail",
		draft ? 400 : 200,
	);
}

export function operationsPage(context: Context): Response {
	const { snapshot, projectId, services } = context;
	const scoped = (id: string) => projectId === undefined || id === projectId;
	const section = (id: string, title: string, body: string) =>
		`<section class="operations-section" id="${id}"><h2>${title}</h2><div data-live-key="operations-${id}">${body || '<p class="empty">Nothing recorded.</p>'}</div></section>`;
	const list = (items?: string[]) =>
		items?.length
			? `<ul>${items.map((item) => `<li>${item}</li>`).join("")}</ul>`
			: "";
	const capabilities = list(
		Object.entries(snapshot.capabilities ?? {}).map(
			([key, value]) => `${escapeHtml(key)}: ${escapeHtml(value)}`,
		),
	);
	const projects = list(
		snapshot.projects
			?.filter(({ id }) => scoped(id))
			.map(
				({ id, waiting, repoIds }) =>
					`${escapeHtml(id)} · ${waiting} waiting · repos ${repoIds.map(escapeHtml).join(", ")}`,
			),
	);
	const sources = list(
		snapshot.sources
			?.filter((source) => scoped(source.projectId))
			.map(
				(source) =>
					`${escapeHtml(source.projectId)} / ${escapeHtml(source.sourceId)} (${escapeHtml(source.kind)}) — ${source.paused ? "paused" : "active"}; ignored ${source.ignored}, paused drops ${source.discardedPaused}, rate-limited ${source.rateLimited}, backlog-full ${source.backlogFull}, archived receipts ${source.archivedReceipts}. ${escapeHtml(source.lastReason)}${services.setSourcePaused ? ` <form method="post" action="/api/sources/${encodeURIComponent(source.sourceId)}/pause">${projectId === undefined ? "" : `<input type="hidden" name="returnProject" value="${escapeHtml(projectId)}">`}<button class="button--secondary" name="paused" value="${!source.paused}">${source.paused ? "Resume source" : "Pause source"}</button></form>` : ""}`,
			),
	);
	const cadence = snapshot.improvementReview;
	const improvement =
		(cadence
			? `<p>${escapeHtml(cadence.status)} · last ${cadence.last ? timestamp(cadence.last) : "not yet"} · next ${timestamp(cadence.next)}</p>`
			: "") +
		list(
			snapshot.proposals
				?.filter((proposal) => scoped(proposal.projectId))
				.map(
					({ projectId, targetResource, observedPattern, canaryTargets }) =>
						`${escapeHtml(projectId)} / ${escapeHtml(targetResource)} · ${canaryTargets.length ? `Local canary enrollment: ${canaryTargets.map(escapeHtml).join(", ")}` : "Manual-only (not locally activatable)"} · ${escapeHtml(observedPattern)}`,
				),
		);
	const resources = list(
		snapshot.resources
			?.filter(({ active }) => scoped(active.targetProjectId))
			.map(
				({ active, knownGood, canaryId }) =>
					`${escapeHtml(active.targetProjectId)} / ${escapeHtml(active.resourceId)} · ${canaryId ? "Canary" : "Known-good"} ${escapeHtml(active.revision)} · restore ${escapeHtml(knownGood.revision)}`,
			),
	);
	const canaries = list(
		snapshot.canaries
			?.filter((canary) => scoped(canary.projectId))
			.map(
				(canary) =>
					`${escapeHtml(canary.projectId)} / ${escapeHtml(canary.resourceId)} @ ${escapeHtml(canary.revision)} — ${escapeHtml(canary.state)}; ${canary.samples.passed + canary.samples.failed}/${canary.minimumSample} samples · required gates ${canary.samples.passed} passed, ${canary.samples.failed} failed (baseline ${canary.baseline.passed} passed, ${canary.baseline.failed} failed) · known-good ${escapeHtml(canary.knownGoodRevision)}${canary.medianDurationMs !== undefined ? ` · median ${canary.medianDurationMs} ms (baseline ${canary.baselineMedianDurationMs ?? "unknown"} ms) · escalations ${canary.escalations ?? 0} (baseline ${canary.baselineEscalations ?? "unknown"})` : ""}`,
			),
	);
	return page(
		`<div class="page-heading"><h1>Operations</h1>${projectFilter(context, "/operations")}</div><p class="page-lead">Manage enrolled sources and inspect supervised improvements and coordinator diagnostics.</p><div class="operations-layout"><div>${section("sources", "External sources", sources)}${section("improvement-review", "Improvement review", improvement)}${section("canaries", "Canaries", canaries)}${section("resources", "Planner resources", resources)}</div><aside aria-label="Read-only diagnostics">${section("projects", "Enrolled projects", projects)}${section("capabilities", "Capabilities", capabilities)}</aside></div>`,
		context,
		"/operations",
	);
}
