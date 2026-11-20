import { describeStatus, type DashboardView } from "./dashboard-view-model.js";

export interface DashboardPageOptions {
	status?: number;
	cursor?: number;
	now?: number;
	nextExpiry?: number;
	currentPath?: "/" | "/decisions" | "/operations" | "/tasks/new" | "detail";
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
		`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Eregion Factory</title><link rel="stylesheet" href="/assets/dashboard.css">${cursor === undefined ? "" : '<script src="/assets/dashboard.js" defer></script>'}</head><body><a class="skip-link" href="#main-content">Skip to main content</a><header class="masthead"><div class="masthead__inner"><a class="brand" href="/">Eregion Factory</a>${options.signIn ? "" : `<nav class="primary-nav" aria-label="Primary navigation">${navLink("/", "Overview", currentPath, options.projectId)}${navLink("/decisions", options.globalNeedsYou === undefined ? "Decisions" : `Decisions <span class="nav-count" data-live-key="global-decision-count" title="Portfolio-wide decision count">(${options.globalNeedsYou})</span>`, currentPath, options.projectId)}${navLink("/operations", "Operations", currentPath, options.projectId)}${navLink("/tasks/new", "New task", currentPath, options.projectId)}</nav>`}${freshness}</div></header>${cursor === undefined ? "" : '<p id="factory-update" role="status" class="sr-only"></p>'}<main id="main-content" tabindex="-1"${cursor === undefined ? "" : ` data-cursor="${cursor}" data-rendered-at="${options.now ?? Date.now()}"${options.nextExpiry === undefined ? "" : ` data-next-expiry="${options.nextExpiry}"`}`}>${markup}</main></body></html>`,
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
	const jobs = task.jobs
		?.map((job) => {
			const status = describeStatus(job.state);
			const jobIdentity = escapeHtml(
				JSON.stringify([task.projectId, task.id, job.jobId]),
			);
			return `<li data-live-key="${placement}-job-${jobIdentity}" data-identity="job-${jobIdentity}" data-state="${escapeHtml(job.state)}"><strong>${escapeHtml(job.repoId)}</strong> <span class="status status--${status.tone}">${status.label}</span>${job.workflow ? ` <span class="meta">${escapeHtml(job.workflow)}</span>` : ""}</li>`;
		})
		.join("");
	return `<article class="work-row"${task.id ? ` data-live-key="${placement}-task-${identity}" data-identity="task-${identity}" data-state="${item.status.label === "Unknown status" ? "unknown" : escapeHtml(task.state)}"` : ""}><div data-live-part><div class="work-row__title"><strong>${task.id ? `<a href="${scopedPath(taskPath(task.id), projectId)}">${escapeHtml(task.title)}</a>` : escapeHtml(task.title)}</strong><span class="status status--${item.status.tone}">${item.status.label}</span></div><p class="work-row__meta">${escapeHtml(task.projectId)} · source ${escapeHtml(task.source || "not recorded")}${task.workflow ? ` · workflow ${escapeHtml(task.workflow)}` : ""}</p>${task.waitingReason || task.blocker ? `<p class="meta">${escapeHtml(task.blocker ?? task.waitingReason)}</p>` : ""}</div><ul class="job-rows" aria-label="Repository jobs" data-live-list="${placement}-jobs-${identity}">${jobs ?? ""}</ul></article>`;
}

export function renderWorkboard(
	view: DashboardView,
	projectId?: string,
): string {
	const inbox = scopedPath("/decisions", projectId);
	const decisionLink = (id: string) => `${inbox}${requestFragment(id)}`;
	const top = view.actionableRequests[0];
	const running = view.runningProjects.length
		? view.runningProjects
				.map(
					(group) =>
						`<section class="project-group" data-live-key="project-${escapeHtml(group.projectId)}"><h3>${escapeHtml(group.projectId || "Project not recorded")}</h3><div data-live-list="running-${escapeHtml(group.projectId)}">${group.tasks.map((item) => renderTaskRow(item, projectId)).join("")}</div></section>`,
				)
				.join("")
		: `<p class="empty">No tasks are running. Review the <a href="#queue">Queue</a> or <a href="${scopedPath("/tasks/new", projectId)}">create a new task</a>.</p>`;
	const attention =
		view.actionableRequests
			.map(
				({ request, origin, scope, taskTitle }) =>
					`<article class="work-row" data-live-key="${escapeHtml(requestAnchor(request.requestId))}" data-state="actionable"><strong><a href="${decisionLink(request.requestId)}">${escapeHtml(request.reason)}</a></strong>${request.kind === "clarification" && request.payload.questions[0]?.text !== request.reason ? `<p>${escapeHtml(request.payload.questions[0]?.text)}</p>` : ""}<p class="work-row__meta">${escapeHtml(request.scope.projectId)}${taskTitle ? ` · ${escapeHtml(taskTitle)}` : ""} · ${escapeHtml(scope)}</p><p class="work-row__meta">From ${escapeHtml(request.requester.id)}${request.thread ? ` · Via ${escapeHtml(origin)}` : ""}</p></article>`,
			)
			.join("") || '<p class="empty">You’re caught up.</p>';
	return `<ul class="counts" aria-label="${projectId === undefined ? "Portfolio" : "Selected project"} counts"><li><a href="#running"><span data-live-key="running-count">${view.counts.running}</span> running</a></li><li><a href="#queue"><span data-live-key="queued-count">${view.counts.queued}</span> queued</a></li><li><a href="#highlights" title="Blocked or failed tasks"><span data-live-key="blocked-count">${view.counts.blocked}</span> blocked / failed</a></li><li><a href="${inbox}"><span data-live-key="inbox-count">${view.counts.needsYou}</span> needs you</a></li></ul><div class="narrow-summary" data-live-key="top-decision">${top ? `<p><span class="status status--warning">Next decision</span> <a href="${decisionLink(top.request.requestId)}">${escapeHtml(top.request.reason)}</a> · From ${escapeHtml(top.request.requester.id)}</p>` : ""}</div><div class="workboard"><section class="workboard__work" id="running"><h2>Running now</h2><div data-live-list="running-projects">${running}</div></section><aside class="attention-panel" id="attention" aria-labelledby="attention-heading"><h2 id="attention-heading">Needs your decision</h2><div data-live-list="overview-decisions">${attention}</div></aside></div>`;
}
