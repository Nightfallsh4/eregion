import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { parseQualityConfig } from '../../../../extensions/eregion/one-for-all/quality.js';
import { parseQuality, type RepoEnrollment } from '../bootstrap/onboard-repo.js';
import { ActionConflict } from '../contracts.js';
import { atomicWrite, canonicalOwnedDirectory, readJson } from '../project/config.js';
import { canonicalRepo, checkRevision, git, oid, qualityPath, readRepoFile, seedRepo, targetOid, type Check } from './project-git.js';
import { usesProjectPackages } from './npm-dependencies.js';
import { probeIsolation } from './sandbox.js';

export type RepoAssignment = { root: string; state: string; enrollment: RepoEnrollment; runId: string; featureCommit: string };
export type MergeCandidate = RepoAssignment & { id: string; base: string; commit: string };
export type QualityEvidence = { candidate: string; checks: Check[]; passed: boolean };
export type VerifiedCandidate = MergeCandidate & { evidence: QualityEvidence };
export const candidateRef = 'refs/heads/esf-work';

export function featureRef(input: RepoAssignment) {
  if (!/^[a-f0-9-]{36}$/.test(input.runId) || !oid.test(input.featureCommit)) throw new Error('Invalid feature assignment');
  return `refs/heads/esf/${input.runId}`;
}

export function candidateDir(candidate: MergeCandidate) {
  if (!/^[a-f0-9-]{36}$/.test(candidate.id) || !oid.test(candidate.base) || !oid.test(candidate.commit)) throw new Error('Invalid candidate identity');
  return join(candidate.state, `merge-${candidate.id}`);
}

export async function prepareCandidate(assignment: RepoAssignment): Promise<MergeCandidate> {
  await probeIsolation();
  await canonicalOwnedDirectory(assignment.state);
  const repo = await canonicalRepo(assignment.root, assignment.enrollment.path);
  const ref = featureRef(assignment);
  if (await git(repo, 'rev-parse', '--verify', ref) !== assignment.featureCommit) throw new ActionConflict('Assigned feature ref moved; refusing to merge a different change');
  const { target } = assignment.enrollment;
  const base = await targetOid(repo, target);
  const id = randomUUID();
  const dir = join(assignment.state, `merge-${id}`);
  await mkdir(dir, { mode: 0o700 });
  try {
    const workspace = join(dir, 'candidate');
    await seedRepo(repo, `refs/heads/${target}`, base, workspace);
    const bundle = join(dir, 'feature.bundle');
    await git(repo, 'bundle', 'create', bundle, ref);
    await git(workspace, '-c', 'protocol.file.allow=always', '-c', 'fetch.fsckObjects=true', 'fetch', '--no-tags', bundle, ref);
    if (await git(workspace, 'rev-parse', 'FETCH_HEAD') !== assignment.featureCommit) throw new ActionConflict('Assigned feature ref moved while preparing the merge');
    try { await git(workspace, 'merge', '--ff', '--no-edit', '--no-autostash', '--no-overwrite-ignore', assignment.featureCommit); }
    catch { throw new ActionConflict(`Could not merge the feature into local ${target} without conflict. No target was changed.`); }
    const commit = await git(workspace, 'rev-parse', 'HEAD');
    if (await git(workspace, 'rev-parse', `${base}:${qualityPath}`) !== await git(workspace, 'rev-parse', `${commit}:${qualityPath}`)) {
      throw new ActionConflict('The candidate alters the current target quality policy; review it outside this Phase 2 workflow.');
    }
    const raw = await readRepoFile(workspace, qualityPath);
    if (!raw || parseQuality(raw).mergeTarget !== target) throw new ActionConflict('Candidate lacks the enrolled target’s quality policy');
    const result = { ...assignment, id, base, commit };
    await atomicWrite(join(dir, 'candidate.json'), JSON.stringify(result));
    await rm(bundle, { force: true });
    return result;
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

export async function verifyCandidate(candidate: MergeCandidate, options: { npmTest?: boolean } = {}): Promise<QualityEvidence> {
  const dir = await canonicalOwnedDirectory(candidateDir(candidate));
  const workspace = await canonicalOwnedDirectory(join(dir, 'candidate'));
  const prior = await readJson(join(dir, 'candidate.json')) as MergeCandidate | undefined;
  if (!prior || prior.commit !== candidate.commit || await git(workspace, 'rev-parse', candidateRef) !== candidate.commit) throw new Error('Candidate identity changed');
  const profile = parseQualityConfig(JSON.parse(await git(workspace, 'show', `${candidate.commit}:${qualityPath}`)));
  if (options.npmTest || profile.required.some((name) => usesProjectPackages(profile.commands[name]))) {
    for (const file of ['package.json', 'package-lock.json']) {
      if (await git(workspace, 'ls-tree', candidate.base, '--', file) !== await git(workspace, 'ls-tree', candidate.commit, '--', file)) {
        throw new ActionConflict('Dependency inputs changed in the candidate; ESF will not use host cache artifacts for a changed manifest or lockfile.');
      }
    }
    if (options.npmTest) {
      const manifest = await readRepoFile(workspace, 'package.json', 128 * 1024);
      if (!manifest || typeof JSON.parse(manifest).scripts?.test !== 'string' || !await readRepoFile(workspace, 'package-lock.json', 4 * 1024 * 1024)) {
        throw new ActionConflict('This candidate does not have a pinned npm test script and package-lock.json.');
      }
      if (!profile.required.some((name) => profile.commands[name] === 'npm test')) {
        let name = 'operator-npm-test';
        while (Object.hasOwn(profile.commands, name)) name += '-extra';
        profile.commands[name] = 'npm test';
        profile.required.push(name);
      }
    }
  }
  // Each check starts from its own clean copy of the exact commit.
  const checks = await checkRevision(workspace, candidateRef, candidate.commit, dir, profile);
  const evidence = { candidate: candidate.commit, checks, passed: checks.every((check) => check.exitCode === 0) };
  await atomicWrite(join(dir, 'evidence.json'), JSON.stringify(evidence));
  return evidence;
}
