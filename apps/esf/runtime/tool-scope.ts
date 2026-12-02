import { lstat } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';

/** The sandbox is the isolation boundary. This is the narrower agent file policy. */
export async function workerFileAllowed(workspace: string, tool: string, path: unknown, fixture: boolean): Promise<boolean> {
  if (!['read', 'edit', 'write'].includes(tool) || typeof path !== 'string' || !path || /[\x00-\x1f\\]/.test(path) || /^[~@]/.test(path)) return false;
  if (path.split('/').includes('..')) return false;
  const inside = isAbsolute(path) ? relative(workspace, path) : path;
  const parts = inside.split('/').filter((part) => part && part !== '.');
  if (!parts.length || parts.some((part) => part === '..' || /^(?:\.git(?:modules)?|\.pi|\.esf|\.env(?:\..*)?)$/i.test(part))) return false;
  if (fixture && parts.join('/') !== 'status.txt') return false;
  let current = workspace;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const leaf = index === parts.length - 1;
    try {
      const info = await lstat(current);
      if (leaf ? !info.isFile() || info.nlink !== 1 : !info.isDirectory()) return false;
    } catch (error) {
      return tool === 'write' && (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
  }
  return true;
}
