import { join } from 'node:path';
import { atomicWrite, portableDir } from './config.js';
import { git } from '../execution/project-git.js';

export type BriefRevision = { revision: number; text: string; approvedAt: number };
export type BriefChange = { text: string };
export function explicitBrief(text: string): string | undefined {
  return /^remember this for the project\s*[:—-]\s*(\S[\s\S]*)$/i.exec(text.trim())?.[1]?.trim();
}

export async function draftBrief(repo: string, commit: string) {
  for (const file of ['AGENTS.md', 'README.md']) {
    const guidance = await git(repo, 'show', `${commit}:${file}`).catch(() => '');
    if (guidance) return `Draft from ${file}. Confirm the applicable guidance and remove anything task-specific before approving:\n\n${guidance.slice(0, 2400)}`;
  }
  return 'Draft: follow the enrolled repository’s documented conventions and run all required quality checks. Project-wide requirements are not yet recorded.';
}

export async function writeBrief(root: string, brief: BriefRevision) {
  await atomicWrite(join(await portableDir(root, true), 'project-brief.md'), `${brief.text}\n`);
}
