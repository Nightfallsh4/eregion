import { constants } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { canonicalOwnedDirectory } from '../project/config.js';
import type { ReviewReceipt } from './reviewer.js';

export type Artifact = { path: string; tier: 'large' | 'standard'; directory?: boolean };
export type ExpiryReport = { expired: string[]; retained: string[] };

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
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const anchor = await open(await canonicalOwnedDirectory(root), flags);
  try {
    for (const { path, tier, directory } of artifacts) {
      if (!(+now >= dates[tier])) continue;
      const parts = path.split('/');
      if (isAbsolute(path) || parts.some((part) => !part || part === '.' || part === '..')) { report.retained.push(path); continue; }
      const handles = [anchor];
      try {
        for (const part of parts.slice(0, -1)) {
          const next = await open(`/proc/self/fd/${handles.at(-1)!.fd}/${part}`, flags);
          handles.push(next);
          if ((await next.stat()).uid !== process.getuid!()) throw new Error('Artifact parent has a different owner');
        }
        // A final symlink is unlinked, not followed. Open directory handles prevent intermediate symlink substitution.
        await rm(`/proc/self/fd/${handles.at(-1)!.fd}/${parts.at(-1)}`, { force: true, recursive: directory === true });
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
