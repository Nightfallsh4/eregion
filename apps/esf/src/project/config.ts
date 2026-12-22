import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { defaultAppearance, parseAppearance, type Appearance } from './appearance.js';

export type Target = 'dev' | 'main';
export type RepoSelection = { path: string; target: Target };
export type ProjectConfig = { repo?: RepoSelection; repos?: RepoSelection[] };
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
  const rows = value.repos ?? [value.repo];
  if (!Array.isArray(rows) || !rows.length || rows.some((row) => !relativeRepo(row?.path) || !localTarget(row?.target)) ||
    new Set(rows.map((row) => row?.path)).size !== rows.length) throw new Error('Invalid portable repo selection');
  const repos = (rows as RepoSelection[]).map(({ path, target }) => ({ path, target }));
  return repos.length === 1 ? { repo: repos[0] } : { repos };
}

export async function readAppearance(root: string): Promise<Appearance> {
  const dir = await portableDir(root).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  const value = dir ? await readJson(join(dir, 'appearance.json')) : undefined;
  return value === undefined ? defaultAppearance : parseAppearance(value);
}

export async function writeAppearance(root: string, appearance: Appearance) {
  const path = join(await portableDir(root, true), 'appearance.json');
  await atomicWrite(path, `${JSON.stringify(appearance, null, 2)}\n`);
}

export async function saveRepoSelection(root: string, repo: RepoSelection) {
  const current = await readProjectConfig(root);
  const repos = (current.repos ?? (current.repo ? [current.repo] : [])).filter((row) => row.path !== repo.path);
  repos.push(repo);
  await atomicWrite(join(await portableDir(root, true), 'project.json'), `${JSON.stringify(repos.length === 1 ? { repo } : { repos }, null, 2)}\n`);
}
