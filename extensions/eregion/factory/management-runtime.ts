import { createHash } from "node:crypto";
import {
	parseAgentCommand,
	type AgentCommand,
	type CommandDispatcher,
	parseScheduleCommand,
	type ScheduleCommand,
} from "./commands.js";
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
import type { FactoryModelProvider, ModelRole } from "./model-provider.js";
import type {
	FactoryAgentCatalog,
	PinnedAgentProfile,
} from "./agent-catalog.js";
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
	catalog?: FactoryAgentCatalog;
	commands?: CommandDispatcher;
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
	provider: transport,
	operatorId,
	displaySecrets,
	managedProjects,
	catalog,
	commands,
	signal,
	now: clock = Date.now,
}: ManagementRuntimeOptions) {
	function profile(
		role: ModelRole,
		projectId: string,
		id: string,
	): PinnedAgentProfile | undefined {
		const prior = store.agentTurnProfile(id);
		if (prior || !catalog) return prior;
		const next = catalog.resolveAgentProfile({
			agentId: role,
			scope: role === "project-manager" ? projectId : "portfolio",
		});
		store.pinAgentTurn(id, next);
		return store.agentTurnProfile(id);
	}
	function redact(value: unknown): unknown {
		if (typeof value === "string")
			return (displaySecrets ?? []).reduce(
				(text, secret) =>
					secret ? text.split(secret).join("[redacted]") : text,
				value,
			);
		if (Array.isArray(value)) return value.map(redact);
		if (value && typeof value === "object")
			return Object.fromEntries(
				Object.entries(value).map(([name, item]) => [name, redact(item)]),
			);
		return value;
	}
	const provider: FactoryModelProvider = {
		complete: (role, context, validate, signal, pinned, identity) =>
			transport.complete(
				role,
				redact(context),
				validate,
				signal,
				pinned,
				identity,
			),
	};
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

	const managers = new ManagerService({
		store,
		registry,
		provider: createModelBackedManagerProvider(provider, signal, (context) =>
			profile(
				context.role,
				context.task.projectId,
				triageKey(context.task as Task),
			),
		),
	});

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
					profile(role, projectId, id),
					{
						taskId,
						jobId: request.scope.jobId ?? id,
						attempt: request.version,
						phaseId: "clarification",
					},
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
		const actor: AuthenticatedActor = {
			role: turn.role,
			id:
				turn.role === "project-manager"
					? `project-manager:${topic.projectId}`
					: "first-mate",
		};
		const nonce = key(
			"chat-command",
			turn.thread,
			turn.cursor,
			turn.version,
			turn.role,
		);
		const commandScopes = topic.projectId
			? [topic.projectId]
			: turn.role === "first-mate"
				? [...registry.projects.keys()].slice(0, 20)
				: [];
		const advertised = commandScopes
			.flatMap((scope) => commands?.capabilities(actor, scope) ?? [])
			.flatMap(
				({
					agentId,
					scope,
					revision,
					policyVersion,
					change,
					requestGrant,
					revokeGrant,
				}) => [
					...(change
						? [
								{
									action: "profile.change",
									agentId,
									scope,
									expectedRevision: revision,
								},
							]
						: []),
					...requestGrant.map((tool) => ({
						action: "permission.request",
						agentId,
						scope,
						tool,
						expectedRevision: revision,
						expectedPolicyVersion: policyVersion,
					})),
					...revokeGrant.map((tool) => ({
						action: "permission.revoke",
						agentId,
						scope,
						tool,
						expectedRevision: revision,
						expectedPolicyVersion: policyVersion,
					})),
				],
			);
		const scheduleProjects =
			turn.role === "first-mate"
				? commandScopes.filter((project) =>
						commands?.canSchedule(actor, project),
					)
				: [];
		const scheduleViews = scheduleProjects.length
			? (commands?.scheduleViews(actor) ?? [])
					.filter((row) =>
						scheduleProjects.includes(row.taskTemplate.projectId),
					)
					.slice(0, 20)
			: [];
		let answer:
			| {
					text: string;
					proposal?: BriefProposal;
					newProject?: NewProjectProposal;
					command?: AgentCommand | ScheduleCommand;
					blockedCommand?: boolean;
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
					...(advertised.length ? { agentActions: advertised } : {}),
					...(scheduleProjects.length
						? {
								scheduleActions: {
									projectIds: scheduleProjects,
									schedules: scheduleViews.map((row) => ({
										scheduleId: row.scheduleId,
										expectedVersion: row.version,
										projectId: row.taskTemplate.projectId,
										title: chatText(
											row.taskTemplate.title,
											256,
											displaySecrets,
										),
										cron: row.cron,
										nextUtc: row.nextUtc,
										paused: row.paused,
										archived: row.archived,
										blocked: row.blocked,
									})),
								},
							}
						: {}),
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
							: "") +
						(advertised.length
							? ' For an explicit configuration request, return {"text":"…","command":<one exact advertised agentActions entry>}. For profile.change include a patch with systemPrompt, model or packaged skills. A grant request only prepares a decision; never approve or claim a grant is active. Do not include a nonce or actor. Otherwise omit command.'
							: "") +
						(scheduleProjects.length
							? ' Only on an explicit operator instruction to schedule ordinary work, return command {"action":"schedule.save","cron":"five numeric UTC fields","taskTemplate":{"projectId":"delegated project","repoIds":["one enrolled repo"],"title":"…","request":"ordinary task brief","workflow"?:"enrolled workflow"}}. To edit include scheduleId and expectedVersion from scheduleActions. For explicit pause, resume or archive use schedule.pause with boolean paused, or schedule.archive, plus scheduleId and expectedVersion. Do not include actor, submissionId, nonce, credentials, or a grant. If details or consent are unclear, ask before issuing a command.'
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
					let command: AgentCommand | ScheduleCommand | undefined;
					if (input.command !== undefined) {
						try {
							const submitted = record(input.command);
							if (Object.hasOwn(submitted, "nonce"))
								throw new Error("Unexpected model nonce");
							if (
								typeof submitted.action === "string" &&
								submitted.action.startsWith("schedule.")
							) {
								if (
									!scheduleProjects.length ||
									Object.hasOwn(submitted, "submissionId")
								)
									throw new Error("Schedule was not advertised");
								const action = parseScheduleCommand(
									submitted.action === "schedule.save"
										? { ...submitted, submissionId: nonce }
										: submitted,
								);
								const prior =
									action.scheduleId === undefined
										? undefined
										: scheduleViews.find(
												(row) =>
													row.scheduleId === action.scheduleId &&
													row.version === action.expectedVersion &&
													!row.archived,
											);
								if (action.scheduleId !== undefined && !prior)
									throw new Error("Schedule version not advertised");
								if (action.action === "schedule.save") {
									if (!scheduleProjects.includes(action.taskTemplate.projectId))
										throw new Error("Project not advertised");
									for (const value of [
										action.taskTemplate.title,
										action.taskTemplate.request,
									])
										if (
											typeof value === "string" &&
											displaySecrets?.some(
												(secret) =>
													secret.length >= 8 && value.includes(secret),
											)
										)
											throw new Error("Credential in schedule brief");
								}
								command = action;
							} else {
								const candidate = parseAgentCommand({ ...submitted, nonce });
								if (
									advertised.some((entry) =>
										Object.entries(entry).every(
											([name, value]) =>
												(candidate as unknown as Record<string, unknown>)[
													name
												] === value,
										),
									)
								)
									command = candidate;
							}
						} catch {
							/* Reject malformed actions without interpreting them as commands. */
						}
					}
					return {
						text: chatText(input.text, 4096, displaySecrets),
						proposal: input.command === undefined ? proposal : undefined,
						newProject: input.command === undefined ? newProject : undefined,
						command,
						blockedCommand: input.command !== undefined && !command,
					};
				},
				signal,
				profile(
					turn.role,
					topic.projectId ?? "",
					key("chat", turn.thread, turn.cursor, turn.version, turn.role),
				),
				{
					taskId: topic.id,
					jobId: key("chat", turn.thread, turn.cursor, turn.version, turn.role),
					attempt: turn.version,
					phaseId: "discussion",
				},
			);
			if (
				!signal?.aborted &&
				contextVersion(topic.projectId ?? "") === revision
			)
				store.conversations.settleTurn(
					claim,
					clock(),
					answer,
					displaySecrets,
					() => {
						if (answer?.blockedCommand)
							return "Blocked: command was not advertised for this agent and scope.";
						if (!answer?.command || !commands) return "";
						const result = commands.applyCommand(actor, answer.command);
						switch (result.status) {
							case "pending":
								return `Pending authenticated operator confirmation in Decisions (${result.decisionId}). No capability was granted.`;
							case "applied":
								return result.schedule
									? `Schedule ${result.schedule.scheduleId} saved at version ${result.schedule.version} (${result.schedule.archived ? "archived" : result.schedule.paused ? "paused" : "enabled"}); times are UTC. No release or capability was approved.`
									: `Applied revision ${result.revision ?? result.policyVersion}.`;
							case "fencing":
								return "Revocation is fencing affected workers; confirmation of exit is pending.";
							case "blocked":
								return `Blocked: ${result.reason}`;
							case "staged":
								return "Staged; active settings unchanged.";
						}
					},
				);
		} catch {
			if (!signal?.aborted) store.conversations.settleTurn(claim, clock());
		}
	}

	return {
		async considerSelfFix(
			input: {
				projectId: string;
				subjectId: string;
				policyRevision: number;
				stage: "sponsor" | "install";
				summary: string;
			},
			now = clock(),
		): Promise<boolean> {
			if (!registry.project(input.projectId)) return false;
			const id = key(
				"first-mate-self-fix",
				input.projectId,
				input.subjectId,
				input.policyRevision,
				input.stage,
			);
			await turn(
				id,
				now,
				() =>
					provider.complete(
						"first-mate",
						{
							purpose: `quick-fix-${input.stage}`,
							subjectId: input.subjectId,
							projectId: input.projectId,
							summary: input.summary.slice(0, 1024),
							instruction:
								"Evaluate only this already scoped display-copy self-fix. Return { approve: true } to approve or { approve: false } for operator attention. Do not propose another command or change policy.",
						},
						(value) => {
							const reply = record(value);
							if (
								Object.keys(reply).length !== 1 ||
								typeof reply.approve !== "boolean"
							)
								throw new Error("Invalid First Mate self-fix response");
							return reply.approve;
						},
						signal,
						profile("first-mate", input.projectId, id),
						{ taskId: id, jobId: id, attempt: 1, phaseId: "quick-fix" },
					),
				false,
			);
			return store.managementTurn<boolean>(id)?.result === true;
		},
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
								profile(role, charter.id, retryKey(role)),
								{
									taskId: job.key.taskId,
									jobId: job.key.jobId,
									attempt: job.version,
									phaseId: "retry-review",
								},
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
								profile("first-mate", "", id),
								{
									taskId: id,
									jobId: id,
									attempt: 1,
									phaseId: "portfolio-allocation",
								},
							),
						null,
					),
				);
			await Promise.allSettled(turns);
		},
	};
}
