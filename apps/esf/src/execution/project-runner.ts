import { spawn } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseQualityConfig } from '../../../../extensions/eregion/one-for-all/quality.js';
import { parseQuality, type RepoEnrollment } from '../bootstrap/onboard-repo.js';
import { ActionConflict, type Choice, type RunSpec } from '../contracts.js';
import { atomicWrite, canonicalOwnedDirectory } from '../project/config.js';
import { processIdentity, type WorkerStatus } from './pi-adapter.js';
import { canonicalRepo, createPinnedWorktree, git, oid, qualityPath, readRepoFile, safeRelativeFile, seedRepo, targetOid } from './project-git.js';
import { probeIsolation } from './sandbox.js';
import { prepareNpmDependencies, usesProjectPackages } from './npm-dependencies.js';
import { readSequence } from './custom-sequence.js';
import { agentControlFile, agentViewFile, optionalJson, type AgentControls, type AgentView } from './agent-session.js';

export type ProjectRunSpec = RunSpec & { project: NonNullable<RunSpec['project']> };
export type RunnerOptions = { root: string; state: string; model?: string; testProvider?: boolean };

export function projectRunDir(state: string, id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid run ID');
  return join(state, 'runs', id);
}

export async function prepareProjectRun(options: RunnerOptions, enrollment: RepoEnrollment, id: string,
    assignmentId: string, request: string, brief?: string, handoffs?: NonNullable<RunSpec['project']>['handoffs'], workflow: RunSpec['workflow'] = 'b',
    repair?: { runId: string; commit: string; attempt: number }, parentId = assignmentId,
    custom?: Pick<ProjectRunSpec['project'], 'sequence' | 'pins' | 'requirements'>,
    continuation?: { resumeFrom: NonNullable<RunSpec['resumeFrom']>; source: ProjectRunSpec }): Promise<ProjectRunSpec> {
  await probeIsolation();
  const repo = await canonicalRepo(options.root, enrollment.path);
  const target = await targetOid(repo, enrollment.target);
  const branch = repair ? `refs/heads/esf/${repair.runId}` : `refs/heads/${enrollment.target}`;
  const base = repair?.commit ?? target;
  if (continuation && (continuation.source.assignmentId !== assignmentId || continuation.source.project.repo !== enrollment.path ||
    continuation.source.workflow !== workflow || continuation.source.workspace.base !== base || continuation.source.project.sequence || repair)) {
    throw new ActionConflict('The checkpoint no longer matches the enrolled target and workflow');
  }
  if (repair && (!/^[a-f0-9-]{36}$/.test(repair.runId) || !oid.test(base) ||
    await git(repo, 'rev-parse', '--verify', branch) !== base ||
    await git(repo, 'rev-parse', `${target}:${qualityPath}`) !== await git(repo, 'rev-parse', `${base}:${qualityPath}`))) {
    throw new Error('Repair base or quality policy changed');
  }
  const dir = projectRunDir(options.state, id);
  await mkdir(join(options.state, 'runs'), { recursive: true, mode: 0o700 });
  await mkdir(dir, { mode: 0o700 });
  const privateRepo = join(dir, 'private-repo');
  await seedRepo(repo, branch, base, privateRepo);
  const text = await readRepoFile(privateRepo, qualityPath);
  if (!text) throw new Error('Missing quality profile on the pinned target');
  const profile = parseQuality(text);
  if (profile.mergeTarget !== enrollment.target) throw new Error('Pinned quality profile targets the wrong branch');
  const { commands, required } = parseQualityConfig(profile);
  const startup = (profile.reviewService as { startCommand?: string } | undefined)?.startCommand;
  const envChecks = Object.keys(commands).filter((name) => name !== startup);
  if (required.some((name) => usesProjectPackages(commands[name]))) {
    if (await prepareNpmDependencies(privateRepo, dir)) {
      await mkdir(join(privateRepo, '.git', 'info'), { recursive: true });
      await appendFile(join(privateRepo, '.git', 'info', 'exclude'), '\n/node_modules/\n');
    }
  }
  // Keep the linked checkout in a separate mirror; the worker's private
  // object store contains no linked-worktree administration directories.
  const mirror = join(dir, 'checkout-source');
  await seedRepo(repo, branch, base, mirror);
  const worktree = await createPinnedWorktree(dir, mirror, base);
  const spec: ProjectRunSpec = { assignmentId, attempt: repair?.attempt ?? 1, workflow,
    ...(repair && { repairBase: { runId: repair.runId, commit: repair.commit } }),
    access: { task: parentId, repo: enrollment.path, repoRoot: repo }, workspace: { base, featureRef: `refs/heads/esf/${id}`, privateRepo, worktree },
    project: continuation?.source.project ?? { request, repo: enrollment.path, brief, commands, required, envChecks, handoffs, ...custom },
    ...(continuation && { resumeFrom: continuation.resumeFrom }) };
  await writeFile(join(dir, 'intent.json'), JSON.stringify({ id, spec }), { flag: 'wx', mode: 0o600 });
  return spec;
}

export async function launchProjectRun(options: RunnerOptions, id: string, resumeNative?: string) {
  const { bubblewrap } = await probeIsolation();
  const dir = projectRunDir(options.state, id);
  await canonicalOwnedDirectory(dir);
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('./worker-host.ts', import.meta.url)),
    dir, bubblewrap, options.testProvider ? 'fixture-test' : 'operator', options.model ?? '', resumeNative ?? ''],
  { detached: true, stdio: 'ignore', cwd: options.state });
  child.unref();
  await new Promise<void>((resolve, reject) => child.once('spawn', resolve).once('error', reject));
}

export async function observeProjectRun(state: string, id: string) {
  const dir = projectRunDir(state, id);
  const saved = await readFile(join(dir, 'status.json'), 'utf8').then((text) => JSON.parse(text) as WorkerStatus).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!saved || saved.id !== id) return null;
  const live = !!saved.owner && await processIdentity(saved.owner.pid) === saved.owner.identity;
  const activity = await readFile(join(dir, 'activity.json'), 'utf8').then((text) => JSON.parse(text) as WorkerStatus['activity']).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  const agents = await optionalJson<AgentView[]>(join(dir, agentViewFile));
  return { ...saved, live, activity, agents, sequence: await readSequence(dir),
    customCheckStarted: !!await optionalJson<boolean>(join(dir, 'custom-check-started.json')) };
}

export async function suspendProjectRun(observation: WorkerStatus & { live: boolean }) {
  const { owner } = observation;
  if (!owner || observation.phase !== 'waiting-for-check' || !observation.nativeRunId) throw new Error('Cannot suspend without an established native checkpoint');
  if (await processIdentity(owner.pid) !== owner.identity) return;
  try { process.kill(owner.pid, 'SIGTERM'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  const deadline = Date.now() + 3000;
  while (await processIdentity(owner.pid) === owner.identity) {
    if (Date.now() >= deadline) throw new Error('Worker did not settle at its checkpoint');
    await delay(50);
  }
}

export async function cancelProjectRun(state: string, id: string, startedAt: number): Promise<boolean> {
  const dir = await canonicalOwnedDirectory(projectRunDir(state, id));
  await atomicWrite(join(dir, 'cancelled'), 'cancel');
  const observation = await observeProjectRun(state, id);
  if (!observation) return Date.now() - startedAt >= 8500;
  const owner = observation.owner;
  if (observation.live && owner && await processIdentity(owner.pid) === owner.identity) {
    try { process.kill(owner.pid, 'SIGTERM'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    return false;
  }
  return true;
}

export async function relayAgentControls(state: string, id: string, controls: AgentControls) {
  const path = join(projectRunDir(state, id), agentControlFile);
  if (JSON.stringify(await optionalJson<AgentControls>(path)) !== JSON.stringify(controls)) await atomicWrite(path, JSON.stringify(controls));
}

export async function relayDesignChoice(state: string, id: string, digest: string, choice: Choice) {
  await atomicWrite(join(projectRunDir(state, id), 'design-decision'), `${choice}:${digest}`);
}

export async function relayProjectChoice(state: string, id: string, choice: Choice) {
  await atomicWrite(join(projectRunDir(state, id), 'decision'), choice);
}

export async function publishProjectFeature(options: RunnerOptions, enrollment: RepoEnrollment, id: string, spec: ProjectRunSpec, expected: string) {
  if (!oid.test(expected) || spec.workspace.featureRef !== `refs/heads/esf/${id}` ||
    spec.workspace.privateRepo !== join(projectRunDir(options.state, id), 'private-repo')) throw new Error('Feature does not match the reserved workspace');
  const { workspace } = spec;
  const repo = await canonicalRepo(options.root, enrollment.path);
  const dir = await canonicalOwnedDirectory(projectRunDir(options.state, id));
  const packageDir = await mkdtemp(join(dir, 'publish-'));
  const quarantine = join(packageDir, 'quarantine');
  try {
    // Never invoke host Git using configuration writable by the worker.
    const { bubblewrap } = await probeIsolation();
    const { sandboxArgs } = await import('./sandbox.js');
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    await canonicalOwnedDirectory(workspace.privateRepo);
    const { stdout } = await promisify(execFile)(bubblewrap, sandboxArgs(workspace.privateRepo, ['git', 'bundle', 'create', '-', 'HEAD']),
      { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024, timeout: 25_000 });
    const incoming = join(packageDir, 'incoming.bundle');
    await writeFile(incoming, stdout, { flag: 'wx', mode: 0o600 });
    await mkdir(quarantine, { mode: 0o700 });
    await git(quarantine, 'init', '--initial-branch=esf-publish', '--template=');
    await git(quarantine, '-c', 'protocol.file.allow=always', '-c', 'fetch.fsckObjects=true', 'fetch', '--no-tags', incoming, 'HEAD');
    if (await git(quarantine, 'rev-parse', 'FETCH_HEAD') !== expected || await git(quarantine, 'show', '-s', '--format=%P', expected) !== workspace.base) {
      throw new Error('Feature is not one commit on the pinned base');
    }
    const files = (await git(quarantine, 'diff', '--name-only', '-z', workspace.base, expected)).split('\0').filter(Boolean);
    if (!files.length || files.length > 20 || files.some((file) => !safeRelativeFile(file) || file === qualityPath ||
      file === '.gitmodules' || file.startsWith('node_modules/') || file.startsWith('acache/'))) throw new Error('Feature modifies files outside the Phase 2 policy');
    // Never install new gitlinks or symlinks in the operator checkout.
    const changes = (await git(quarantine, 'diff', '--raw', '--no-renames', '--no-abbrev', '-z', workspace.base, expected)).split('\0');
    if (changes.some((field, i) => i % 2 === 0 && field.startsWith(':') && !/^:\d{6} (100644|100755|000000) /.test(field))) {
      throw new Error('Feature contains an unsupported file type');
    }
    const current = await git(repo, 'rev-parse', '--verify', workspace.featureRef).catch(() => null);
    if (current && current !== expected) throw new Error('Assigned feature ref already has a different commit');
    if (!current) {
      const verified = join(packageDir, 'feature.bundle');
      await git(quarantine, 'update-ref', 'HEAD', expected);
      await git(quarantine, 'bundle', 'create', verified, 'HEAD');
      await git(repo, '-c', 'protocol.file.allow=always', '-c', 'fetch.fsckObjects=true', 'fetch', '--no-tags', '--no-write-fetch-head', verified, 'HEAD');
      await git(repo, 'update-ref', workspace.featureRef, expected, '0'.repeat(40));
    }
    return { commit: expected, files };
  } finally { await rm(packageDir, { recursive: true, force: true }); }
}
