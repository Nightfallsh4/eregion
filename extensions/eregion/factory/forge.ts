import type {
	CandidateRevision,
	DraftPr,
	PacketId,
	ProcessIdentity,
	ReleaseAction,
} from "./contracts.js";

export interface DeploymentTarget {
	environment: string;
	workflow: string;
	/** Owner-enrolled branch containing the trusted dispatch workflow. */
	ref: string;
	workflowRefSha: string;
}

/** Owner configuration, never constructed from a plan or worker output. */
export interface ForgeTarget {
	projectId: string;
	repoId: string;
	owner: string;
	repository: string;
	baseRef: string;
	publishDrafts: boolean;
	merge: boolean;
	deployments: DeploymentTarget[];
}

export interface DraftOperation {
	key: string;
	packetId: PacketId;
	candidate: CandidateRevision;
	target: ForgeTarget;
}

export interface ForgeOperation extends DraftOperation {
	draft?: DraftPr;
	action: ReleaseAction;
	deployment?: DeploymentTarget;
	mergedSha?: string;
	expectedTree?: string;
	authorizationExpiresAt?: number;
}

export interface ForgeInspection extends CandidateRevision {
	treeSha: string;
	targetRef: string;
	checksPassed: boolean;
	strictProtection: boolean;
	forcePushesDisabled: boolean;
	environment?: string;
	deploymentReady?: boolean;
}

export type ForgeResult =
	| {
			status: "applied";
			mergedSha?: string;
			treeSha?: string;
			deployedSha?: string;
			environment?: string;
	  }
	| { status: "failed" | "unknown" | "stale" };

export interface AppliedReleaseAction {
	action: ReleaseAction;
	mergedSha?: string;
	deployedSha?: string;
}
export interface ReleaseOutcome {
	requestId: string;
	status: "running" | "stopped" | "partial" | "released";
	applied: AppliedReleaseAction[];
	reason?: string;
	uncertainOrder?: number;
}
export interface ReleaseRun extends ReleaseOutcome {
	taskId: string;
	packetId: PacketId;
	revision: number;
	owner: ProcessIdentity;
	intent?: ForgeOperation;
}

export interface Forge {
	publishDraft(operation: DraftOperation): Promise<DraftPr>;
	reconcileDraft?(operation: DraftOperation): Promise<DraftPr | null>;
	inspect(operation: ForgeOperation): Promise<ForgeInspection>;
	mergeExpectedHead(operation: ForgeOperation): Promise<ForgeResult>;
	dispatchDeployment(operation: ForgeOperation): Promise<ForgeResult>;
	/** Read-only recovery. A missing receipt is not proof an effect failed. */
	reconcile(operation: ForgeOperation): Promise<ForgeResult>;
}

export const isCommitSha = (value: unknown): value is string =>
	typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);

export function sameCandidate(
	a: CandidateRevision,
	b: CandidateRevision,
): boolean {
	return (
		a.repoId === b.repoId && a.headSha === b.headSha && a.baseSha === b.baseSha
	);
}

export function sameCandidateSet(
	a: CandidateRevision[],
	b: CandidateRevision[],
): boolean {
	return (
		a.length === b.length &&
		a.every((candidate) => b.some((entry) => sameCandidate(candidate, entry)))
	);
}
