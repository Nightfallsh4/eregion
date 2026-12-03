import { renderAuthoringContext, renderBuilderBarrier, renderHandoff, renderPlanContext } from '../../../extensions/eregion/one-for-all/handoffs.js';
import type { PhaseHandoff } from '../../../extensions/eregion/one-for-all/types.js';

const roles: Record<string, string> = { design: 'designer', plan: 'planner', build: 'builder', test: 'tester', review: 'reviewer',
  'review-finalize': 'reviewer', 'get-docs': 'get-docs' };

export function handoffSource(handoff: PhaseHandoff) {
  const role = roles[handoff.phase];
  return role && { role, label: `${role} · ${handoff.testStage ?? handoff.buildStage ?? handoff.phase} · iteration ${handoff.iteration}` };
}

/** Match native prompt projections, not arbitrary lookalike prose or roles. */
export function receivedHandoffs(task: string, handoffs: Iterable<PhaseHandoff>) {
  const result = new Map<string, { label: string; text: string }>();
  for (const handoff of handoffs) {
    const source = handoffSource(handoff);
    if (!source) continue;
    const projections = [renderHandoff(handoff)];
    if (handoff.phase === 'plan') projections.push(renderPlanContext(handoff));
    if (handoff.phase === 'build') projections.push(renderBuilderBarrier(handoff));
    if (handoff.phase === 'test' && handoff.testStage === 'authoring') projections.push(renderAuthoringContext(handoff));
    if (handoff.phase === 'review' && handoff.issues?.length) projections.push(JSON.stringify(handoff.issues));
    const text = projections.find((projection) => projection.length > 12 && task.includes(projection));
    if (text) result.set(`${source.label}:${text}`, { label: source.label, text });
  }
  return [...result.values()].slice(-10);
}
