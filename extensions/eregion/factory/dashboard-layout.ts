import { describeStatus, type DashboardView } from "./dashboard-view-model.js";
import {
	recordedTime,
	renderProductionLine,
} from "./dashboard-production-line.js";

export interface DashboardPageOptions {
	status?: number;
	cursor?: number;
	now?: number;
	nextExpiry?: number;
	currentPath?:
		| "/"
		| "/decisions"
		| "/operations"
		| "/tasks/new"
		| "/chat"
		| "/settings"
		| "/schedules"
		| "/updates"
		| "/agents"
		| "detail";
	projectId?: string;
	globalNeedsYou?: number;
	signIn?: boolean;
}

export const escapeHtml = (value: unknown) =>
	String(value ?? "")
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");

export function taskPath(id: unknown): string {
	return `/tasks/${encodeURIComponent(String(id ?? ""))}`;
}

export function scopedPath(path: string, projectId?: string): string {
	return projectId === undefined
		? path
		: `${path}?project=${encodeURIComponent(projectId)}`;
}

export function requestAnchor(id: string): string {
	return `request-${id}`;
}

export function requestFragment(id: string): string {
	return `#${encodeURIComponent(requestAnchor(id))}`;
}

function navLink(
	path: DashboardPageOptions["currentPath"],
	label: string,
	current: DashboardPageOptions["currentPath"],
	projectId?: string,
): string {
	return `<a href="${scopedPath(path ?? "/", projectId)}"${path === current ? ' aria-current="page"' : ""}>${label}</a>`;
}

export function renderDashboardPage(
	markup: string,
	options: DashboardPageOptions = {},
): Response {
	const currentPath = options.currentPath ?? "/";
	const cursor = options.cursor;
	const recorded = new Date(options.now ?? Date.now()).toISOString();
	const freshness =
		!options.signIn && options.now !== undefined
			? `<p class="freshness"><strong id="factory-connection-label">Snapshot</strong> · Confirmed <time id="factory-confirmed" datetime="${recorded}">${recorded.slice(11, 19)} UTC</time> <a id="factory-sign-in-again" href="/" target="_blank" rel="noopener noreferrer" hidden>Sign in again (new tab)</a></p>`
			: "";
	return new Response(
		`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="dark"><title>Eregion Factory</title><link rel="stylesheet" href="/assets/dashboard.css">${cursor === undefined ? "" : '<script src="/assets/dashboard.js" defer></script>'}</head><body><a class="skip-link" href="#main-content">Skip to main content</a><header class="masthead"><div class="masthead__inner"><a class="brand" href="/">Eregion Factory</a>${options.signIn ? "" : `<nav class="primary-nav" aria-label="Primary navigation">${navLink("/", "Overview", currentPath, options.projectId)}${navLink("/decisions", options.globalNeedsYou === undefined ? "Decisions" : `Decisions <span class="nav-count" data-live-key="global-decision-count" title="Portfolio-wide decision count">(${options.globalNeedsYou})</span>`, currentPath, options.projectId)}${navLink("/operations", "Operations", currentPath, options.projectId)}${navLink("/chat", "First Mate chat", currentPath)}${navLink("/tasks/new", "New task", currentPath, options.projectId)}${navLink("/schedules", "Schedules", currentPath)}${navLink("/updates", "Updates", currentPath, options.projectId)}${navLink("/settings", "Settings", currentPath)}${navLink("/agents", "Agents", currentPath, options.projectId)}</nav>`}${freshness}</div></header>${cursor === undefined ? "" : '<p id="factory-update" role="status" class="sr-only"></p>'}<main id="main-content" tabindex="-1"${cursor === undefined ? "" : ` data-cursor="${cursor}" data-rendered-at="${options.now ?? Date.now()}"${options.nextExpiry === undefined ? "" : ` data-next-expiry="${options.nextExpiry}"`}`}>${markup}</main></body></html>`,
		{
			status: options.status ?? 200,
			headers: {
				"content-type": "text/html; charset=utf-8",
				"cache-control": "no-store",
				"content-security-policy":
					"default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
				"x-content-type-options": "nosniff",
			},
		},
	);
}

export function renderTaskRow(
	item: DashboardView["queue"][number],
	projectId?: string,
	placement = "running",
): string {
	const task = item.task;
	const identity = escapeHtml(JSON.stringify([task.projectId, task.id]));
	const taskLink = task.id
		? `<a href="${scopedPath(taskPath(task.id), projectId)}">${escapeHtml(task.title)}</a>`
		: escapeHtml(task.title);
	const jobs = item.progress.jobs
		.map((job) => {
			const status = describeStatus(job.state);
			const jobIdentity = escapeHtml(
				JSON.stringify([task.projectId, task.id, job.jobId]),
			);
			return `<li data-live-key="${placement}-job-${jobIdentity}" data-progress-job="${jobIdentity}" data-event-cursor="${item.progress.lastObserved?.cursor ?? ""}" data-job-state="${escapeHtml(job.state)}"><strong>${escapeHtml(job.repoId)}</strong> <span class="status status--${job.label === "Running" ? "live" : job.state === "running" ? "neutral" : status.tone}">${escapeHtml(job.label)}</span></li>`;
		})
		.join("");
	return `<article class="work-row" data-live-key="${placement}-task-${identity}"><div class="work-row__title"><strong data-live-key="${placement}-title-${identity}">${taskLink}</strong><span class="status status--${item.status.tone}" data-live-key="${placement}-status-${identity}">${item.status.label}</span></div>${placement === "running" ? `<ul class="job-rows" aria-label="Repository jobs" data-live-list="${placement}-jobs-${identity}">${jobs}</ul>${renderProductionLine(item.progress, placement)}` : `<p class="work-row__meta" data-live-key="${placement}-meta-${identity}">${escapeHtml(task.projectId)}${task.blocker ? ` · ${escapeHtml(task.blocker)}` : ""}</p>`}</article>`;
}

export function renderWorkboard(
	view: DashboardView,
	projectId?: string,
	activity = "",
): string {
	const inbox = scopedPath("/decisions", projectId);
	const top = view.actionableRequests[0];
	const firstQuestion =
		top?.request.kind === "clarification"
			? top.request.payload.questions[0]?.text
			: undefined;
	const short = (value: string) =>
		value.length > 160 ? `${value.slice(0, 157).trimEnd()}…` : value;
	const attention =
		top &&
		`<div class="attention-band" data-owed-id="${escapeHtml(top.request.requestId)}"><div><h2 id="attention-heading" class="instrument-label">Operator attention <span>${view.counts.needsYou} ${view.counts.needsYou === 1 ? "decision" : "decisions"} owed</span></h2><p class="attention-task">${escapeHtml(top.taskTitle ?? top.scope)}</p><p class="attention-reason">${escapeHtml(short(top.request.reason))}</p>${firstQuestion && firstQuestion !== top.request.reason ? `<p class="attention-question">${escapeHtml(short(firstQuestion))}</p>` : ""}<p class="meta">${escapeHtml(top.projectId)} · From <strong>${escapeHtml(top.request.requester.id)}</strong> (${escapeHtml(top.request.requester.role)})${top.request.thread ? `<br>Via ${escapeHtml(top.origin)} · Origin: ${escapeHtml(top.request.thread.origin.requester.id)}` : ""} <span class="attention-expiry">· Expires ${recordedTime(top.request.expiresAt)}</span></p></div><a class="button button--attention" href="${inbox}${requestFragment(top.request.requestId)}">Review decision</a></div>`;
	const latest = view.latestCompleted?.task;
	const running = view.runningProjects.length
		? view.runningProjects
				.map(
					(group) =>
						`<section class="project-group" data-live-key="project-${escapeHtml(group.projectId)}"><h3 class="instrument-label">Project <strong>${escapeHtml(group.projectId || "Not recorded")}</strong></h3><div data-live-list="running-${escapeHtml(group.projectId)}">${group.tasks.map((item) => renderTaskRow(item, projectId)).join("")}</div></section>`,
				)
				.join("")
		: `<div class="factory-idle" data-live-key="idle-summary"><h3>Factory idle</h3><p>${view.counts.queued} queued${view.counts.blocked ? ` · ${view.counts.blocked} blocked or failed` : ""}${view.counts.needsYou ? ` · ${view.counts.needsYou} awaiting your decision` : ""}</p>${latest ? `<p>Latest completed: <a href="${scopedPath(taskPath(latest.id), projectId)}">${escapeHtml(latest.title)}</a> · ${escapeHtml(latest.projectId)}</p>` : `<p>${view.anyRecorded ? "No completed work recorded." : "No work has been recorded."}</p>`}<a class="button" href="${scopedPath("/tasks/new", projectId)}">New task</a></div>`;
	const summary = view.counts.blocked
		? `<a class="blocker-link" href="#highlights">${view.counts.blocked} blocked or failed</a>`
		: "";
	const queueItems = (
		items: DashboardView["queue"],
		placement: string,
		empty: string,
	) =>
		items.map((item) => renderTaskRow(item, projectId, placement)).join("") ||
		`<p class="empty">${empty}</p>`;
	return `<section id="attention" data-live-key="operator-attention" data-owed-ids="${escapeHtml(JSON.stringify(view.actionableRequests.map(({ request }) => request.requestId)))}">${attention || '<p class="attention-quiet">No decisions owed.</p>'}${summary}</section><div class="workboard"><section class="workboard__work" id="running"><header class="production-heading"><p class="instrument-label">Workboard</p><h2>Production line</h2><p class="meta" data-live-key="production-summary">${view.counts.running ? `${view.counts.running} ${view.counts.running === 1 ? "task with an active worker" : "tasks with active workers"}` : "No confirmed worker activity"}</p></header><div data-live-list="running-projects">${running}</div><section class="queue-preview" id="queue"><h3>Queue</h3><div data-live-list="queued">${queueItems(view.queue.slice(0, 3), "queued", "No queued or triaging tasks.")}</div><details class="queue-more"><summary data-live-key="queue-count">${view.counts.queued > 3 ? `More queued tasks (${view.counts.queued - 3})` : ""}</summary><div data-live-list="queued-rest">${queueItems(view.queue.slice(3), "queued-rest", "No additional queued tasks.")}</div></details></section><section class="queue-preview" id="highlights"><details><summary data-live-key="blocker-count">Blocked and failed (${view.counts.blocked})</summary><div data-live-list="highlights">${queueItems(view.highlights, "highlights", "No blocked or failed tasks.")}</div></details><details><summary data-live-key="finished-count">Finished tasks (${view.finished.length})</summary><div data-live-list="finished">${queueItems(view.finished, "finished", "No finished tasks.")}</div></details><details class="queue-more"><summary data-live-key="other-count">${view.other.length ? `Other recorded tasks (${view.other.length})` : ""}</summary><div data-live-list="other-tasks">${queueItems(view.other, "other", "No other tasks.")}</div></details></section></section>${activity}</div>`;
}
