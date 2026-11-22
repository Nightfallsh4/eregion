import type {
	AuthenticatedActor,
	DecisionInput,
	DecisionRequest,
	DecisionScope,
	RequestId,
	RepoPlan,
	ParentTask,
	Task,
	TaskId,
} from "./contracts.js";
import type { FactoryModelProvider, ModelRole } from "./model-provider.js";
import type { ProjectRegistry } from "./projects.js";
import { validatePlan, type RepoPlanService } from "./repo-plan.js";
import type { FactoryStore } from "./store.js";
import { selectFactoryWorkflow, type TaskClass } from "./workflow-policy.js";

export type TriageProposal =
	| { kind: "repo_plan"; plan: RepoPlan; recipeId: string }
	| { kind: "dispatch"; workflow: string; executor?: string }
	| {
			kind: "dispatch";
			taskClass: TaskClass;
			interactive?: boolean;
			preview?: boolean;
			executor?: string;
	  }
	| { kind: "answer"; answer: string }
	| { kind: "escalate"; reason: string }
	| { kind: "block"; reason: string };
export type ManagerRecommendation =
	| { kind: "answer"; answer: string }
	| {
			kind: "escalate";
			options: string[];
			recommendation: string;
			costOfWaiting: string;
	  }
	| { kind: "block"; reason: string };
export interface ManagerContext {
	role: "project-manager" | "first-mate";
	task: Pick<
		Task,
		| "id"
		| "projectId"
		| "title"
		| "request"
		| "charterVersion"
		| "workflow"
		| "repoIds"
	>;
	project?: {
		id: string;
		productContext: string;
		goals: string[];
		workflows: string[];
		actions: string[];
		repoIds?: string[];
		recipes?: { id: string; repoIds: string[]; scenario: string }[];
	};
	intent?: {
		version: number;
		standingPreferences: string[];
		priorities: Record<string, number>;
	};
}
export type ManagerProvider = (
	context: ManagerContext,
) => Promise<TriageProposal | ManagerRecommendation>;

function replyText(value: unknown, label: string, max = 8_192): string {
	if (
		typeof value !== "string" ||
		!value.trim() ||
		value.length > max ||
		value.includes("\0")
	)
		throw new Error(`Invalid ${label}`);
	return value;
}

function replyRecord(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Invalid manager reply");
	return value as Record<string, unknown>;
}

function optionalText(value: unknown, label: string): string | undefined {
	return value === undefined ? undefined : replyText(value, label);
}

function optionalBoolean(value: unknown, label: string): boolean | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") throw new Error(`Invalid ${label}`);
	return value;
}

/** Strictly narrow untrusted coordinator output before a manager sees it. */
export function validateModelManagerReply(
	role: Exclude<ModelRole, "improvement">,
	value: unknown,
	permittedRepos: string[] = [],
): TriageProposal | ManagerRecommendation {
	const reply = replyRecord(value);
	const kind = replyText(reply.kind, "manager reply kind", 40);
	if (role === "project-manager") {
		if (kind === "repo_plan")
			return {
				kind,
				plan: validatePlan(reply.plan as RepoPlan, new Set(permittedRepos)),
				recipeId: replyText(reply.recipeId, "recipe ID", 100),
			};
		if (kind === "dispatch") {
			const workflow = optionalText(reply.workflow, "workflow");
			if (workflow)
				return {
					kind,
					workflow,
					executor: optionalText(reply.executor, "executor"),
				};
			const taskClass = reply.taskClass;
			if (
				taskClass === "focused" ||
				taskClass === "independent-tests" ||
				taskClass === "independent-review"
			)
				return {
					kind,
					taskClass,
					interactive: optionalBoolean(reply.interactive, "interactive"),
					preview: optionalBoolean(reply.preview, "preview"),
					executor: optionalText(reply.executor, "executor"),
				};
			throw new Error("Project Manager dispatch requires an enrolled workflow");
		}
		if (kind === "answer")
			return { kind, answer: replyText(reply.answer, "answer") };
		if (kind === "escalate")
			return { kind, reason: replyText(reply.reason, "escalation reason") };
		if (kind === "block")
			return { kind, reason: replyText(reply.reason, "block reason") };
		throw new Error("Invalid Project Manager reply kind");
	}
	if (kind === "answer")
		return { kind, answer: replyText(reply.answer, "answer") };
	if (kind === "block")
		return { kind, reason: replyText(reply.reason, "block reason") };
	if (
		kind === "escalate" &&
		Array.isArray(reply.options) &&
		reply.options.length > 0 &&
		reply.options.length <= 20
	)
		return {
			kind,
			options: reply.options.map((option) =>
				replyText(option, "option", 1_024),
			),
			recommendation: replyText(reply.recommendation, "recommendation"),
			costOfWaiting: replyText(reply.costOfWaiting, "cost of waiting"),
		};
	throw new Error("Invalid First Mate reply");
}

/** Build the stock provider from the owner-enrolled transport, never task text. */
export function createModelBackedManagerProvider(
	provider: FactoryModelProvider,
	signal?: AbortSignal,
	profile?: (
		context: ManagerContext,
	) => import("./agent-catalog.js").PinnedAgentProfile | undefined,
): ManagerProvider {
	return async (context) =>
		provider.complete(
			context.role,
			{
				...context,
				replyFormat:
					context.role === "project-manager"
						? '{"kind":"dispatch","workflow":"<enrolled workflow>"}, {"kind":"block","reason":"<reason>"}, or for a multi-repo task with an enrolled recipe {"kind":"repo_plan","recipeId":"<enrolled recipe>","plan":{"jobs":[{"repoId":"…","request":"…","dependsOn":[],"workflow":"<optional enrolled workflow>"}],"acceptance":{"scenario":"<enrolled scenario>","repoIds":["…"]}}}'
						: '{"kind":"answer","answer":"<answer>"}, {"kind":"block","reason":"<reason>"}, or {"kind":"escalate","options":["<option>"],"recommendation":"<option>","costOfWaiting":"<cost>"}',
			},
			(input) =>
				validateModelManagerReply(
					context.role,
					input,
					context.project?.repoIds,
				),
			signal,
			profile?.(context),
			{
				taskId: context.task.id,
				jobId: context.task.id,
				attempt: 1,
				phaseId: "task-triage",
			},
		);
}
export interface ManagerServiceOptions {
	store: FactoryStore;
	registry: ProjectRegistry;
	provider: ManagerProvider;
	repoPlans?: RepoPlanService;
	now?: () => number;
}

export class ManagerService {
	private readonly consumedRetries = new Set<string>();
	constructor(private readonly options: ManagerServiceOptions) {}

	async triageTask(taskId: TaskId): Promise<TriageProposal> {
		const task = this.task(taskId);
		const charter = this.options.registry.project(task.projectId);
		if (!charter) throw new Error("Unknown project");
		const proposal = await this.options.provider({
			role: "project-manager",
			task: this.taskProjection(task),
			project: {
				id: charter.id,
				productContext: charter.productContext,
				goals: charter.goals,
				workflows: charter.workflows,
				actions: charter.actions,
				repoIds:
					"sourceId" in task.source
						? [task.source.repoId]
						: (task.repoIds ?? charter.repos.map(({ id }) => id)),
				recipes:
					"sourceId" in task.source
						? undefined
						: charter.integrationRecipes?.map(({ id, repoIds, scenario }) => ({
								id,
								repoIds,
								scenario,
							})),
			},
		});
		if (!this.isTriageProposal(proposal))
			throw new Error("Invalid Project Manager proposal");
		if (proposal.kind === "dispatch") {
			const selected = selectFactoryWorkflow(
				task.charterVersion === 0 && task.source.kind === "improvement"
					? { ...task, charterVersion: charter.version }
					: task,
				charter,
				proposal,
			);
			if (typeof selected !== "string") throw new Error(selected.reason);
		}
		return proposal;
	}

	async resolveEscalation(
		requestId: RequestId,
	): Promise<ManagerRecommendation> {
		const request = this.options.store.getDecision(requestId);
		if (!request) throw new Error("Unknown escalation");
		const task = this.task(request.scope.taskId);
		const proposal = await this.options.provider({
			role: "first-mate",
			task: this.taskProjection(task),
			intent: this.options.registry.intent,
		});
		if (!this.isRecommendation(proposal))
			throw new Error("Invalid First Mate recommendation");
		return proposal;
	}

	validateFirstMate(proposal: unknown): ManagerRecommendation {
		if (!this.isRecommendation(proposal))
			throw new Error("First Mate cannot select a workflow");
		return proposal;
	}

	attachRepoPlan(
		taskId: TaskId,
		plan: RepoPlan,
		actor: AuthenticatedActor,
	): ParentTask {
		if (!this.options.repoPlans)
			throw new Error("Repository planning is not configured");
		return this.options.repoPlans.attachRepoPlan(taskId, plan, actor);
	}

	requestDecision(
		input: DecisionInput,
		actor: AuthenticatedActor,
	): DecisionRequest {
		if (
			input.kind === "permission" &&
			input.payload.operation === "design_signoff"
		)
			throw new Error("Only the worker checkpoint can request design sign-off");
		if (actor.id !== input.requester.id || actor.role !== input.requester.role)
			throw new Error("Decision requester identity mismatch");
		if (actor.role === "operator") {
			if (
				input.kind !== "clarification" ||
				!["first-mate", "project-manager"].includes(input.assignee)
			)
				throw new Error("Operator questions must target a manager");
		} else if (["first-mate", "project-manager"].includes(actor.role)) {
			if (input.assignee !== "operator")
				throw new Error("Managers may request only operator decisions");
			if (
				input.kind === "permission" &&
				input.payload.operation === "add_one_retry" &&
				!input.scope.jobId
			)
				throw new Error("Retry permission must name one job");
		} else throw new Error("Actor cannot request a routed decision");
		return this.options.store.openDecision(input);
	}

	consumeRetry(requestId: string, scope: DecisionScope, now: number): boolean {
		const request = this.options.store.getDecision(requestId);
		if (
			!request ||
			this.consumedRetries.has(requestId) ||
			now >= request.expiresAt
		)
			return false;
		if (
			request.kind !== "permission" ||
			request.payload.operation !== "add_one_retry"
		)
			return false;
		if (request.resolution?.decision.action !== "approve") return false;
		if (
			request.scope.projectId !== scope.projectId ||
			request.scope.taskId !== scope.taskId ||
			request.scope.repoId !== scope.repoId ||
			request.scope.jobId !== scope.jobId
		)
			return false;
		this.consumedRetries.add(requestId);
		return true;
	}

	private task(id: TaskId): Task {
		const task = this.options.store.getTask(id);
		if (!task) throw new Error("Unknown task");
		return task;
	}
	private taskProjection(task: Task): ManagerContext["task"] {
		return {
			id: task.id,
			projectId: task.projectId,
			title: task.title,
			request: task.request,
			charterVersion: task.charterVersion,
			workflow: task.workflow,
			repoIds: task.repoIds,
		};
	}
	private isTriageProposal(value: unknown): value is TriageProposal {
		return Boolean(
			value &&
				typeof value === "object" &&
				["dispatch", "repo_plan", "answer", "escalate", "block"].includes(
					(value as { kind?: string }).kind ?? "",
				),
		);
	}
	private isRecommendation(value: unknown): value is ManagerRecommendation {
		return Boolean(
			value &&
				typeof value === "object" &&
				["answer", "escalate", "block"].includes(
					(value as { kind?: string }).kind ?? "",
				),
		);
	}
}

export function triageTask(
	service: ManagerService,
	taskId: TaskId,
): Promise<TriageProposal> {
	return service.triageTask(taskId);
}
export function resolveEscalation(
	service: ManagerService,
	requestId: RequestId,
): Promise<ManagerRecommendation> {
	return service.resolveEscalation(requestId);
}
