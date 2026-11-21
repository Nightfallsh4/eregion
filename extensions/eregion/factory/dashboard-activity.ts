import type { AuthenticatedActor, DecisionScope } from "./contracts.js";
import { escapeHtml } from "./dashboard-layout.js";
import { describeStatus, displayRole } from "./dashboard-view-model.js";
import { displayText } from "./display-text.js";
import type { FactoryStore } from "./store.js";

export function readCursor(url: URL): number | undefined {
	const raw = url.searchParams.get("after");
	if (raw === null) return undefined;
	const cursor = Number(raw);
	if (
		!/^\d+$/.test(raw) ||
		!Number.isSafeInteger(cursor) ||
		url.searchParams.getAll("after").length !== 1
	)
		throw new Error("Invalid cursor");
	return cursor;
}

export function createDashboardActivity({
	store,
	actor,
	allowsScope,
	secrets,
}: {
	store: FactoryStore;
	actor: AuthenticatedActor;
	allowsScope: (scope: DecisionScope) => boolean;
	secrets: readonly string[];
}) {
	return (taskId: string, after?: number, repoId?: string) => {
		const task = store.getTask(taskId);
		const jobs = store.jobsForTask(taskId);
		const enrolled = task
			? []
			: store
					.jobs()
					.filter(({ key }) => key.taskId === taskId && allowsScope(key));
		const projectId = task?.projectId ?? enrolled[0]?.key.projectId;
		if (
			!projectId ||
			actor.role !== "operator" ||
			!allowsScope({ projectId, taskId })
		)
			throw new Error("Unknown task");
		const repos = [
			...new Set(
				[...jobs, ...enrolled]
					.filter(({ key }) => key.projectId === projectId && allowsScope(key))
					.map(({ key }) => key.repoId),
			),
		];
		if (
			repoId !== undefined &&
			(!repos.includes(repoId) || !allowsScope({ projectId, taskId, repoId }))
		)
			throw new Error("Unknown repository");
		const selected = repoId === undefined ? repos : [repoId];
		const anchor = after ? store.activityCursorScope(after) : undefined;
		const resetRequired = Boolean(
			after &&
				(!anchor ||
					anchor.projectId !== projectId ||
					anchor.taskId !== taskId ||
					(repoId !== undefined && repoId !== anchor.repoId) ||
					!allowsScope(anchor)),
		);
		const recent = after === undefined || resetRequired;
		const page = store.taskActivity(
			projectId,
			taskId,
			repoId,
			recent ? 0 : (after ?? 0),
			50,
			recent,
			selected,
		);
		if (recent) page.reverse();
		const items = page
			.filter((e) => allowsScope(e.scope))
			.map(({ cursor, timestamp, type, summary, scope, activity }) => ({
				cursor,
				timestamp,
				type,
				repoId: scope.repoId,
				role: activity?.role ?? "coordinator",
				stage: activity?.stage,
				attempt: activity?.attempt,
				expired: activity?.expired,
				text: displayText(
					activity?.text ??
						(activity?.expired
							? "Excerpt expired"
							: activity && activity.kind !== "truncated"
								? activity.kind
								: summary),
					secrets,
				).slice(0, 2048),
			}));
		return {
			items,
			nextCursor: page.at(-1)?.cursor ?? (recent ? 0 : (after ?? 0)),
			resetRequired,
			status: describeStatus(task?.state ?? enrolled.at(-1)?.state).label,
		};
	};
}
export type DashboardActivity = ReturnType<typeof createDashboardActivity>;

export function renderTaskActivity(
	frame: ReturnType<DashboardActivity> | undefined,
): string {
	if (!frame) return "";
	const utc = (at: number) => new Date(at).toISOString();
	const last = frame.items.at(-1);
	return `<section class="detail-section" aria-labelledby="workflow-activity"><h2 id="workflow-activity">Workflow activity</h2><p data-live-key="workflow-last-recorded">${last ? `Last recorded <time datetime="${utc(last.timestamp)}">${utc(last.timestamp)}</time>` : "No recorded activity"}</p><ol data-live-list="workflow-events">${frame.items.map((item) => `<li data-live-key="workflow-event-${item.cursor}"><p class="meta">${escapeHtml([item.repoId, displayRole(item.role), item.stage, item.attempt === undefined ? undefined : `attempt ${item.attempt}`].filter(Boolean).join(" · "))}</p><p class="activity-text">${escapeHtml(item.text)}</p></li>`).join("")}</ol></section>`;
}
