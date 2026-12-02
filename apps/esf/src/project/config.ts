import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';

export type Target = 'dev' | 'main';
export type RepoSelection = { path: string; target: Target };
export type ProjectConfig = { repo?: RepoSelection };
export function localTarget(value: unknown): value is Target { return value === 'dev' || value === 'main'; }
export function relativeRepo(value: unknown): value is string {
  return typeof value === 'string' && (value === '.' || !!value && !isAbsolute(value) &&
    value.split(sep).every((part) => part && part !== '.' && part !== '..' && !/[\x00-\x1f\\]/.test(part)));
}

export async function canonicalOwnedDirectory(path: string) {
  const dir = resolve(path);
  const info = await lstat(dir);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || await realpath(dir) !== dir) {
    throw new Error('Expected an owned directory without symlinks');
  }
  return dir;
}

export async function atomicWrite(path: string, text: string) {
  const temp = `${path}.${randomUUID()}`;
  await writeFile(temp, text, { mode: 0o600, flag: 'wx' });
  await rename(temp, path);
}

export async function readJson(path: string): Promise<unknown> {
  const info = await lstat(path).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  if (!info) return undefined;
  if (!info.isFile() || info.uid !== process.getuid?.() || info.size > 256 * 1024) throw new Error('Invalid ESF settings file');
  return JSON.parse(await readFile(path, 'utf8'));
}

export async function portableDir(root: string, create = false) {
  const dir = join(await canonicalOwnedDirectory(root), '.esf');
  if (create) await mkdir(dir, { mode: 0o700 }).catch((error) => { if (error.code !== 'EEXIST') throw error; });
  return canonicalOwnedDirectory(dir);
}

export async function readProjectConfig(root: string): Promise<ProjectConfig> {
  const dir = await portableDir(root).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  if (!dir) return {};
  const value = await readJson(join(dir, 'project.json')) as ProjectConfig | undefined;
  if (!value) return {};
  if (!relativeRepo(value.repo?.path) || !localTarget(value.repo?.target)) throw new Error('Invalid portable repo selection');
  return { repo: { path: value.repo.path, target: value.repo.target } };
}

export async function saveRepoSelection(root: string, repo: RepoSelection) {
  await atomicWrite(join(await portableDir(root, true), 'project.json'), `${JSON.stringify({ repo }, null, 2)}\n`);
}
