import type { CustomRunState } from '../../src/execution/custom-sequence.js';
import { isAdvisoryReview, type CustomWorkflowDefinition } from '../../src/project/workflow-schema.js';

export function PhaseGraph({ definition, state }: { definition: CustomWorkflowDefinition; state?: CustomRunState }) {
  const link = (phase: string, round: number) => `phase-${state?.run}-${phase}-${round}`;
  return <section aria-label="Custom workflow phases">
    <h3>Phase graph{state && ` · Round ${state.round} (0 = initial)`}</h3>
    <ul aria-label="Phase dependencies">{definition.phases.map((phase) => <li key={phase.id}>
      <strong>{phase.title}</strong> · {phase.mode === 'write' ? 'Writer' : isAdvisoryReview(definition, phase.id) ? 'Read-only inspection' : 'Read-only review gate'}
      {phase.dependsOn.length ? ` · ${phase.dependsOn.length > 1 ? 'Joins' : 'After'} ${phase.dependsOn.join(', ')}` : ' · No dependencies'}
      {state?.pendingWrite === phase.id && ' · Writer in progress'}
      <details><summary>Phase instruction</summary><p>{phase.instruction}</p></details>
    </li>)}</ul>
    {definition.repair && <p>Repair returns to <strong>{definition.repair.fix}</strong>, then re-verifies {definition.repair.verify.join(', ')}. Maximum {definition.repair.maxRounds} repair round(s).</p>}
    {state?.blocked && <p className="error">{state.blocked}</p>}
    {!!state?.results.length && <ol aria-label="Phase handoffs">{state.results.map((r) => <li key={`${r.phase}-${r.round}`} id={link(r.phase, r.round)}>
      <strong>{r.phase}</strong> · round {r.round} · {r.outcome === 'changes_requested' ? isAdvisoryReview(definition, r.phase) ? 'Findings for writer' : 'Changes requested' : 'Passed'} · <code>{r.revision.slice(0, 12)}</code>
      <p>{r.evidence}</p>{r.findings.map((finding, i) => <p key={i}>{finding.requirement}: {finding.detail}</p>)}
      {!!r.handoffs.length && <p>Input handoffs: {r.handoffs.map((key) => <a key={key} href={`#phase-${state.run}-${key}`}>{key} </a>)}</p>}
    </li>)}</ol>}
  </section>;
}
