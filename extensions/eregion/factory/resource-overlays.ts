import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	FACTORY_PLANNER_GUIDANCE,
	type DecisionRequest,
	type EnrolledRepo,
	type LocalResourceEnrollment,
	type ResourceOverlay,
	type RepoRunKey,
} from "./contracts.js";
import { readBoundedText } from "./files.js";
import type { createLocalReviewService } from "./local-review.js";
import {
	guidanceDigest,
	validatePlannerGuidance,
} from "./resource-guidance.js";
import { assertPrivate, type FactoryStore } from "./store.js";
import {
	execCommand,
	gitEnvironment,
	type WorktreeProvisioner,
} from "./worktrees.js";

export { FACTORY_PLANNER_GUIDANCE, validatePlannerGuidance };

export function validateResourcePatch(
	resourceId: string,
	paths: string[],
	mode: number,
): void {
	if (
		resourceId !== FACTORY_PLANNER_GUIDANCE ||
		paths.length !== 1 ||
		paths[0] !== resourceId ||
		mode !== 0o100644
	)
		throw new Error(
			"The exact tracked, non-executable planner guidance file may be changed; all other deltas are out of scope",
		);
}

export async function inspectOwnerResource(
	enrollment: LocalResourceEnrollment,
	repo: EnrolledRepo,
	worktrees: Pick<WorktreeProvisioner, "resolveBase">,
): Promise<{ overlay: ResourceOverlay; content: string }> {
	if (
		repo.projectId !== enrollment.ownerProjectId ||
		enrollment.resourceId !== FACTORY_PLANNER_GUIDANCE
	)
		throw new Error("Invalid planner resource enrollment");
	const revision = await worktrees.resolveBase(repo);
	if (!/^[a-f0-9]{40}$/.test(revision))
		throw new Error("Invalid known-good resource revision");
	const git = (args: string[]) =>
		execCommand("git", args, repo.clonePath, gitEnvironment());
	const target = `${revision}:${enrollment.resourceId}`;
	if (
		!/^100644 blob [a-f0-9]{40}\t/.test(
			await git(["ls-tree", revision, "--", enrollment.resourceId]),
		) ||
		Number(await git(["cat-file", "-s", target])) > 16 * 1024
	)
		throw new Error(
			"Enrolled planner resource is not a bounded tracked Markdown file",
		);
	const content = validatePlannerGuidance(
		await git(["cat-file", "blob", target]),
	);
	return {
		overlay: {
			targetProjectId: enrollment.targetProjectId,
			resourceId: enrollment.resourceId,
			revision,
			digest: guidanceDigest(content),
		},
		content,
	};
}

export function readOverlayContent(
	stateDir: string,
	overlay: ResourceOverlay,
): string {
	if (
		!/^[a-f0-9]{64}$/.test(overlay.digest) ||
		overlay.resourceId !== FACTORY_PLANNER_GUIDANCE
	)
		throw new Error("Invalid planner guidance digest");
	const file = join(stateDir, "resources", `${overlay.digest}.md`);
	assertPrivate(file, "file");
	const content = validatePlannerGuidance(readBoundedText(file, 16 * 1024));
	if (guidanceDigest(content) !== overlay.digest)
		throw new Error("Stored planner resource digest mismatch");
	return content;
}

export function createResourceOverlays(options: {
	store: FactoryStore;
	enrollments: LocalResourceEnrollment[];
	repos: EnrolledRepo[];
	operatorId: string;
	worktrees: Pick<WorktreeProvisioner, "resolveBase">;
	candidates: Pick<
		ReturnType<typeof createLocalReviewService>,
		"withCandidate"
	>;
}) {
	const { store, enrollments, repos, operatorId, worktrees, candidates } =
		options;
	const root = join(store.stateDir, "resources");
	const ownerRepo = (entry: LocalResourceEnrollment) => {
		const matches = repos.filter(
			(repo) => repo.projectId === entry.ownerProjectId,
		);
		if (matches.length !== 1)
			throw new Error(
				"Planner resource owner must have one enrolled repository",
			);
		return matches[0];
	};
	function save(overlay: ResourceOverlay, content: string) {
		mkdirSync(root, { mode: 0o700, recursive: true });
		assertPrivate(root, "directory");
		try {
			writeFileSync(join(root, `${overlay.digest}.md`), content, {
				mode: 0o600,
				flag: "wx",
			});
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		readOverlayContent(store.stateDir, overlay);
	}
	function capture(entry: LocalResourceEnrollment, key: RepoRunKey) {
		if (
			key.projectId !== entry.ownerProjectId ||
			key.repoId !== ownerRepo(entry).repoId
		)
			throw new Error(
				"Improvement job is outside the resource owner's repository",
			);
		return candidates.withCandidate(key, (candidate) => {
			const file = join(candidate.checkout, entry.resourceId);
			const stat = lstatSync(file);
			validateResourcePatch(
				entry.resourceId,
				candidate.changedPaths,
				stat.mode,
			);
			const content = validatePlannerGuidance(readBoundedText(file, 16 * 1024));
			const overlay = {
				targetProjectId: entry.targetProjectId,
				resourceId: entry.resourceId,
				revision: candidate.revision.headSha,
				digest: guidanceDigest(content),
			};
			return { overlay, content };
		});
	}
	return {
		async initialise(): Promise<void> {
			for (const entry of enrollments) {
				const repo = ownerRepo(entry);
				const known = await inspectOwnerResource(entry, repo, worktrees);
				save(known.overlay, known.content);
				const state = store.initialiseLocalResource({
					ownerProjectId: entry.ownerProjectId,
					ownerRepoId: repo.repoId,
					knownGood: known.overlay,
					active: known.overlay,
				});
				readOverlayContent(store.stateDir, state.knownGood);
				readOverlayContent(store.stateDir, state.active);
			}
		},
		async tick(now: number): Promise<void> {
			for (const entry of enrollments) {
				const { targetProjectId, resourceId, minimumSample, ownerProjectId } =
					entry;
				const state = store.localResource(targetProjectId, resourceId);
				if (!state) continue;
				if (state.canaryId) {
					const canary = store.getCanary(state.canaryId);
					if (canary?.state === "regressed" || canary?.state === "met")
						store.openResourceDecision(entry, state, operatorId, now);
					continue;
				}
				const measurement = store.resourceBaseline(
					targetProjectId,
					state.knownGood.digest,
					minimumSample,
					now,
				);
				if (!measurement) continue;
				for (const task of store.tasks("completed")) {
					if (
						task.projectId !== ownerProjectId ||
						task.source.kind !== "improvement" ||
						task.improvement?.targetResource !== resourceId
					)
						continue;
					if (
						store
							.decisions()
							.some(
								(d) =>
									d.kind === "canary" &&
									d.scope.projectId === targetProjectId &&
									d.scope.taskId === task.id &&
									d.payload.resourceId === resourceId &&
									d.payload.operation === "activate_factory_resource",
							)
					)
						continue;
					const jobs = store.jobsForTask(task.id);
					if (
						jobs.length !== 1 ||
						jobs[0].state !== "completed" ||
						!jobs[0].closed
					)
						continue;
					try {
						const candidate = await capture(entry, jobs[0].key);
						if (candidate.overlay.digest === state.knownGood.digest)
							throw new Error("Candidate has no guidance change");
						save(candidate.overlay, candidate.content);
						store.openResourceDecision(entry, state, operatorId, now, {
							...measurement,
							preparedAt: now,
							expected: state,
							candidate: candidate.overlay,
							job: jobs[0].key,
						});
					} catch {
						store.setTaskState(task.id, "blocked", now, "blocker");
					}
					break;
				}
			}
		},
		async validateApproval(request: DecisionRequest): Promise<void> {
			if (request.kind !== "canary")
				throw new Error("Not a local resource decision");
			const binding = store.resourceDecision(request.requestId);
			const entry = enrollments.find(
				(item) =>
					item.targetProjectId === request.scope.projectId &&
					item.resourceId === request.payload.resourceId &&
					item.ownerProjectId === binding?.expected.ownerProjectId &&
					item.minimumSample === request.payload.minimumSample,
			);
			if (!binding || !entry) throw new Error("Local resource is not enrolled");
			const state = store.localResource(
				entry.targetProjectId,
				entry.resourceId,
			);
			if (!state) throw new Error("Missing local resource enrollment");
			if (request.status === "resolved") return; // Store verifies exact idempotent replays.
			readOverlayContent(store.stateDir, state.knownGood);
			if (binding.preparation) {
				const candidate = await capture(entry, binding.preparation.job);
				const basis = store.resourceBaseline(
					entry.targetProjectId,
					state.knownGood.digest,
					entry.minimumSample,
					binding.preparation.preparedAt,
				);
				if (
					candidate.overlay.digest !== request.payload.digest ||
					candidate.overlay.revision !== request.payload.revision ||
					basis?.cohort !== binding.preparation.cohort ||
					JSON.stringify(basis.baseline) !==
						JSON.stringify(binding.preparation.baseline)
				)
					throw new Error("Stale improvement candidate or comparable baseline");
				readOverlayContent(store.stateDir, candidate.overlay);
			} else readOverlayContent(store.stateDir, state.active);
		},
	};
}
