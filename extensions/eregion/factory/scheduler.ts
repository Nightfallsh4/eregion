import type { DispatchSummary, Task } from "./contracts.js";
import type { ProjectRegistry } from "./projects.js";
import type { FactoryStore, TaskJobSpec } from "./store.js";

export type SchedulerOptions = {
	store: FactoryStore;
	registry: ProjectRegistry;
	capacity?: number;
} & (
	| { dispatch: (task: Task) => Promise<void>; prepareJob?: never }
	| { prepareJob: (task: Task) => TaskJobSpec | null; dispatch?: never }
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
		if (this.options.prepareJob)
			this.options.store.revalidateTaskAdmissions(this.options.prepareJob, now);
		const dispatched: Task[] = [];
		for (const candidate of this.eligible()) {
			const task = this.options.store.reserveTask(
				candidate.id,
				this.options.registry.intent.version,
				now,
				this.capacity,
				this.options.prepareJob,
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
		return this.options.store.tasks("queued").sort((a, b) => {
			const [projectA, taskA] = priority(a, this.options.registry);
			const [projectB, taskB] = priority(b, this.options.registry);
			return projectB - projectA || taskB - taskA || a.createdAt - b.createdAt;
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
