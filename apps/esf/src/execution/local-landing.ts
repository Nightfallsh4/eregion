import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ActionConflict } from '../contracts.js';
import { atomicWrite, canonicalOwnedDirectory, readJson, type Target } from '../project/config.js';
import { candidateDir, candidateRef, featureRef, type MergeCandidate, type QualityEvidence, type VerifiedCandidate } from './merge-candidate.js';
import { canonicalRepo, git, MovedTarget, targetOid, updateLocalTarget, withRepoLock } from './project-git.js';

export type MergeReceipt = { target: Target; base: string; commit: string; landedAt: number };

export async function landCandidate(candidate: VerifiedCandidate): Promise<MergeReceipt> {
  const dir = await canonicalOwnedDirectory(candidateDir(candidate));
  const { evidence, ...identity } = candidate;
  const prior = await readJson(join(dir, 'candidate.json')) as MergeCandidate | undefined;
  const recorded = await readJson(join(dir, 'evidence.json')) as QualityEvidence | undefined;
  if (!prior || Object.entries(identity).some(([key, value]) => JSON.stringify(prior[key as keyof MergeCandidate]) !== JSON.stringify(value)) ||
    !recorded?.passed || !recorded.checks.length || recorded.candidate !== candidate.commit ||
    JSON.stringify(recorded) !== JSON.stringify(evidence)) throw new ActionConflict('Passing verification of this exact candidate is required');
  const repo = await canonicalRepo(candidate.root, candidate.enrollment.path);
  const { target } = candidate.enrollment;
  return withRepoLock(repo, async () => {
    const tip = await targetOid(repo, target);
    const receiptFile = join(dir, 'receipt.json');
    const receipt = await readJson(receiptFile) as MergeReceipt | undefined;
    if (receipt) {
      await git(repo, 'merge-base', '--is-ancestor', receipt.commit, tip);
      return receipt;
    }
    if (await git(repo, 'rev-parse', '--verify', featureRef(candidate)) !== candidate.featureCommit) throw new ActionConflict('Assigned feature ref moved; the target was not updated');
    if (tip !== candidate.commit) {
      if (tip !== candidate.base) throw new MovedTarget('Local target moved; the merge result must be checked again');
      const workspace = await canonicalOwnedDirectory(join(dir, 'candidate'));
      if (await git(workspace, 'rev-parse', candidateRef) !== candidate.commit) throw new ActionConflict('Verified merge candidate changed');
      const bundle = join(dir, `land-${randomUUID()}.bundle`);
      try {
        await git(workspace, 'bundle', 'create', bundle, candidateRef);
        await git(repo, '-c', 'protocol.file.allow=always', '-c', 'fetch.fsckObjects=true', 'fetch', '--no-tags', '--no-write-fetch-head', bundle, candidateRef);
        if (await git(repo, 'rev-parse', '--verify', featureRef(candidate)) !== candidate.featureCommit) throw new ActionConflict('Assigned feature ref moved');
        await updateLocalTarget(repo, target, candidate.base, candidate.commit, candidate.enrollment.path === '.');
      } finally { await rm(bundle, { force: true }); }
    } else if (tip === candidate.base) {
      // A candidate may be a no-op if the feature is already contained in the
      // target. Confirm that the target checkout is still safe.
      await updateLocalTarget(repo, target, candidate.base, candidate.commit, candidate.enrollment.path === '.');
    }
    const landed = { target, base: candidate.base, commit: candidate.commit, landedAt: Date.now() };
    await atomicWrite(receiptFile, JSON.stringify(landed));
    return landed;
  });
}
