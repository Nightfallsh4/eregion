import { createHash } from "node:crypto";
import { summarizeOutcomes, type OutcomeSummary } from "./outcomes.js";
import type {
	AuthenticatedActor,
	DecisionRequest,
	RequestId,
	Task,
} from "./contracts.js";
import type { FactoryStore } from "./store.js";
import { SELF_FIX_RESOURCE } from "./quick-fix-policy.js";

const day = 86_400_000;
export const DEFAULT_IMPROVEMENT_REVIEW_INTERVAL_MS = 7 * day;
export const DEFAULT_IMPROVEMENT_LOOKBACK_MS = 30 * day;
export const MIN_COMPARABLE_RUNS = 10;

export interface AuthorisedRedactedExcerpt {
	summaryId: string;
	text: string;
}

/** The only data supplied to the read-only improvement provider. */
export interface ImprovementReviewContext {
	summaries: OutcomeSummary[];
	authorisedExcerpts: AuthorisedRedactedExcerpt[];
	allowedResources: readonly string[];
}

export interface ImprovementCandidate {
	targetResource: string;
	observedPattern: string;
	supportingSummaryIds: string[];
	predictedBenefit: string;
	risk: string;
	measure: string;
	rollbackStrategy: string;
}

export interface ImprovementProposal extends ImprovementCandidate {
	subject?: { kind: "self-fix"; category: "display-copy" };
	proposalId: string;
	version: number;
	projectId: string;
	baseline: {
		cohort: string;
		count: number;
		conclusion: "observed" | "inconclusive";
	};
	/** Kept for idempotency, but never exposed to the agent or dashboard prose. */
	fingerprint: string;
	createdAt: number;
}

export interface ImprovementServiceOptions {
	store: FactoryStore;
	provider: (
		context: ImprovementReviewContext,
	) => Promise<ImprovementCandidate[]>;
	/** Project-owned prompt/workflow resources that may be proposed for work. */
	allowedResources: ReadonlyMap<string, readonly string[]>;
	authorisedExcerpts?: readonly AuthorisedRedactedExcerpt[];
}

function digest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function validText(value: unknown, max: number): value is string {
	return (
		typeof value === "string" && Boolean(value.trim()) && value.length <= max
	);
}

function safeExcerpts(
	excerpts: readonly AuthorisedRedactedExcerpt[],
	summaries: readonly OutcomeSummary[],
): AuthorisedRedactedExcerpt[] {
	const known = new Set(summaries.map(({ summaryId }) => summaryId));
	return excerpts
		.filter(
			(entry) =>
				entry &&
				typeof entry.summaryId === "string" &&
				known.has(entry.summaryId) &&
				validText(entry.text, 4_096),
		)
		.map(({ summaryId, text }) => ({ summaryId, text }));
}

function candidateIsSafe(
	candidate: ImprovementCandidate,
	summary: OutcomeSummary,
	allowed: readonly string[],
): boolean {
	return (
		candidate &&
		allowed.includes(candidate.targetResource) &&
		validText(candidate.observedPattern, 1_024) &&
		validText(candidate.predictedBenefit, 1_024) &&
		validText(candidate.risk, 1_024) &&
		validText(candidate.measure, 1_024) &&
		validText(candidate.rollbackStrategy, 1_024) &&
		Array.isArray(candidate.supportingSummaryIds) &&
		candidate.supportingSummaryIds.length > 0 &&
		candidate.supportingSummaryIds.length <= 20 &&
		candidate.supportingSummaryIds.every((id) => id === summary.summaryId)
	);
}

/**
 * The improvement agent is deliberately only a proposal provider. It receives
 * no store, filesystem, tasks, release service, credentials, or callable tool.
 */
export class ImprovementService {
	constructor(private readonly options: ImprovementServiceOptions) {}

	async runImprovementReview(now: number): Promise<ImprovementProposal[]> {
		if (!Number.isSafeInteger(now) || now < DEFAULT_IMPROVEMENT_LOOKBACK_MS)
			throw new Error("Invalid improvement review time");
		const proposals: ImprovementProposal[] = [];
		for (const [projectId, allowedResources] of this.options.allowedResources) {
			const summaries = summarizeOutcomes({
				store: this.options.store,
				projectId,
				from: now - DEFAULT_IMPROVEMENT_LOOKBACK_MS,
				to: now,
			});
			// A completed-only cohort cannot justify a change proposal. It remains
			// visible in its summary, but is not translated into agent work.
			const candidatesForReview = summaries
				.filter((summary) => summary.gateOutcomes.failed > 0)
				.sort((a, b) => b.gateOutcomes.failed - a.gateOutcomes.failed)
				.slice(0, 15);
			if (!candidatesForReview.length) continue;
			const context: ImprovementReviewContext = {
				summaries: candidatesForReview.map((summary) => ({
					...summary,
					outcomeIds: [],
				})),
				allowedResources,
				authorisedExcerpts: safeExcerpts(
					this.options.authorisedExcerpts ?? [],
					candidatesForReview,
				).slice(0, 16),
			};
			const candidates = await this.options.provider(context);
			if (!Array.isArray(candidates) || candidates.length > 20)
				throw new Error("Invalid improvement provider response");
			for (const candidate of candidates) {
				const summary = candidatesForReview.find((entry) =>
					candidate.supportingSummaryIds?.includes(entry.summaryId),
				);
				if (!summary || !candidateIsSafe(candidate, summary, allowedResources))
					continue;
				const count = summary.gateOutcomes.passed + summary.gateOutcomes.failed;
				const baseline = {
					cohort: `${summary.workflow}@${summary.revision}:${summary.workloadClass}`,
					count,
					conclusion:
						count < MIN_COMPARABLE_RUNS
							? ("inconclusive" as const)
							: ("observed" as const),
				};
				const fingerprint = digest({
					projectId,
					targetResource: candidate.targetResource,
					observedPattern: candidate.observedPattern,
					supportingSummaryIds: [...candidate.supportingSummaryIds].sort(),
					baseline,
				});
				const proposal: ImprovementProposal = {
					targetResource: candidate.targetResource,
					observedPattern: candidate.observedPattern,
					supportingSummaryIds: [...candidate.supportingSummaryIds],
					predictedBenefit: candidate.predictedBenefit,
					risk: candidate.risk,
					measure: candidate.measure,
					rollbackStrategy: candidate.rollbackStrategy,
					subject:
						candidate.targetResource === SELF_FIX_RESOURCE
							? { kind: "self-fix", category: "display-copy" }
							: undefined,
					proposalId: `improvement-${fingerprint.slice(0, 24)}`,
					version: 1,
					projectId,
					baseline,
					fingerprint,
					createdAt: now,
				};
				if (this.options.store.saveImprovementProposal(proposal))
					proposals.push(proposal);
			}
		}
		return proposals;
	}
}

export function createImprovementService(
	options: ImprovementServiceOptions,
): ImprovementService {
	return new ImprovementService(options);
}

/** Functional entry point for schedulers that retain a service instance. */
export function runImprovementReview(
	service: ImprovementService,
	now: number,
): Promise<ImprovementProposal[]> {
	return service.runImprovementReview(now);
}

/** Request an operator decision; this deliberately creates no task or job. */
export function requestImprovement(
	store: FactoryStore,
	proposalId: string,
	actor: AuthenticatedActor,
	now = Date.now(),
): DecisionRequest {
	const proposal = store.getImprovementProposal(proposalId);
	if (
		!proposal ||
		proposal.subject?.kind === "self-fix" ||
		!/^(?:prompts|workflows)\/[a-zA-Z0-9_./-]{1,240}$/.test(
			proposal.targetResource,
		)
	)
		throw new Error("Improvement proposal cannot target this resource");
	return store.openDecision(
		{
			kind: "improvement",
			payload: {
				proposalId: proposal.proposalId,
				proposalVersion: proposal.version,
				targetResource: proposal.targetResource,
			},
			requester: actor,
			assignee: actor.id,
			reason: `Approve normal work for improvement ${proposal.proposalId}`,
			scope: { projectId: proposal.projectId, taskId: proposal.proposalId },
			expiresAt: now + 7 * day,
		},
		now,
	);
}

/** Idempotently retrieve the ordinary task atomically created during approval. */
export function enqueueApprovedImprovement(
	store: FactoryStore,
	requestId: RequestId,
): Task {
	return store.enqueueApprovedImprovement(requestId);
}
