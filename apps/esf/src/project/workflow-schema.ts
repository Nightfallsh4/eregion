export type PhaseId = string;
export type CustomPhase = { id: PhaseId; title: string; instruction: string; mode: 'read' | 'write'; dependsOn: PhaseId[]; gate?: true };
export type CustomWorkflowDefinition = { version: 1; phases: CustomPhase[]; repair?: { fix: PhaseId; verify: PhaseId[]; maxRounds: number } };
export const capabilitySlug = (value: unknown): value is string => typeof value === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(value);
export const boundedText = (value: unknown, n: number): value is string => typeof value === 'string' && !!value.trim() && value.length <= n;
const distinct = (values: string[]) => new Set(values).size === values.length;

export function phaseDependsOn(def: CustomWorkflowDefinition, phase: PhaseId, prior: PhaseId): boolean {
  const seen = new Set<PhaseId>();
  function visit(id: PhaseId): boolean {
    if (seen.has(id)) return false;
    seen.add(id);
    return def.phases.find((p) => p.id === id)?.dependsOn.some((dep) => dep === prior || visit(dep)) ?? false;
  }
  return visit(phase);
}

/** By default, an inspection before a writer hands off findings for that writer to address. */
export function isAdvisoryReview(def: CustomWorkflowDefinition, id: PhaseId) {
  const phase = def.phases.find((p) => p.id === id);
  return phase?.mode === 'read' && !phase.gate && def.phases.some((p) => p.mode === 'write' && phaseDependsOn(def, p.id, id));
}

export function validateCustomWorkflow(input: unknown): CustomWorkflowDefinition {
  const value = input as CustomWorkflowDefinition | null;
  if (value?.version !== 1 || !Array.isArray(value.phases) || !value.phases.length || value.phases.length > 10) throw new TypeError('Expected workflow schema v1 with 1–10 phases');
  const phases = value.phases.map((p) => {
    if (!p || !capabilitySlug(p.id) || !boundedText(p.title, 80) || !boundedText(p.instruction, 1600) || !['read', 'write'].includes(p.mode) ||
      (p.gate !== undefined && (p.gate !== true || p.mode !== 'read')) || !Array.isArray(p.dependsOn) || p.dependsOn.length > 9 || !p.dependsOn.every(capabilitySlug) || !distinct(p.dependsOn)) throw new TypeError('Invalid workflow phase');
    return { id: p.id, title: p.title, instruction: p.instruction, mode: p.mode, dependsOn: [...p.dependsOn], ...(p.gate ? { gate: true as const } : {}) };
  });
  if (!distinct(phases.map(({ id }) => id))) throw new TypeError('Duplicate workflow phase');
  const byId = new Map(phases.map((p) => [p.id, p]));
  const ancestors = new Map<string, Set<string>>();
  function visit(id: string, visiting = new Set<string>()): Set<string> {
    if (visiting.has(id)) throw new TypeError('Forward phases must be acyclic');
    const phase = byId.get(id);
    if (!phase) throw new TypeError('Unknown workflow dependency');
    const saved = ancestors.get(id);
    if (saved) return saved;
    const result = new Set<string>();
    for (const dep of phase.dependsOn) {
      result.add(dep);
      for (const prior of visit(dep, new Set([...visiting, id]))) result.add(prior);
    }
    ancestors.set(id, result);
    return result;
  }
  phases.forEach(({ id }) => visit(id));
  // No reader may race a writer either: readers in a wave must see one revision.
  for (const writer of phases.filter((p) => p.mode === 'write')) for (const other of phases) {
    if (writer !== other && !visit(writer.id).has(other.id) && !visit(other.id).has(writer.id)) throw new TypeError('Write phases must be ordered relative to every other phase');
  }
  if (!phases.some((p) => p.mode === 'write')) throw new TypeError('A custom workflow needs a write phase');
  if (value.repair === undefined) return { version: 1, phases };
  const r = value.repair;
  if (!r || !capabilitySlug(r.fix) || byId.get(r.fix)?.mode !== 'write' || !Number.isSafeInteger(r.maxRounds) || r.maxRounds < 1 || r.maxRounds > 3 ||
    !Array.isArray(r.verify) || !r.verify.length || r.verify.length > 9 || !r.verify.every(capabilitySlug) || !distinct(r.verify)) throw new TypeError('Invalid bounded repair loop');
  // The loop is an explicit terminal suffix, not an arbitrary backward edge.
  const downstream = phases.filter((p) => visit(p.id).has(r.fix));
  if (downstream.length !== r.verify.length || downstream.some((p) => p.mode !== 'read' || !r.verify.includes(p.id))) {
    throw new TypeError('Repair must return to one writer followed by its complete read-only verification suffix');
  }
  return { version: 1, phases, repair: { fix: r.fix, verify: [...r.verify], maxRounds: r.maxRounds } };
}
