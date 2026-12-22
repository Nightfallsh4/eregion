import { join } from 'node:path';
import { ActionConflict, type ActionReceipt } from '../contracts.js';
import { atomicWrite, readJson } from '../project/config.js';
import { boundedText, isAdvisoryReview, phaseDependsOn, type CustomWorkflowDefinition, type PhaseId } from '../project/workflow-schema.js';

export type PhaseResult = { phase: PhaseId; round: number; revision: string; outcome: 'pass' | 'changes_requested'; evidence: string;
  findings: { requirement: string; detail: string }[]; handoffs: string[] };
export type CustomRunState = { run: string; definition: CustomWorkflowDefinition; revision: string; round: number; results: PhaseResult[];
  pendingWrite?: PhaseId; blocked?: string; complete?: boolean };
export const initialSequence = (run: string, definition: CustomWorkflowDefinition, revision: string): CustomRunState => ({ run, definition, revision, round: 0, results: [] });
const phasesInRound = (def: CustomWorkflowDefinition, round: number) => round === 0 ? def.phases : def.phases.filter(({ id }) => id === def.repair?.fix || def.repair?.verify.includes(id));
const rejects = (def: CustomWorkflowDefinition, r: PhaseResult) => r.outcome === 'changes_requested' && !isAdvisoryReview(def, r.phase);

export function nextPhases(def: CustomWorkflowDefinition, state: CustomRunState): PhaseId[] {
  if (state.blocked || state.complete || state.pendingWrite) return [];
  const phases = phasesInRound(def, state.round);
  const reported = new Set(state.results.filter((r) => r.round === state.round).map((r) => r.phase));
  const failed = new Set(state.results.filter((r) => r.round === state.round && rejects(def, r)).map((r) => r.phase));
  const runnable = (id: string): boolean => !failed.has(id) && (phases.find((p) => p.id === id)?.dependsOn.every(runnable) ?? true);
  return phases.filter((p) => !reported.has(p.id) && p.dependsOn.every((dep) => runnable(dep) &&
    (reported.has(dep) || !phases.some((peer) => peer.id === dep)))).map((p) => p.id);
}

export function applyPhaseResult(state: CustomRunState, report: PhaseResult, requirements: readonly string[]): CustomRunState {
  if (state.results.some((r) => r.phase === report.phase && r.round === report.round)) throw new ActionConflict('Phase already recorded');
  const phase = state.definition.phases.find((p) => p.id === report.phase);
  if (!phase || state.complete || state.blocked || report.round !== state.round ||
    (phase.mode === 'write' ? state.pendingWrite !== phase.id : !nextPhases(state.definition, state).includes(phase.id)) ||
    !/^[a-f0-9]{40}$/.test(report.revision) || (phase.mode === 'read' && report.revision !== state.revision) ||
    !boundedText(report.evidence, 1200) || !Array.isArray(report.findings) || report.findings.length > 8 ||
    report.findings.some((f) => !requirements.includes(f?.requirement) || !boundedText(f.detail, 600)) ||
    (report.outcome === 'pass' ? report.findings.length !== 0 : report.outcome !== 'changes_requested' || phase.mode !== 'read' || !report.findings.length)) {
    throw new ActionConflict('Invalid phase result, revision or requirement findings');
  }
  const deps = phaseInputs(state, phase.id);
  const { phase: id, round, revision, outcome, evidence, findings } = report;
  const next: CustomRunState = { ...state, pendingWrite: undefined, revision, results: [...state.results,
    { phase: id, round, revision, outcome, evidence, findings, handoffs: deps.map((r) => `${r.phase}-${r.round}`) }] };
  if (nextPhases(next.definition, next).length) return next;
  const failures = next.results.filter((r) => r.round === round && rejects(next.definition, r));
  const repair = next.definition.repair;
  if (!failures.length) next.complete = true;
  else if (repair && round < repair.maxRounds && failures.every((r) => repair.verify.includes(r.phase))) next.round++;
  else next.blocked = 'Review findings require Project Manager attention; no further repair was started.';
  return next;
}

export function phaseInputs(state: CustomRunState, id: string) {
  const phase = state.definition.phases.find((p) => p.id === id)!;
  const roundPhases = phasesInRound(state.definition, state.round);
  return state.results.filter((r) => {
    const belongsToRound = r.round === state.round || r.round === 0 && !roundPhases.some((p) => p.id === r.phase);
    const feedsWriter = phase.mode === 'write' && r.outcome === 'changes_requested' && isAdvisoryReview(state.definition, r.phase) &&
      phaseDependsOn(state.definition, id, r.phase);
    return belongsToRound && (phase.dependsOn.includes(r.phase) || feedsWriter) ||
      state.definition.repair?.fix === id && r.round === state.round - 1 && rejects(state.definition, r);
  });
}

export const sequenceFile = 'custom-sequence.json';
export async function readSequence(dir: string): Promise<CustomRunState | undefined> {
  return await readJson(join(dir, sequenceFile)) as CustomRunState | undefined;
}
export function sequenceJournal(dir: string, initial: CustomRunState, requirements: readonly string[]) {
  let tail: Promise<unknown> = Promise.resolve();
  const transaction = <T>(fn: (value: CustomRunState) => Promise<T>): Promise<T> => {
    const job = tail.catch(() => {}).then(async () => fn(await readSequence(dir) ?? initial));
    tail = job;
    return job;
  };
  const save = (value: CustomRunState) => atomicWrite(join(dir, sequenceFile), JSON.stringify(value));
  return {
    snapshot: () => transaction(async (state) => state),
    initialise: () => transaction(save),
    beginWrite: (phase: PhaseId) => transaction(async (state) => {
      if (!nextPhases(state.definition, state).includes(phase) || state.definition.phases.find((p) => p.id === phase)?.mode !== 'write') throw new ActionConflict('Writer is not ready');
      await save({ ...state, pendingWrite: phase });
    }),
    recordPhaseResult: (run: string, result: PhaseResult): Promise<ActionReceipt> => transaction(async (state) => {
      if (run !== state.run) throw new ActionConflict('Phase does not belong to this run');
      const saved = state.results.find((r) => r.phase === result.phase && r.round === result.round);
      if (saved) {
        const { handoffs: _old, ...previous } = saved;
        const { handoffs: _new, ...incoming } = result;
        if (JSON.stringify(previous) !== JSON.stringify(incoming)) throw new ActionConflict('Conflicting phase result');
        return { id: `${run}:${result.phase}:${result.round}`, cursor: state.results.indexOf(saved) + 1 };
      }
      const next = applyPhaseResult(state, result, requirements);
      await save(next);
      return { id: `${run}:${result.phase}:${result.round}`, cursor: next.results.length };
    }),
  };
}
