import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type {
	AuthenticatedActor,
	Canary,
	Decision,
	DecisionRequest,
	DecisionScope,
	DesignPreview,
	RepoRunKey,
	FactoryEvent,
	FactoryJob,
	LocalResourceEnrollment,
	LocalResourceState,
	OperatorQuestion,
	ReviewPacket,
	ReleaseAction,
	SourceStatus,
	Task,
} from "./contracts.js";
import {
	allowsDecisionScope,
	resolveOperatorDecision,
} from "./decision-service.js";
import type { ReleaseOutcome } from "./forge.js";
import type { ReleaseService } from "./release.js";
import { candidateSetDigest, type FactoryStore } from "./store.js";
import type { TaskService } from "./tasks.js";
import {
	recipeBinding,
	type ProjectRegistry,
	type SourceRegistry,
} from "./projects.js";
import type { ManagementCapability } from "./model-provider.js";
import { sameDesign } from "./design.js";
import type { FactoryWorkflowId } from "./workflow-policy.js";
import { DASHBOARD_CLIENT } from "./dashboard-client.js";
import {
	currentRepoJobs,
	decisionHoldsWork,
	projectTaskProgress,
	type TaskProgress,
} from "./dashboard-progress.js";
import { DASHBOARD_STYLE } from "./dashboard-style.js";
import {
	escapeHtml,
	renderDashboardPage,
	requestFragment,
	scopedPath,
	taskPath,
} from "./dashboard-layout.js";
import {
	decisionsPage,
	newTaskPage,
	operationsPage,
	overviewPage,
	signInPage,
	taskDetail,
} from "./dashboard-pages.js";
import { isOperatorDecision } from "./dashboard-view-model.js";
import { readIntegrationLog } from "./retention.js";
import {
	dispatchOperatorOperation,
	type ChatCommands,
	type CommandDispatcher,
	type OperatorOperation,
} from "./commands.js";
import type { FactorySettingsService } from "./settings-service.js";
import {
	MutationWithheldError,
	type FactoryMaintenance,
} from "./maintenance.js";
import type { FactoryAgentCatalog } from "./agent-catalog.js";
import { createDashboardSettings } from "./dashboard-settings.js";
import { createDashboardSchedules } from "./dashboard-schedules.js";
import type { ServiceStatus } from "./service-control.js";
import { createDashboardAgents } from "./dashboard-agents.js";
import type {
	PreviewBroker,
	PreviewLaunch,
	PreviewView,
} from "./preview-broker.js";
import { packetPreviewInput } from "./dashboard-previews.js";
import {
	chatRoute,
	createDashboardChat,
	type DashboardChat,
} from "./dashboard-chat.js";
import {
	createDashboardActivity,
	readCursor,
	type DashboardActivity,
} from "./dashboard-activity.js";
import { displayText } from "./display-text.js";

function jobSummary(job: FactoryJob) {
	return {
		jobId: job.key.jobId,
		repoId: job.key.repoId,
		runId: job.runId,
		state: job.state,
		branch: job.workspace?.branch,
		baseSha: job.baseSha,
		cancelRequested: job.cancelRequested,
		workflow: job.options?.workflow,
		reviewCommitSha: job.reviewCommitSha,
		...(job.workerStartedAt === undefined
			? {}
			: { workerStartedAt: job.workerStartedAt }),
		...(job.retryOf === undefined ? {} : { retryOf: job.retryOf }),
	};
}

export interface DashboardSnapshot {
	tasks: Array<{
		id?: unknown;
		title?: unknown;
		state?: unknown;
		projectId?: string;
		waitingReason?: Task["waitingReason"];
		blocker?: string;
		workflow?: string;
		source?: string;
		request?: string;
		acceptanceCriteria?: Task["acceptanceCriteria"];
		chatBrief?: Task["chatBrief"];
		improvement?: Task["improvement"];
		sourceContext?: Task["sourceContext"];
		jobs?: ReturnType<typeof jobSummary>[];
		progress?: TaskProgress;
		recordedAt?: number;
		packet?: Pick<
			ReviewPacket,
			| "packetId"
			| "version"
			| "candidateSet"
			| "acceptance"
			| "linkedPrs"
			| "evidence"
			| "recipe"
			| "rolloutNotes"
			| "recoveryNotes"
		> & {
			stale: boolean;
			missingArtifactIds?: number[];
			previewEnabled?: boolean;
			preview?: PreviewView;
		};
		releases?: ReleaseOutcome[];
	}>;
	events: Array<{ cursor?: unknown; summary?: unknown }>;
	recentActivity?: FactoryEvent[];
	cursor?: number;
	capabilities?: Record<string, ManagementCapability | "enabled">;
	projects?: {
		id: string;
		repoIds: string[];
		workflows: string[];
		waiting: number;
	}[];
	requests?: DecisionRequest[];
	canaries?: Canary[];
	resources?: LocalResourceState[];
	improvementReview?: ReturnType<FactoryStore["improvementReviewStatus"]>;
	proposals?: {
		proposalId: string;
		projectId: string;
		targetResource: string;
		observedPattern: string;
		canaryTargets: string[];
	}[];
	sources?: (SourceStatus & { projectId: string; kind: string })[];
}
type PacketPreviewAction = (
	packetId: string,
	previewId: string,
	version: number,
	stop: boolean,
) => Promise<PreviewLaunch | { taskId: string }>;
export type DashboardFeature = (
	request: Request,
	url: URL,
	context: {
		form: boolean;
		json: (value: unknown, status?: number) => Response;
		redirect: (location: string) => Response;
	},
) => Response | undefined | Promise<Response | undefined>;
import { createDashboardUpdates } from "./dashboard-updates.js";
import type { UpdateApprovalService } from "./update-approval.js";
import type { UpdateJournalEntry } from "./update-journal.js";

export interface DashboardServices {
	secret: string;
	features?: DashboardFeature[];
	maintenance?: FactoryMaintenance;
	confirmAgentPermission?: (input: {
		requestId: string;
		version: number;
		binding: string;
		action: "approve" | "deny";
	}) => DecisionRequest;
	snapshot: () => DashboardSnapshot;
	chat?: DashboardChat;
	activity?: DashboardActivity;
	packetPreview?: PacketPreviewAction;
	currentCursor?: () => number;
	submitTask?: (input: Record<string, unknown>) => unknown;
	requestQuestion?: (input: Record<string, unknown>) => DecisionRequest;
	eventsAfter?: (after: number) => {
		events: DashboardSnapshot["events"];
		nextCursor: number;
		gap?: boolean;
	};
	actorId?: string;
	packetArtifact?: (packetId: string, artifactId: number) => string;
	exactPacket?: (
		taskId: string,
		packetId: string,
	) => NonNullable<DashboardSnapshot["tasks"][number]["packet"]>;
	applyRelease?: (requestId: string) => Promise<ReleaseOutcome>;
	designPreview?: (requestId: string) => DesignPreview | undefined;
	setSourcePaused?: (sourceId: string, paused: boolean) => SourceStatus;
	publishDrafts?: (packetId: string) => Promise<unknown>;
	requestRelease?: (
		packetId: string,
		actions: ReleaseAction[],
	) => DecisionRequest;
	resolveRequest?: (
		requestId: string,
		version: number,
		decision: Record<string, unknown>,
	) => unknown;
}
export function createFactoryDashboard(options: {
	secret: string;
	store: FactoryStore;
	tasks?: TaskService;
	sources?: SourceRegistry;
	release?: ReleaseService;
	registry?: ProjectRegistry;
	chatCommands?: ChatCommands;
	settings?: FactorySettingsService;
	maintenance?: FactoryMaintenance;
	serviceStatus?: () => ServiceStatus;
	applyServiceSettings?: (revision: number, staged: number) => unknown;
	agentCatalog?: FactoryAgentCatalog;
	dispatcher?: CommandDispatcher;
	previews?: PreviewBroker;
	previewEnabled?: (projectId: string) => boolean;
	management?: {
		askManager(
			input: OperatorQuestion,
			actor: AuthenticatedActor,
		): DecisionRequest;
	};
	capabilities?: DashboardSnapshot["capabilities"];
	localReview?: { validateApproval(request: DecisionRequest): Promise<void> };
	updates?: UpdateApprovalService;
	updateHistory?: () => Promise<UpdateJournalEntry[]>;
	resources?: { validateApproval(request: DecisionRequest): Promise<void> };
	resourceEnrollments?: LocalResourceEnrollment[];
	actor: AuthenticatedActor;
	allowsScope: (scope: DecisionScope) => boolean;
}): DashboardServices {
	const {
		store,
		tasks,
		actor,
		allowsScope,
		release,
		sources,
		dispatcher,
		management,
	} = options;
	const cursor = () => store.eventCursor();
	const features: DashboardFeature[] = [
		createDashboardUpdates({
			store,
			allowsScope,
			history: options.updateHistory,
			withdraw:
				options.updates && ((id) => options.updates!.withdraw(actor, id)),
		}),
	];
	if (actor.role === "operator" && (dispatcher || options.serviceStatus))
		features.push(
			createDashboardSchedules({
				actor,
				dispatcher,
				status: options.serviceStatus,
				apply: options.applyServiceSettings,
				cursor,
			}),
		);
	if (options.settings && dispatcher)
		features.push(
			createDashboardSettings({
				settings: options.settings,
				actor,
				dispatcher,
				cursor,
			}),
		);
	if (options.agentCatalog && dispatcher)
		features.push(
			createDashboardAgents({
				catalog: options.agentCatalog,
				actor,
				dispatcher,
				cursor,
				projects: () => [...(options.registry?.projects.keys() ?? [])],
			}),
		);
	const run = <T>(operation: OperatorOperation, execute: () => T) =>
		dispatchOperatorOperation(actor, actor.id, operation, execute);
	const allowedSources = sources
		?.bindings()
		.filter(
			({ projectId, repoId }) =>
				actor.role === "operator" &&
				allowsScope({ projectId, repoId, taskId: "" }),
		);
	const authorizePacket = (packetId: string) => {
		const packet = store.getReviewPacket(packetId);
		const task = packet && store.getTask(packet.taskId);
		if (
			actor.role !== "operator" ||
			!task ||
			!packet ||
			!allowsScope({ projectId: task.projectId, taskId: task.id }) ||
			!packet.candidateSet.every(({ repoId }) =>
				allowsScope({ projectId: task.projectId, taskId: task.id, repoId }),
			)
		)
			throw new Error("Unknown review packet in this enrollment");
		return { packet, task };
	};
	const visibleEvidence = (packet: ReviewPacket, task: Task) => {
		const recipe =
			packet.recipe &&
			options.registry?.recipe(task.projectId, packet.recipe.id);
		return {
			...packet,
			stale:
				!store.isCurrentReviewPacket(packet) ||
				packet.recipe?.digest !== task.recipe?.digest ||
				Boolean(
					packet.recipe &&
						options.registry &&
						(!recipe ||
							recipeBinding(recipe).digest !== packet.recipe.digest ||
							options.registry.project(task.projectId)?.version !==
								task.charterVersion),
				),
			previewEnabled: Boolean(
				options.previews && options.previewEnabled?.(task.projectId),
			),
			preview:
				options.previews && options.previewEnabled?.(task.projectId)
					? options.previews.view(packet.packetId)
					: undefined,
			missingArtifactIds: packet.evidence.artifactIds.filter(
				(id) => !store.getArtifact(id),
			),
		};
	};
	return {
		secret: options.secret,
		features,
		confirmAgentPermission:
			dispatcher &&
			((input) => {
				const request = store.getDecision(input.requestId);
				if (request?.kind !== "agent_permission" || !allowsScope(request.scope))
					throw new Error("Unknown agent permission in this enrollment");
				return dispatcher.confirmPermission(actor, input);
			}),
		chat:
			actor.role === "operator"
				? createDashboardChat({
						store,
						actor,
						secret: options.secret,
						allowsScope,
						commands: options.chatCommands,
						registry: options.registry,
					})
				: undefined,
		activity: createDashboardActivity({
			store,
			actor,
			allowsScope,
			secrets: [options.secret],
		}),
		maintenance: options.maintenance,
		currentCursor: () => store.eventCursor(),
		actorId: actor.role === "operator" ? actor.id : undefined,
		exactPacket: (taskId, packetId) => {
			const { packet, task } = authorizePacket(packetId);
			if (task.id !== taskId) throw new Error("Unknown packet for this task");
			return visibleEvidence(packet, task);
		},
		packetPreview: options.previews
			? (packetId, id, version, stop) =>
					run(stop ? "preview.stop" : "preview.open", async () => {
						const { packet, task } = authorizePacket(packetId);
						const broker = options.previews;
						if (
							!broker ||
							!options.previewEnabled?.(task.projectId) ||
							packet.version !== version ||
							broker.view(packetId)?.previewId !== id
						)
							throw new Error("Preview is stale or unavailable");
						if (stop) {
							await broker.stopPreview(id);
							return { taskId: task.id };
						}
						return broker.openPreview(actor, {
							packetId,
							previewId: id,
							packetVersion: version,
						});
					})
			: undefined,
		packetArtifact: (id, artifactId) => {
			const { packet } = authorizePacket(id);
			const artifact = store.getArtifact(artifactId);
			if (
				!packet?.recipe ||
				!packet.evidence.artifactIds.includes(artifactId) ||
				!artifact ||
				artifact.key.taskId !== packet.taskId ||
				!allowsScope(artifact.key)
			)
				throw new Error("Unknown packet artifact");
			return displayText(readIntegrationLog(artifact), [options.secret]);
		},
		eventsAfter: (after) => {
			const cursor = store.eventCursor();
			const page = store.eventsAfter(after, 200);
			let nextCursor = after;
			let gap = after > cursor;
			for (const event of page) {
				gap ||= event.cursor !== nextCursor + 1;
				nextCursor = event.cursor;
			}
			if (!page.length && after !== cursor) {
				gap = true;
				nextCursor = cursor;
			}
			return {
				events: page.filter((event) => allowsScope(event.scope)),
				nextCursor,
				...(gap ? { gap } : {}),
			};
		},
		requestQuestion:
			management &&
			((input) => {
				const task =
					typeof input.taskId === "string" && store.getTask(input.taskId);
				if (
					!task ||
					!allowsScope({ projectId: task.projectId, taskId: task.id })
				)
					throw new Error("Unknown task");
				return run("decision.request", () =>
					management.askManager(input as unknown as OperatorQuestion, actor),
				);
			}),
		designPreview: (requestId) => {
			const request = store.getDecision(requestId);
			if (
				actor.role !== "operator" ||
				request?.kind !== "permission" ||
				request.payload.operation !== "design_signoff" ||
				request.status !== "pending" ||
				request.assignee !== actor.id ||
				request.expiresAt <= Date.now() ||
				!allowsDecisionScope(request, allowsScope)
			)
				return;
			const job = store.getJob(request.scope as RepoRunKey);
			if (
				job?.state === "waiting" &&
				job.requestId === requestId &&
				job.preview &&
				sameDesign(request.payload.scope, job.preview.scope)
			)
				return job.preview;
		},
		snapshot: () => {
			const cursor = store.eventCursor();
			const jobs = new Map<string, FactoryJob[]>();
			for (const job of store.jobs()) {
				if (!allowsScope(job.key)) continue;
				const key = JSON.stringify([job.key.projectId, job.key.taskId]);
				const entries = jobs.get(key) ?? [];
				entries.push(job);
				jobs.set(key, entries);
			}
			const taskKey = (scope: DecisionScope) =>
				JSON.stringify([scope.projectId, scope.taskId]);
			const scopedTasks = store
				.tasks()
				.filter((task) =>
					allowsScope({ projectId: task.projectId, taskId: task.id }),
				);
			const recentActivity = store
				.recentEvents(200)
				.filter((event) => allowsScope(event.scope));
			const latest = new Map<string, FactoryEvent>();
			const verificationStarted = new Map<string, FactoryEvent>();
			const completionCursors = new Map<string, number>();
			const completed = new Map<string, number>();
			for (const event of recentActivity) {
				const key = taskKey(event.scope);
				if (!latest.has(key)) latest.set(key, event);
				if (
					event.type === "verification.started" &&
					!verificationStarted.has(key)
				)
					verificationStarted.set(key, event);
				if (
					event.type === "job.completed" &&
					event.scope.jobId &&
					!completionCursors.has(event.scope.jobId)
				)
					completionCursors.set(event.scope.jobId, event.cursor);
				if (
					["task.completed", "release.released"].includes(event.type) &&
					!completed.has(key)
				)
					completed.set(key, event.timestamp);
			}
			const requests = store
				.decisions()
				.filter(
					(request) =>
						(request.assignee === actor.id ||
							(actor.role === "operator" && Boolean(request.thread))) &&
						allowsDecisionScope(request, allowsScope),
				);
			const now = Date.now();
			const pending = new Set(
				requests
					.filter((request) => decisionHoldsWork(request, now))
					.map((request) => taskKey(request.scope)),
			);
			const recipeApplies = (task: Task) =>
				Boolean(
					task.recipe &&
						task.repoPlan?.jobs.every(({ repoId }) =>
							allowsScope({
								projectId: task.projectId,
								taskId: task.id,
								repoId,
							}),
						),
				);
			const bindingIsCurrent = (task: Task) => {
				const recipe =
					task.recipe &&
					options.registry?.recipe(task.projectId, task.recipe.id);
				return (
					recipe &&
					task.recipe?.digest === recipeBinding(recipe).digest &&
					options.registry?.project(task.projectId)?.version ===
						task.charterVersion
				);
			};
			const verification = store.observeVerification(
				scopedTasks.flatMap((task) => {
					if (!task.recipe || !recipeApplies(task) || !bindingIsCurrent(task))
						return [];
					const key = taskKey({ projectId: task.projectId, taskId: task.id });
					const entries = currentRepoJobs(
						(jobs.get(key) ?? []).map((job) => ({
							jobId: job.key.jobId,
							repoId: job.key.repoId,
							state: job.state,
							retryOf: job.retryOf,
							job,
						})),
					).map((entry) => entry.job);
					if (
						!entries.length ||
						entries.length !== task.repoPlan?.jobs.length ||
						!entries.every(
							(job) =>
								job.closed &&
								job.state === "completed" &&
								task.repoPlan?.jobs.some(
									({ repoId }) => repoId === job.key.repoId,
								),
						)
					)
						return [];
					const candidates = entries.flatMap(
						({ key, reviewCommitSha, baseSha }) =>
							reviewCommitSha && baseSha
								? [{ repoId: key.repoId, headSha: reviewCommitSha, baseSha }]
								: [],
					);
					const exact = candidates.length === entries.length;
					// Some recipes snapshot working content, so the exact candidate SHA is not stored on the job.
					// In that case require the bounded observation to postdate *all* current job outcomes.
					const started = verificationStarted.get(key);
					if (
						!exact &&
						(!started ||
							!entries.every((job) => {
								const finished = completionCursors.get(job.key.jobId);
								return finished !== undefined
									? finished < started.cursor
									: job.terminalAt !== undefined &&
											job.terminalAt < started.timestamp;
							}))
					)
						return [];
					return [
						{
							taskId: task.id,
							recipe: task.recipe.digest,
							revisions: exact ? candidateSetDigest(candidates) : undefined,
						},
					];
				}),
			);
			const summaries: DashboardSnapshot["tasks"] = scopedTasks.map((task) => {
				const key = JSON.stringify([task.projectId, task.id]);
				const entries = jobs.get(key) ?? [];
				jobs.delete(key);
				const { id, projectId, title, state, waitingReason, improvement } =
					task;
				const packet = store.latestReviewPacket(task.id);
				const canViewPacket = packet?.candidateSet.every(({ repoId }) =>
					allowsScope({ projectId, taskId: id, repoId }),
				);
				const visiblePacket =
					packet && canViewPacket ? visibleEvidence(packet, task) : undefined;
				const summary = {
					id,
					projectId,
					title,
					state,
					waitingReason,
					blocker: task.blocker,
					workflow: task.workflow,
					source: task.source.kind,
					request: task.request,
					acceptanceCriteria: task.acceptanceCriteria,
					chatBrief: task.chatBrief,
					improvement,
					sourceContext: task.sourceContext,
					jobs: entries.map(jobSummary),
					recordedAt:
						completed.get(key) ??
						entries.reduce(
							(latest, job) => Math.max(latest, job.terminalAt ?? 0),
							task.createdAt,
						),
					packet: visiblePacket,
					releases: store
						.releaseRuns(id)
						.flatMap(
							({ requestId, status, applied, reason, uncertainOrder }) => {
								const request = store.getDecision(requestId);
								return request?.assignee === actor.id &&
									allowsDecisionScope(request, allowsScope)
									? [{ requestId, status, applied, reason, uncertainOrder }]
									: [];
							},
						),
				};
				return {
					...summary,
					progress: projectTaskProgress(summary, {
						jobs: summary.jobs,
						verificationRequired: recipeApplies(task),
						verification: verification.get(id),
						evidence:
							visiblePacket &&
							(visiblePacket.stale ? "stale" : visiblePacket.evidence.result),
						decisionPending: pending.has(key),
						latestEvent: latest.get(key),
					}),
				};
			});
			// Legacy CLI invocations predate the tasks table.
			for (const entries of jobs.values()) {
				const job = entries.at(-1);
				if (
					!job ||
					!allowsScope({ projectId: job.key.projectId, taskId: job.key.taskId })
				)
					continue;
				const summary = {
					id: job.key.taskId,
					projectId: job.key.projectId,
					title: job.title ?? job.key.taskId,
					state: job.state,
					waitingReason: undefined,
					improvement: undefined,
					sourceContext: undefined,
					jobs: entries.map(jobSummary),
					packet: undefined,
					releases: [],
					recordedAt: job.terminalAt ?? job.startedAt,
				};
				const key = taskKey(job.key);
				summaries.push({
					...summary,
					progress: projectTaskProgress(summary, {
						jobs: summary.jobs,
						decisionPending: pending.has(key),
						latestEvent: latest.get(key),
					}),
				});
			}
			return {
				tasks: summaries,
				cursor,
				resources: store.localResourceStates().filter(
					(state) =>
						options.resourceEnrollments?.some(
							(entry) =>
								state.active.targetProjectId === entry.targetProjectId &&
								state.active.resourceId === entry.resourceId,
						) &&
						allowsScope({
							projectId: state.active.targetProjectId,
							taskId: "",
						}),
				),
				improvementReview: store.improvementReviewStatus(),
				proposals: store
					.improvementProposals()
					.filter((proposal) =>
						allowsScope({
							projectId: proposal.projectId,
							taskId: proposal.proposalId,
						}),
					)
					.map(
						({ proposalId, projectId, targetResource, observedPattern }) => ({
							proposalId,
							projectId,
							targetResource,
							observedPattern,
							canaryTargets:
								options.resourceEnrollments
									?.filter(
										(entry) =>
											entry.ownerProjectId === projectId &&
											entry.resourceId === targetResource &&
											allowsScope({
												projectId: entry.targetProjectId,
												taskId: "",
											}),
									)
									.map((entry) => entry.targetProjectId) ?? [],
						}),
					),
				capabilities: options.capabilities,
				projects:
					options.registry &&
					[...options.registry.projects.values()].flatMap(
						({ id, repos, workflows }) =>
							allowsScope({ projectId: id, taskId: "" })
								? [
										{
											id,
											repoIds: repos
												.map((repo) => repo.id)
												.filter((repoId) =>
													allowsScope({ projectId: id, taskId: "", repoId }),
												),
											workflows,
											waiting: summaries.filter(
												(task) =>
													task.projectId === id &&
													["queued", "waiting", "blocked"].includes(
														String(task.state),
													),
											).length,
										},
									]
								: [],
					),
				sources: allowedSources?.map(({ sourceId, projectId, kind }) => ({
					...store.sourceStatus(sourceId),
					projectId,
					kind,
				})),
				recentActivity,
				events: store
					.eventsAfter(0, 1000)
					.filter((event) => allowsScope(event.scope)),
				canaries: store.canaries().filter((canary) =>
					allowsScope({
						projectId: canary.projectId,
						taskId: `canary:${canary.resourceId}`,
					}),
				),
				requests,
			};
		},
		setSourcePaused:
			allowedSources &&
			((id, paused) => {
				if (!allowedSources.some(({ sourceId }) => sourceId === id))
					throw new Error("Unknown source");
				return run("source.pause", () => store.setSourcePaused(id, paused));
			}),
		submitTask:
			tasks &&
			((input) => {
				const projectId = input.projectId;
				if (
					actor.role !== "operator" ||
					typeof projectId !== "string" ||
					!allowsScope({ projectId, taskId: "" })
				)
					throw new Error("Unknown project");
				const repoIds = input.repoIds as string[] | undefined;
				if (
					repoIds !== undefined &&
					(!Array.isArray(repoIds) ||
						repoIds.some(
							(repoId) =>
								typeof repoId !== "string" ||
								!allowsScope({ projectId, taskId: "", repoId }),
						))
				)
					throw new Error("Unknown repo");
				const params = {
					projectId,
					repoIds,
					title: input.title as string,
					request: input.request as string,
					workflow: input.workflow as FactoryWorkflowId | undefined,
				};
				const id = input.submissionId;
				const submit = () =>
					run("task.submit", () =>
						tasks.submitTask({
							...params,
							source: { kind: "manual", externalId: randomUUID() },
						}),
					);
				if (id === undefined) return submit();
				if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id))
					throw new Error("Invalid submission ID");
				return store.submitBrowserTask(
					actor.id,
					id,
					createHash("sha256").update(JSON.stringify(params)).digest("hex"),
					submit,
				);
			}),
		publishDrafts:
			release &&
			((id) => {
				authorizePacket(id);
				return run("release.draft", () => release.publishDrafts(id));
			}),
		requestRelease:
			release &&
			((id, actions) => {
				authorizePacket(id);
				return run("release.request", () =>
					release.requestRelease(id, actions),
				);
			}),
		applyRelease:
			release &&
			((id) => {
				const request = store.getDecision(id);
				if (
					actor.role !== "operator" ||
					request?.kind !== "release" ||
					request.assignee !== actor.id ||
					!allowsDecisionScope(request, allowsScope)
				)
					throw new Error("Unknown release in this enrollment");
				authorizePacket(request.payload.packetId);
				return run("release.apply", () => release.applyApprovedRelease(id));
			}),
		resolveRequest: async (id, version, decision) => {
			const request = store.getDecision(id);
			if (request?.kind === "update_install" && decision.action === "approve") {
				if (!options.updates || !allowsDecisionScope(request, allowsScope))
					throw new Error("Update approval is unavailable");
				return run("decision.resolve", () =>
					options.updates!.approveInstall(actor, {
						requestId: id,
						expectedVersion: version,
					}),
				);
			}
			let verifiedPacketId: string | undefined;
			if (request?.kind === "local_review") {
				if (
					!options.localReview ||
					actor.role !== "operator" ||
					actor.id !== request.assignee
				)
					throw new Error("Local review is not authorised");
				if (request.version !== version && request.resolution === undefined)
					throw new Error("Stale decision version");
				authorizePacket(request.payload.packetId);
				await options.localReview.validateApproval(request);
				verifiedPacketId = request.payload.packetId;
			}
			let verifiedResource = false;
			if (
				request?.kind === "canary" &&
				decision.action === "approve" &&
				store.resourceDecision(id)
			) {
				if (
					!options.resources ||
					actor.role !== "operator" ||
					actor.id !== request.assignee ||
					!allowsDecisionScope(request, allowsScope)
				)
					throw new Error("Local resource decision is not authorised");
				if (request.version !== version && request.resolution === undefined)
					throw new Error("Stale decision version");
				await options.resources.validateApproval(request);
				verifiedResource = true;
			}
			return run("decision.resolve", () =>
				resolveOperatorDecision(
					store,
					id,
					version,
					decision as Decision,
					actor,
					allowsScope,
					Date.now(),
					"dashboard",
					verifiedPacketId,
					verifiedResource,
				),
			);
		},
	};
}

const defaultOrigin = "http://127.0.0.1:4318";
export function getDashboardSnapshot(
	services: DashboardServices,
): DashboardSnapshot {
	return services.snapshot();
}
const previewElements = new Set(
	"html head body title style main header footer nav section article aside div span p h1 h2 h3 h4 h5 h6 ul ol li dl dt dd table caption thead tbody tfoot tr th td strong em b i small pre code blockquote hr br figure figcaption img details summary label button input textarea a".split(
		" ",
	),
);
const previewAttributes = new Set(
	"id class style title alt width height colspan rowspan open disabled placeholder type value role lang dir".split(
		" ",
	),
);

function staticPreview(preview: DesignPreview): Response {
	const response = new Response(preview.html, {
		headers: {
			"content-type": "text/html; charset=utf-8",
			"content-security-policy":
				"sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
			"x-content-type-options": "nosniff",
			"referrer-policy": "no-referrer",
			"cache-control": "no-store",
			"x-eregion-preview-digest": preview.scope.previewDigest,
		},
	});
	return new HTMLRewriter()
		.on("*", {
			element(element) {
				if (!previewElements.has(element.tagName)) {
					element.remove();
					return;
				}
				for (const [name, value] of [...element.attributes]) {
					if (
						previewAttributes.has(name) ||
						/^aria-[a-z-]+$/.test(name) ||
						(element.tagName === "img" &&
							name === "src" &&
							/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i.test(
								value,
							))
					)
						continue;
					element.removeAttribute(name);
				}
			},
		})
		.transform(response);
}

function validProject(
	snapshot: DashboardSnapshot,
	project: unknown,
): string | undefined {
	return typeof project === "string" &&
		snapshot.projects?.some(({ id }) => id === project)
		? project
		: undefined;
}

function decisionDestination(
	snapshot: DashboardSnapshot,
	fields: FormData | null,
	request?: DecisionRequest,
): string {
	const selected = validProject(snapshot, fields?.get("returnProject"));
	const projectId =
		selected === request?.scope.projectId ? selected : undefined;
	const task =
		fields?.get("returnToTask") === "yes" &&
		request &&
		snapshot.tasks.some(
			(task) =>
				task.id === request.scope.taskId &&
				task.projectId === request.scope.projectId,
		);
	const path = scopedPath(
		task && request ? taskPath(request.scope.taskId) : "/decisions",
		projectId,
	);
	return request ? `${path}${requestFragment(request.requestId)}` : path;
}

export function createDashboardHandler(
	services: DashboardServices,
	origin: () => string = () => defaultOrigin,
): (request: Request) => Promise<Response> {
	const sessions = new Set<string>();
	const authenticated = (request: Request) =>
		(request.headers.get("cookie") ?? "")
			.split(/;\s*/)
			.some(
				(part) =>
					part.startsWith("eregion_session=") &&
					sessions.has(part.slice("eregion_session=".length)),
			);
	const redirect = (location: string) =>
		new Response(null, {
			status: 303,
			headers: { location, "cache-control": "no-store" },
		});
	const json = (value: unknown, status = 200) =>
		new Response(JSON.stringify(value), {
			status,
			headers: {
				"content-type": "application/json",
				"cache-control": "no-store",
			},
		});
	return async (request) => {
		const url = new URL(request.url);
		if (url.origin !== origin())
			return new Response("Not found", { status: 404 });
		if (request.method !== "GET" && request.headers.get("origin") !== origin())
			return new Response("Forbidden", { status: 403 });
		const form = /^application\/x-www-form-urlencoded(?:;|$)/i.test(
			request.headers.get("content-type") ?? "",
		);
		if (url.pathname === "/session" && request.method === "POST") {
			const supplied = String(
				form
					? ((await request.formData().catch(() => null))?.get("secret") ?? "")
					: ((
							(await request.json().catch(() => null)) as {
								secret?: unknown;
							} | null
						)?.secret ?? ""),
			);
			const expected = Buffer.from(services.secret);
			const actual = Buffer.from(supplied);
			if (
				expected.length !== actual.length ||
				!timingSafeEqual(expected, actual)
			)
				return form
					? signInPage(true)
					: new Response("Unauthorized", { status: 401 });
			const token = randomUUID();
			sessions.add(token);
			return new Response(null, {
				status: form ? 303 : 204,
				headers: {
					"set-cookie": `eregion_session=${token}; HttpOnly; SameSite=Strict; Path=/`,
					"cache-control": "no-store",
					...(form ? { location: "/" } : {}),
				},
			});
		}
		if (url.pathname === "/assets/dashboard.css" && request.method === "GET")
			return new Response(DASHBOARD_STYLE, {
				headers: {
					"content-type": "text/css; charset=utf-8",
					"x-content-type-options": "nosniff",
					"cache-control": "no-cache",
				},
			});
		const dashboardPage =
			url.pathname === "/" ||
			url.pathname === "/decisions" ||
			url.pathname === "/operations" ||
			url.pathname === "/settings" ||
			url.pathname === "/schedules" ||
			url.pathname === "/updates" ||
			url.pathname === "/agents" ||
			url.pathname === "/chat" ||
			url.pathname.startsWith("/tasks/");
		if (!authenticated(request)) {
			if (dashboardPage && request.method === "GET") return signInPage();
			return new Response("Unauthorized", { status: 401 });
		}
		const handle = async () =>
			handleAuthenticated(request, url, form, dashboardPage);
		try {
			return services.maintenance &&
				request.method !== "GET" &&
				request.method !== "HEAD"
				? await services.maintenance.mutate("dashboard", handle)
				: await handle();
		} catch (error) {
			if (!(error instanceof MutationWithheldError)) throw error;
			return new Response(error.message, {
				status: 503,
				headers: { "Retry-After": "5", "cache-control": "no-store" },
			});
		}
	};
	async function handleAuthenticated(
		request: Request,
		url: URL,
		form: boolean,
		dashboardPage: boolean,
	): Promise<Response> {
		for (const feature of services.features ?? []) {
			const response = await feature(request, url, { form, json, redirect });
			if (response) return response;
		}
		const pause = /^\/api\/sources\/([a-zA-Z0-9_-]{1,100})\/pause$/.exec(
			url.pathname,
		);
		if (pause && request.method === "POST") {
			if (!services.setSourcePaused)
				return new Response("Not found", { status: 404 });
			const fields = form ? await request.formData().catch(() => null) : null;
			const body = form
				? fields?.get("paused")
				: (await request.json().catch(() => null))?.paused;
			const paused =
				form && (body === "true" || body === "false") ? body === "true" : body;
			if (typeof paused !== "boolean")
				return new Response("Invalid pause state", { status: 400 });
			try {
				const selected = fields?.get("returnProject");
				const destination = scopedPath(
					"/operations",
					selected ? validProject(services.snapshot(), selected) : undefined,
				);
				const state = services.setSourcePaused(pause[1], paused);
				return form ? redirect(destination) : json(state);
			} catch {
				return form
					? renderDashboardPage(
							'<h1>Source not changed</h1><p class="alert" role="alert">This source is no longer available. Reopen Operations to check its enrollment.</p><p><a href="/operations">Return to Operations</a></p>',
							{ status: 404, currentPath: "/operations" },
						)
					: new Response("Not found", { status: 404 });
			}
		}
		const localPreview =
			/^\/api\/packets\/([a-zA-Z0-9_-]{1,128})\/preview\/(open|stop)$/.exec(
				url.pathname,
			);
		if (localPreview && request.method === "POST") {
			if (!services.packetPreview)
				return new Response("Not found", { status: 404 });
			try {
				const body = await packetPreviewInput(request, form);
				const result = await services.packetPreview(
					localPreview[1],
					body.previewId,
					body.packetVersion,
					localPreview[2] === "stop",
				);
				return form
					? new Response(null, {
							status: 303,
							headers: {
								location:
									"url" in result
										? result.url
										: `${taskPath(result.taskId)}?packet=${encodeURIComponent(localPreview[1])}`,
								"cache-control": "no-store",
								"referrer-policy": "no-referrer",
							},
						})
					: json(result);
			} catch (error) {
				const message =
					error instanceof Error && error.message.startsWith("Two previews")
						? error.message
						: "Preview is stale or unavailable. Return to the current packet and try again.";
				return form
					? renderDashboardPage(
							`<h1>Preview not opened</h1><p>${escapeHtml(message)}</p><p><a href="/">Return to the factory</a></p>`,
							{ status: 409 },
						)
					: json({ error: message }, 409);
			}
		}
		const previewRoute = /^\/api\/requests\/([^/]+)\/preview$/.exec(
			url.pathname,
		);
		if (previewRoute && request.method === "GET") {
			const preview = services.designPreview?.(previewRoute[1]);
			if (!preview) return new Response("Not found", { status: 404 });
			return staticPreview(preview);
		}
		if (url.pathname === "/assets/dashboard.js" && request.method === "GET")
			return new Response(DASHBOARD_CLIENT, {
				headers: {
					"content-type": "text/javascript; charset=utf-8",
					"x-content-type-options": "nosniff",
					"cache-control": "no-store",
				},
			});
		if (
			url.pathname === "/api/events" &&
			request.method === "GET" &&
			services.eventsAfter
		) {
			const raw = url.searchParams.get("after") ?? "0";
			const after = Number(raw);
			if (!/^\d+$/.test(raw) || !Number.isSafeInteger(after))
				return new Response("Invalid cursor", { status: 400 });
			return json(services.eventsAfter(after));
		}
		if (url.pathname === "/chat" || url.pathname.startsWith("/api/chat")) {
			const response = await chatRoute(
				services.chat,
				request,
				url,
				form,
				services.currentCursor ?? (() => services.snapshot().cursor ?? 0),
			);
			if (response) return response;
		}
		const scopeActivity =
			/^\/api\/tasks\/([a-zA-Z0-9_-]{1,128})\/activity$/.exec(url.pathname);
		if (scopeActivity && request.method === "GET") {
			let after: number | undefined;
			try {
				after = readCursor(url);
			} catch {
				return new Response("Invalid cursor", { status: 400 });
			}
			try {
				if (!services.activity || url.searchParams.getAll("repo").length > 1)
					throw new Error("Unknown scope");
				return json(
					services.activity(
						scopeActivity[1],
						after,
						url.searchParams.get("repo") ?? undefined,
					),
				);
			} catch {
				return new Response("Not found", { status: 404 });
			}
		}
		const snapshot = services.snapshot();
		if (url.pathname === "/api/portfolio" && request.method === "GET")
			return json(snapshot);
		if (url.pathname.startsWith("/api/tasks/") && request.method === "GET") {
			const task = snapshot.tasks.find(
				(item) => item.id === url.pathname.slice("/api/tasks/".length),
			);
			return task ? json(task) : new Response("Not found", { status: 404 });
		}
		const context = { snapshot, services, now: Date.now() };
		if (request.method === "GET" && dashboardPage) {
			const rawProject = url.searchParams.get("project");
			const projectId = validProject(snapshot, rawProject);
			if (
				(rawProject && projectId === undefined) ||
				url.searchParams.getAll("project").length > 1
			)
				return renderDashboardPage(
					'<h1>Unknown project</h1><p><a href="/">Return to all projects</a></p>',
					{ status: 404 },
				);
			const scoped = { ...context, projectId };
			switch (url.pathname) {
				case "/":
					return overviewPage(scoped);
				case "/decisions":
					return decisionsPage(scoped);
				case "/operations":
					return operationsPage(scoped);
				case "/tasks/new":
					return newTaskPage(scoped);
				default: {
					const task = snapshot.tasks.find(
						(item) =>
							taskPath(item.id) === url.pathname &&
							(projectId === undefined || item.projectId === projectId),
					);
					let activityAfter: number | undefined;
					try {
						activityAfter = readCursor(url);
					} catch {
						return new Response("Invalid activity cursor", { status: 400 });
					}
					const activityContext = {
						...scoped,
						activityAfter,
						activityRepo: url.searchParams.get("repo") ?? undefined,
					};
					const packetId = url.searchParams.get("packet");
					if (task && packetId !== null) {
						try {
							if (
								typeof task.id !== "string" ||
								!services.exactPacket ||
								url.searchParams.getAll("packet").length !== 1
							)
								throw new Error("Unknown packet");
							const packet = services.exactPacket(task.id, packetId);
							// A historical evidence link must never put a newer packet's
							// approval controls beside the older candidate revisions.
							const requests = snapshot.requests?.filter(
								(request) =>
									(request.kind !== "local_review" &&
										request.kind !== "release") ||
									(request.payload.packetId === packet.packetId &&
										(!packet.stale || request.status !== "pending")),
							);
							return taskDetail(
								{ ...activityContext, snapshot: { ...snapshot, requests } },
								{ ...task, packet },
							);
						} catch {
							return renderDashboardPage(
								"<h1>Exact packet unavailable</h1><p>Its evidence is not available in this task scope.</p>",
								{ status: 404, currentPath: "detail" },
							);
						}
					}
					return task
						? taskDetail(activityContext, task)
						: renderDashboardPage(
								`<h1>Task not found</h1><p class="alert">This task is not available in the selected project.</p><p><a href="${scopedPath("/", projectId)}">Return to Overview</a></p>`,
								{ status: 404, projectId, currentPath: "detail" },
							);
				}
			}
		}
		if (url.pathname === "/api/tasks" && request.method === "POST") {
			if (!services.submitTask)
				return new Response("Not implemented", { status: 501 });
			const fields = form ? await request.formData().catch(() => null) : null;
			const draft = fields ? Object.fromEntries(fields.entries()) : undefined;
			const input = (
				form
					? draft && {
							...draft,
							repoIds:
								typeof draft.repoIds === "string" && draft.repoIds.trim()
									? draft.repoIds.split(",").map((id) => id.trim())
									: undefined,
							workflow: draft.workflow || undefined,
						}
					: await request.json().catch(() => null)
			) as Record<string, unknown> | null;
			if (!input || (form && typeof input.submissionId !== "string"))
				return new Response("Invalid task", { status: 400 });
			const selected = validProject(snapshot, draft?.returnProject);
			try {
				const result = services.submitTask(input);
				return form
					? redirect(
							scopedPath(
								taskPath((result as Task).id),
								selected === input.projectId ? selected : undefined,
							),
						)
					: json(result, 201);
			} catch {
				return draft
					? newTaskPage({ ...context, projectId: selected }, draft)
					: new Response("Invalid task", { status: 400 });
			}
		}
		if (url.pathname === "/api/requests" && request.method === "GET")
			return json({ requests: snapshot.requests ?? [] });
		if (url.pathname === "/api/requests" && request.method === "POST") {
			if (!services.requestQuestion)
				return new Response("Not implemented", { status: 501 });
			const fields = form ? await request.formData().catch(() => null) : null;
			const input = (
				form
					? fields && Object.fromEntries(fields.entries())
					: await request.json().catch(() => null)
			) as Record<string, unknown> | null;
			if (!input) return new Response("Invalid request", { status: 400 });
			const projectId = validProject(snapshot, input.returnProject);
			try {
				const result = services.requestQuestion(input);
				return form
					? redirect(
							`${scopedPath(taskPath(result.scope.taskId), projectId === result.scope.projectId ? projectId : undefined)}${requestFragment(result.requestId)}`,
						)
					: json(result, 201);
			} catch {
				const task =
					form && snapshot.tasks.find(({ id }) => id === input.taskId);
				return task
					? taskDetail(
							{
								...context,
								projectId: projectId === task.projectId ? projectId : undefined,
							},
							task,
							input,
						)
					: new Response("Invalid request", { status: 400 });
			}
		}
		const resolution = /^\/api\/requests\/([^/]+)\/resolve$/.exec(url.pathname);
		if (resolution && request.method === "POST") {
			if (!services.resolveRequest)
				return new Response("Not implemented", { status: 501 });
			const fields = form ? await request.formData().catch(() => null) : null;
			const input = (
				form
					? fields && {
							version: Number(fields.get("version")),
							decision: {
								action: fields.get("action"),
								feedback: fields.get("feedback"),
								answers: Object.fromEntries(
									[...fields.entries()]
										.filter(([name]) => name.startsWith("answer."))
										.map(([name, value]) => [
											name.slice("answer.".length),
											value,
										]),
								),
							},
						}
					: await request.json().catch(() => null)
			) as { version?: unknown; decision?: Record<string, unknown> } | null;
			const version = input?.version;
			if (
				!input ||
				typeof version !== "number" ||
				!Number.isSafeInteger(version) ||
				version < 1 ||
				!input.decision
			)
				return new Response("Invalid resolution", { status: 400 });
			const current = form
				? snapshot.requests?.find(
						({ requestId }) => encodeURIComponent(requestId) === resolution[1],
					)
				: undefined;
			const destination = (record?: DecisionRequest) =>
				decisionDestination(snapshot, fields, record);
			const fromDashboard =
				fields?.get("returnToTask") === "yes" ||
				fields?.get("returnToInbox") === "yes";
			try {
				if (current?.kind === "agent_permission") {
					if (current.version !== version || current.status !== "pending")
						throw new Error("Stale decision version");
					const action = input.decision.action;
					const binding = fields?.get("grantBinding");
					if (
						fields?.get("returnToInbox") !== "yes" ||
						!services.confirmAgentPermission ||
						typeof binding !== "string" ||
						(action !== "approve" && action !== "deny")
					)
						throw new Error("Explicit inbox grant confirmation required");
					const confirmed = services.confirmAgentPermission({
						requestId: current.requestId,
						version,
						binding,
						action,
					});
					if (
						confirmed.agentConfirmation?.outcome === "stale" ||
						confirmed.agentConfirmation?.outcome === "expired"
					)
						throw new Error("Stale agent permission; no grant was applied");
					return redirect(destination(current));
				}
				// Keep the existing idempotent API and unmarked form contract. The
				// new UI never presents a replay of a closed card as a new success.
				if (
					fromDashboard &&
					(!current ||
						current.version !== version ||
						!isOperatorDecision(current, context.now, services.actorId))
				)
					throw new Error("Stale decision version");
				const result = await services.resolveRequest(
					current?.requestId ?? resolution[1],
					version,
					input.decision,
				);
				return form
					? redirect(fromDashboard ? destination(current) : "/")
					: json(result);
			} catch (error) {
				const status =
					error instanceof Error && /stale/i.test(error.message) ? 409 : 400;
				if (!form) return new Response("Conflict", { status });
				const draft = [...(fields ?? [])]
					.filter(
						([key, value]) =>
							(key.startsWith("answer.") || key === "feedback") &&
							typeof value === "string" &&
							value.trim(),
					)
					.map(([, value]) => String(value).slice(0, 8192))
					.join("\n")
					.slice(0, 32768);
				return renderDashboardPage(
					`<h1>Decision not submitted</h1><p class="alert" role="alert">The request may have changed or the response was not accepted. Reopen the current request and review it before responding again.</p>${draft ? `<h2>Unsent draft</h2><pre>${escapeHtml(draft)}</pre>` : ""}<p><a href="${destination(current)}">Reopen the decision</a></p>`,
					{ status, currentPath: "/decisions" },
				);
			}
		}
		const artifactRoute =
			/^\/api\/packets\/([a-zA-Z0-9_-]+)\/artifacts\/(\d+)$/.exec(url.pathname);
		if (artifactRoute && request.method === "GET") {
			try {
				const id = Number(artifactRoute[2]);
				const content =
					Number.isSafeInteger(id) &&
					services.packetArtifact?.(artifactRoute[1], id);
				if (typeof content !== "string") throw new Error("Unknown artifact");
				return new Response(content, {
					headers: {
						"content-type": "text/plain; charset=utf-8",
						"x-content-type-options": "nosniff",
						"content-security-policy": "default-src 'none'; sandbox",
						"cache-control": "no-store",
					},
				});
			} catch {
				return new Response("Not found", { status: 404 });
			}
		}
		const packetAction = /^\/api\/packets\/([^/]+)\/(drafts|release)$/.exec(
			url.pathname,
		);
		if (packetAction && request.method === "POST") {
			const [, packetId, action] = packetAction;
			try {
				if (action === "drafts" && services.publishDrafts)
					return json(await services.publishDrafts(packetId));
				if (action === "release" && services.requestRelease) {
					const body = (await request.json().catch(() => null)) as {
						actions?: unknown;
					} | null;
					if (!Array.isArray(body?.actions))
						return new Response("Invalid actions", { status: 400 });
					return json(services.requestRelease(packetId, body.actions), 201);
				}
				return new Response("Not implemented", { status: 501 });
			} catch {
				return new Response("Review operation not authorized or not current", {
					status: 409,
				});
			}
		}
		const release = /^\/api\/requests\/([^/]+)\/apply-release$/.exec(
			url.pathname,
		);
		if (release && request.method === "POST") {
			if (!services.applyRelease)
				return new Response("Not implemented", { status: 501 });
			try {
				const fields = form ? await request.formData().catch(() => null) : null;
				const current = form
					? snapshot.requests?.find(
							({ requestId }) => encodeURIComponent(requestId) === release[1],
						)
					: undefined;
				const result = await services.applyRelease(
					current?.requestId ?? release[1],
				);
				return form
					? redirect(decisionDestination(snapshot, fields, current))
					: json(result);
			} catch {
				return form
					? renderDashboardPage(
							'<h1>Release not confirmed</h1><p class="alert" role="alert">The approved release is no longer current or could not be applied. Check Decisions and the task’s release history before trying again.</p><p><a href="/decisions">Reopen Decisions</a></p>',
							{ status: 409, currentPath: "/decisions" },
						)
					: new Response("Release not authorized or not current", {
							status: 409,
						});
			}
		}
		if (url.pathname === "/api/events" && request.method === "GET") {
			const after = Number(url.searchParams.get("after") ?? "0");
			return json({
				events: snapshot.events
					.filter((event) => Number(event.cursor) > after)
					.sort((a, b) => Number(a.cursor) - Number(b.cursor)),
			});
		}
		return new Response("Not found", { status: 404 });
	}
}
