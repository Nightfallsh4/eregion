import { ActionConflict } from '../contracts.js';

export const builtInWorkflows = ['b', 'pbt', 'pbr', 'dpbt', 'dpbr'] as const;
export type BuiltInWorkflow = typeof builtInWorkflows[number];
export type RoutingMode = 'review-first' | 'automatic';

export function requireRoutingRevision(current: number | undefined, expected: number | undefined) {
  if (current !== expected) throw new ActionConflict(`Routing row is stale. Current revision: ${current ?? 'legacy'}.`);
}

export function validDependencies(rows: readonly { repo: string; dependsOn?: string[] }[], ready: readonly string[] = []) {
  const checked = new Set(ready);
  if (rows.some(({ repo }) => checked.has(repo)) || new Set(rows.map(({ repo }) => repo)).size !== rows.length) return false;
  for (let i = 0; i < rows.length; i++) {
    for (const row of rows) if (row.dependsOn?.every((dep) => checked.has(dep)) ?? true) checked.add(row.repo);
  }
  return checked.size === rows.length + ready.length;
}
