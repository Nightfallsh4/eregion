import type { AuthenticatedActor, Task } from "./contracts.js";
import { chatDigest } from "./conversations.js";
import type { ProjectRegistry } from "./projects.js";
import { STATIC_WEB_RECIPE } from "./project-recipes.js";
import type {
	ProjectProvisioningService,
	RequestProject,
} from "./provisioning.js";
import type { RepoPlanService } from "./repo-plan.js";
import type { FactoryStore } from "./store.js";
import type { TaskService } from "./tasks.js";

export interface StartChatTask {
	threadId: string;
	briefVersion: number;
	submissionId: string;
}

export function createChatCommands(options: {
	store: FactoryStore;
	registry: ProjectRegistry;
	operatorId: string;
	tasks: TaskService;
	repoPlans: RepoPlanService;
	provisioning?: ProjectProvisioningService;
	now?: () => number;
}) {
	const {
		store,
		registry,
		operatorId,
		tasks,
		repoPlans,
		now = Date.now,
	} = options;
	return {
		projectRecipes: options.provisioning ? [STATIC_WEB_RECIPE] : [],
		requestProject(actor: AuthenticatedActor, input: RequestProject) {
			if (!options.provisioning)
				throw new Error("Managed project provisioning is not enrolled");
			return options.provisioning.requestProject(actor, input);
		},
		startTask(actor: AuthenticatedActor, input: StartChatTask): Task {
			if (actor.role !== "operator" || actor.id !== operatorId)
				throw new Error("Operator authentication required");
			if (!Number.isSafeInteger(input.briefVersion) || input.briefVersion <= 0)
				throw new Error("Invalid brief version");
			const { threadId, briefVersion, submissionId } = input;
			const chat = store.conversations;
			const result = chat.idempotent<{ task: Task } | { blocked: string }>(
				actor,
				submissionId,
				["start", threadId, briefVersion],
				() => {
					const brief = chat.startBrief(actor, threadId, briefVersion);
					const block = (reason: string) => {
						chat.recordStartBlock(brief.threadId, reason, now());
						return { blocked: reason };
					};
					const charter = registry.project(brief.projectId);
					if (
						!charter?.actions.includes("create-branch") ||
						brief.repoIds.some(
							(repoId) => !registry.allowsRepo(brief.projectId, repoId),
						)
					)
						return block(
							"Start blocked: the brief is outside the current project charter",
						);
					if (!brief.repoIds.length)
						return block(
							"Start blocked: select the exact repository or repositories in a new brief before starting",
						);
					const recipes = (charter.integrationRecipes ?? []).filter(
						(r) =>
							r.repoIds.length === brief.repoIds.length &&
							r.repoIds.every((repoId) => brief.repoIds.includes(repoId)),
					);
					if (recipes.length !== 1)
						return block(
							"Start blocked: enroll exactly one trusted verification recipe for the selected repositories, then save a new brief version",
						);
					const [recipe] = recipes;
					const task = tasks.submitChatTask(
						brief,
						`chat:${chatDigest([actor.id, threadId, briefVersion])}`,
					);
					const parent = repoPlans.attachChatBrief(task, brief, recipe.id);
					chat.linkTask(threadId, briefVersion, parent.id, now());
					return { task: parent };
				},
			);
			if ("blocked" in result) throw new Error(result.blocked);
			return result.task;
		},
	};
}
export type ChatCommands = ReturnType<typeof createChatCommands>;
