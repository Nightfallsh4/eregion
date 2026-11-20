import { escapeHtml } from "./dashboard-layout.js";
import type { TaskProgress } from "./dashboard-progress.js";

const stepState = {
	completed: "Complete",
	active: "In progress",
	paused: "On hold",
	pending: "Not started",
};
const stepMark = { completed: "✓", active: "●", paused: "Ⅱ", pending: "○" };

export function recordedTime(value: number, short = false): string {
	const iso = new Date(value).toISOString();
	return `<time datetime="${iso}" title="${iso}">${short ? `${iso.slice(11, 19)} UTC` : `${iso.replace("T", " ").slice(0, 16)} UTC`}</time>`;
}

export function renderProductionLine(
	progress: TaskProgress,
	placement: string,
): string {
	const event = progress.lastObserved;
	return `<div class="production-line" aria-label="Task progress" data-live-key="${escapeHtml(placement)}-rail-${escapeHtml(progress.identity)}" data-progress-id="${escapeHtml(progress.identity)}" data-worker-active="${progress.active}"${event ? ` data-event-cursor="${event.cursor}" data-event-time="${event.timestamp}"` : ""}><ol class="production-line__steps" aria-label="Production checkpoints">${progress.checkpoints.map(({ id, label, state }) => `<li data-milestone="${id}" data-checkpoint-state="${state}"><span class="checkpoint-track" aria-hidden="true"></span><span class="checkpoint-label"><span aria-hidden="true" class="checkpoint-mark">${stepMark[state]}</span>${escapeHtml(label)}<span class="sr-only"> — ${stepState[state]}</span></span></li>`).join("")}</ol><p class="rail-context">${progress.totalJobs ? `<strong>${progress.completedJobs} / ${progress.totalJobs} repo jobs complete</strong>` : "<span>No repository jobs recorded</span>"}${progress.holdReason ? `<span class="rail-hold">${escapeHtml(progress.holdReason)}</span>` : ""}${event ? `<span class="rail-observed">Last recorded ${recordedTime(event.timestamp, true)}<span class="sr-only"> · ${escapeHtml(event.label)}</span></span>` : progress.workerStartedAt === undefined ? "" : `<span class="rail-observed">Worker start recorded ${recordedTime(progress.workerStartedAt, true)}</span>`}</p></div>`;
}
