import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunObservation, RunSpec } from '../contracts.js';
import { atomicWrite } from '../project/config.js';
import type { PhaseHandoff } from '../../../../extensions/eregion/one-for-all/types.js';

export type Checkpoint = { id: string; next: 'build' | 'review' | 'test' | 'checks'; base: string };
export type CheckHandoff = NonNullable<RunObservation['nativeHandoff']>;
export type AgentResume = { next: 'build' | 'review' | 'test'; patch: string; plan: PhaseHandoff; planText: string;
  build?: PhaseHandoff; author?: PhaseHandoff; testerPlanText?: string };
export type CheckpointPayload = AgentResume | { next: 'checks'; patch: string; handoff: CheckHandoff };
export const checkpointPlanPath = /^acache\/plans\/[\w.-]{1,140}\.md$/;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function validCheckpointPayload(workflow: RunSpec['workflow'], value: unknown): value is CheckpointPayload {
  if (!value || typeof value !== 'object') return false;
  const { next, patch } = value as Partial<CheckpointPayload>;
  if (typeof patch !== 'string' || patch.length > 156_000 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(patch)) return false;
  if (next === 'build' || next === 'review' || next === 'test') {
    const { plan, planText, build, author, testerPlanText } = value as AgentResume;
    const text = (data: unknown): data is string => typeof data === 'string' && !!data && data.length <= 24_000;
    if (!plan || plan.phase !== 'plan' || plan.iteration !== 1 || !text(plan.summary) || !text(planText) ||
      typeof plan.builderPlanPath !== 'string' || !checkpointPlanPath.test(plan.builderPlanPath) || JSON.stringify([plan, build, author]).length > 30_000) return false;
    const validBuild = build?.phase === 'build' && build.iteration === 1 && text(build.summary);
    const stage = next === 'build' ? !build && !author && !patch : validBuild;
    if (workflow === 'pbr') return stage && next !== 'test' && !author && !testerPlanText;
    return workflow === 'pbt' && stage && next !== 'review' && typeof plan.testerPlanPath === 'string' &&
      plan.testerPlanPath !== plan.builderPlanPath && checkpointPlanPath.test(plan.testerPlanPath) && text(testerPlanText) &&
      (next !== 'test' || author?.phase === 'test' && author.testStage === 'authoring' && author.iteration === 1 && text(author.summary));
  }
  if (next !== 'checks') return false;
  const { handoff } = value as Extract<CheckpointPayload, { next: 'checks' }>;
  if (!handoff || typeof handoff.summary !== 'string' || !handoff.summary.length || handoff.summary.length > 4000 || JSON.stringify(handoff).length > 16_000) return false;
  if (workflow === 'b') return handoff.phase === 'build';
  return handoff.status === 'pass' && (workflow.endsWith('r') ? handoff.phase === 'review' &&
    !!handoff.reviewedAcceptanceCriteria?.length && handoff.reviewedAcceptanceCriteria.every((value) => typeof value === 'string')
    : handoff.phase === 'test' && handoff.testStage === 'verification');
}

export async function savePhaseCheckpoint(dir: string, runId: string, nativeRunId: string, spec: RunSpec, payload: CheckpointPayload): Promise<Checkpoint> {
  if (!validCheckpointPayload(spec.workflow, payload)) throw new Error('Invalid checkpoint payload');
  const data = { version: 1, runId, nativeRunId, intent: hash(spec), payload };
  const checkpoint: Checkpoint = { id: hash(data), next: payload.next, base: spec.workspace.base };
  await atomicWrite(join(dir, `phase-checkpoint-${checkpoint.id}.json`), JSON.stringify(data));
  return checkpoint;
}

export async function loadPhaseCheckpoint(dir: string, runId: string, spec: RunSpec, checkpointId: string, nativeRunId?: string): Promise<CheckpointPayload> {
  if (!/^[a-f0-9]{64}$/.test(checkpointId)) throw new Error('Invalid checkpoint identity');
  const data = JSON.parse(await readFile(join(dir, `phase-checkpoint-${checkpointId}.json`), 'utf8'));
  if (data?.version !== 1 || data.runId !== runId || typeof data.nativeRunId !== 'string' || (nativeRunId !== undefined && data.nativeRunId !== nativeRunId) ||
    data.intent !== hash(spec) || hash(data) !== checkpointId ||
    !validCheckpointPayload(spec.workflow, data.payload)) throw new Error('Checkpoint no longer matches the pinned attempt');
  return data.payload;
}
