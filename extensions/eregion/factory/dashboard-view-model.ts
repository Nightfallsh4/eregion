import type { DecisionRequest, FactoryEvent } from "./contracts.js";
import type { DashboardSnapshot } from "./dashboard.js";
import {
	decisionHoldsWork,
	projectTaskProgress,
	type TaskProgress,
} from "./dashboard-progress.js";

export type StatusTone =
	| "live"
	| "neutral"
	| "warning"
	| "blocked"
	| "danger"
	| "success";

export interface StatusPresentation {
	label: string;
	tone: StatusTone;
}

export interface DashboardTaskView {
	task: DashboardSnapshot["tasks"][number];
	status: StatusPresentation;
	progress: TaskProgress;
}

export interface DashboardRequestView {
	request: DecisionRequest;
	projectId: string;
	taskId?: string;
	taskTitle?: string;
	origin: string;
	currentAssignee: string;
	scope: string;
}

export interface DashboardView {
	runningProjects: Array<{ projectId: string; tasks: DashboardTaskView[] }>;
	queue: DashboardTaskView[];
	highlights: DashboardTaskView[];
	finished: DashboardTaskView[];
	other: DashboardTaskView[];
	latestCompleted?: DashboardTaskView;
	anyRecorded: boolean;
	recentActivity: FactoryEvent[];
	recentActivityLabel: string;
	actionableRequests: DashboardRequestView[];
	nonActionableRequests: DashboardRequestView[];
	waitingRequests: DashboardRequestView[];
	historyRequests: DashboardRequestView[];
	approvedReleaseRequests: DashboardRequestView[];
	counts: {
		running: number;
		queued: number;
		blocked: number;
		needsYou: number;
	};
}

const statusPresentations: Record<string, StatusPresentation> = {
	queued: { label: "Queued", tone: "neutral" },
	triage: { label: "Triaging", tone: "neutral" },
	running: { label: "Running", tone: "live" },
	waiting: { label: "Waiting", tone: "neutral" },
	blocked: { label: "Blocked", tone: "blocked" },
	"review-ready": { label: "Ready for review", tone: "warning" },
	releasing: { label: "Releasing", tone: "live" },
	"release-partial": { label: "Release needs attention", tone: "danger" },
	released: { label: "Released", tone: "success" },
	completed: { label: "Completed", tone: "success" },
	failed: { label: "Failed", tone: "danger" },
	cancelled: { label: "Cancelled", tone: "neutral" },
};

export function describeStatus(state: unknown): StatusPresentation {
	return typeof state === "string" && Object.hasOwn(statusPresentations, state)
		? statusPresentations[state]
		: { label: "Unknown status", tone: "neutral" };
}

export function isOperatorDecision(
	request: DecisionRequest,
	now: number,
	actorId?: string,
): boolean {
	return (
		request.status === "pending" &&
		request.expiresAt > now &&
		actorId !== undefined &&
		request.assignee === actorId &&
		(request.thread === undefined || request.thread.stage === "operator")
	);
}

export function displayRole(role: string): string {
	if (role === "getDocs" || role === "get-docs") return "Documentation";
	return role
		.split("-")
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join(" ");
}

function requestOrigin(request: DecisionRequest): string {
	if (!request.thread) return displayRole(request.requester.role);
	const origin = [displayRole(request.thread.origin.kind)];
	for (const turn of request.thread.turns) origin.push(displayRole(turn.role));
	return origin.join(" → ");
}

function scopeSummary(request: DecisionRequest): string {
	switch (request.kind) {
		case "improvement":
			return request.payload.targetResource;
		case "canary":
			return request.payload.resourceId;
		case "release":
			return request.payload.actions
				.map(({ operation, target }) => `${operation} ${target}`)
				.join(", ");
		case "update_install":
			return `update ${request.payload.candidateId}`;
		case "local_review":
			return `packet ${request.payload.packetId}`;
		case "agent_permission":
			return `${request.payload.agentId} · ${request.payload.tool}`;
		case "permission":
			return {
				"dependency-access": "Dependency access",
				add_one_retry: "One retry",
				design_signoff: "Design sign-off",
			}[request.payload.operation];
		case "clarification":
			return `${request.payload.questions.length} question${request.payload.questions.length === 1 ? "" : "s"}`;
	}
}

function requestView(
	request: DecisionRequest,
	tasks: Map<string, DashboardTaskView["task"]>,
): DashboardRequestView {
	const task =
		request.kind === "improvement"
			? undefined
			: tasks.get(
					JSON.stringify([request.scope.projectId, request.scope.taskId]),
				);
	return {
		request,
		projectId: request.scope.projectId,
		taskId: typeof task?.id === "string" ? task.id : undefined,
		taskTitle: typeof task?.title === "string" ? task.title : undefined,
		origin: requestOrigin(request),
		currentAssignee: request.assignee,
		scope: scopeSummary(request),
	};
}

export function describeTaskProgress(
	task: DashboardTaskView["task"],
	progress: TaskProgress,
): StatusPresentation {
	if (
		[
			"cancelled",
			"failed",
			"completed",
			"released",
			"release-partial",
		].includes(String(task.state))
	)
		return describeStatus(task.state);
	if (progress.holdReason === "Waiting for decision")
		return { label: "Waiting for decision", tone: "warning" };
	if (progress.active) return describeStatus("running");
	if (
		progress.checkpoints.some(
			(step) => step.id === "verification" && step.state === "active",
		)
	)
		return { label: "Verification slot claimed", tone: "neutral" };
	if (["running", "releasing"].includes(String(task.state))) {
		if (progress.jobs.some((job) => job.label === "Starting"))
			return { label: "Starting", tone: "neutral" };
		if (progress.jobs.some((job) => job.label === "Cancelling"))
			return { label: "Cancelling", tone: "neutral" };
		if (task.state === "running")
			return { label: "Awaiting worker", tone: "neutral" };
	}
	return describeStatus(task.state);
}

export function projectDashboardTask(
	task: DashboardTaskView["task"],
	latestEvent?: FactoryEvent,
	decisionPending = false,
): DashboardTaskView {
	const progress =
		task.progress ??
		projectTaskProgress(task, {
			jobs: task.jobs ?? [],
			evidence:
				task.packet &&
				(task.packet.stale ? "stale" : task.packet.evidence.result),
			latestEvent,
			decisionPending,
		});
	return { task, progress, status: describeTaskProgress(task, progress) };
}

function taskIsBlockedOrFailed(
	task: DashboardSnapshot["tasks"][number],
): boolean {
	// Failed jobs can be historical attempts after a successful retry.
	return task.state === "blocked" || task.state === "failed";
}

export function buildDashboardView(
	snapshot: DashboardSnapshot,
	options: { now: number; actorId?: string; projectId?: string },
): DashboardView {
	const inScope = <T extends { projectId?: string }>(item: T) =>
		options.projectId === undefined || item.projectId === options.projectId;
	const tasks = snapshot.tasks.filter(inScope);
	const byTask = new Map(
		tasks.map((task) => [JSON.stringify([task.projectId, task.id]), task]),
	);
	const toRequestView = (request: DecisionRequest) =>
		requestView(request, byTask);
	const requests = (snapshot.requests ?? []).filter(
		(request) =>
			options.projectId === undefined ||
			request.scope.projectId === options.projectId,
	);
	const pending = new Set(
		requests
			.filter((request) => decisionHoldsWork(request, options.now))
			.map(({ scope }) => JSON.stringify([scope.projectId, scope.taskId])),
	);
	const events = new Map<string, FactoryEvent>();
	const completions = new Map<string, number>();
	for (const event of snapshot.recentActivity ?? []) {
		const id = JSON.stringify([event.scope.projectId, event.scope.taskId]);
		if (!events.has(id)) events.set(id, event);
		if (
			(event.type === "task.completed" || event.type === "release.released") &&
			!completions.has(id)
		)
			completions.set(id, event.timestamp);
	}
	const rows = tasks.map((task) => {
		const id = JSON.stringify([task.projectId, task.id]);
		return projectDashboardTask(task, events.get(id), pending.has(id));
	});
	const isFinished = ({ task }: DashboardTaskView) =>
		["completed", "released", "cancelled"].includes(String(task.state));
	const finished = rows.filter(isFinished);
	const completionTime = ({ task, progress }: DashboardTaskView) =>
		completions.get(progress.identity) ?? task.recordedAt ?? 0;
	const latestCompleted = finished
		.filter(({ task }) => task.state !== "cancelled")
		.sort((a, b) => completionTime(b) - completionTime(a))[0];
	const queue = rows.filter(
		({ task, progress }) =>
			!progress.active && (task.state === "queued" || task.state === "triage"),
	);
	const highlights = rows.filter(({ task }) => taskIsBlockedOrFailed(task));
	const lanes = rows.filter(
		({ task, progress }) =>
			!["completed", "released", "failed", "cancelled"].includes(
				String(task.state),
			) &&
			(progress.active ||
				[
					"running",
					"waiting",
					"review-ready",
					"releasing",
					"release-partial",
				].includes(String(task.state)) ||
				(task.state === "blocked" &&
					progress.checkpoints.some((step) => step.id === "verification"))),
	);
	const shown = new Set([...lanes, ...queue, ...highlights, ...finished]);
	const other = rows.filter((row) => !shown.has(row));
	const grouped = new Map<string, DashboardTaskView[]>();
	for (const item of [...lanes].sort(
		(a, b) => Number(b.progress.active) - Number(a.progress.active),
	)) {
		const project = item.task.projectId ?? "";
		const group = grouped.get(project) ?? [];
		group.push(item);
		grouped.set(project, group);
	}
	const actionableRequests = requests
		.filter((request) =>
			isOperatorDecision(request, options.now, options.actorId),
		)
		.sort(
			(a, b) =>
				a.expiresAt - b.expiresAt || a.requestId.localeCompare(b.requestId),
		)
		.map(toRequestView);
	const approvedRelease = (request: DecisionRequest) =>
		request.kind === "release" &&
		request.status === "resolved" &&
		request.resolution?.decision.action === "approve" &&
		options.actorId !== undefined &&
		request.assignee === options.actorId;
	const approvedReleaseRequests = requests
		.filter(approvedRelease)
		.map(toRequestView);
	const nonActionableRequests = requests
		.filter(
			(request) =>
				!isOperatorDecision(request, options.now, options.actorId) &&
				!approvedRelease(request),
		)
		.map(toRequestView);
	const waitingElsewhere = ({ request }: DashboardRequestView) =>
		request.status === "pending" && request.expiresAt > options.now;
	const recentActivity = (snapshot.recentActivity ?? [])
		.filter(
			(event) =>
				options.projectId === undefined ||
				event.scope.projectId === options.projectId,
		)
		.slice(0, 20);

	return {
		runningProjects: [...grouped.entries()]
			.sort(
				([a, left], [b, right]) =>
					Number(right.some(({ progress }) => progress.active)) -
						Number(left.some(({ progress }) => progress.active)) ||
					a.localeCompare(b),
			)
			.map(([projectId, tasks]) => ({ projectId, tasks })),
		queue,
		highlights,
		finished,
		other,
		latestCompleted,
		anyRecorded: tasks.length > 0 || recentActivity.length > 0,
		recentActivity,
		recentActivityLabel: recentActivity.length
			? "Recent recorded activity"
			: "No recent recorded activity",
		actionableRequests,
		nonActionableRequests,
		waitingRequests: nonActionableRequests.filter(waitingElsewhere),
		historyRequests: nonActionableRequests.filter(
			(item) => !waitingElsewhere(item),
		),
		approvedReleaseRequests,
		counts: {
			running: lanes.filter(({ progress }) => progress.workerActive).length,
			queued: queue.length,
			blocked: highlights.length,
			needsYou: actionableRequests.length,
		},
	};
}
