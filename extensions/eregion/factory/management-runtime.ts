import { createHash } from "node:crypto";
import type {
	AuthenticatedActor,
	DecisionRequest,
	ManagerEscalation,
	ManagerRole,
	OperatorQuestion,
	PortfolioRecommendation,
	Task,
} from "./contracts.js";
import { validAnswers, validQuestions } from "./contracts.js";
import {
	createModelBackedManagerProvider,
	ManagerService,
	type TriageProposal,
} from "./managers.js";
import type { FactoryModelProvider } from "./model-provider.js";
import type { ProjectRegistry } from "./projects.js";
import type { FactoryStore } from "./store.js";
import { record } from "./files.js";
import {
	chatText,
	type BriefProposal,
	type NewProjectProposal,
	type ConversationStore,
} from "./conversations.js";

export interface ManagementRuntimeOptions {
	store: FactoryStore;
	registry: ProjectRegistry;
	provider: FactoryModelProvider;
	operatorId: string;
	displaySecrets?: readonly string[];
	managedProjects?: boolean;
	signal?: AbortSignal;
	now?: () => number;
}

function key(...binding: unknown[]): string {
	return createHash("sha256").update(JSON.stringify(binding)).digest("hex");
}
function text(input: unknown, max = 2048): string {
	if (
		typeof input !== "string" ||
		!input.trim() ||
		input.length > max ||
		input.includes("\0")
	)
		throw new Error("Invalid manager reply text");
	return input;
}
function list(input: unknown): string[] {
	if (!Array.isArray(input) || !input.length || input.length > 20)
		throw new Error("Invalid escalation list");
	return input.map((item) => text(item, 1024));
}

const fallback =
	"Manager could not give a safe answer; operator input is required";
const blocked: TriageProposal = {
	kind: "block",
	reason: "Project Manager did not provide an admissible plan",
};
const turnMs = 32_000;

type RouteReply = {
	answers?: Record<string, string>;
	escalation?: ManagerEscalation;
	reason: string;
};
function validateRoute(
	request: Extract<DecisionRequest, { kind: "clarification" }>,
	input: unknown,
): RouteReply {
	const reply = record(input);
	const questions = request.payload.questions;
	if (reply.kind === "answer" && validAnswers(questions, reply.answers))
		return {
			answers: reply.answers,
			reason: "Manager answered the scoped questions",
		};
	if (reply.kind === "block") return { reason: text(reply.reason) };
	if (reply.kind === "escalate") {
		const unresolvedQuestionIds = list(reply.unresolvedQuestionIds);
		if (
			new Set(unresolvedQuestionIds).size !== unresolvedQuestionIds.length ||
			unresolvedQuestionIds.some((id) => !questions.some((q) => q.id === id))
		)
			throw new Error("Escalation names an unknown question");
		const escalation = {
			unresolvedQuestionIds,
			proposal: text(reply.proposal),
			options: list(reply.options),
			recommendation: text(reply.recommendation),
			costOfWaiting: text(reply.costOfWaiting),
		};
		return { escalation, reason: "Manager escalated unresolved questions" };
	}
	throw new Error("Invalid routed manager reply");
}

export function createManagementRuntime({
	store,
	registry,
	provider,
	operatorId,
	displaySecrets,
	managedProjects,
	signal,
	now: clock = Date.now,
}: ManagementRuntimeOptions) {
	const managers = new ManagerService({
		store,
		registry,
		provider: createModelBackedManagerProvider(provider, signal),
	});
	const contextVersion = (projectId: string) =>
		key(registry.project(projectId), registry.intent);
	const triageKey = (task: Task) =>
		key(
			task.projectId,
			task.id,
			"admission",
			"project-manager",
			contextVersion(task.projectId),
		);

	async function turn<T>(
		id: string,
		now: number,
		invoke: () => Promise<T>,
		failed: T,
		apply?: (value: T, at: number) => void,
	): Promise<void> {
		if (signal?.aborted) return;
		const previous = store.managementTurn<T>(id);
		if (previous) {
			if (!previous.done && previous.deadline <= now)
				store.settleManagementTurn(id, undefined, now, failed, () =>
					apply?.(failed, now),
				);
			return;
		}
		const token = store.claimManagementTurn(id, now, now + turnMs);
		if (!token) return;
		let value: T;
		try {
			value = await invoke();
		} catch {
			value = failed;
		}
		const at = clock();
		store.settleManagementTurn(id, token, at, value, () => apply?.(value, at));
	}

	function route(
		request: Extract<DecisionRequest, { kind: "clarification" }>,
		role: ManagerRole,
		now: number,
	) {
		const { projectId, taskId } = request.scope;
		const charter = registry.project(projectId);
		const task = store.getTask(taskId);
		if (
			!charter ||
			task?.projectId !== projectId ||
			(request.scope.repoId &&
				!registry.allowsRepo(projectId, request.scope.repoId))
		)
			return;
		const version = contextVersion(projectId);
		const id = key(
			projectId,
			taskId,
			`${request.requestId}@${request.version}`,
			role,
			version,
		);
		const current = () => contextVersion(projectId) === version;
		const stale =
			task.charterVersion !== charter.version && task.charterVersion !== 0;
		return turn<RouteReply>(
			id,
			now,
			async () => {
				if (stale)
					return {
						reason: "Project charter changed; automatic routing stopped",
					};
				return provider.complete(
					role,
					{
						purpose:
							request.thread?.origin.kind === "operator"
								? "operator-question"
								: "workflow-clarification",
						project: {
							id: projectId,
							version: charter.version,
							goals: charter.goals,
							...(role === "project-manager"
								? { productContext: charter.productContext }
								: {}),
						},
						questions: request.payload.questions,
						...(role === "first-mate"
							? {
									intent: registry.intent,
									escalation: request.thread?.escalation,
								}
							: {}),
						replyFormat:
							'{"kind":"answer","answers":{"<question id>":"<answer>"}}, {"kind":"escalate","proposal":"…","unresolvedQuestionIds":["…"],"options":["…"],"recommendation":"…","costOfWaiting":"…"}, or {"kind":"block","reason":"…"}',
					},
					(reply) => validateRoute(request, reply),
					signal,
				);
			},
			{ reason: fallback },
			(reply, at) => {
				store.routeManagerDecision(
					request.requestId,
					request.version,
					operatorId,
					at,
					current()
						? reply
						: { reason: "Manager context changed; automatic routing stopped" },
				);
			},
		);
	}

	function portfolio() {
		const admissions = store.projectAdmissions();
		const busy = new Set(
			store.tasks("running").map(({ projectId }) => projectId),
		);
		const queued = store
			.tasks("queued")
			.filter(
				(task) =>
					!busy.has(task.projectId) &&
					(!("sourceId" in task.source) ||
						!store.sourceStatus(task.source.sourceId).paused),
			);
		const projects = [...registry.projects.keys()]
			.sort()
			.flatMap((projectId) => {
				const eligible = queued.filter(
					(task) => task.projectId === projectId,
				).length;
				return eligible
					? [
							{
								projectId,
								eligible,
								priority: registry.intent.priorities[projectId] ?? 0,
								lastAdmission: admissions.get(projectId) ?? 0,
							},
						]
					: [];
			});
		return {
			projects,
			id: key("portfolio", registry.intent.version, projects),
		};
	}

	function pretriage(task: Task, now: number): Promise<void> {
		return turn<TriageProposal>(
			triageKey(task),
			now,
			async () => {
				const charter = registry.project(task.projectId);
				return charter &&
					(task.charterVersion === 0 || task.charterVersion === charter.version)
					? managers.triageTask(task.id)
					: blocked;
			},
			blocked,
		);
	}

	async function discuss(
		claim: ReturnType<ConversationStore["claimTurns"]>[number],
	) {
		const { topic, turn, messages, brief } = claim;
		const charter = topic.projectId
			? registry.project(topic.projectId)
			: undefined;
		const revision = contextVersion(topic.projectId ?? "");
		let answer:
			| {
					text: string;
					proposal?: BriefProposal;
					newProject?: NewProjectProposal;
			  }
			| undefined;
		const mayDraftProject = Boolean(
			managedProjects &&
				turn.role === "first-mate" &&
				!topic.projectId &&
				!topic.taskId &&
				!store.provisionForThread(topic.id),
		);
		try {
			if (topic.projectId && !charter)
				throw new Error("Project no longer enrolled");
			answer = await provider.complete(
				turn.role,
				{
					purpose: "conversation-discussion",
					messages,
					brief,
					...(charter
						? {
								project: {
									id: charter.id,
									version: charter.version,
									productContext: chatText(
										charter.productContext,
										8192,
										displaySecrets,
									),
									goals: charter.goals
										.slice(0, 8)
										.map((goal) => chatText(goal, 4096, displaySecrets)),
									workflows: charter.workflows,
									repoIds:
										brief?.kind !== "new-project" && brief?.repoIds.length
											? brief.repoIds
											: charter.repos.map(({ id }) => id),
								},
							}
						: {
								projects: [...registry.projects.values()]
									.filter(({ actions }) => actions.includes("create-branch"))
									.slice(0, 50)
									.map(({ id, goals, repos }) => ({
										id,
										goals: goals
											.slice(0, 3)
											.map((goal) =>
												chatText(goal, 4096, displaySecrets).slice(0, 256),
											),
										repoIds: repos.map(({ id }) => id),
									})),
							}),
					replyFormat:
						'Return {"text":"operator-visible reply","proposal"?:{"projectId":"enrolled ID","repoIds":["explicitly selected repo ID"],"title":"…","request":"…","acceptanceCriteria":["…"],"workflow"?:"…"}}. Ask if scope is ambiguous. Never claim that discussion starts work. Do not include reasoning or secrets.' +
						(mayDraftProject
							? ' For an explicitly new offline static web app, use newProject instead of proposal: {"title":"…","request":"…","goals":["…"],"acceptanceCriteria":["…"]}. Only the operator can choose the recipe and start.'
							: ""),
				},
				(raw) => {
					const input = record(raw);
					let proposal: BriefProposal | undefined;
					if (input.proposal !== undefined && !topic.taskId) {
						const p = record(input.proposal);
						if (
							typeof p.projectId !== "string" ||
							!registry.project(p.projectId) ||
							(topic.projectId && topic.projectId !== p.projectId) ||
							!Array.isArray(p.repoIds) ||
							p.repoIds.some(
								(id) =>
									typeof id !== "string" ||
									!registry.allowsRepo(p.projectId as string, id),
							)
						)
							throw new Error("Draft is outside the enrolled scope");
						proposal = p as unknown as BriefProposal;
					}
					const newProject =
						mayDraftProject && !proposal && input.newProject !== undefined
							? (record(input.newProject) as unknown as NewProjectProposal)
							: undefined;
					return {
						text: chatText(input.text, 4096, displaySecrets),
						proposal,
						newProject,
					};
				},
				signal,
			);
			if (
				!signal?.aborted &&
				contextVersion(topic.projectId ?? "") === revision
			)
				store.conversations.settleTurn(claim, clock(), answer, displaySecrets);
		} catch {
			if (!signal?.aborted) store.conversations.settleTurn(claim, clock());
		}
	}

	return {
		askManager(
			input: OperatorQuestion,
			actor: AuthenticatedActor,
		): DecisionRequest {
			const task = store.getTask(input.taskId);
			if (
				actor.role !== "operator" ||
				actor.id !== operatorId ||
				!task ||
				!registry.project(task.projectId) ||
				!["first-mate", "project-manager"].includes(input.target) ||
				!/^[a-zA-Z0-9_-]{1,128}$/.test(input.submissionId) ||
				!validQuestions([{ id: "operator", text: input.question }])
			)
				throw new Error("Invalid scoped operator question");
			return store.openOperatorQuestion(input, actor, clock());
		},
		ready(task: Task): boolean {
			return store.managementTurn(triageKey(task))?.done === true;
		},
		async triage(task: Task): Promise<TriageProposal> {
			await pretriage(task, clock());
			return (
				store.managementTurn<TriageProposal>(triageKey(task))?.result ?? blocked
			);
		},
		recommendation(): PortfolioRecommendation | undefined {
			return (
				store.managementTurn<PortfolioRecommendation | null>(portfolio().id)
					?.result ?? undefined
			);
		},
		async tick(now: number): Promise<void> {
			const turns: (Promise<void> | undefined)[] = signal?.aborted
				? []
				: store.conversations.claimTurns(operatorId, now).map(discuss);
			for (const request of store.decisions()) {
				const stage = request.thread?.stage;
				if (
					request.kind === "clarification" &&
					request.status === "pending" &&
					request.expiresAt > now &&
					(stage === "first-mate" || stage === "project-manager")
				)
					turns.push(route(request, stage, now));
			}
			for (const job of store.jobs("failed")) {
				const charter = registry.project(job.key.projectId);
				if (
					!charter?.actions.includes("add_one_retry") ||
					!charter.retryCeiling ||
					(job.retryCount ?? 0) >= (job.retryCeiling ?? 0) ||
					(job.retryCount ?? 0) >= charter.retryCeiling ||
					!registry.allowsRepo(job.key.projectId, job.key.repoId)
				)
					continue;
				const version = contextVersion(job.key.projectId);
				const retryKey = (role: ManagerRole) =>
					key(
						job.key.projectId,
						job.key.taskId,
						`${job.key.jobId}@${job.version}`,
						role,
						version,
					);
				const projectTurn = store.managementTurn<string | null>(
					retryKey("project-manager"),
				);
				if (projectTurn?.done && projectTurn.result) continue;
				const role: ManagerRole = projectTurn?.done
					? "first-mate"
					: "project-manager";
				turns.push(
					turn<string | null>(
						retryKey(role),
						now,
						() =>
							provider.complete(
								role,
								{
									purpose: "retry-review",
									projectId: charter.id,
									workflow: job.options?.workflow,
									outcome: "known failed",
									retryCount: job.retryCount ?? 0,
									replyFormat:
										'{"kind":"request_permission","operation":"add_one_retry","reason":"…"} or {"kind":"block"}',
								},
								(reply) => {
									const value = record(reply);
									return value.kind === "request_permission" &&
										value.operation === "add_one_retry"
										? text(value.reason)
										: null;
								},
								signal,
							),
						null,
						(reason, at) => {
							if (reason && version === contextVersion(job.key.projectId))
								store.requestManagedRetry(
									job.key,
									job.version,
									role,
									operatorId,
									reason,
									at,
								);
						},
					),
				);
			}
			const { projects, id } = portfolio();
			const visited = new Set<string>();
			for (const task of [
				...store.tasks("queued"),
				...store.tasks("running"),
			]) {
				if (
					!task.repoPlan &&
					!visited.has(task.projectId) &&
					!store.managementTurn(triageKey(task))?.done &&
					(task.state === "queued" ||
						store.jobsForTask(task.id).some(({ state }) => state === "queued"))
				) {
					visited.add(task.projectId);
					turns.push(pretriage(task, now));
				}
			}
			if (projects.length >= 2)
				turns.push(
					turn<PortfolioRecommendation | null>(
						id,
						now,
						() =>
							provider.complete(
								"first-mate",
								{
									purpose: "portfolio-allocation",
									projects,
									replyFormat:
										'{"projectId":"<eligible project>","reason":"…"}',
								},
								(reply) => {
									const value = record(reply);
									const projectId = text(value.projectId, 100);
									if (
										!projects.some(
											(project) => project.projectId === projectId,
										) ||
										Object.keys(value).some(
											(key) => key !== "projectId" && key !== "reason",
										)
									)
										throw new Error("Invalid portfolio recommendation");
									return { projectId, reason: text(value.reason) };
								},
								signal,
							),
						null,
					),
				);
			await Promise.allSettled(turns);
		},
	};
}
