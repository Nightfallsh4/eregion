import type { QualityConfig } from "../one-for-all/quality.js";
import type { FactoryWorkflowId } from "./workflow-policy.js";
import type { ReviewerCandidate } from "./reviewer-candidate.js";

export type ProjectId = string;
export type RepoId = string;
export type ThreadId = string;

export interface TaskBrief {
	kind?: "existing-project";
	threadId: ThreadId;
	version: number;
	projectId: string;
	repoIds: string[];
	title: string;
	request: string;
	acceptanceCriteria: string[];
	workflow?: import("./workflow-policy.js").FactoryWorkflowId;
}

export interface NewProjectBrief {
	kind: "new-project";
	threadId: ThreadId;
	version: number;
	title: string;
	request: string;
	goals: string[];
	acceptanceCriteria: string[];
}
export type ConversationBrief = TaskBrief | NewProjectBrief;

export interface ConversationMessage {
	id: string;
	cursor: number;
	threadId: ThreadId;
	role: "operator" | ManagerRole | "coordinator";
	actorId: string;
	text: string;
	at: number;
	packetId?: string;
}

export interface ConversationTopic {
	id: ThreadId;
	title: string;
	version: number;
	projectId?: string;
	taskId?: string;
}

export interface ConversationView {
	id: string;
	topics: ConversationTopic[];
	items: ConversationMessage[];
	nextCursor: number;
	resetRequired: boolean;
}

export interface ThreadPage {
	topic: ConversationTopic;
	items: ConversationMessage[];
	nextCursor: number;
	resetRequired: boolean;
	briefs: ConversationBrief[];
	turnStatus: "pending" | "retrying" | "idle";
	decisions: {
		id: string;
		role: string;
		via: ManagerRole[];
		kind: DecisionRequest["kind"];
		status: string;
	}[];
	review?: { taskId: string; packetId: string; stale: boolean };
}

export type TaskId = string;
export type JobId = string;
export type RequestId = string;
export type PacketId = string;
export type ProposalId = string;
export type CanaryId = string;
export type RunId = string;
export type CheckpointId = string;

export interface RepoRunKey {
	projectId: ProjectId;
	taskId: TaskId;
	repoId: RepoId;
	jobId: JobId;
}

export interface DecisionScope {
	projectId: ProjectId;
	taskId: TaskId;
	repoId?: RepoId;
	jobId?: JobId;
}

export type AuthenticatedActor = {
	id: string;
	role: "operator" | "coordinator" | "first-mate" | "project-manager";
};
/** Private control-manifest projection; contains no configuration values or credentials. */
export interface ServiceSettingsChange {
	operationId: string;
	expectedActiveRevision: number;
	stagedRevision: number;
	applyMode: "restart" | "supervisor";
	preflight: {
		result: "pending-supervisor" | "ready" | "failed";
		message: string;
	};
}
export type ManagerRole = "first-mate" | "project-manager";
export interface OperatorQuestion {
	taskId: TaskId;
	target: ManagerRole;
	question: string;
	submissionId: string;
}
export interface PortfolioRecommendation {
	projectId: ProjectId;
	reason: string;
}
export interface ManagerEscalation {
	proposal: string;
	unresolvedQuestionIds: string[];
	options: string[];
	recommendation: string;
	costOfWaiting: string;
}
export interface DecisionThread {
	origin: {
		kind: "workflow" | "operator";
		requester: AuthenticatedActor;
		checkpointId?: CheckpointId;
	};
	stage: ManagerRole | "operator";
	turns: { role: ManagerRole; reason: string }[];
	escalation?: ManagerEscalation;
}
export const FACTORY_PLANNER_GUIDANCE = "prompts/factory-planner-guidance.md";
export interface LocalResourceEnrollment {
	ownerProjectId: ProjectId;
	resourceId: string;
	targetProjectId: ProjectId;
	minimumSample: number;
}
export interface ResourceOverlay {
	targetProjectId: ProjectId;
	resourceId: string;
	revision: string;
	digest: string;
}
export interface LocalResourceState {
	ownerProjectId: ProjectId;
	ownerRepoId: RepoId;
	knownGood: ResourceOverlay;
	active: ResourceOverlay;
	canaryId?: CanaryId;
}
export interface LocalCanaryPreparation {
	preparedAt: number;
	expected: LocalResourceState;
	candidate: ResourceOverlay;
	job: RepoRunKey;
	cohort: string;
	baseline: {
		passed: number;
		failed: number;
		medianDurationMs: number;
		escalations: number;
	};
}
export interface FactoryQuestion {
	id: string;
	text: string;
	options?: string[];
	allowFreeform?: boolean;
}
export interface AgentPermissionDiff {
	agentId: string;
	projectId: string;
	tool: string;
	profileRevision: number;
	profileDigest: string;
	charterVersion: number;
	before: { version: number; grants: string[]; denied: string[] };
	after: { version: number; grants: string[]; denied: string[] };
	beforeTools: string[];
	afterTools: string[];
	binding: string;
}
export interface AgentPermissionConfirmation {
	channel: "dashboard";
	confirmedAt: number;
	binding: string;
	outcome: "approved" | "denied" | "stale" | "expired";
}
export type DecisionPayload =
	| { kind: "clarification"; payload: { questions: FactoryQuestion[] } }
	| { kind: "agent_permission"; payload: AgentPermissionDiff }
	| {
			kind: "permission";
			payload:
				| { operation: "dependency-access"; scope: { registry: string } }
				| { operation: "add_one_retry"; scope: { jobId: JobId } }
				| { operation: "design_signoff"; scope: DesignScope };
	  }
	| {
			kind: "improvement";
			payload: {
				proposalId: ProposalId;
				proposalVersion: number;
				targetResource: string;
			};
	  }
	| {
			kind: "canary";
			payload: {
				operation:
					| "activate_factory_resource"
					| "restore_factory_resource"
					| "promote_factory_resource";
				digest?: string;
				canaryId?: CanaryId;
				resourceId: string;
				revision: string;
				knownGoodRevision: string;
				minimumSample: number;
				targetMetric: string;
				baseline: { passed: number; failed: number };
			};
	  }
	| {
			kind: "update_install";
			payload: {
				candidateId: string;
				targetInstallationId: string;
				artifactDigest: string;
				baseReleaseId: string;
			};
	  }
	| {
			kind: "local_review";
			payload: {
				packetId: PacketId;
				packetVersion: number;
				candidateSetDigest: string;
			};
	  }
	| {
			kind: "release";
			payload: {
				packetId: PacketId;
				packetVersion: number;
				actions: ReleaseAction[];
				policyFingerprint: string;
				previousRun: RequestId | null;
			};
	  };
export type DecisionInput = DecisionPayload & {
	requester: AuthenticatedActor;
	assignee: string;
	reason: string;
	scope: DecisionScope;
	checkpointId?: CheckpointId;
	expiresAt: number;
};
export type Decision =
	| { action: "answer"; answers: Record<string, string> }
	| { action: "approve" | "deny" }
	| { action: "revise"; feedback: string };
export interface DecisionResolution {
	requestId: RequestId;
	scope: DecisionScope;
	version: number;
	decision: Decision;
}
export type DecisionRequest = DecisionInput & {
	requestId: RequestId;
	version: number;
	status: "pending" | "resolved" | "cancelled";
	resolution?: { actor: AuthenticatedActor; decision: Decision };
	thread?: DecisionThread;
	agentConfirmation?: AgentPermissionConfirmation;
	/** Coordinator-pinned failed attempt; never taken from a browser decision. */
	retryVersion?: number;
};
export interface FactoryEvent {
	cursor: number;
	timestamp: number;
	scope: DecisionScope;
	type: string;
	summary: string;
}
export interface WorktreeLease {
	branch: string;
	path: string;
	baseSha: string;
}
export interface EnrolledRepo {
	projectId: ProjectId;
	repoId: RepoId;
	clonePath: string;
	workspaceRoot: string;
	baseRef: string;
	qualityProfile: QualityConfig;
	worktrunkPolicy: "hooks-disabled";
}
export interface PinnedPbtOptions {
	request: string;
	workflow?: FactoryWorkflowId;
	qualityProfile: QualityConfig;
	model?: string;
	resourceOverlay?: ResourceOverlay;
	agentProfiles?: import("./agent-catalog.js").PinnedWorkflowProfiles;
	resourceCanaryId?: CanaryId;
}
export interface FactoryCheckpoint {
	id: CheckpointId;
	questions: FactoryQuestion[];
}
export interface DesignScope {
	jobId: JobId;
	previewRevision: number;
	previewDigest: string;
}
export interface DesignPreview {
	scope: DesignScope;
	html: string;
}
export type DesignResponse = DesignScope &
	({ action: "approve" } | { action: "revise"; feedback: string });
export interface ApprovedDesign {
	previewDir: string;
	scope: DesignScope;
}
export interface WorkerActivity {
	attempt: number;
	sequence: number;
	role: string;
	stage: string;
	kind: string;
	text?: string;
	expired?: boolean;
}

export interface FactoryWorkflowInvocation {
	activity?: (event: import("../one-for-all/types.js").ProgressEvent) => void;
	key: RepoRunKey;
	runId: RunId;
	version: number;
	qualityProfile: QualityConfig;
	model: string;
	response?: CheckpointResponse;
	approvedDesign?: ApprovedDesign;
	reviewerCandidate?: () => ReviewerCandidate;
	/** Trusted runtime entry point, never read from an invocation file. */
	phaseEntrypoint: string;
	phaseExecutor?: import("../one-for-all/subagent.js").FactoryPhaseExecutor;
	qualityExecutor?: typeof import("../one-for-all/quality.js").runQualityCommand;
	plannerGuidance?: string;
	agentProfiles?: import("./agent-catalog.js").PinnedWorkflowProfiles;
}
export interface CheckpointResponse {
	key: RepoRunKey;
	runId: RunId;
	checkpointId: CheckpointId;
	phase?: "design";
	answers: Record<string, string>;
}
export interface WorkerInvocation {
	key: RepoRunKey;
	runId: RunId;
	workspace: WorktreeLease;
	options: PinnedPbtOptions;
	response?: CheckpointResponse;
	priorResponses?: CheckpointResponse[];
	designResponse?: DesignResponse;
	resourceGuidance?: string;
}
export type WorkerOutcome =
	| { status: "completed"; reviewCommitSha?: string }
	| { status: "failed" | "cancelled" }
	| {
			status: "paused";
			checkpointId: CheckpointId;
			request: Extract<DecisionPayload, { kind: "clarification" }>;
			phase?: "design";
	  }
	| {
			status: "paused";
			checkpointId: CheckpointId;
			request: {
				kind: "permission";
				payload: { operation: "design_signoff"; scope: DesignScope };
			};
			preview: DesignPreview;
	  };
export interface HostedPhaseIdentity {
	key: RepoRunKey;
	runId: string;
	attempt: number;
	phaseId: string;
	role: import("./agent-catalog.js").WorkerAgentId | "quality";
	profileRevision: number;
	budgetRevision: number;
	policyRevision: number;
}
export interface HostedPhaseLease extends HostedPhaseIdentity {
	id: string;
	state: "reserved" | "running" | "fenced" | "finished";
	process?: ProcessIdentity;
	containerId?: string;
}

export interface JobLease {
	key: RepoRunKey;
	runId: RunId;
	version: number;
}
export type JobState =
	| "queued"
	| "running"
	| "waiting"
	| "blocked"
	| "completed"
	| "failed"
	| "cancelled";

export type TaskState =
	| "queued"
	| "triage"
	| "running"
	| "waiting"
	| "blocked"
	| "review-ready"
	| "releasing"
	| "release-partial"
	| "released"
	| "completed"
	| "failed"
	| "cancelled";

export interface ProjectRepoRegistration {
	id: RepoId;
}
export interface IntegrationRecipeConfig {
	id: string;
	version: number;
	repoIds: RepoId[];
	scenario: string;
	executable: string;
	args: string[];
	timeoutMs: number;
}
export interface RecipeBinding {
	id: string;
	version: number;
	digest: string;
}
export interface ProjectCharter {
	id: ProjectId;
	productContext: string;
	goals: string[];
	version: number;
	repos: ProjectRepoRegistration[];
	workflows: string[];
	actions: string[];
	/** Explicit source IDs permitted to create unattended work for this project. */
	sources?: string[];
	externalBacklogLimit?: number;
	/** Maximum fresh retry jobs; disabled unless explicitly pinned. */
	retryCeiling?: number;
	integrationRecipes?: IntegrationRecipeConfig[];
}
export interface OperatorIntent {
	version: number;
	standingPreferences: string[];
	priorities: Record<ProjectId, number>;
}
export type ExternalSourceKind = "github" | "support" | "monitoring";
export type TaskSource =
	| { kind: "manual" | "cli" | "improvement" | "schedule"; externalId: string }
	| {
			kind: ExternalSourceKind;
			externalId: string;
			sourceId: string;
			repoId: RepoId;
			routingDigest: string;
	  };

export type SourceBinding = {
	sourceId: string;
	projectId: ProjectId;
	repoId: RepoId;
	/** Owner-written instructions, never assembled from webhook fields. */
	request: string;
	ratePerMinute: number;
	workflow?: FactoryWorkflowId;
} & (
	| {
			kind: "github";
			github: {
				installationId: string;
				repositoryId: string;
				owner: string;
				repository: string;
				labels: string[];
			};
	  }
	| { kind: "support" }
	| { kind: "monitoring"; monitoring: { transitions: string[] } }
);
export interface SourceEvent {
	/** Trusted enrollment chosen from the request path, never the request body. */
	binding: SourceBinding;
	providerEventId: string;
	itemId: string;
	threadId?: string;
	eventClass: string;
	timestamp: number;
	title: string;
	text: string;
	url?: string;
}
export type IntakeOutcome =
	| { outcome: "queued" | "duplicate"; taskId: TaskId }
	| { outcome: "ignored" }
	| { outcome: "paused" | "rate-limited" | "backlog-full"; reason: string };
export interface SourceStatus {
	sourceId: string;
	paused: boolean;
	ignored: number;
	discardedPaused: number;
	rateLimited: number;
	backlogFull: number;
	archivedReceipts: number;
	lastReason?: string;
}
export interface TaskSubmission {
	projectId: ProjectId;
	title: string;
	request: string;
	source: TaskSource;
	repoIds?: RepoId[];
	workflow?: FactoryWorkflowId;
	priority?: number;
}
export interface AcceptanceScenario {
	scenario: string;
	repoIds: RepoId[];
}
export interface RepoJobPlan {
	repoId: RepoId;
	request: string;
	dependsOn: RepoId[];
	workflow?: FactoryWorkflowId;
}
export interface RepoPlan {
	jobs: RepoJobPlan[];
	acceptance: AcceptanceScenario;
}
export interface Task {
	id: TaskId;
	projectId: ProjectId;
	title: string;
	request: string;
	source: TaskSource;
	workflow?: FactoryWorkflowId;
	priority?: number;
	repoIds?: RepoId[];
	state: TaskState;
	createdAt: number;
	version: number;
	charterVersion: number;
	intentVersion?: number;
	/** Bounded, untrusted display data. Never included in worker instructions. */
	sourceContext?: Pick<
		SourceEvent,
		"text" | "url" | "timestamp" | "eventClass" | "threadId"
	>;
	/** The approved proposal that originated this ordinary, separately released task. */
	improvement?: {
		proposalId: ProposalId;
		version: number;
		targetResource: string;
	};
	/** Explicitly marks an ordinary Eregion task as an installation candidate. */
	selfUpdate?: {
		targetInstallationId: string;
		threadId: ThreadId;
		briefVersion: number;
		baseReleaseId?: string;
		baseSourceCommit?: string;
		proposalId?: string;
		sponsorship?: { policyRevision: number; submissionId: string };
	};
	/** Attached once by the scoped Project Manager before linked work begins. */
	repoPlan?: RepoPlan;
	recipe?: RecipeBinding;
	/** Product intent; a passing trusted recipe does not certify every criterion. */
	acceptanceCriteria?: string[];
	chatBrief?: { threadId: ThreadId; version: number };
	blocker?: string;
	waitingReason?: "triage" | "capacity" | "decision" | "blocker";
}
export type ParentTask = Task & { repoPlan: RepoPlan };
export interface CandidateRevision {
	repoId: RepoId;
	headSha: string;
	baseSha: string;
}
export interface ReleaseAction {
	operation: "merge" | "deploy";
	candidate: CandidateRevision;
	/** Full base ref for a merge, or exact environment name for a deployment. */
	target: string;
	order: number;
}
export type CanaryState =
	| "sampling"
	| "inconclusive"
	| "met"
	| "regressed"
	| "stopped";
export interface Canary {
	canaryId: CanaryId;
	requestId: RequestId;
	projectId: ProjectId;
	resourceId: string;
	revision: string;
	knownGoodRevision: string;
	targetMetric: string;
	minimumSample: number;
	baseline: { passed: number; failed: number };
	samples: { passed: number; failed: number };
	state: CanaryState;
	startedAt: number;
	stoppedAt?: number;
	cohort?: string;
	digest?: string;
	baselineMedianDurationMs?: number;
	baselineEscalations?: number;
	medianDurationMs?: number;
	escalations?: number;
}
export interface CanaryResult {
	canaryId: CanaryId;
	state: CanaryState;
	samples: { passed: number; failed: number };
	rollbackRevision?: string;
}
export interface DraftPr {
	repoId: RepoId;
	number: number;
	url: string;
}
export interface VerificationEvidence {
	type: "integration-test" | "observed-run";
	result: "passed" | "failed";
	commands: string[];
	startedAt: number;
	completedAt: number;
	scenario: string;
	revisions: CandidateRevision[];
	provenance: {
		sandboxId: string;
		realComponents: boolean;
		visualArtifactId?: number;
	};
	artifactIds: number[];
	exitCode?: number;
}
export interface ReleaseManifest {
	releaseId: string;
	baseReleaseId: string;
	coordinatorPackageDigest: string;
	localSourceCommit: string;
	localSourceTree: string;
	schema: { minimum: number; maximum: number };
	checkpointCompatibility: string;
	invocationCompatibility: string;
	workerImageIds: string[];
}

export interface UpdateCandidate {
	candidateId: string;
	status: "staged" | "blocked";
	packetId: PacketId;
	packetVersion: number;
	taskId: TaskId;
	targetInstallationId: string;
	candidateSetDigest: string;
	artifactDigest: string;
	artifactPath: string;
	buildRecipeDigest: string;
	baseReleaseId: string;
	currentReleaseId: string;
	manifest: ReleaseManifest;
	verifiedAt: number;
	verificationRecipeDigest?: string;
	provenance?: VerificationEvidence["provenance"];
	blocker?: string;
}

export interface UpdateInstallIntent {
	intentId: string;
	requestId: RequestId;
	candidateId: string;
	targetInstallationId: string;
	artifactDigest: string;
	baseReleaseId: string;
	status: "queued" | "delivered" | "withdrawn" | "stale" | "settled";
	createdAt: number;
	acknowledgedAt?: number;
	policyRevision?: number;
	packetId?: PacketId;
	packetVersion?: number;
	candidateSetDigest?: string;
	buildRecipeDigest?: string;
}

export interface ReviewPacket {
	packetId: PacketId;
	version: number;
	taskId: TaskId;
	candidateSet: CandidateRevision[];
	childQualityResults: Array<{ repoId: RepoId; state: JobState }>;
	acceptance: AcceptanceScenario;
	evidence: VerificationEvidence;
	linkedPrs: DraftPr[];
	rolloutNotes: string[];
	recoveryNotes: string[];
	createdAt: number;
	recipe?: RecipeBinding;
}
export interface DispatchSummary {
	dispatched: Task[];
	waiting: Array<{
		taskId: TaskId;
		reason: "triage" | "capacity" | "decision" | "blocker";
	}>;
}
export interface ProcessIdentity {
	pid: number;
	bootId: string;
	startTime: string;
}
export type Liveness = "live" | "dead" | "unknown";
export interface FactoryJob extends JobLease {
	state: JobState;
	title?: string;
	options?: PinnedPbtOptions;
	workspace?: WorktreeLease;
	baseSha?: string;
	owner?: ProcessIdentity;
	workerId?: string;
	response?: CheckpointResponse;
	answerHistory?: CheckpointResponse[];
	preview?: DesignPreview;
	checkpointPhase?: "design";
	designResponse?: DesignResponse;
	reviewCommitSha?: string;
	requestId?: RequestId;
	cancelRequested?: boolean;
	/** Coordinator timestamp at which this attempt acquired a worker lease. */
	startedAt?: number;
	/** Successful launch observed by the coordinator for this lease only. */
	workerStartedAt?: number;
	terminalAt?: number;
	closed?: boolean;
	recoveryHold?: boolean;
	configFingerprint?: string;
	retryCeiling?: number;
	retryCount?: number;
	retryOf?: JobId;
}

export function sameScope(a: DecisionScope, b: DecisionScope): boolean {
	return (
		Boolean(a && b) &&
		a.projectId === b.projectId &&
		a.taskId === b.taskId &&
		a.repoId === b.repoId &&
		a.jobId === b.jobId
	);
}

export function validAnswers(
	questions: FactoryQuestion[],
	answers: unknown,
): answers is Record<string, string> {
	if (!answers || typeof answers !== "object" || Array.isArray(answers))
		return false;
	const entries = Object.entries(answers);
	return (
		entries.length === questions.length &&
		questions.every(
			({ id, options, allowFreeform }) =>
				Object.hasOwn(answers, id) &&
				(allowFreeform !== false ||
					options?.includes((answers as Record<string, string>)[id])),
		) &&
		entries.every(
			([, value]) =>
				typeof value === "string" &&
				value.trim().length > 0 &&
				value.length <= 8192,
		) &&
		Buffer.byteLength(JSON.stringify(entries)) <= 32 * 1024
	);
}

export function validQuestions(
	questions: unknown,
): questions is FactoryQuestion[] {
	if (
		!Array.isArray(questions) ||
		questions.length < 1 ||
		questions.length > 20
	)
		return false;
	return (
		questions.every(
			(q) =>
				q &&
				typeof q.id === "string" &&
				/^[a-zA-Z0-9_-]{1,128}$/.test(q.id) &&
				typeof q.text === "string" &&
				q.text.trim().length > 0 &&
				q.text.length <= 4096 &&
				(q.allowFreeform === undefined ||
					typeof q.allowFreeform === "boolean") &&
				(q.options === undefined ||
					(Array.isArray(q.options) &&
						q.options.length <= 20 &&
						q.options.every(
							(item: unknown) =>
								typeof item === "string" && item.trim() && item.length <= 1024,
						))) &&
				(q.allowFreeform !== false || Boolean(q.options?.length)),
		) && new Set(questions.map((q) => q.id)).size === questions.length
	);
}
