import { join } from 'node:path';
import { ActionConflict } from '../contracts.js';
import { atomicWrite, canonicalOwnedDirectory, readJson } from '../project/config.js';
import { landLockedCandidate, preflightCandidate, type MergeReceipt } from './local-landing.js';
import { prepareCandidate, verifyCandidate, type QualityEvidence, type RepoAssignment, type VerifiedCandidate } from './merge-candidate.js';
import { canonicalRepo, DirtyTarget, git, MovedTarget, RepoBusy, targetOid, withRepoLock } from './project-git.js';

import { candidateRefs, verifyReviewTuple, type ReviewReceipt } from '../review/reviewer.js';

export type LandingPlan = { taskId: string; state: string; assignments: RepoAssignment[]; integrationRequired: boolean; integration?: ReviewReceipt; mayContinue?: () => Promise<boolean> };
export type VerifiedBatch = { kind: 'verified'; taskId: string; state: string; candidates: VerifiedCandidate[]; integrationRequired?: boolean; integration?: ReviewReceipt };
export type Blocker = { kind: 'blocked'; blocker: string; failure?: { repo: string; evidence: QualityEvidence } };
export type LandingProgress = {
  status: 'blocked' | 'partial' | 'done';
  landed: { repo: string; receipt: MergeReceipt }[];
  pending: string[];
  blocker?: string;
  reverify?: boolean;
  staleRepos?: string[];
  observed: boolean;
};
type Journal = { batch: VerifiedBatch; intended: string[] };

function journalPath(state: string, taskId: string) {
  if (!/^[a-f0-9-]{36}$/.test(taskId)) throw new TypeError('Invalid landing task ID');
  return join(state, `landing-${taskId}.json`);
}

function reason(error: unknown) {
  return error instanceof DirtyTarget || error instanceof MovedTarget || error instanceof RepoBusy || error instanceof ActionConflict
    ? error.message : 'The landing step could not be confirmed. Retry merge to reconcile the pinned revisions.';
}

export async function verifyLandingBatch(plan: LandingPlan): Promise<VerifiedBatch | Blocker> {
  if (plan.integrationRequired && (!plan.integration || plan.integration.taskId !== plan.taskId)) return { kind: 'blocked', blocker: integrationBlocker };
  const batch = await prepareLandingBatch(plan);
  if (batch.kind === 'verified' && !hasIntegrationProof(batch)) return { kind: 'blocked', blocker: integrationBlocker };
  return batch;
}

const integrationBlocker = 'Passing integration evidence for the exact local candidates is required before any target can advance.';
function hasIntegrationProof(batch: VerifiedBatch) {
  return !batch.integrationRequired || !!batch.integration && batch.integration.taskId === batch.taskId && verifyReviewTuple(batch.integration, candidateRefs(batch.candidates));
}

/** Produce quality-checked candidates for review; landBatch still enforces combined evidence. */
export async function prepareLandingBatch(plan: LandingPlan): Promise<VerifiedBatch | Blocker> {
  if (!plan.assignments.length || plan.assignments.some((assignment) => assignment.state !== plan.state || assignment.root !== plan.assignments[0].root) ||
    new Set(plan.assignments.map((assignment) => assignment.enrollment.path)).size !== plan.assignments.length) {
    throw new TypeError('A landing batch requires distinct repos in the same project');
  }
  journalPath(plan.state, plan.taskId);
  const candidates: VerifiedCandidate[] = [];
  for (const assignment of plan.assignments) {
    try {
      if (plan.mayContinue && !await plan.mayContinue()) return { kind: 'blocked', blocker: 'Task stopped before preparing another candidate.' };
      const candidate = await prepareCandidate(assignment);
      if (plan.mayContinue && !await plan.mayContinue()) return { kind: 'blocked', blocker: 'Task stopped before checking the candidate.' };
      const evidence = await verifyCandidate(candidate);
      if (!evidence.passed) return { kind: 'blocked', blocker: `${assignment.enrollment.path}: a required candidate check failed. No target was updated.`,
        failure: { repo: assignment.enrollment.path, evidence } };
      candidates.push({ ...candidate, evidence });
    } catch (error) { return { kind: 'blocked', blocker: `${assignment.enrollment.path}: ${reason(error)}` }; }
  }
  return { kind: 'verified', taskId: plan.taskId, state: plan.state, candidates, integrationRequired: plan.integrationRequired, integration: plan.integration };
}

export async function landBatch(batch: VerifiedBatch, hooks?: { afterUpdate?(repo: string): void; mayLand?(): Promise<boolean> }) : Promise<LandingProgress> {
  if (batch.kind !== 'verified' || !batch.candidates.length) throw new TypeError('A verified landing batch is required');
  if (!hasIntegrationProof(batch)) return { status: 'blocked', landed: [], pending: batch.candidates.map(({ enrollment }) => enrollment.path), blocker: integrationBlocker, observed: false };
  const path = journalPath(await canonicalOwnedDirectory(batch.state), batch.taskId);
  const entries = await Promise.all(batch.candidates.map(async (candidate) => {
    if (candidate.state !== batch.state || candidate.root !== batch.candidates[0].root) throw new TypeError('Invalid batch candidate');
    return { candidate, repo: await canonicalRepo(candidate.root, candidate.enrollment.path), name: candidate.enrollment.path };
  }));
  entries.sort((a, b) => a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0);
  if (new Set(entries.map(({ repo }) => repo)).size !== entries.length) throw new TypeError('Duplicate repository in landing batch');
  const receipts = new Map<string, MergeReceipt>();
  let current = '';
  let staleRepos: string[] = [];
  let observed = false;
  const lock = async (index: number): Promise<void> => {
    if (index < entries.length) return withRepoLock(entries[index].repo, () => lock(index + 1));
    const previous = await readJson(path) as Journal | undefined;
    if (previous && (previous.batch.taskId !== batch.taskId || previous.batch.state !== batch.state ||
      (previous.batch.integrationRequired && !batch.integrationRequired) ||
      previous.batch.candidates.length !== batch.candidates.length || entries.some(({ candidate, name }) => {
        const saved = previous.batch.candidates.find((row) => row.enrollment.path === name);
        if (!saved || saved.root !== candidate.root || saved.state !== candidate.state || saved.runId !== candidate.runId ||
          saved.featureCommit !== candidate.featureCommit || JSON.stringify(saved.enrollment) !== JSON.stringify(candidate.enrollment)) return true;
        return previous.intended.includes(name) && JSON.stringify(saved) !== JSON.stringify(candidate);
      }))) throw new ActionConflict('The task already has an incompatible landing intent');
    const journal: Journal = { batch, intended: previous?.intended ?? [] };
    // Read existing receipts even when another target is blocked so a partial
    // landing remains visible after service recovery.
    const blockers: { name: string; message: string; stale: boolean }[] = [];
    for (const { candidate, repo, name } of entries) {
      try {
        const proof = await preflightCandidate(candidate, repo, journal.intended.includes(name));
        if (proof.receipt) {
          receipts.set(name, proof.receipt);
          if (batch.integrationRequired && proof.tip !== candidate.commit) {
            throw new ActionConflict('An already-landed target moved past the reviewed revision. Reconcile its live state before landing the remaining repositories.');
          }
        } else if (journal.intended.includes(name) && proof.tip === candidate.commit && candidate.base !== candidate.commit) {
          receipts.set(name, await landLockedCandidate(candidate, repo));
        }
      } catch (error) {
        blockers.push({ name, message: `${name}: ${reason(error)}`, stale: error instanceof MovedTarget && !journal.intended.includes(name) });
      }
    }
    observed = true;
    if (blockers.length) {
      if (blockers.every(({ stale }) => stale)) staleRepos = blockers.map(({ name }) => name);
      throw new ActionConflict(blockers.map(({ message }) => message).join(' '));
    }
    for (const { candidate, repo, name } of entries) {
      current = name;
      if (receipts.has(name)) continue;
      await preflightCandidate(candidate, repo, journal.intended.includes(name));
      if (hooks?.mayLand && !await hooks.mayLand()) throw new ActionConflict('Cancellation requested; no further targets were updated.');
      if (!journal.intended.includes(name)) {
        journal.intended.push(name);
        await atomicWrite(path, JSON.stringify(journal));
      }
      receipts.set(name, await landLockedCandidate(candidate, repo));
      hooks?.afterUpdate?.(name);
    }
    // External Git writers don't take ESF locks. Confirm each landed revision
    // is still present before reporting the whole task done.
    for (const { candidate, repo, name } of entries) {
      current = name;
      try {
        const proof = await preflightCandidate(candidate, repo, true);
        if (batch.integrationRequired && proof.tip !== candidate.commit) throw new ActionConflict('A landed target changed during integrated landing.');
      } catch (error) { receipts.delete(name); throw error; }
    }
  };
  let blocker: string | undefined;
  try { await lock(0); }
  catch (error) { blocker = `${current ? `${current}: ` : ''}${reason(error)}`; }
  const landed = [...receipts].map(([repo, receipt]) => ({ repo, receipt }));
  const pending = entries.filter(({ name }) => !receipts.has(name)).map(({ name }) => name);
  return { status: blocker ? landed.length ? 'partial' : 'blocked' : 'done', landed, pending, blocker,
    reverify: staleRepos.length > 0, staleRepos: staleRepos.length ? staleRepos : undefined, observed };
}

/** Cancellation recovery observes previous intents but never completes a pending update. */
export async function observedBatchLandings(state: string, taskId: string) {
  const journal = await readJson(journalPath(await canonicalOwnedDirectory(state), taskId)) as Journal | undefined;
  if (!journal || journal.batch.taskId !== taskId || journal.batch.state !== state) return [];
  const receipts: LandingProgress['landed'] = [];
  for (const candidate of journal.batch.candidates) {
    const { path, target } = candidate.enrollment;
    if (!journal.intended.includes(path)) continue;
    const receipt = await observeLandedCandidate(candidate);
    if (receipt?.target === target) receipts.push({ repo: path, receipt });
  }
  return receipts;
}

export async function observeLandedCandidate(candidate: Pick<VerifiedCandidate, 'root' | 'enrollment' | 'commit' | 'base'>): Promise<MergeReceipt | undefined> {
  const { path, target } = candidate.enrollment;
  const repo = await canonicalRepo(candidate.root, path);
  const tip = await targetOid(repo, target);
  try { await git(repo, 'merge-base', '--is-ancestor', candidate.commit, tip); }
  catch (error) { if ((error as { code?: unknown }).code === 1) return; throw error; }
  return { target, base: candidate.base, commit: candidate.commit, landedAt: Date.now() };
}

export async function reconcileLanding(state: string, taskId: string): Promise<LandingProgress> {
  const journal = await readJson(journalPath(await canonicalOwnedDirectory(state), taskId)) as Journal | undefined;
  if (!journal || journal.batch.taskId !== taskId || journal.batch.state !== state) throw new ActionConflict('No landing intent to reconcile');
  return landBatch(journal.batch);
}
