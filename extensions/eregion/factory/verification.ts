import type {
	CandidateRevision,
	TaskId,
	VerificationEvidence,
} from "./contracts.js";
import type { FactoryStore } from "./store.js";

export type VerificationRecipe = (
	revisions: CandidateRevision[],
) => Promise<VerificationEvidence>;
export interface VerificationServiceOptions {
	store: FactoryStore;
	recipes: Record<string, VerificationRecipe>;
	now?: () => number;
}

function revisions(value: CandidateRevision[]): CandidateRevision[] {
	if (!Array.isArray(value) || value.length < 1 || value.length > 20)
		throw new Error("Invalid candidate revision set");
	const result = value.map((revision) => {
		if (
			!revision ||
			!/^[a-zA-Z0-9_-]{1,100}$/.test(revision.repoId) ||
			!/^[a-f0-9]{40}$/.test(revision.headSha) ||
			!/^[a-f0-9]{40}$/.test(revision.baseSha)
		)
			throw new Error("Invalid candidate revision");
		return { ...revision };
	});
	if (new Set(result.map(({ repoId }) => repoId)).size !== result.length)
		throw new Error("Duplicate candidate repository");
	return result;
}

function sameRevisions(
	a: CandidateRevision[],
	b: CandidateRevision[],
): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

export function validEvidence(
	evidence: VerificationEvidence,
	candidateSet: CandidateRevision[],
): boolean {
	if (
		!evidence ||
		!(["integration-test", "observed-run"] as string[]).includes(
			evidence.type,
		) ||
		!(["passed", "failed"] as string[]).includes(evidence.result) ||
		!sameRevisions(evidence.revisions, candidateSet) ||
		!evidence.scenario?.trim() ||
		!evidence.provenance?.sandboxId ||
		!Array.isArray(evidence.commands) ||
		!evidence.commands.length ||
		!Number.isSafeInteger(evidence.startedAt) ||
		!Number.isSafeInteger(evidence.completedAt) ||
		evidence.completedAt < evidence.startedAt ||
		!Array.isArray(evidence.artifactIds) ||
		evidence.artifactIds.some((id) => !Number.isSafeInteger(id) || id < 1)
	)
		return false;
	return (
		evidence.type !== "observed-run" ||
		(evidence.provenance.realComponents === true &&
			Number.isSafeInteger(evidence.provenance.visualArtifactId) &&
			(evidence.provenance.visualArtifactId ?? 0) > 0)
	);
}

export class VerificationService {
	constructor(private readonly options: VerificationServiceOptions) {}

	async verifyCandidateSet(
		taskId: TaskId,
		candidateSet: CandidateRevision[],
		recipeId: string,
	): Promise<VerificationEvidence> {
		const task = this.options.store.getTask(taskId);
		if (!task?.repoPlan)
			throw new Error("Task has no repository acceptance scenario");
		const normalized = revisions(candidateSet);
		const planned = task.repoPlan.jobs.map((job) => job.repoId);
		if (
			planned.length !== normalized.length ||
			planned.some(
				(repoId) => !normalized.some((item) => item.repoId === repoId),
			)
		)
			throw new Error("Candidate set does not match the repository plan");
		const recipe = this.options.recipes[recipeId];
		if (!recipe) throw new Error("Verification recipe is not charter-approved");
		const evidence = await recipe(normalized);
		if (!validEvidence(evidence, normalized))
			throw new Error(
				"Verification evidence lacks bound real-component provenance",
			);
		this.options.store.recordVerification(
			taskId,
			evidence,
			(this.options.now ?? Date.now)(),
		);
		return evidence;
	}
}

export function createVerificationService(
	options: VerificationServiceOptions,
): VerificationService {
	return new VerificationService(options);
}

export function verifyCandidateSet(
	service: VerificationService,
	taskId: TaskId,
	revisions: CandidateRevision[],
	recipeId: string,
): Promise<VerificationEvidence> {
	return service.verifyCandidateSet(taskId, revisions, recipeId);
}
