import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
	CandidateRevision,
	DecisionRequest,
	EnrolledRepo,
	RecipeBinding,
	RepoRunKey,
	ReviewPacket,
	Task,
	VerificationEvidence,
} from "./contracts.js";
import { sameScope } from "./contracts.js";
import type { RunIntegration } from "./integration-runner.js";
import { recipeBinding, type ProjectRegistry } from "./projects.js";
import { indexIntegrationLog } from "./retention.js";
import { createReviewPacketService } from "./review-packet.js";
import { BoundaryRejectedError } from "./sandbox.js";
import {
	assertPrivate,
	candidateSetDigest,
	type FactoryStore,
} from "./store.js";
import { validEvidence } from "./verification.js";
import type { CandidateSnapshot, WorktreeProvisioner } from "./worktrees.js";

export interface LocalReviewOptions {
	store: FactoryStore;
	registry: ProjectRegistry;
	worktrees: Pick<WorktreeProvisioner, "snapshot">;
	repos: readonly EnrolledRepo[] | (() => readonly EnrolledRepo[]);
	matchesWorker?: (
		repo: EnrolledRepo,
		fingerprint: string | undefined,
	) => boolean;
	run: RunIntegration;
	operatorId: string;
	capacity: number;
	signal?: AbortSignal;
	now?: () => number;
}

export function createLocalReviewService({
	store,
	registry,
	repos,
	matchesWorker,
	worktrees,
	run,
	operatorId,
	capacity,
	signal,
	now = Date.now,
}: LocalReviewOptions) {
	const packets = createReviewPacketService({ store, now });
	const root = join(store.stateDir, "verification");
	const active = new Set<string>();
	const directory = () => {
		mkdirSync(root, { mode: 0o700, recursive: true });
		assertPrivate(root, "directory");
		return mkdtempSync(join(root, "snapshot-"));
	};
	const enrolled = (key: RepoRunKey) =>
		(typeof repos === "function" ? repos() : repos).find(
			(repo) => repo.projectId === key.projectId && repo.repoId === key.repoId,
		);
	const recipeFor = (task: Task) => {
		const recipe =
			task.recipe && registry.recipe(task.projectId, task.recipe.id);
		return recipe &&
			task.recipe?.digest === recipeBinding(recipe).digest &&
			registry.project(task.projectId)?.version === task.charterVersion
			? recipe
			: undefined;
	};
	async function snapshot(
		key: RepoRunKey,
		path: string,
	): Promise<CandidateSnapshot> {
		const job = store.getJob(key);
		const repo = enrolled(key);
		if (
			!job ||
			!sameScope(job.key, key) ||
			!repo ||
			!registry.allowsRepo(key.projectId, key.repoId) ||
			matchesWorker?.(repo, job.configFingerprint) === false ||
			!job.closed ||
			job.state !== "completed"
		)
			throw new Error("A completed enrolled candidate is required");
		return worktrees.snapshot(
			job,
			repo,
			path,
			store.getTask(key.taskId)?.selfUpdate?.baseSourceCommit,
		);
	}
	async function capture(
		taskId: string,
		path: string,
	): Promise<CandidateSnapshot[]> {
		const jobs = store
			.jobsForTask(taskId)
			.sort((a, b) => a.key.repoId.localeCompare(b.key.repoId));
		const task = store.getTask(taskId);
		if (
			!task?.repoPlan ||
			jobs.length !== task.repoPlan.jobs.length ||
			!jobs.every((job) => job.closed && job.state === "completed")
		)
			throw new Error("The exact planned jobs have not exited successfully");
		const result: CandidateSnapshot[] = [];
		for (const job of jobs) {
			const scratch = mkdtempSync(join(path, "repo-"));
			result.push(await snapshot(job.key, scratch));
		}
		return result;
	}
	const revisions = (candidates: CandidateSnapshot[]) =>
		candidates.map(({ revision }) => revision);
	async function current(
		taskId: string,
		expected: CandidateRevision[],
		binding: RecipeBinding,
	): Promise<boolean> {
		const task = store.getTask(taskId);
		if (!task || task.recipe?.digest !== binding.digest || !recipeFor(task))
			return false;
		const scratch = directory();
		try {
			return (
				candidateSetDigest(revisions(await capture(taskId, scratch))) ===
				candidateSetDigest(expected)
			);
		} catch {
			return false;
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	}

	async function verifyLocalTask(taskId: string): Promise<ReviewPacket | null> {
		if (signal?.aborted || active.has(taskId)) return null;
		const task = store.getTask(taskId);
		if (
			!task?.recipe ||
			!task.repoPlan ||
			store
				.jobsForTask(taskId)
				.some((job) => !job.closed || job.state !== "completed")
		)
			return null;
		active.add(taskId);
		let scratch: string | undefined;
		let attempt: string | undefined;
		let exited = false;
		let retainScratch = false;
		try {
			const recipe = recipeFor(task);
			const previous = store.latestReviewPacket(taskId);
			if (!recipe) {
				if (previous) store.invalidateReviewPacket(previous, now());
				store.blockVerification(
					taskId,
					"Enrolled integration recipe or project charter changed",
					now(),
				);
				return null;
			}
			if (store.verificationPending(taskId)) {
				store.blockVerification(
					taskId,
					"Verification execution is fenced until its exit can be confirmed; no automatic replay",
					now(),
				);
				return null;
			}
			scratch = directory();
			const candidates = await capture(taskId, scratch);
			const exact = revisions(candidates);
			if (
				previous &&
				candidateSetDigest(previous.candidateSet) !== candidateSetDigest(exact)
			)
				store.invalidateReviewPacket(previous, now());
			if (previous && store.isCurrentReviewPacket(previous)) return previous;
			const status = store.localVerificationState(taskId, exact, task.recipe);
			const previousEvidence = store.verification(taskId);
			if (
				status === "passed" &&
				previousEvidence?.result === "passed" &&
				candidateSetDigest(previousEvidence.revisions) ===
					candidateSetDigest(exact)
			)
				return packets.buildReviewPacket(taskId);
			if (status) return null;
			attempt = store.claimVerification(
				taskId,
				exact,
				task.recipe,
				capacity,
				now(),
			);
			if (!attempt) return null;
			const result = await run(recipe, candidates, attempt, signal);
			exited = true;
			if (!(await current(taskId, exact, task.recipe))) {
				store.blockVerification(
					taskId,
					"Candidate content or recipe changed during verification",
					now(),
					{ id: attempt, uncertain: false },
				);
				return null;
			}
			if (
				!Number.isSafeInteger(result.exitCode) ||
				!result.sandboxId ||
				typeof result.logs !== "string"
			)
				throw new Error("Invalid integration runner result");
			const attemptRoot = join(root, attempt);
			mkdirSync(attemptRoot, { mode: 0o700 });
			writeFileSync(
				join(attemptRoot, "integration.log"),
				Buffer.from(result.logs).subarray(0, 256 * 1024),
				{ mode: 0o600, flag: "wx" },
			);
			const key = store.jobsForTask(taskId)[0].key;
			const artifact = indexIntegrationLog(store, key, attempt);
			if (!artifact) throw new Error("Integration log unavailable");
			const evidence: VerificationEvidence = {
				type: "integration-test",
				result: result.exitCode === 0 ? "passed" : "failed",
				exitCode: result.exitCode,
				commands: [JSON.stringify([recipe.executable, ...recipe.args])],
				startedAt: result.startedAt,
				completedAt: result.completedAt,
				scenario: recipe.scenario,
				revisions: exact,
				provenance: { sandboxId: result.sandboxId, realComponents: true },
				artifactIds: [artifact.id],
			};
			if (!validEvidence(evidence, exact))
				throw new Error("Invalid exact-candidate evidence");
			store.recordVerification(taskId, evidence, now(), attempt);
			return packets.buildReviewPacket(taskId);
		} catch (error) {
			const previous = store.latestReviewPacket(taskId);
			if (previous) store.invalidateReviewPacket(previous, now());
			const uncertain = Boolean(
				attempt && !exited && !(error instanceof BoundaryRejectedError),
			);
			retainScratch = uncertain;
			store.blockVerification(
				taskId,
				uncertain
					? "Verification exit could not be confirmed; stopped without replay"
					: "Candidate snapshot or local integration validation failed",
				now(),
				(attempt && { id: attempt, uncertain }) || undefined,
			);
			return null;
		} finally {
			if (scratch && !retainScratch)
				rmSync(scratch, { recursive: true, force: true });
			active.delete(taskId);
		}
	}

	return {
		verifyLocalTask,
		async snapshotCandidate(key: RepoRunKey): Promise<CandidateRevision> {
			const scratch = directory();
			try {
				return (await snapshot(key, scratch)).revision;
			} finally {
				rmSync(scratch, { recursive: true, force: true });
			}
		},
		async withCandidate<T>(
			key: RepoRunKey,
			inspect: (snapshot: CandidateSnapshot) => T | Promise<T>,
		): Promise<T> {
			const scratch = directory();
			try {
				return await inspect(await snapshot(key, scratch));
			} finally {
				rmSync(scratch, { recursive: true, force: true });
			}
		},
		async withUpdateCandidate<T>(
			packet: ReviewPacket,
			use: (snapshot: CandidateSnapshot) => Promise<T>,
		): Promise<T> {
			const task = store.getTask(packet.taskId);
			if (
				!task?.selfUpdate ||
				!recipeFor(task) ||
				packet.candidateSet.length !== 1 ||
				!store.isCurrentReviewPacket(packet)
			)
				throw new Error("Current verified self-update packet required");
			const scratch = directory();
			try {
				const [candidate] = await capture(task.id, scratch);
				if (
					!candidate ||
					candidateSetDigest([candidate.revision]) !==
						candidateSetDigest(packet.candidateSet)
				)
					throw new Error("Exact self-update candidate changed");
				const result = await use(candidate);
				if (!recipeFor(task) || !store.isCurrentReviewPacket(packet))
					throw new Error("Review evidence changed during packaging");
				return result;
			} finally {
				rmSync(scratch, { recursive: true, force: true });
			}
		},
		async withPreviewCandidate<T>(
			packet: ReviewPacket,
			use: (checkout: string) => T | Promise<T>,
		): Promise<T> {
			const task = store.getTask(packet.taskId);
			if (
				!task ||
				!recipeFor(task) ||
				packet.candidateSet.length !== 1 ||
				!store.isCurrentReviewPacket(packet)
			)
				throw new Error("Current verified preview packet required");
			const scratch = directory();
			try {
				const candidates = await capture(task.id, scratch);
				if (
					candidateSetDigest(revisions(candidates)) !==
					candidateSetDigest(packet.candidateSet)
				) {
					store.invalidateReviewPacket(packet, now());
					throw new Error("Exact preview candidate changed");
				}
				if (!recipeFor(task) || !store.isCurrentReviewPacket(packet))
					throw new Error("Preview packet changed");
				const result = await use(candidates[0].checkout);
				if (!recipeFor(task) || !store.isCurrentReviewPacket(packet))
					throw new Error("Preview packet changed");
				return result;
			} finally {
				rmSync(scratch, { recursive: true, force: true });
			}
		},
		requestLocalReview(packetId: string): DecisionRequest {
			return store.openLocalReview(packetId, operatorId, now());
		},
		async validateApproval(request: DecisionRequest): Promise<void> {
			if (request.kind !== "local_review")
				throw new Error("Not a local review");
			const packet = store.getReviewPacket(request.payload.packetId);
			if (!packet?.recipe || !store.isCurrentReviewPacket(packet))
				throw new Error("Stale or unavailable local packet");
			if (!(await current(packet.taskId, packet.candidateSet, packet.recipe))) {
				store.invalidateReviewPacket(packet, now());
				throw new Error(
					"Stale local review: candidate, base or recipe changed",
				);
			}
		},
	};
}
