import { randomUUID } from "node:crypto";
import { parseScheduleCommand, type CommandDispatcher } from "./commands.js";
import type { AuthenticatedActor } from "./contracts.js";
import { parseCron } from "./cron.js";
import { escapeHtml as h, renderDashboardPage } from "./dashboard-layout.js";
import { hidden } from "./dashboard-settings.js";
import type { DashboardFeature } from "./dashboard.js";
import type { ScheduleView } from "./schedules.js";
import type { ServiceStatus } from "./service-control.js";

function taskLink(id?: string) {
	return id
		? ` <a href="/tasks/${encodeURIComponent(id)}">Task timeline</a>`
		: "";
}
function formFields(row?: ScheduleView, draft?: FormData) {
	const template = row?.taskTemplate;
	const value = (key: string, fallback?: string) =>
		h(draft?.get(key) ?? fallback ?? "");
	return `${row ? hidden("scheduleId", row.scheduleId) + hidden("expectedVersion", draft?.get("expectedVersion") ?? row.version) : ""}${hidden("submissionId", draft?.get("submissionId") ?? randomUUID())}
	<label>Project ID <input required name="projectId" value="${value("projectId", template?.projectId)}" maxlength="100" ${row ? "readonly" : ""}></label>
	<label>Repository ID <input name="repoId" value="${value("repoId", template?.repoIds?.[0])}" maxlength="100" placeholder="Required for a project with multiple repos"></label>
	<label>UTC cron <input required name="cron" value="${value("cron", row?.cron)}" maxlength="128" placeholder="0 9 * * 1-5"></label>
	<label>Title <input required name="title" value="${value("title", template?.title)}" maxlength="256"></label>
	<label>Task brief <textarea required name="request" maxlength="24000">${value("request", template?.request)}</textarea></label>
	<label>Enrolled workflow (optional) <input name="workflow" value="${value("workflow", template?.workflow)}" maxlength="64"></label>
	<button name="action" value="schedule.save">${row ? "Save changes" : "Create schedule"}</button> <button formnovalidate name="action" value="preview">Preview UTC times</button>`;
}
function renderStatus(status?: ServiceStatus, canApply = false) {
	if (!status) return "";
	const active = status.activeRevision ?? "Not imported",
		staged = status.stagedRevision;
	return `<section data-live-key="factory-service"><h2>Coordinator service</h2><p>Coordinator: <strong>${h(status.health)}</strong> · ${status.ownership.supervised ? "Supervised" : "Foreground or stopped"}. This is separate from the browser connection indicator.</p><p>Last start: ${status.lastRestartAt === undefined ? "Unknown" : h(new Date(status.lastRestartAt).toISOString())}. Maintenance: <strong>${h(status.maintenance.mode)}</strong>${status.maintenance.blockers.length ? ` · Waiting for ${h(status.maintenance.blockers.join(", "))}` : ""}.</p><p>Active settings: ${h(active)}.${staged === undefined ? "" : ` Staged revision ${h(staged)} requires supervised restart. Review the change in <a href="/settings">Settings</a> first.`}</p>${canApply && status.ownership.supervised && staged && status.maintenance.mode === "normal" ? `<form method="post" action="/api/service/changes">${hidden("revision", active)}${hidden("staged", staged)}<button>Drain and apply staged revision ${h(staged)}</button></form>` : ""}${status.maintenance.mode === "normal" ? "" : "<p>Mutations are withheld. Retry after the owning maintenance operation resumes.</p>"}</section>`;
}
export function createDashboardSchedules(options: {
	actor: AuthenticatedActor;
	dispatcher?: CommandDispatcher;
	status?: () => ServiceStatus;
	apply?: (revision: number, staged: number) => unknown;
	cursor: () => number;
}): DashboardFeature {
	const { actor, dispatcher, status, apply } = options;
	const list = () => dispatcher?.scheduleViews(actor);
	function page(message?: string, draft?: FormData, responseStatus = 200) {
		const rows = list();
		const edit = draft?.get("scheduleId");
		return renderDashboardPage(
			`<h1>Schedules</h1>${renderStatus(status?.(), Boolean(apply))}<p>Five numeric cron fields in UTC. Missed intervals are skipped. A schedule with a nonterminal task (including a decision or review wait) cannot start another. Scheduling never approves or releases work.</p>${message ? `<p role="status" class="alert">${h(message)}</p>` : ""}${
				rows
					? `<details ${draft && !edit ? "open" : ""}><summary>Create schedule</summary><form method="post" action="/api/schedules/changes">${formFields(undefined, edit ? undefined : draft)}</form></details><div data-live-list="schedules">${
							rows
								.map((row) => {
									const current = row.archived
										? "Archived"
										: row.paused
											? "Paused"
											: row.blocked
												? "Blocked: authority or enrollment changed"
												: "Enabled";
									return `<article class="decision-card" data-live-key="schedule-${h(row.scheduleId)}" data-config-version="${row.version}"><h2>${h(row.taskTemplate.title)}</h2><p>${h(row.taskTemplate.projectId)} · <code>${h(row.cron)}</code> UTC · ${current} · v${row.version}</p><p>Next UTC run: ${h(row.nextUtc ?? "None")}.</p><p>Last start: ${h(row.lastRun?.scheduledAtUtc ?? "None")}.${taskLink(row.lastRun?.taskId)}</p>${row.lastSkip ? `<p>Last skip: ${h(row.lastSkip.reason)} at ${h(row.lastSkip.scheduledAtUtc)}.${taskLink(row.lastSkip.taskId)}</p>` : ""}${row.archived ? "" : `<details ${edit === row.scheduleId ? "open" : ""}><summary>Edit schedule</summary><form method="post" action="/api/schedules/changes">${formFields(row, edit === row.scheduleId ? draft : undefined)}</form></details><form method="post" action="/api/schedules/changes">${hidden("scheduleId", row.scheduleId)}${hidden("expectedVersion", row.version)}${hidden("paused", !row.paused)}<button name="action" value="schedule.pause">${row.paused ? "Resume" : "Pause"}</button> <button name="action" value="schedule.archive">Archive</button></form>`}</article>`;
								})
								.join("") || "<p>No schedules yet.</p>"
						}</div>`
					: "<p>Scheduling requires a chartered portfolio.</p>"
			}`,
			{
				currentPath: "/schedules",
				cursor: options.cursor(),
				nextExpiry: Date.now() + 5000,
				status: responseStatus,
			},
		);
	}
	return async (request, url, { form, json, redirect }) => {
		if (request.method === "GET") {
			if (url.pathname === "/schedules") return page();
			if (url.pathname === "/api/service/status" && status)
				return json(status());
			if (url.pathname === "/api/schedules") {
				const rows = list();
				return json({ schedules: rows ?? [], available: Boolean(rows) });
			}
			return;
		}
		if (request.method !== "POST") return;
		if (url.pathname === "/api/service/changes" && apply) {
			try {
				const fields = form
					? Object.fromEntries(await request.formData())
					: await request.json();
				if (
					!fields ||
					Object.keys(fields).some((k) => k !== "revision" && k !== "staged")
				)
					throw new Error("Invalid service change request");
				const result = apply(Number(fields.revision), Number(fields.staged));
				return form ? redirect("/schedules") : json(result, 202);
			} catch (error) {
				const message =
					error instanceof Error
						? error.message
						: "Service change could not be requested";
				return form
					? page(message, undefined, 409)
					: json({ error: message }, 409);
			}
		}
		if (url.pathname !== "/api/schedules/changes" || !dispatcher) return;
		let draft: FormData | undefined;
		try {
			let input: unknown;
			if (form) {
				const fields = await request.formData(),
					action = fields.get("action"),
					scheduleId = fields.get("scheduleId"),
					version = scheduleId
						? {
								scheduleId,
								expectedVersion: Number(fields.get("expectedVersion")),
							}
						: {};
				if (action === "preview") {
					draft = fields;
					const cron = parseCron(String(fields.get("cron") ?? "")),
						times: string[] = [];
					let at = Date.now();
					for (let i = 0; i < 3; i++) {
						const next = cron.next(at);
						if (next === undefined) break;
						at = next;
						times.push(new Date(at).toISOString());
					}
					return page(
						times.length
							? `Next UTC times: ${times.join(", ")}`
							: "No upcoming occurrence",
						draft,
					);
				}
				if (action === "schedule.save") {
					draft = fields;
					input = {
						action,
						...version,
						submissionId: fields.get("submissionId"),
						cron: fields.get("cron"),
						taskTemplate: {
							projectId: fields.get("projectId"),
							title: fields.get("title"),
							request: fields.get("request"),
							...(fields.get("repoId")
								? { repoIds: [fields.get("repoId")] }
								: {}),
							...(fields.get("workflow")
								? { workflow: fields.get("workflow") }
								: {}),
						},
					};
				} else
					input = {
						action,
						...version,
						...(action === "schedule.pause"
							? { paused: fields.get("paused") === "true" }
							: {}),
					};
			} else input = await request.json();
			const result = await dispatcher.dispatchCommand(
				actor,
				parseScheduleCommand(input),
			);
			if (result.status !== "applied" || !result.schedule)
				throw new Error(
					result.status === "blocked"
						? result.reason
						: "Schedule change was not applied",
				);
			return form ? redirect("/schedules") : json(result);
		} catch (error) {
			const message =
				error instanceof Error ? error.message : "Invalid schedule change";
			return form ? page(message, draft, 409) : json({ error: message }, 409);
		}
	};
}
