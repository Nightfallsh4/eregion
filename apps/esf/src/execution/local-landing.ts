import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ActionConflict } from '../contracts.js';
import { atomicWrite, canonicalOwnedDirectory, readJson, type Target } from '../project/config.js';
import { candidateDir, candidateRef, featureRef, type MergeCandidate, type QualityEvidence, type VerifiedCandidate } from './merge-candidate.js';
import { canonicalRepo, git, MovedTarget, preflightLocalTarget, targetOid, updateLocalTarget, withRepoLock } from './project-git.js';

export type MergeReceipt = { target: Target; base: string; commit: string; landedAt: number };

/** Validate persisted proof and the exact target/feature tuple under the repo lock. */
export async function preflightCandidate(candidate: VerifiedCandidate, repo: string, intended: boolean) {
  const dir = await canonicalOwnedDirectory(candidateDir(candidate));
  const { evidence, ...identity } = candidate;
  const prior = await readJson(join(dir, 'candidate.json')) as MergeCandidate | undefined;
  const recorded = await readJson(join(dir, 'evidence.json')) as QualityEvidence | undefined;
  if (!prior || Object.entries(identity).some(([key, value]) => JSON.stringify(prior[key as keyof MergeCandidate]) !== JSON.stringify(value)) ||
    !recorded?.passed || !recorded.checks.length || recorded.candidate !== candidate.commit ||
    JSON.stringify(recorded) !== JSON.stringify(evidence)) throw new ActionConflict('Passing verification of this exact candidate is required');
  const { target, path } = candidate.enrollment;
  const tip = await targetOid(repo, target);
  const receiptFile = join(dir, 'receipt.json');
  const receipt = await readJson(receiptFile) as MergeReceipt | undefined;
  if (receipt) {
    if (!intended || receipt.commit !== candidate.commit || receipt.base !== candidate.base || receipt.target !== target) {
      throw new ActionConflict('Landing receipt does not match the intended candidate');
    }
    await git(repo, 'merge-base', '--is-ancestor', receipt.commit, tip).catch(() => {
      throw new MovedTarget('Previously landed revision is no longer present on the target');
    });
    return { dir, receiptFile, receipt, tip };
  }
  if (await git(repo, 'rev-parse', '--verify', featureRef(candidate)) !== candidate.featureCommit) throw new ActionConflict('Assigned feature ref moved; the target was not updated');
  if (tip !== candidate.base && !(intended && tip === candidate.commit)) throw new MovedTarget('Local target moved; the merge result must be checked again');
  const workspace = await canonicalOwnedDirectory(join(dir, 'candidate'));
  if (await git(workspace, 'rev-parse', candidateRef) !== candidate.commit) throw new ActionConflict('Verified merge candidate changed');
  await preflightLocalTarget(repo, target, tip, path === '.');
  return { dir, receiptFile, tip, workspace };
}

/** Caller must hold the repo lock and persist intent before invoking this. */
export async function landLockedCandidate(candidate: VerifiedCandidate, repo: string): Promise<MergeReceipt> {
  const { receipt, receiptFile, tip, dir, workspace } = await preflightCandidate(candidate, repo, true);
  if (receipt) return receipt;
  const { target, path } = candidate.enrollment;
  if (tip !== candidate.commit) {
    const bundle = join(dir, `land-${randomUUID()}.bundle`);
    try {
      await git(workspace!, 'bundle', 'create', bundle, candidateRef);
      await git(repo, '-c', 'protocol.file.allow=always', '-c', 'fetch.fsckObjects=true', 'fetch', '--no-tags', '--no-write-fetch-head', bundle, candidateRef);
      if (await git(repo, 'rev-parse', '--verify', featureRef(candidate)) !== candidate.featureCommit) throw new ActionConflict('Assigned feature ref moved');
      await updateLocalTarget(repo, target, candidate.base, candidate.commit, path === '.');
    } finally { await rm(bundle, { force: true }); }
  }
  const landed = { target, base: candidate.base, commit: candidate.commit, landedAt: Date.now() };
  await atomicWrite(receiptFile, JSON.stringify(landed));
  return landed;
}

export async function landCandidate(candidate: VerifiedCandidate): Promise<MergeReceipt> {
  const repo = await canonicalRepo(candidate.root, candidate.enrollment.path);
  return withRepoLock(repo, () => landLockedCandidate(candidate, repo));
}
