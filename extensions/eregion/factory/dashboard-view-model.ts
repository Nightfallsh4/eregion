import type { DecisionRequest, FactoryEvent } from "./contracts.js";
import type { DashboardSnapshot } from "./dashboard.js";

export type StatusTone = "live" | "neutral" | "warning" | "danger" | "success";

export interface StatusPresentation {
	label: string;
	tone: StatusTone;
}

export interface DashboardTaskView {
	task: DashboardSnapshot["tasks"][number];
	status: StatusPresentation;
}

export interface DashboardRequestView {
	request: DecisionRequest;
	projectId: string;
	taskId?: string;
	origin: string;
	currentAssignee: string;
	scope: string;
}

export interface DashboardView {
	runningProjects: Array<{ projectId: string; tasks: DashboardTaskView[] }>;
	queue: DashboardTaskView[];
	highlights: DashboardTaskView[];
	recentActivity: FactoryEvent[];
	recentActivityLabel: string;
	actionableRequests: DashboardRequestView[];
	nonActionableRequests: DashboardRequestView[];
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
	waiting: { label: "Waiting", tone: "warning" },
	blocked: { label: "Blocked", tone: "danger" },
	"review-ready": { label: "Ready for review", tone: "warning" },
	releasing: { label: "Releasing", tone: "live" },
	"release-partial": { label: "Release needs attention", tone: "danger" },
	released: { label: "Released", tone: "success" },
	completed: { label: "Completed", tone: "success" },
	failed: { label: "Failed", tone: "danger" },
	cancelled: { label: "Cancelled", tone: "neutral" },
};

export function describeStatus(state: unknown): StatusPresentation {
	return (
		statusPresentations[typeof state === "string" ? state : ""] ?? {
			label: "Unknown status",
			tone: "neutral",
		}
	);
}

export function isOperatorDecision(
	request: DecisionRequest,
	now: number,
	actorId?: string,
): boolean {
	return (
		request.status === "pending" &&
		request.expiresAt > now &&
		(actorId === undefined || request.assignee === actorId) &&
		(request.thread === undefined || request.thread.stage === "operator")
	);
}

function displayRole(role: string): string {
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
		case "local_review":
			return `packet ${request.payload.packetId}`;
		case "permission":
			return request.payload.operation;
		case "clarification":
			return `${request.payload.questions.length} question${request.payload.questions.length === 1 ? "" : "s"}`;
	}
}

function requestView(
	request: DecisionRequest,
	taskIds: Set<string>,
): DashboardRequestView {
	return {
		request,
		projectId: request.scope.projectId,
		taskId: taskIds.has(request.scope.taskId)
			? request.scope.taskId
			: undefined,
		origin: requestOrigin(request),
		currentAssignee: request.assignee,
		scope: scopeSummary(request),
	};
}

function taskIsRunning(task: DashboardSnapshot["tasks"][number]): boolean {
	return (
		task.state === "running" ||
		task.jobs?.some((job) => job.state === "running") === true
	);
}

function taskIsBlockedOrFailed(
	task: DashboardSnapshot["tasks"][number],
): boolean {
	return (
		task.state === "blocked" ||
		task.state === "failed" ||
		task.jobs?.some(
			(job) => job.state === "blocked" || job.state === "failed",
		) === true
	);
}

export function buildDashboardView(
	snapshot: DashboardSnapshot,
	options: { now: number; actorId?: string; projectId?: string },
): DashboardView {
	const inScope = <T extends { projectId?: string }>(item: T) =>
		options.projectId === undefined || item.projectId === options.projectId;
	const tasks = snapshot.tasks.filter(inScope);
	const taskIds = new Set(
		tasks.flatMap((task) => (typeof task.id === "string" ? [task.id] : [])),
	);
	const taskView = (
		task: DashboardSnapshot["tasks"][number],
	): DashboardTaskView => ({
		task,
		status: describeStatus(task.state),
	});
	const running = tasks.filter(taskIsRunning);
	const projectIds = [
		...new Set(
			running
				.map((task) => task.projectId)
				.filter((projectId): projectId is string => Boolean(projectId)),
		),
	].sort();
	const queue = tasks
		.filter((task) => task.state === "queued" || task.state === "triage")
		.map(taskView);
	const highlights = tasks.filter(taskIsBlockedOrFailed).map(taskView);
	const requests = (snapshot.requests ?? []).filter(
		(request) =>
			options.projectId === undefined ||
			request.scope.projectId === options.projectId,
	);
	const actionableRequests = requests
		.filter((request) =>
			isOperatorDecision(request, options.now, options.actorId),
		)
		.sort(
			(a, b) =>
				a.expiresAt - b.expiresAt || a.requestId.localeCompare(b.requestId),
		)
		.map((request) => requestView(request, taskIds));
	const approvedReleaseRequests = requests
		.filter(
			(request) =>
				request.kind === "release" &&
				request.resolution?.decision.action === "approve",
		)
		.map((request) => requestView(request, taskIds));
	const recentActivity = (snapshot.recentActivity ?? [])
		.filter(
			(event) =>
				options.projectId === undefined ||
				event.scope.projectId === options.projectId,
		)
		.slice(0, 20);

	return {
		runningProjects: projectIds.map((projectId) => ({
			projectId,
			tasks: running
				.filter((task) => task.projectId === projectId)
				.map(taskView),
		})),
		queue,
		highlights,
		recentActivity,
		recentActivityLabel: recentActivity.length
			? "Recent recorded activity"
			: "No recent recorded activity",
		actionableRequests,
		nonActionableRequests: requests
			.filter(
				(request) =>
					!isOperatorDecision(request, options.now, options.actorId) &&
					!(
						request.kind === "release" &&
						request.resolution?.decision.action === "approve"
					),
			)
			.map((request) => requestView(request, taskIds)),
		approvedReleaseRequests,
		counts: {
			running: running.length,
			queued: queue.length,
			blocked: highlights.length,
			needsYou: actionableRequests.length,
		},
	};
}
