import type { DispatchSummary, Task } from "./contracts.js";
import type { TriageProposal } from "./managers.js";
import type { ProjectRegistry } from "./projects.js";
import type { FactoryStore, TaskJobSpec } from "./store.js";

export type SchedulerOptions = {
	store: FactoryStore;
	registry: ProjectRegistry;
	capacity?: number;
	triage?: (task: Task) => Promise<TriageProposal>;
	triageReady?: (task: Task) => boolean;
	recommendedProject?: () => string | undefined;
	attachPlan?: (
		task: Task,
		proposal: Extract<TriageProposal, { kind: "repo_plan" }>,
	) => void;
} & (
	| { dispatch: (task: Task) => Promise<void>; prepareJob?: never }
	| {
			prepareJob: (task: Task, proposal?: TriageProposal) => TaskJobSpec | null;
			dispatch?: never;
	  }
);

function priority(task: Task, registry: ProjectRegistry): [number, number] {
	return [registry.intent.priorities[task.projectId] ?? 0, task.priority ?? 0];
}

export class Scheduler {
	private readonly capacity: number;

	constructor(private readonly options: SchedulerOptions) {
		this.capacity = options.capacity ?? 2;
		if (
			!Number.isSafeInteger(this.capacity) ||
			this.capacity < 1 ||
			this.capacity > 100
		)
			throw new Error("Invalid scheduler capacity");
	}

	async tickScheduler(now: number): Promise<DispatchSummary> {
		if (!Number.isSafeInteger(now) || now < 0)
			throw new Error("Invalid scheduler time");
		const { store, triage, prepareJob } = this.options;
		const decide = async (task: Task) => {
			try {
				return await triage?.(task);
			} catch {
				return {
					kind: "block",
					reason: "Project triage rejected the task",
				} as const;
			}
		};
		const reserved = new Map<string, TriageProposal | undefined>();
		if (prepareJob) {
			if (triage)
				for (const job of store.dispatchableJobs()) {
					const task = store.getTask(job.key.taskId);
					if (
						task &&
						!task.repoPlan &&
						!reserved.has(task.id) &&
						this.options.triageReady?.(task) !== false
					)
						reserved.set(task.id, await decide(task));
				}
			store.revalidateTaskAdmissions(
				(task) =>
					this.options.triageReady?.(task) === false
						? undefined
						: prepareJob(task, reserved.get(task.id)),
				now,
			);
		}
		const dispatched: Task[] = [];
		for (const candidate of this.eligible()) {
			if (store.tasks("running").length >= this.capacity) break;
			if (
				store
					.tasks("running")
					.some((task) => task.projectId === candidate.projectId)
			)
				continue;
			if (
				"sourceId" in candidate.source &&
				store.sourceStatus(candidate.source.sourceId).paused
			)
				continue;
			if (
				!candidate.repoPlan &&
				this.options.triageReady?.(candidate) === false
			)
				continue;
			const proposal = candidate.repoPlan ? undefined : await decide(candidate);
			if (proposal?.kind === "repo_plan") {
				try {
					if (!this.options.attachPlan)
						throw new Error("No enrolled integration planning");
					this.options.attachPlan(candidate, proposal);
				} catch {
					store.blockTaskBeforeAdmission(
						candidate.id,
						"Repository plan was rejected: check project scope, workflows, dependencies and the enrolled integration recipe",
						now,
					);
					continue;
				}
			} else if (
				proposal?.kind === "block" ||
				(!candidate.repoPlan && (candidate.repoIds?.length ?? 0) > 1)
			) {
				store.blockTaskBeforeAdmission(
					candidate.id,
					proposal?.kind === "block"
						? proposal.reason
						: "Multiple repositories require a Project Manager plan and an enrolled integration recipe",
					now,
				);
				continue;
			}
			const task = this.options.store.reserveTask(
				candidate.id,
				this.options.registry.intent.version,
				now,
				this.capacity,
				prepareJob && ((task) => prepareJob(task, proposal)),
			);
			if (!task) continue;
			try {
				await this.options.dispatch?.(task);
				dispatched.push(task);
			} catch {
				this.options.store.setTaskState(task.id, "blocked", now, "blocker");
			}
		}
		const running = this.options.store.tasks("running").length;
		return {
			dispatched,
			waiting: this.options.store
				.tasks()
				.filter(
					(task) => task.state !== "running" && task.state !== "completed",
				)
				.map((task) => ({
					taskId: task.id,
					reason:
						task.waitingReason ??
						(task.state === "triage"
							? "triage"
							: running >= this.capacity
								? "capacity"
								: "blocker"),
				})),
		};
	}

	private eligible(): Task[] {
		const admissions = this.options.store.projectAdmissions();
		const recommendation = this.options.recommendedProject?.();
		return this.options.store.tasks("queued").sort((a, b) => {
			const externalA = "sourceId" in a.source;
			const externalB = "sourceId" in b.source;
			if (externalA !== externalB) return Number(externalA) - Number(externalB);
			if (externalA && a.projectId !== b.projectId) {
				const fairness =
					(admissions.get(a.projectId) ?? 0) -
					(admissions.get(b.projectId) ?? 0);
				if (fairness) return fairness;
			}
			const [projectA, taskA] = priority(a, this.options.registry);
			const [projectB, taskB] = priority(b, this.options.registry);
			return (
				projectB - projectA ||
				taskB - taskA ||
				(recommendation
					? (admissions.get(a.projectId) ?? 0) -
						(admissions.get(b.projectId) ?? 0)
					: 0) ||
				Number(b.projectId === recommendation) -
					Number(a.projectId === recommendation) ||
				a.createdAt - b.createdAt
			);
		});
	}
}

export function createScheduler(options: SchedulerOptions): Scheduler {
	return new Scheduler(options);
}

/** Scheduler entry point for a caller-owned scheduler service. */
export function tickScheduler(
	now: number,
	scheduler: Scheduler,
): Promise<DispatchSummary> {
	return scheduler.tickScheduler(now);
}
