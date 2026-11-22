import { createHash, randomUUID } from "node:crypto";
import type {
	IntakeOutcome,
	SourceBinding,
	SourceEvent,
	Task,
	TaskBrief,
	TaskSubmission,
} from "./contracts.js";
import type { ProjectRegistry } from "./projects.js";
import type { FactoryStore } from "./store.js";
import { PROJECT_BACKLOG_CAP } from "./source-budget.js";
import { isFactoryWorkflow } from "./workflow-policy.js";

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
	allowsRepo?: TaskServiceOptions["allowsRepo"],
	scheduled = false,
): TaskSubmission {
	const projectId = text(input?.projectId, "project ID", 100);
	const charter = registry.project(projectId);
	if (!charter) throw new Error("Unknown project");
	const title = text(input.title, "task title", 256);
	const request = text(input.request, "task request", 24_000);
	if (
		!input.source ||
		(scheduled
			? input.source.kind !== "schedule"
			: input.source.kind !== "manual" && input.source.kind !== "cli")
	)
		throw new Error("Invalid task source");
	const externalId = text(input.source.externalId, "source external ID", 256);
	if (
		input.workflow !== undefined &&
		(!isFactoryWorkflow(input.workflow) ||
			(!charter.workflows.includes(input.workflow) &&
				!(
					input.workflow === "pbt-interactive" &&
					charter.workflows.includes("pbt")
				)))
	)
		throw new Error("Workflow is not enrolled in this project");
	const { repoIds } = input;
	if (
		repoIds !== undefined &&
		(!Array.isArray(repoIds) ||
			!repoIds.length ||
			repoIds.length > 20 ||
			new Set(repoIds).size !== repoIds.length ||
			repoIds.some(
				(id) =>
					typeof id !== "string" ||
					!registry.allowsRepo(projectId, id) ||
					allowsRepo?.(projectId, id) === false,
			))
	)
		throw new Error("Repository hint is not enrolled in this project");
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
		source: {
			kind: scheduled
				? "schedule"
				: input.source.kind === "cli"
					? "cli"
					: "manual",
			externalId,
		},
		priority: input.priority,
		repoIds: repoIds && [...repoIds].sort(),
		workflow: input.workflow,
	};
}

export interface TaskServiceOptions {
	store: FactoryStore;
	registry: ProjectRegistry;
	allowsRepo?: (projectId: string, repoId: string) => boolean;
	now?: () => number;
}

export class TaskService {
	constructor(private readonly options: TaskServiceOptions) {}

	recordIgnoredSource(sourceId: string): void {
		this.options.store.recordSourceDiscard(sourceId, "ignored");
	}

	admitSourceEvent(event: SourceEvent, now: number): IntakeOutcome {
		const {
			binding,
			providerEventId,
			itemId,
			threadId,
			title,
			text: context,
			eventClass,
			timestamp,
			url,
		} = event;
		const { registry, store } = this.options;
		const charter = registry.project(binding.projectId);
		if (!charter || !registry.allowsSource(binding))
			return { outcome: "ignored" };
		const identity =
			binding.kind === "github"
				? [
						binding.sourceId,
						binding.github.installationId,
						binding.github.repositoryId,
					]
				: [binding.sourceId, binding.repoId];
		return store.admitSourceTask(
			{
				id: randomUUID(),
				projectId: binding.projectId,
				title,
				request: binding.request,
				workflow: binding.workflow,
				state: "queued",
				version: 0,
				createdAt: now,
				charterVersion: charter.version,
				source: {
					kind: binding.kind,
					sourceId: binding.sourceId,
					repoId: binding.repoId,
					externalId: digest([...identity, itemId]),
					routingDigest: sourceRoutingDigest(binding),
				},
				sourceContext: { text: context, eventClass, timestamp, url, threadId },
			},
			digest([
				binding.kind,
				binding.projectId,
				binding.repoId,
				...identity,
				providerEventId,
			]),
			now,
			binding.ratePerMinute,
			charter.externalBacklogLimit ?? PROJECT_BACKLOG_CAP,
		);
	}

	submitChatTask(
		brief: TaskBrief,
		externalId: string,
		selfUpdate?: Task["selfUpdate"],
	): Task {
		return this.persistTask(
			{ ...brief, source: { kind: "manual", externalId } },
			{
				acceptanceCriteria: brief.acceptanceCriteria,
				chatBrief: { threadId: brief.threadId, version: brief.version },
				selfUpdate,
			},
		);
	}

	submitTask(input: TaskSubmission): Task {
		return this.persistTask(input);
	}

	validateScheduleTemplate(
		template: Omit<TaskSubmission, "source" | "priority">,
	) {
		const { registry, allowsRepo } = this.options;
		const charter = registry.project(template.projectId);
		if (!charter?.actions.includes("create-branch"))
			throw new Error("Project charter does not allow ordinary task starts");
		const eligible = charter.repos.filter(
			({ id }) => allowsRepo?.(template.projectId, id) !== false,
		);
		const repoIds = template.repoIds ?? eligible.map(({ id }) => id);
		if (repoIds.length !== 1)
			throw new Error(
				"Select exactly one enrolled repository for scheduled work",
			);
		const { source: _, ...validated } = validate(
			{
				...template,
				repoIds,
				source: { kind: "schedule", externalId: "validation" },
			},
			registry,
			allowsRepo,
			true,
		);
		return validated;
	}

	submitScheduleTask(
		template: Omit<TaskSubmission, "source" | "priority">,
		externalId: string,
	): Task {
		return this.persistTask(
			{
				...this.validateScheduleTemplate(template),
				source: { kind: "schedule", externalId },
			},
			undefined,
			true,
		);
	}

	private persistTask(
		input: TaskSubmission,
		context?: Pick<Task, "acceptanceCriteria" | "chatBrief" | "selfUpdate">,
		scheduled = false,
	): Task {
		const submission = validate(
			input,
			this.options.registry,
			this.options.allowsRepo,
			scheduled,
		);
		const charter = this.options.registry.project(submission.projectId);
		if (!charter) throw new Error("Unknown project");
		return this.options.store.submitTask(
			{
				id: randomUUID(),
				...submission,
				...context,
				state: "queued",
				createdAt: (this.options.now ?? Date.now)(),
				version: 0,
				charterVersion: charter.version,
			},
			(this.options.now ?? Date.now)(),
		);
	}
}

function digest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function sourceRoutingDigest(binding: SourceBinding): string {
	return digest(binding);
}

export function createTaskService(options: TaskServiceOptions): TaskService {
	return new TaskService(options);
}

/** Common intake entry point; callers retain the service that scopes its registry and store. */
export function submitTask(input: TaskSubmission, service: TaskService): Task {
	return service.submitTask(input);
}
