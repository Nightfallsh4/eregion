import { execFile } from 'node:child_process';
import { chmod, mkdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const fixtures = new WeakSet<DemoFixture>();
export interface DemoFixture {
  readonly root: string;
  readonly repo: string;
  readonly base: string;
}

export function assertFixture(fixture: DemoFixture): void {
  if (!fixtures.has(fixture)) throw new Error('Expected a fixture created by the ESF demo launcher');
}

export function trustedEnv(): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1',
  };
}

export async function fixtureGit(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=ESF fixture', '-c', 'user.email=esf@localhost',
    '-c', 'protocol.allow=never', ...args,
  ], { cwd, env: trustedEnv(), timeout: 15_000 });
  return stdout.trim();
}

export async function createDemoFixture(path: string): Promise<DemoFixture> {
  if (process.platform !== 'linux') throw new Error('ESF requires Linux');
  const root = join(await realpath(dirname(resolve(path))), resolve(path).split('/').at(-1)!);
  await mkdir(root, { mode: 0o700 });
  const repo = join(root, 'repo');
  await mkdir(repo, { mode: 0o700 });
  await fixtureGit(repo, 'init', '--initial-branch=dev', '--template=');
  await mkdir(join(repo, '.pi'));
  await writeFile(join(repo, '.gitignore'), 'acache/\n');
  await writeFile(join(repo, 'status.txt'), 'Ready\n');
  await writeFile(join(repo, 'check-status'), '#!/bin/sh\nset -eu\nprintf "Available\\n" | cmp - status.txt\n');
  await chmod(join(repo, 'check-status'), 0o755);
  await writeFile(join(repo, '.pi/quality.json'), JSON.stringify({ commands: { status: './check-status' }, required: ['status'], mergeTarget: 'dev' }, null, 2) + '\n');
  await fixtureGit(repo, 'add', '--', '.');
  await fixtureGit(repo, 'commit', '-m', 'Create disposable ESF demo fixture');
  const fixture = Object.freeze({ root, repo, base: await fixtureGit(repo, 'rev-parse', 'HEAD') });
  fixtures.add(fixture);
  return fixture;
}
