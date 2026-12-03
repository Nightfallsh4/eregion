import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { trustedEnv } from '../bootstrap/fixture.js';
import { executable, sandboxArgs } from './sandbox.js';

const exec = promisify(execFile);
const maxArtifact = 64 * 1024 * 1024;
const maxCache = 384 * 1024 * 1024;
const defaultCache = () => join(homedir(), '.npm', '_cacache');
const contentPath = (hex: string) => join('content-v2', 'sha512', hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));

export const usesProjectPackages = (command: string) => /\b(?:npm\s+(?:run(?:-script)?|test|t)\b|node\s+--test\b|bun\s+(?:run|test)\b)/.test(command);

async function regularFile(path: string, max: number) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > max || await realpath(path) !== path) throw new Error('Invalid path or size for an offline dependency input');
    return await readFile(path);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

type LockedPackage = { integrity?: unknown; resolved?: unknown; optional?: unknown; link?: unknown };

/** Copy only verified, lockfile-pinned registry tarballs; never mount the operator cache. */
export async function stageNpmArtifacts(repo: string, destination: string, cache = defaultCache()) {
  const raw = await regularFile(join(repo, 'package-lock.json'), 4 * 1024 * 1024);
  if (!raw) return false;
  const lock = JSON.parse(raw.toString()) as { lockfileVersion?: number; packages?: Record<string, LockedPackage> };
  if (![2, 3].includes(lock.lockfileVersion ?? 0) || !lock.packages || Object.keys(lock.packages).length > 1800) {
    throw new Error('Offline npm setup requires a version 2 or 3 package-lock.json with at most 1800 entries');
  }
  let bytes = 0;
  const staged = new Set<string>();
  for (const [path, item] of Object.entries(lock.packages)) {
    if (!path) continue;
    if (!item || !path.startsWith('node_modules/') || item.link || typeof item.resolved !== 'string' ||
      !/^https:\/\/registry\.npmjs\.org\/(?:@[\w.-]+\/)?[\w.-]+\/-\/[\w.+-]+\.tgz$/.test(item.resolved) ||
      typeof item.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(item.integrity)) {
      throw new Error('Offline npm setup supports only SHA-512-pinned public-registry tarballs; Git, workspace and local-file dependencies are unavailable');
    }
    const expected = item.integrity.slice(7);
    const hex = Buffer.from(expected, 'base64').toString('hex');
    if (staged.has(hex)) continue;
    const content = contentPath(hex);
    const artifact = await regularFile(join(cache, content), maxArtifact);
    if (!artifact) {
      if (item.optional === true) continue;
      throw new Error(`Offline npm artifact missing for ${path}. Populate the host npm cache from this lockfile, then retry.`);
    }
    bytes += artifact.length;
    if (bytes > maxCache || createHash('sha512').update(artifact).digest('base64') !== expected) throw new Error('Offline npm artifact integrity or size limit failed');
    const file = join(destination, '_cacache', content);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, artifact, { flag: 'wx', mode: 0o600 });
    staged.add(hex);
  }
  return true;
}

/** Install into the disposable checkout only, without registry access or lifecycle scripts. */
export async function prepareNpmDependencies(repo: string, parent: string, cache?: string) {
  try {
    await lstat(join(repo, 'node_modules'));
    throw new Error('Offline npm setup requires a clean checkout without node_modules');
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const scratch = await mkdtemp(join(parent, 'npm-'));
  try {
    if (!await stageNpmArtifacts(repo, scratch, cache)) return false;
    await exec(executable('bwrap'), sandboxArgs(repo, ['npm', 'ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--cache', '/tmp/esf-npm'], [
      { host: scratch, guest: '/tmp/esf-npm' },
    ]), { env: trustedEnv(), timeout: 120_000, maxBuffer: 80_000, killSignal: 'SIGKILL' }).catch((error) => {
      const output = typeof error.stderr === 'string' ? error.stderr.slice(-2400).trim() : '';
      throw new Error(`Offline npm install failed${output ? `: ${output}` : ''}`);
    });
    return true;
  } finally { await rm(scratch, { recursive: true, force: true }); }
}
