import type { DashboardView } from "./dashboard-view-model.js";

export interface DashboardPageOptions {
	status?: number;
	cursor?: number;
	currentPath?: "/" | "/decisions" | "/operations" | "/tasks/new";
	projectId?: string;
}

const escapeHtml = (value: unknown) =>
	String(value ?? "")
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");

function navLink(
	path: DashboardPageOptions["currentPath"],
	label: string,
	current: DashboardPageOptions["currentPath"],
	projectId?: string,
): string {
	const query =
		projectId && path !== "/tasks/new"
			? `?project=${encodeURIComponent(projectId)}`
			: "";
	return `<a href="${path}${query}"${path === current ? ' aria-current="page"' : ""}>${label}</a>`;
}

export function renderDashboardPage(
	markup: string,
	options: DashboardPageOptions = {},
): Response {
	const currentPath = options.currentPath ?? "/";
	const cursor = options.cursor;
	return new Response(
		`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Eregion Factory</title><link rel="stylesheet" href="/assets/dashboard.css">${cursor === undefined ? "" : '<script src="/assets/dashboard.js" defer></script>'}</head><body><a class="skip-link" href="#main-content">Skip to main content</a><header class="masthead"><div class="masthead__inner"><a class="brand" href="/">Eregion Factory</a><nav class="primary-nav" aria-label="Primary navigation">${navLink("/", "Overview", currentPath, options.projectId)}${navLink("/decisions", "Decisions", currentPath, options.projectId)}${navLink("/operations", "Operations", currentPath, options.projectId)}${navLink("/tasks/new", "New task", currentPath)}</nav></div></header><main id="main-content"${cursor === undefined ? "" : ` data-cursor="${cursor}"`}>${markup}</main></body></html>`,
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

function taskRow(item: DashboardView["queue"][number]): string {
	const task = item.task;
	const jobs = task.jobs
		?.map((job) => `${escapeHtml(job.repoId)}: ${escapeHtml(job.state)}`)
		.join(" · ");
	return `<article class="work-row"><span class="status status--${item.status.tone}">${item.status.label}</span><strong>${task.id ? `<a href="/tasks/${encodeURIComponent(String(task.id))}">${escapeHtml(task.title)}</a>` : escapeHtml(task.title)}</strong><span class="work-row__meta">${escapeHtml(task.projectId)} · source ${escapeHtml(task.source)}${task.workflow ? ` · ${escapeHtml(task.workflow)}` : ""}${jobs ? ` · ${jobs}` : ""}</span></article>`;
}

export function renderWorkboard(view: DashboardView): string {
	const running = view.runningProjects.length
		? view.runningProjects
				.map(
					(group) =>
						`<section class="project-group"><h3>${escapeHtml(group.projectId)}</h3>${group.tasks.map(taskRow).join("")}</section>`,
				)
				.join("")
		: '<p class="empty">No tasks are running. Review the <a href="#queue">Queue</a> or <a href="/tasks/new">create a new task</a>.</p>';
	const attention = view.actionableRequests.length
		? view.actionableRequests
				.map(
					({ request, origin, scope, taskId }) =>
						`<article class="work-row" id="request-${escapeHtml(request.requestId)}"><span class="status status--warning">Needs your decision</span><strong>${escapeHtml(request.reason)}</strong><span class="work-row__meta">From ${escapeHtml(request.requester.id)} · Via ${escapeHtml(origin)} · ${escapeHtml(request.projectId)} · ${escapeHtml(scope)}</span>${taskId ? `<a href="/tasks/${encodeURIComponent(taskId)}#request-${encodeURIComponent(request.requestId)}">Review decision</a>` : '<a href="/decisions">Review decision</a>'}</article>`,
				)
				.join("")
		: '<p class="empty">You’re caught up.</p>';
	return `<ul class="counts" aria-label="Portfolio counts"><li><a href="#running">${view.counts.running} running</a></li><li><a href="#queue">${view.counts.queued} queued</a></li><li><a href="#highlights">${view.counts.blocked} blocked</a></li><li><a href="#attention">${view.counts.needsYou} needs you</a></li></ul><div class="workboard"><section class="workboard__work" id="running"><h2>Running now</h2>${running}</section><aside class="attention-panel" id="attention"><h2>Needs your decision</h2>${attention}</aside></div>`;
}
