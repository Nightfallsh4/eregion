import { createHash, randomUUID } from "node:crypto";
import type {
	AuthenticatedActor,
	TaskState,
	TaskSubmission,
} from "./contracts.js";
import { MINUTE, parseCron } from "./cron.js";
import type { FactoryMaintenance } from "./maintenance.js";
import type { FactoryStore } from "./store.js";
import type { TaskService } from "./tasks.js";

export type ScheduleTemplate = Omit<TaskSubmission, "source" | "priority">;
export type Schedule = {
	scheduleId: string;
	version: number;
	cron: string;
	taskTemplate: ScheduleTemplate;
	actor: AuthenticatedActor;
	paused: boolean;
	archived: boolean;
	through: number;
	lastOutcome?: OccurrenceResult;
	lastRun?: OccurrenceResult;
	lastSkip?: OccurrenceResult;
};
export type OccurrenceResult = {
	scheduleId: string;
	scheduleVersion: number;
	scheduledAtUtc: string;
	status: "dispatched" | "blocked" | "skipped";
	reason?:
		| "missed intervals skipped"
		| "prior task nonterminal"
		| "authority or enrollment changed";
	taskId?: string;
	missedAfterUtc?: string;
};
export type ScheduleView = Schedule & { nextUtc?: string; blocked: boolean };
export type ScheduleProposal = {
	scheduleId?: string;
	expectedVersion?: number;
	cron: string;
	taskTemplate: ScheduleTemplate;
	submissionId: string;
};
const id = /^[a-zA-Z0-9:_-]{1,128}$/;
const minuteAt = (time: number) => {
	if (!Number.isFinite(new Date(time).getTime()))
		throw new Error("Invalid schedule clock");
	return Math.floor(time / MINUTE) * MINUTE;
};
const utc = (time: number) => new Date(time).toISOString();
const terminal = new Set<TaskState>([
	"completed",
	"failed",
	"cancelled",
	"released",
]);

export class ScheduleService {
	constructor(
		private readonly options: {
			store: FactoryStore;
			tasks: Pick<
				TaskService,
				"validateScheduleTemplate" | "submitScheduleTask"
			>;
			maintenance: FactoryMaintenance;
			allowed: (actor: AuthenticatedActor, project: string) => boolean;
			now?: () => number;
		},
	) {}

	#now() {
		return (this.options.now ?? Date.now)();
	}
	#assert(actor: AuthenticatedActor, project: string) {
		if (!this.options.allowed(actor, project))
			throw new Error("Schedule scope is not delegated");
	}
	#validate(template: ScheduleTemplate) {
		if (
			!template ||
			typeof template !== "object" ||
			Array.isArray(template) ||
			Object.keys(template).some(
				(key) =>
					!["projectId", "title", "request", "repoIds", "workflow"].includes(
						key,
					),
			)
		)
			throw new Error("Invalid schedule task template");
		return this.options.tasks.validateScheduleTemplate(template);
	}
	#change(
		actor: AuthenticatedActor,
		input: { scheduleId: string; expectedVersion: number },
	): Schedule {
		const prior = this.options.store.schedule(input.scheduleId);
		if (!prior || prior.archived) throw new Error("Schedule is unavailable");
		this.#assert(actor, prior.taskTemplate.projectId);
		if (prior.version !== input.expectedVersion)
			throw new Error("Stale schedule version; reload and review your draft");
		return prior;
	}
	canSchedule(actor: AuthenticatedActor, project: string): boolean {
		return this.options.allowed(actor, project);
	}
	#eligible(row: Schedule): boolean {
		try {
			this.#assert(row.actor, row.taskTemplate.projectId);
			this.#validate(row.taskTemplate);
			return true;
		} catch {
			return false;
		}
	}
	list(actor: AuthenticatedActor): ScheduleView[] {
		return this.options.store
			.schedules()
			.filter((row) => this.options.allowed(actor, row.taskTemplate.projectId))
			.map((row) => {
				const blocked = !row.archived && !row.paused && !this.#eligible(row);
				const next =
					row.archived || row.paused || blocked
						? undefined
						: parseCron(row.cron).next(Math.max(row.through, this.#now()));
				return {
					...row,
					blocked,
					nextUtc: next === undefined ? undefined : utc(next),
				};
			});
	}
	saveSchedule(actor: AuthenticatedActor, input: ScheduleProposal): Schedule {
		this.options.maintenance.admit("schedule");
		if (
			typeof input.submissionId !== "string" ||
			!id.test(input.submissionId) ||
			(input.scheduleId === undefined) !== (input.expectedVersion === undefined)
		)
			throw new Error("Invalid schedule submission or missing version");
		const { store } = this.options;
		return store.settingsTransaction(() => {
			const template = this.#validate(input.taskTemplate);
			this.#assert(actor, template.projectId);
			const now = this.#now();
			if (parseCron(input.cron).next(now) === undefined)
				throw new Error("Cron has no upcoming occurrence");
			const key = JSON.stringify(["schedule", actor.role, actor.id]);
			const fingerprint = createHash("sha256")
				.update(
					JSON.stringify([
						input.scheduleId,
						input.expectedVersion,
						input.cron,
						template,
					]),
				)
				.digest("hex");
			const replay = store.savedCommand<Schedule>(key, input.submissionId);
			if (replay) {
				if (replay.fingerprint !== fingerprint)
					throw new Error("Schedule submission ID already used");
				return replay.result;
			}
			const prior =
				input.scheduleId === undefined
					? undefined
					: this.#change(actor, {
							scheduleId: input.scheduleId,
							expectedVersion: Number(input.expectedVersion),
						});
			if (prior && prior.taskTemplate.projectId !== template.projectId)
				throw new Error("Create a new schedule to change project");
			const row: Schedule = {
				...prior,
				scheduleId: prior?.scheduleId ?? randomUUID(),
				version: (prior?.version ?? 0) + 1,
				cron: input.cron.trim(),
				actor,
				taskTemplate: template,
				through: Math.max(prior?.through ?? -Infinity, minuteAt(now)),
				paused: prior?.paused ?? false,
				archived: false,
			};
			store.saveSchedule(row);
			store.saveCommand(key, input.submissionId, fingerprint, row);
			return row;
		});
	}
	setSchedulePaused(
		actor: AuthenticatedActor,
		input: { scheduleId: string; expectedVersion: number; paused: boolean },
	): Schedule {
		if (typeof input.paused !== "boolean")
			throw new Error("Invalid pause state");
		return this.#setState(actor, input, input.paused, false);
	}
	archive(
		actor: AuthenticatedActor,
		input: { scheduleId: string; expectedVersion: number },
	): Schedule {
		return this.#setState(actor, input, true, true);
	}
	#setState(
		actor: AuthenticatedActor,
		input: { scheduleId: string; expectedVersion: number },
		paused: boolean,
		archived: boolean,
	) {
		this.options.maintenance.admit("schedule");
		return this.options.store.settingsTransaction(() => {
			const row = this.#change(actor, input);
			if (!paused) {
				this.#assert(actor, row.taskTemplate.projectId);
				this.#validate(row.taskTemplate);
				row.actor = actor;
			}
			row.paused = paused;
			row.archived = archived;
			row.version++;
			row.through = Math.max(row.through, minuteAt(this.#now()));
			this.options.store.saveSchedule(row);
			return row;
		});
	}
	async tickSchedules(now: number): Promise<OccurrenceResult[]> {
		const { store, maintenance, tasks } = this.options;
		const minute = minuteAt(now);
		return store.settingsTransaction(() => {
			if (maintenance.status().mode !== "normal") return [];
			const results: OccurrenceResult[] = [];
			for (const row of store.schedules()) {
				if (row.paused || row.archived || minute <= row.through) continue;
				const cron = parseCron(row.cron);
				const base = {
					scheduleId: row.scheduleId,
					scheduleVersion: row.version,
				};
				const record = (value: OccurrenceResult) => {
					store.recordOccurrence(value);
					results.push(value);
					row.lastOutcome = value;
					if (value.status === "dispatched") row.lastRun = value;
					else row.lastSkip = value;
				};
				const missed = cron.previous(minute);
				if (missed !== undefined && missed > row.through)
					record({
						...base,
						status: "skipped",
						reason: "missed intervals skipped",
						scheduledAtUtc: utc(missed),
						missedAfterUtc: utc(row.through),
					});
				if (cron.matches(new Date(minute))) {
					const scheduledAtUtc = utc(minute);
					const previous = row.lastRun?.taskId;
					const task = previous && store.getTask(previous);
					if (!this.#eligible(row))
						record({
							...base,
							scheduledAtUtc,
							status: "blocked",
							reason: "authority or enrollment changed",
						});
					else if (task && !terminal.has(task.state))
						record({
							...base,
							scheduledAtUtc,
							status: "skipped",
							reason: "prior task nonterminal",
							taskId: task.id,
						});
					else {
						const started = tasks.submitScheduleTask(
							row.taskTemplate,
							`${row.scheduleId}:${scheduledAtUtc}`,
						);
						record({
							...base,
							scheduledAtUtc,
							status: "dispatched",
							taskId: started.id,
						});
					}
				}
				row.through = minute;
				store.saveSchedule(row);
			}
			return results;
		});
	}
}
