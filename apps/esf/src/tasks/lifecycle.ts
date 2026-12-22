import { ActionConflict } from '../contracts.js';
import type { ProjectTask } from './manager.js';

export function requestCancellation(parent: ProjectTask, rows: ProjectTask[], now: number) {
  if (parent.cancelRequestedAt !== undefined || rows.every((row) => row.status === 'done')) throw new ActionConflict('This task cannot be cancelled');
  parent.cancelRequestedAt = now;
  for (const row of rows) if (row.status !== 'done') row.manualStop = true;
}

export function settleCancellation(parent: ProjectTask, rows: ProjectTask[], now: number) {
  for (const row of rows) {
    if (!row.merge?.receipt) { row.status = 'cancelled'; delete row.blocker; }
  }
  if (!rows.every((row) => row.merge?.receipt)) {
    parent.partial = rows.some((row) => row.merge?.receipt);
    parent.cancelledAt = now;
    parent.terminalAt = now;
  } else {
    // All targets had already landed when the in-flight operation settled.
    delete parent.cancelRequestedAt;
    parent.partial = false;
    parent.terminalAt = Math.max(...rows.map((row) => row.merge!.receipt!.landedAt));
  }
}

export function terminalTime(parent: ProjectTask, rows: ProjectTask[]) {
  if (parent.cancelRequestedAt !== undefined && !cancelled(parent)) return undefined;
  return parent.terminalAt ?? (rows.every((row) => row.status === 'done' && row.merge?.receipt)
    ? Math.max(...rows.map((row) => row.merge!.receipt!.landedAt)) : undefined);
}

export const cancelled = (task: ProjectTask) => task.cancelledAt !== undefined;