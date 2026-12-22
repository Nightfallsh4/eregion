import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { trustedEnv } from '../bootstrap/fixture.js';
import { canonicalOwnedDirectory, localTarget, relativeRepo, type Target } from '../project/config.js';
import { executable, sandboxArgs } from './sandbox.js';
import { prepareNpmDependencies, usesProjectPackages } from './npm-dependencies.js';

const exec = promisify(execFile);
export const oid = /^[a-f0-9]{40}$/;
export const qualityPath = '.pi/quality.json';
const overrides = ['core.hooksPath=/dev/null', 'core.fsmonitor=false', 'core.attributesFile=/dev/null', 'user.name=Eregion ESF',
  'user.email=esf@localhost', 'protocol.allow=never', 'commit.gpgSign=false', 'merge.verifySignatures=false',
  'submodule.recurse=false', 'gc.auto=0', 'maintenance.auto=false'];

export async function git(repo: string, ...args: string[]) {
  return (await exec(executable('git'), [...overrides.flatMap((entry) => ['-c', entry]), ...args], {
    cwd: repo, env: trustedEnv(), timeout: 25_000, maxBuffer: 4 * 1024 * 1024,
  })).stdout.trim();
}

export async function canonicalRepo(root: string, path: string) {
  if (!relativeRepo(path)) throw new TypeError('Choose a repository inside the project');
  const repo = await canonicalOwnedDirectory(join(await canonicalOwnedDirectory(root), path));
  const common = await canonicalOwnedDirectory(join(repo, '.git'));
  if (await git(repo, 'rev-parse', '--show-toplevel') !== repo ||
    await git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir') !== common ||
    await git(repo, 'rev-parse', '--show-object-format') !== 'sha1' ||
    await git(repo, 'rev-parse', '--is-shallow-repository') !== 'false') throw new Error('Expected a full, primary Git checkout');
  const config = (await git(repo, 'config', '--local', '--includes', '--name-only', '--list')).split('\n');
  if (config.some((key) => /^(filter\.|merge\..*\.driver$|diff\..*\.(command|textconv)$|core\.(worktree|fsmonitor|alternateRefsCommand)$|extensions\.partialclone$|remote\..*\.promisor$|core\.sshcommand$|include(?:if)?\.)/i.test(key))) {
    throw new Error('This repo uses local Git directives unsupported by the trusted landing gate');
  }
  return repo;
}

export async function targetOid(repo: string, target: Target) {
  if (!localTarget(target)) throw new TypeError('Choose an existing local dev or main target');
  const value = await git(repo, 'rev-parse', '--verify', `refs/heads/${target}^{commit}`);
  if (!oid.test(value)) throw new Error('Target is not a local commit');
  return value;
}

/** Export only the pinned history into a sterile Git store. Neither local Git
 * configuration nor ignored files/dependencies are copied from the source. */
export async function seedRepo(repo: string, ref: string, expected: string, destination: string) {
  if (!oid.test(expected) || !/^refs\/heads\/[\w/-]+$/.test(ref)) throw new Error('Invalid snapshot ref');
  const bundle = `${destination}.bundle`;
  await mkdir(destination, { mode: 0o700 });
  try {
    await git(repo, 'bundle', 'create', bundle, ref);
    await git(destination, 'init', '--initial-branch=esf-work', '--template=');
    await git(destination, '-c', 'protocol.file.allow=always', '-c', 'fetch.fsckObjects=true', 'fetch', '--no-tags', bundle, ref);
    if (await git(destination, 'rev-parse', 'FETCH_HEAD') !== expected) throw new Error('Repository revision moved while taking its snapshot');
    await git(destination, 'reset', '--hard', expected);
  } finally { await rm(bundle, { force: true }); }
}

/** Worktrunk tracks the checkout in the sterile store, never exposing its
 * linked .git file to a sandbox. The writable worker uses the private store. */
export async function createPinnedWorktree(dir: string, privateRepo: string, base: string) {
  const checkout = join(dir, 'checkout');
  const config = join(dir, 'worktrunk.toml');
  await writeFile(config, `worktree-path = ${JSON.stringify(checkout)}\n`, { mode: 0o600, flag: 'wx' });
  const { stdout } = await exec(executable('wt'), ['--config', config, 'switch', '--create', 'esf-checkout', '--base', base,
    '--no-hooks', '--no-cd', '--format=json'], { cwd: privateRepo, timeout: 20_000, env: {
    ...trustedEnv(), HOME: dir, GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null',
    GIT_CONFIG_KEY_1: 'init.templateDir', GIT_CONFIG_VALUE_1: '/dev/null',
  } });
  if (JSON.parse(stdout).path !== checkout || await realpath(checkout) !== checkout || await git(checkout, 'rev-parse', 'HEAD') !== base) {
    throw new Error('Unexpected Worktrunk checkout');
  }
  await git(privateRepo, 'branch', '-f', 'esf-work', base).catch(async (error) => {
    if (await git(privateRepo, 'rev-parse', 'HEAD') !== base) throw error;
  });
  return checkout;
}

export function safeRelativeFile(path: string) {
  return path !== '.' && relativeRepo(path) && path.split('/').every((part) =>
    !['.git', '.esf'].includes(part.toLowerCase()) && !/^\.env(?:\.|$)/i.test(part));
}

export async function writeSetupFile(repo: string, path: string, contents: string) {
  if (!safeRelativeFile(path) || typeof contents !== 'string' || contents.length > 64_000) throw new Error('Unsafe setup file');
  const parts = path.split('/');
  let dir = repo;
  for (const part of parts.slice(0, -1)) {
    dir = join(dir, part);
    await mkdir(dir, { mode: 0o700 }).catch((error) => { if (error.code !== 'EEXIST') throw error; });
    await canonicalOwnedDirectory(dir);
  }
  const file = join(dir, parts.at(-1)!);
  const info = await lstat(file).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error(`Unsafe setup file: ${path}`);
  await writeFile(file, contents);
}

export async function readRepoFile(repo: string, path: string, max = 64_000) {
  if (!safeRelativeFile(path)) return undefined;
  const file = join(repo, path);
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.size > max || await realpath(file) !== file) return undefined;
    return await readFile(file, 'utf8');
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

export type Check = { name: string; command: string; exitCode: number | null; output: string };
export async function requiredChecks(repo: string, profile: { commands: Record<string, string>; required: string[]; timeoutMs?: number }, signal?: AbortSignal) {
  const checks: Check[] = [];
  for (const name of profile.required) {
    signal?.throwIfAborted();
    const command = profile.commands[name];
    const args = sandboxArgs(repo, ['sh', '-c', command]);
    try {
      const { stdout, stderr } = await exec(executable('bwrap'), args, { env: trustedEnv(), signal,
        timeout: profile.timeoutMs ?? 180_000, maxBuffer: 120_000, killSignal: 'SIGKILL' });
      checks.push({ name, command, exitCode: 0, output: `${stdout}${stderr}`.slice(-8000) });
    } catch (error) {
      signal?.throwIfAborted();
      const failure = error as { code?: number; stdout?: string; stderr?: string; signal?: string };
      const exitCode = typeof failure.code === 'number' ? failure.code : null;
      checks.push({ name, command, exitCode,
        output: `${failure.stdout ?? ''}${failure.stderr ?? ''}`.slice(-8000) ||
          (exitCode === null ? 'Check timed out or could not start' : `Exited with code ${exitCode} (no output)`) });
      break;
    }
  }
  return checks;
}

export async function checkRevision(repo: string, ref: string, commit: string, parent: string, profile: {
  commands: Record<string, string>; required: string[]; timeoutMs?: number;
}) {
  const checks: Check[] = [];
  for (const name of profile.required) {
    const scratch = await mkdtemp(join(parent, 'check-'));
    try {
      const copy = join(scratch, 'repo');
      await seedRepo(repo, ref, commit, copy);
      const command = profile.commands[name];
      if (usesProjectPackages(command)) {
        try { await prepareNpmDependencies(copy, scratch); }
        catch (error) {
          checks.push({ name, command, exitCode: null, output: error instanceof Error ? error.message : 'Offline dependency preparation failed' });
          continue;
        }
      }
      checks.push(...await requiredChecks(copy, { ...profile, required: [name] }));
    } finally { await rm(scratch, { recursive: true, force: true }); }
  }
  return checks;
}

export class DirtyTarget extends Error {}
export class MovedTarget extends Error {}
export class RepoBusy extends Error {}

export async function withRepoLock<T>(repo: string, run: () => Promise<T>) {
  const lock = createServer((socket) => socket.destroy());
  const key = createHash('sha256').update(`${process.getuid?.()}\0${repo}`).digest('hex');
  try {
    await new Promise<void>((resolve, reject) => lock.once('error', reject).listen({ path: `\0eregion-esf-repo-${key}` }, resolve));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') throw new RepoBusy('Another ESF action is updating this repository. Retry after it completes.');
    throw error;
  }
  try { return await run(); }
  finally { await new Promise<void>((resolve) => lock.close(() => resolve())); }
}

export async function preflightLocalTarget(repo: string, target: Target, base: string, portableAtRoot = false) {
  if (!localTarget(target) || !oid.test(base)) throw new Error('Invalid target preflight');
  const ref = `refs/heads/${target}`;
  // Parse NUL-delimited worktree records. Branch names are never inferred from HEAD.
  const rows = (await git(repo, 'worktree', 'list', '--porcelain', '-z')).split('\0\0');
  const checkouts = rows.map((row) => row.split('\0')).filter((row) => row.includes(`branch ${ref}`));
  if (checkouts.length > 1) throw new Error('Target has more than one checkout');
  const checkout = checkouts[0]?.[0]?.slice('worktree '.length);
  if (checkout) {
    // Another checkout is operator-owned but not part of this enrolment.
    if (checkout !== repo) throw new DirtyTarget(`Target ${target} is checked out in another worktree; operator files were untouched.`);
    const status = (await git(repo, 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=none'))
      .split('\0').filter(Boolean);
    // The only exceptions are untracked files ESF installs in a root repo.
    // Tracked portable edits and every unrelated untracked file still block.
    const dirty = status.some((entry) => !portableAtRoot || !['?? .esf/project.json', '?? .esf/project-brief.md', '?? .esf/appearance.json'].includes(entry));
    const markers = await readdir(join(repo, '.git'));
    if (dirty || markers.some((file) => /^(MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|rebase-apply|rebase-merge|sequencer|BISECT_LOG)$/.test(file))) {
      throw new DirtyTarget(`Target ${target} is dirty or has an operation in progress; operator files were untouched.`);
    }
  }
  if (await targetOid(repo, target) !== base) throw new MovedTarget('Local target moved');
  return checkout;
}

export async function updateLocalTarget(repo: string, target: Target, base: string, candidate: string, portableAtRoot = false) {
  if (!oid.test(candidate)) throw new Error('Invalid target update');
  const checkout = await preflightLocalTarget(repo, target, base, portableAtRoot);
  const ref = `refs/heads/${target}`;
  if (base === candidate) return;
  await git(repo, 'merge-base', '--is-ancestor', base, candidate);
  if (checkout) {
    if (await git(repo, 'symbolic-ref', 'HEAD') !== ref || await targetOid(repo, target) !== base) throw new MovedTarget('Local target moved');
    await git(repo, 'merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', candidate);
  } else {
    await git(repo, 'update-ref', ref, candidate, base);
  }
  if (await targetOid(repo, target) !== candidate) throw new MovedTarget('Local target no longer points to the verified commit');
}
