import { randomUUID } from "node:crypto";
import type { Task, TaskSubmission } from "./contracts.js";
import type { ProjectRegistry } from "./projects.js";
import type { FactoryStore } from "./store.js";

function text(value: unknown, label: string, max: number): string {
	if (
		typeof value !== "string" ||
		!value.trim() ||
		value.length > max ||
		value.includes("\0")
	)
		throw new Error(`Invalid ${label}`);
	return value;
}

function validate(
	input: TaskSubmission,
	registry: ProjectRegistry,
): TaskSubmission {
	const projectId = text(input?.projectId, "project ID", 100);
	if (!registry.project(projectId)) throw new Error("Unknown project");
	const title = text(input.title, "task title", 256);
	const request = text(input.request, "task request", 24_000);
	if (
		!input.source ||
		(input.source.kind !== "manual" && input.source.kind !== "cli")
	)
		throw new Error("Invalid task source");
	const externalId = text(input.source.externalId, "source external ID", 256);
	if (
		input.priority !== undefined &&
		(!Number.isSafeInteger(input.priority) ||
			input.priority < -100 ||
			input.priority > 100)
	)
		throw new Error("Invalid task priority");
	return {
		projectId,
		title,
		request,
		source: { kind: input.source.kind, externalId },
		priority: input.priority,
	};
}

export interface TaskServiceOptions {
	store: FactoryStore;
	registry: ProjectRegistry;
	now?: () => number;
}

export class TaskService {
	constructor(private readonly options: TaskServiceOptions) {}

	submitTask(input: TaskSubmission): Task {
		const submission = validate(input, this.options.registry);
		const charter = this.options.registry.project(submission.projectId);
		if (!charter) throw new Error("Unknown project");
		return this.options.store.submitTask(
			{
				id: randomUUID(),
				...submission,
				state: "queued",
				createdAt: (this.options.now ?? Date.now)(),
				version: 0,
				charterVersion: charter.version,
			},
			(this.options.now ?? Date.now)(),
		);
	}
}

export function createTaskService(options: TaskServiceOptions): TaskService {
	return new TaskService(options);
}

/** Common intake entry point; callers retain the service that scopes its registry and store. */
export function submitTask(input: TaskSubmission, service: TaskService): Task {
	return service.submitTask(input);
}
