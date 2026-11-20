import type { DecisionRequest, FactoryEvent, JobState } from "./contracts.js";
import type { DashboardSnapshot } from "./dashboard.js";

export type VerificationObservation = "claimed" | "fenced" | "unknown";
export interface ProgressJob {
	jobId: string;
	repoId: string;
	state: JobState;
	workerStartedAt?: number;
	cancelRequested?: boolean;
	retryOf?: string;
}

export interface TaskProgressContext {
	jobs: readonly ProgressJob[];
	verificationRequired?: boolean;
	verification?: VerificationObservation;
	evidence?: "passed" | "failed" | "stale";
	decisionPending?: boolean;
	latestEvent?: FactoryEvent;
}

export function decisionHoldsWork(
	request: DecisionRequest,
	now: number,
): boolean {
	return (
		request.status === "pending" &&
		request.expiresAt > now &&
		request.kind !== "improvement" &&
		request.kind !== "canary" &&
		request.thread?.origin.kind !== "operator"
	);
}

const observedLabels = new Map([
	["job.reserved", "Repository worker slot reserved"],
	["job.started", "Repository worker started"],
	["job.completed", "Repository job completed"],
	["job.failed", "Repository job failed"],
	["job.cancelled", "Repository job cancelled"],
	["task.completed", "Task completed"],
	["verification.started", "Verification slot claimed"],
	["verification.blocked", "Verification blocked"],
	["decision.opened", "Decision requested"],
	["decision.resolved", "Decision recorded"],
]);

type CheckpointState = "completed" | "active" | "paused" | "pending";
interface Checkpoint {
	id: "intake" | "repository" | "verification" | "outcome";
	label: string;
	state: CheckpointState;
}
export interface TaskProgress {
	identity: string;
	checkpoints: Checkpoint[];
	jobs: (Pick<ProgressJob, "jobId" | "repoId" | "state"> & { label: string })[];
	completedJobs: number;
	totalJobs: number;
	workerActive: boolean;
	/** The repository checkpoint is eligible for a freshness-gated sweep. */
	active: boolean;
	holdReason?: string;
	lastObserved?: { timestamp: number; cursor: number; label: string };
	workerStartedAt?: number;
}

/** Store order is oldest first. Ignore superseded attempts, including failed retries. */
export function currentRepoJobs<T extends ProgressJob>(
	jobs: readonly T[],
): T[] {
	const superseded = new Set(jobs.map((job) => job.retryOf));
	const repos = new Map<string, T>();
	for (const job of jobs) {
		if (superseded.has(job.jobId)) continue;
		const previous = repos.get(job.repoId);
		if (previous?.state === "running" && job.state !== "running") continue;
		repos.set(job.repoId, job);
	}
	return [...repos.values()];
}

export function describeRepoJob(job: ProgressJob): string {
	switch (job.state) {
		case "running":
			return job.cancelRequested
				? "Cancelling"
				: Number.isFinite(job.workerStartedAt)
					? "Running"
					: "Starting";
		case "queued":
			return "Queued";
		case "waiting":
			return "Waiting";
		case "blocked":
			return "Blocked";
		case "completed":
			return "Completed";
		case "failed":
			return "Failed";
		case "cancelled":
			return "Cancelled";
		default:
			return "Unknown status";
	}
}

function verificationStep(
	context: TaskProgressContext,
	workComplete: boolean,
	onHold: boolean,
): Checkpoint | undefined {
	const id = "verification";
	switch (context.evidence) {
		case "passed":
			return { id, label: "Verification passed", state: "completed" };
		case "failed":
			return { id, label: "Verification failed", state: "paused" };
		case "stale":
			return { id, label: "Verification evidence stale", state: "paused" };
	}
	if (!context.verificationRequired) return;
	if (!workComplete)
		return { id, label: "Verification / review", state: "pending" };
	if (context.verification === "claimed")
		return {
			id,
			label: "Verification slot claimed",
			state: onHold ? "paused" : "active",
		};
	return {
		id,
		label:
			context.verification === "fenced"
				? "Verification fenced"
				: "Verification pending",
		state: "paused",
	};
}

export function projectTaskProgress(
	task: DashboardSnapshot["tasks"][number],
	context: TaskProgressContext,
): TaskProgress {
	const current = currentRepoJobs(context.jobs);
	const jobs = current.map((job) => ({
		jobId: job.jobId,
		repoId: job.repoId,
		state: job.state,
		label: describeRepoJob(job),
	}));
	const totalJobs = jobs.length;
	const completedJobs = jobs.filter(
		({ state }) => state === "completed",
	).length;
	const workComplete = totalJobs > 0 && completedJobs === totalJobs;
	const state = task.state;
	const stopped =
		state === "failed" || state === "cancelled" || state === "release-partial";
	const finished = state === "completed" || state === "released";
	const known =
		finished ||
		stopped ||
		state === "queued" ||
		state === "triage" ||
		state === "running" ||
		state === "waiting" ||
		state === "blocked" ||
		state === "review-ready" ||
		state === "releasing";
	const heldForDecision =
		context.decisionPending || task.waitingReason === "decision";
	const running =
		known &&
		!finished &&
		!stopped &&
		jobs.some(({ label }) => label === "Running");
	const starting =
		known &&
		!finished &&
		!stopped &&
		jobs.some(({ label }) => label === "Starting");
	const verification = verificationStep(
		context,
		workComplete,
		Boolean(heldForDecision || stopped),
	);
	const holdReason = stopped
		? state === "failed"
			? "Failed"
			: state === "cancelled"
				? "Cancelled"
				: "Partial release — review required"
		: heldForDecision && !finished
			? "Waiting for decision"
			: verification?.state === "paused" &&
					verification.label === "Verification fenced"
				? verification.label
				: task.blocker ||
					(task.waitingReason === "capacity"
						? "Waiting for a worker slot"
						: state === "waiting"
							? "Waiting"
							: verification?.state === "paused"
								? verification.label
								: state === "blocked"
									? "Blocked"
									: undefined);
	const active = running && !heldForDecision;
	const repoPaused =
		Boolean(holdReason) ||
		jobs.some(
			({ state, label }) =>
				["waiting", "blocked", "failed", "cancelled"].includes(state) ||
				label === "Cancelling",
		);
	const checkpoints: Checkpoint[] = [
		{
			id: "intake",
			label: "Intake",
			state: !known ? "pending" : state === "triage" ? "active" : "completed",
		},
		{
			id: "repository",
			label:
				starting && !active && !repoPaused
					? "Repository work · Starting"
					: "Repository work",
			state: workComplete
				? "completed"
				: active
					? "active"
					: repoPaused
						? "paused"
						: "pending",
		},
	];
	if (verification) checkpoints.push(verification);
	checkpoints.push({
		id: "outcome",
		label:
			state === "released"
				? "Released"
				: state === "completed"
					? "Completed"
					: stopped
						? (holdReason ?? "Outcome")
						: state === "releasing"
							? "Releasing"
							: "Outcome",
		state: finished
			? "completed"
			: stopped || (heldForDecision && workComplete) || state === "review-ready"
				? "paused"
				: state === "releasing"
					? "active"
					: "pending",
	});
	const event = context.latestEvent;
	return {
		identity: JSON.stringify([task.projectId, task.id]),
		checkpoints,
		jobs,
		completedJobs,
		totalJobs,
		workerActive: running,
		active,
		holdReason,
		workerStartedAt: active
			? current.reduce<number | undefined>(
					(latest, job) =>
						job.state === "running" &&
						!job.cancelRequested &&
						job.workerStartedAt !== undefined &&
						(latest === undefined || job.workerStartedAt > latest)
							? job.workerStartedAt
							: latest,
					undefined,
				)
			: undefined,
		...(event &&
		event.scope.projectId === task.projectId &&
		event.scope.taskId === task.id
			? {
					lastObserved: {
						timestamp: event.timestamp,
						cursor: event.cursor,
						label: observedLabels.get(event.type) ?? "Task activity recorded",
					},
				}
			: {}),
	};
}
