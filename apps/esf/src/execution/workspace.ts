import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { assertFixture, fixtureGit, trustedEnv, type DemoFixture } from '../bootstrap/fixture.js';
import { executable, probeIsolation, sandboxArgs } from './sandbox.js';

const exec = promisify(execFile);
const featureRef = 'refs/heads/esf-demo';
const sandboxGit = (repo: string, args: string[]) => exec(executable('bwrap'), sandboxArgs(repo, ['git', ...args]), {
  timeout: 15_000, maxBuffer: 512 * 1024, encoding: 'buffer', env: trustedEnv(),
});

export type WorkspaceRequest = { fixture: DemoFixture };
export type Workspace = { base: string; featureRef: typeof featureRef; worktree: string; privateRepo: string };

function identify(fixture: DemoFixture): Workspace {
  assertFixture(fixture);
  return { base: fixture.base, featureRef, worktree: join(fixture.root, 'worktree'), privateRepo: join(fixture.root, 'private-repo') };
}

async function canonicalDirectory(path: string) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid!() || await realpath(path) !== path) {
    throw new Error('Unexpected workspace location or owner');
  }
}

export async function assertWorkspace(fixture: DemoFixture, workspace: Workspace): Promise<void> {
  const expected = identify(fixture);
  if (workspace.base !== expected.base || workspace.featureRef !== featureRef ||
    workspace.worktree !== expected.worktree || workspace.privateRepo !== expected.privateRepo) throw new Error('Mismatched fixture workspace');
  for (const dir of [fixture.root, fixture.repo, join(fixture.repo, '.git'), workspace.worktree, workspace.privateRepo]) {
    await canonicalDirectory(dir);
  }
  const common = await fixtureGit(workspace.worktree, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  if (common !== join(fixture.repo, '.git') || await fixtureGit(workspace.worktree, 'rev-parse', 'HEAD') !== fixture.base) {
    throw new Error('Worktrunk checkout no longer matches the pinned fixture');
  }
  if (await fixtureGit(fixture.repo, 'rev-parse', 'refs/heads/dev') !== fixture.base) throw new Error('Fixture target moved');
}

export async function prepareWorkspace({ fixture }: WorkspaceRequest): Promise<Workspace> {
  const workspace = identify(fixture);
  await probeIsolation();
  await canonicalDirectory(fixture.repo);
  if (await fixtureGit(fixture.repo, 'rev-parse', 'refs/heads/dev') !== fixture.base) throw new Error('Fixture target moved');
  const config = join(fixture.root, 'worktrunk.toml');
  await writeFile(config, `worktree-path = ${JSON.stringify(workspace.worktree)}\n`, { mode: 0o600, flag: 'wx' });
  const { stdout } = await exec(executable('wt'), [
    '--config', config, 'switch', '--create', 'esf-demo', '--base=dev', '--no-hooks', '--no-cd', '--format=json',
  ], { cwd: fixture.repo, timeout: 20_000, env: {
    ...trustedEnv(), HOME: fixture.root, GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: '/dev/null', GIT_CONFIG_KEY_1: 'init.templateDir', GIT_CONFIG_VALUE_1: '/dev/null',
  } });
  if (JSON.parse(stdout).path !== workspace.worktree) throw new Error('Unexpected Worktrunk checkout path');
  // Leave a pinned, detached Worktrunk checkout. The isolated Git view is a
  // separate writable copy; CAS publication cannot desynchronise an index.
  await fixtureGit(workspace.worktree, 'switch', '--detach', fixture.base);
  await mkdir(workspace.privateRepo, { mode: 0o700 });
  await assertWorkspace(fixture, workspace);
  const seed = join(fixture.root, 'base.bundle');
  await fixtureGit(fixture.repo, 'bundle', 'create', seed, 'refs/heads/dev');
  await fixtureGit(workspace.privateRepo, 'init', '--initial-branch=esf-demo', '--template=');
  await fixtureGit(workspace.privateRepo, '-c', 'protocol.file.allow=always', 'fetch', '--no-tags', seed, 'refs/heads/dev');
  await fixtureGit(workspace.privateRepo, 'reset', '--hard', fixture.base);
  await writeFile(join(fixture.root, 'workspace.ready'), `${fixture.base}\n`, { flag: 'wx', mode: 0o600 });
  return workspace;
}

export async function restoreWorkspace(fixture: DemoFixture): Promise<Workspace | null> {
  const workspace = identify(fixture);
  const marker = await readFile(join(fixture.root, 'workspace.ready'), 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!marker) return null;
  if (marker !== `${fixture.base}\n`) throw new Error('Fixture workspace marker does not match its base');
  await assertWorkspace(fixture, workspace);
  return workspace;
}

export async function publishFeature(fixture: DemoFixture, workspace: Workspace, expected?: string): Promise<string> {
  await assertWorkspace(fixture, workspace);
  // All operations using the worker's Git configuration execute inside the sandbox.
  const incoming = (await sandboxGit(workspace.privateRepo, ['bundle', 'create', '-', 'HEAD'])).stdout;
  const quarantine = await mkdtemp(join(fixture.root, 'verify-'));
  try {
    await fixtureGit(quarantine, 'init', '--initial-branch=esf-demo', '--template=');
    const input = join(quarantine, 'incoming.bundle');
    await writeFile(input, incoming, { flag: 'wx', mode: 0o600 });
    await fixtureGit(quarantine, '-c', 'protocol.file.allow=always', '-c', 'fetch.fsckObjects=true',
      'fetch', '--no-tags', input, 'HEAD');
    const candidate = await fixtureGit(quarantine, 'rev-parse', 'FETCH_HEAD^{commit}');
    if (!/^[a-f0-9]{40}$/.test(candidate) || expected && expected !== candidate ||
      await fixtureGit(quarantine, 'show', '-s', '--format=%P', candidate) !== workspace.base) {
      throw new Error('Feature candidate is not one commit on the pinned base');
    }
    const statusBlob = createHash('sha1').update('blob 10\0Available\n').digest('hex');
    if (await fixtureGit(quarantine, 'diff-tree', '--no-commit-id', '--name-status', '-r', workspace.base, candidate) !== 'M\tstatus.txt' ||
      await fixtureGit(quarantine, 'ls-tree', candidate, '--', 'status.txt') !== `100644 blob ${statusBlob}\tstatus.txt`) {
      throw new Error('Feature candidate is not the approved status label change');
    }
    const current = await fixtureGit(fixture.repo, 'rev-parse', workspace.featureRef);
    if (current === candidate) return candidate; // Recover an update that committed before acknowledgment.
    if (current !== workspace.base || (await fixtureGit(fixture.repo, 'worktree', 'list', '--porcelain')).split('\n').includes(`branch ${featureRef}`)) {
      throw new Error('Assigned feature branch moved or is checked out');
    }
    // Re-export only verified reachable objects, not the worker's pack.
    const clean = join(quarantine, 'verified.bundle');
    await fixtureGit(quarantine, 'update-ref', 'HEAD', candidate);
    await fixtureGit(quarantine, 'bundle', 'create', clean, 'HEAD');
    await assertWorkspace(fixture, workspace);
    await fixtureGit(fixture.repo, '-c', 'protocol.file.allow=always', 'fetch', '--no-tags', '--no-write-fetch-head', clean, 'HEAD');
    await fixtureGit(fixture.repo, 'update-ref', workspace.featureRef, candidate, workspace.base);
    return candidate;
  } finally {
    await rm(quarantine, { recursive: true, force: true });
  }
}
