import { ActionConflict } from '../contracts.js';

export type RepairAttempt = { requirement: string; runId: string; result: 'pending' | 'failed' | 'passed'; finding?: string };
export const repairEscalated = (attempts: readonly RepairAttempt[], requirement: string) =>
  attempts.filter((attempt) => attempt.requirement === requirement && attempt.result === 'failed').length >= 3;

/** One entry per fresh durable run identity, never per phase, round, or resume. */
export function recordFreshRepair(attempts: RepairAttempt[], requirement: string, runId: string): RepairAttempt[] {
  const saved = attempts.find((attempt) => attempt.runId === runId);
  if (saved) {
    if (saved.requirement !== requirement) throw new ActionConflict('Repair reservation belongs to another requirement');
    return attempts;
  }
  if (repairEscalated(attempts, requirement)) throw new ActionConflict('Three fresh fixes failed for this requirement');
  attempts.push({ requirement, runId, result: 'pending' });
  return attempts;
}

export function finishFreshRepair(attempts: RepairAttempt[], runId: string, result: 'passed' | 'failed', finding?: string) {
  const attempt = attempts.find((row) => row.runId === runId);
  if (attempt?.result === 'pending') {
    attempt.result = result;
    if (finding) attempt.finding = finding;
  }
}
