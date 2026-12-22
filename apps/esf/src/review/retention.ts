import { constants } from 'node:fs';
import { lstat, open, readdir, rmdir, unlink } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { canonicalOwnedDirectory } from '../project/config.js';
import type { ReviewReceipt } from './reviewer.js';

export type Artifact = { path: string; tier: 'large' | 'standard'; directory?: boolean };
export type ExpiryReport = { expired: string[]; retained: string[] };
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

async function unlinkArtifact(path: string, recursive: boolean) {
  const entry = await lstat(path);
  if (!entry.isDirectory()) { await unlink(path); return; }
  if (!recursive || entry.uid !== process.getuid!()) throw new Error('Artifact is not an owned retention directory');
  const dir = await open(path, directoryFlags);
  try {
    const anchor = `/proc/self/fd/${dir.fd}`;
    for (const name of await readdir(anchor)) {
      try { await unlinkArtifact(`${anchor}/${name}`, true); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    const current = await lstat(path);
    if (current.dev !== entry.dev || current.ino !== entry.ino) throw new Error('Artifact directory changed during retention');
    await rmdir(path);
  } finally { await dir.close(); }
}

export function expiryDates(terminalAt: number) {
  const date = new Date(terminalAt);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + 3);
  const end = new Date(date);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  date.setUTCDate(Math.min(day, end.getUTCDate()));
  return { large: terminalAt + 14 * 86_400_000, standard: +date };
}

/** The caller supplies a manifest of service-owned artifacts, never browser or worker paths. */
export async function expireArtifacts(root: string, artifacts: Artifact[], terminalAt: number | undefined, now: Date): Promise<ExpiryReport> {
  const report: ExpiryReport = { expired: [], retained: [] };
  if (terminalAt === undefined) return report;
  const dates = expiryDates(terminalAt);
  const anchor = await open(await canonicalOwnedDirectory(root), directoryFlags);
  try {
    for (const { path, tier, directory } of artifacts) {
      if (!(+now >= dates[tier])) continue;
      const parts = path.split('/');
      if (isAbsolute(path) || parts.some((part) => !part || part === '.' || part === '..')) { report.retained.push(path); continue; }
      const handles = [anchor];
      try {
        for (const part of parts.slice(0, -1)) {
          const next = await open(`/proc/self/fd/${handles.at(-1)!.fd}/${part}`, directoryFlags);
          handles.push(next);
          if ((await next.stat()).uid !== process.getuid!()) throw new Error('Artifact parent has a different owner');
        }
        // A final symlink is unlinked, not followed. Open directory handles prevent intermediate symlink substitution.
        await unlinkArtifact(`/proc/self/fd/${handles.at(-1)!.fd}/${parts.at(-1)}`, directory === true);
        report.expired.push(path);
      } catch (error) {
        ((error as NodeJS.ErrnoException).code === 'ENOENT' ? report.expired : report.retained).push(path);
      } finally { await Promise.all(handles.slice(1).map((handle) => handle.close())); }
    }
  } finally { await anchor.close(); }
  return report;
}

export function expireReview(review: ReviewReceipt, terminalAt: number, now: Date): ReviewReceipt {
  const { large, standard } = expiryDates(terminalAt);
  if (+now >= standard) return { id: review.id, taskId: review.taskId, refs: review.refs, verdict: review.verdict,
    previewExpired: true, detailsExpired: true, findings: [], scenario: { entry: '', instructions: '', checks: [] } };
  if (+now >= large && !review.previewExpired) return { ...review, previewExpired: true,
    findings: review.findings.map(({ output: _output, observed, ...finding }) => ({ ...finding,
      observed: observed === 'Review command exited with code 0' ? observed : 'Captured response expired' })) };
  return review;
}
