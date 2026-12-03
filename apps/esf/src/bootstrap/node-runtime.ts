import { execFile } from 'node:child_process';
import { delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const requirement = 'ESF requires Node 22.19 or newer';

export function supportsEsfNode(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)\.\d+$/.exec(version.trim());
  if (!match) return false;
  const major = Number(match[1]);
  return major > 22 || (major === 22 && Number(match[2]) >= 19);
}

export function requireEsfNode(version: string, executable: string): void {
  if (!supportsEsfNode(version)) throw new Error(`${requirement}; got ${version} at ${executable}`);
}

/** Pi may be running on an older Node than the separate ESF service requires. */
export async function selectEsfNode({ current = process.execPath, path = process.env.PATH ?? '', fallback = ['/usr/bin/node', '/usr/local/bin/node'] }: {
  current?: string; path?: string; fallback?: string[];
} = {}): Promise<string> {
  const candidates = new Set([current, ...path.split(delimiter).filter(isAbsolute).map((dir) => join(dir, 'node')), ...fallback]);
  const found: string[] = [];
  for (const executable of candidates) {
    if (!isAbsolute(executable)) continue;
    const result = await exec(executable, ['--version'], { timeout: 1_000, maxBuffer: 4096 }).catch(() => undefined);
    if (!result) continue;
    const version = result.stdout.trim();
    if (supportsEsfNode(version)) return executable;
    if (/^v\d+\.\d+\.\d+$/.test(version)) found.push(`${version} at ${executable}`);
  }
  throw new Error(`${requirement}${found.length ? `; found ${found.join(', ')}` : '; no Node executable was found'}. Install a compatible Node or put it on PATH before running /esf-setup.`);
}
