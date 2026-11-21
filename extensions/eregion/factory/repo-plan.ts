import type {
	AcceptanceScenario,
	AuthenticatedActor,
	ParentTask,
	RepoPlan,
	RepoRunKey,
	Task,
	TaskBrief,
	TaskId,
} from "./contracts.js";
import { recipeBinding, type ProjectRegistry } from "./projects.js";
import {
	isFactoryWorkflow,
	type FactoryWorkflowId,
} from "./workflow-policy.js";
import type { FactoryStore, TaskJobSpec } from "./store.js";

function text(value: unknown, label: string, maximum: number): string {
	if (
		typeof value !== "string" ||
		!value.trim() ||
		value.length > maximum ||
		value.includes("\0")
	)
		throw new Error(`Invalid ${label}`);
	return value;
}

function repoId(value: unknown, label: string): string {
	const id = text(value, label, 100);
	if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw new Error(`Invalid ${label}`);
	return id;
}

function validateAcceptance(
	value: AcceptanceScenario,
	jobIds: ReadonlySet<string>,
): AcceptanceScenario {
	if (!value || typeof value !== "object" || !Array.isArray(value.repoIds))
		throw new Error("Invalid acceptance scenario");
	const repoIds = value.repoIds.map((id) =>
		repoId(id, "acceptance repository"),
	);
	if (
		repoIds.length === 0 ||
		repoIds.length !== jobIds.size ||
		new Set(repoIds).size !== repoIds.length ||
		repoIds.some((id) => !jobIds.has(id))
	)
		throw new Error("Acceptance scenario must name every planned repository");
	return {
		scenario: text(value.scenario, "acceptance scenario", 4096),
		repoIds,
	};
}

export function validatePlan(
	plan: RepoPlan,
	permitted: ReadonlySet<string>,
): RepoPlan {
	if (!plan || typeof plan !== "object" || !Array.isArray(plan.jobs))
		throw new Error("Invalid repository plan");
	if (plan.jobs.length < 1 || plan.jobs.length > 20)
		throw new Error("Repository plan must have between one and twenty jobs");
	const jobs = plan.jobs.map((job) => {
		if (!job || typeof job !== "object" || !Array.isArray(job.dependsOn))
			throw new Error("Invalid repository job");
		const id = repoId(job.repoId, "repository ID");
		if (!permitted.has(id))
			throw new Error("Repository is outside the project charter");
		const dependsOn = job.dependsOn.map((dependency) =>
			repoId(dependency, "repository dependency"),
		);
		if (new Set(dependsOn).size !== dependsOn.length || dependsOn.includes(id))
			throw new Error("Invalid repository dependency");
		if (job.workflow !== undefined && !isFactoryWorkflow(job.workflow))
			throw new Error("Unknown repository workflow");
		return {
			repoId: id,
			request: text(job.request, "repository request", 24_000),
			dependsOn,
			workflow: job.workflow,
		};
	});
	const ids = new Set(jobs.map((job) => job.repoId));
	if (ids.size !== jobs.length)
		throw new Error("Repository plan has duplicate jobs");
	for (const job of jobs) {
		if (job.dependsOn.some((dependency) => !ids.has(dependency)))
			throw new Error("Repository dependency is not in the plan");
	}
	const visiting = new Set<string>();
	const visited = new Set<string>();
	const byRepo = new Map(jobs.map((job) => [job.repoId, job]));
	const visit = (id: string): void => {
		if (visiting.has(id))
			throw new Error("Repository plan has a dependency cycle");
		if (visited.has(id)) return;
		visiting.add(id);
		for (const dependency of byRepo.get(id)?.dependsOn ?? []) visit(dependency);
		visiting.delete(id);
		visited.add(id);
	};
	for (const job of jobs) visit(job.repoId);
	return { jobs, acceptance: validateAcceptance(plan.acceptance, ids) };
}

export interface RepoPlanServiceOptions {
	store: FactoryStore;
	registry: ProjectRegistry;
	prepareJob: (
		projectId: string,
		repoId: string,
		request: string,
		workflow?: FactoryWorkflowId,
	) => TaskJobSpec | null;
	now?: () => number;
}

export class RepoPlanService {
	constructor(private readonly options: RepoPlanServiceOptions) {}

	attachRepoPlan(
		taskId: TaskId,
		plan: RepoPlan,
		actor: AuthenticatedActor,
		recipeId?: string,
	): ParentTask {
		if (actor.role !== "project-manager")
			throw new Error("Only the Project Manager may attach a repository plan");
		const task = this.options.store.getTask(taskId);
		if (!task) throw new Error("Unknown task");
		const charter = this.options.registry.project(task.projectId);
		if (
			!charter ||
			(charter.version !== task.charterVersion &&
				task.source.kind !== "improvement")
		)
			throw new Error("Project charter changed before repository planning");
		const normalized = validatePlan(
			plan,
			new Set(charter.repos.map((repo) => repo.id)),
		);
		if (
			normalized.jobs.some(
				(job) => !this.options.registry.allowsRepo(task.projectId, job.repoId),
			)
		)
			throw new Error("Repository is outside the project charter");
		const recipe = recipeId
			? this.options.registry.recipe(task.projectId, recipeId)
			: undefined;
		if (
			recipeId &&
			(!recipe ||
				actor.id !== `project-manager:${task.projectId}` ||
				normalized.acceptance.scenario !== recipe.scenario ||
				recipe.repoIds.length !== normalized.jobs.length ||
				normalized.jobs.some(({ repoId }) => !recipe.repoIds.includes(repoId)))
		)
			throw new Error(
				"Repository plan lacks a matching enrolled integration recipe",
			);
		if (
			task.repoIds &&
			normalized.jobs.some(({ repoId }) => !task.repoIds?.includes(repoId))
		)
			throw new Error("Repository plan exceeds the task's repo hints");
		const specs = normalized.jobs.map((job) => {
			if (job.workflow && task.workflow && job.workflow !== task.workflow)
				throw new Error("Repository workflow conflicts with task hint");
			const spec = this.options.prepareJob(
				task.projectId,
				job.repoId,
				job.request,
				job.workflow ?? task.workflow,
			);
			if (!spec || spec.repoId !== job.repoId)
				throw new Error("Repository is not currently enrolled for execution");
			return spec;
		});
		return this.options.store.attachRepoPlan(
			taskId,
			normalized,
			specs,
			(this.options.now ?? Date.now)(),
			recipe && recipeBinding(recipe),
			charter.version,
		);
	}

	/** Coordinator-owned PM admission for an operator-confirmed brief. This
	 * deterministic plan delegates only the selected repos, never model text
	 * as an authorization, and still uses the canonical PM recipe checks. */
	attachChatBrief(task: Task, brief: TaskBrief, recipeId: string): ParentTask {
		const recipe = this.options.registry.recipe(task.projectId, recipeId);
		if (
			!recipe ||
			task.projectId !== brief.projectId ||
			task.chatBrief?.threadId !== brief.threadId ||
			task.chatBrief.version !== brief.version
		)
			throw new Error("Brief and enrolled repository plan no longer match");
		const request = `${brief.request}\n\nProduct acceptance criteria (not the verification recipe):\n${brief.acceptanceCriteria.map((item) => `- ${item}`).join("\n")}`;
		return this.attachRepoPlan(
			task.id,
			{
				jobs: brief.repoIds.map((repoId) => ({
					repoId,
					request,
					dependsOn: [],
					workflow: brief.workflow,
				})),
				acceptance: { repoIds: brief.repoIds, scenario: recipe.scenario },
			},
			{ role: "project-manager", id: `project-manager:${task.projectId}` },
			recipeId,
		);
	}

	readyRepoJobs(taskId: TaskId): RepoRunKey[] {
		return this.options.store.readyRepoJobs(taskId).map((job) => job.key);
	}
}

export function createRepoPlanService(
	options: RepoPlanServiceOptions,
): RepoPlanService {
	return new RepoPlanService(options);
}

export function attachRepoPlan(
	service: RepoPlanService,
	taskId: TaskId,
	plan: RepoPlan,
	actor: AuthenticatedActor,
): ParentTask {
	return service.attachRepoPlan(taskId, plan, actor);
}

export function readyRepoJobs(
	service: RepoPlanService,
	taskId: TaskId,
): RepoRunKey[] {
	return service.readyRepoJobs(taskId);
}
