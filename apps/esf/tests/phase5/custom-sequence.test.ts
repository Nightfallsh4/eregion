import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { applyPhaseResult, initialSequence, nextPhases, sequenceJournal, type PhaseResult } from '../../src/execution/custom-sequence.js';
import { validateCustomWorkflow } from '../../src/project/workflow-schema.js';

export const workflow = { version: 1, phases: [
  { id: 'review-a', title: 'Review A', instruction: 'Read the status label', mode: 'read', dependsOn: [] },
  { id: 'review-b', title: 'Review B', instruction: 'Read the status file format', mode: 'read', dependsOn: [] },
  { id: 'fix', title: 'Fix', instruction: 'Change the status label', mode: 'write', dependsOn: ['review-a', 'review-b'] },
  { id: 'verify', title: 'Verify', instruction: 'Verify the updated label', mode: 'read', dependsOn: ['fix'] },
], repair: { fix: 'fix', verify: ['verify'], maxRounds: 1 } } as const;
const base = 'a'.repeat(40);
const first = 'b'.repeat(40);
const second = 'c'.repeat(40);
const requirement = 'Update the label';
const result = (phase: string, revision = base, round = 0, fail = false): PhaseResult => ({ phase, round, revision,
  outcome: fail ? 'changes_requested' : 'pass', evidence: 'Inspected the pinned checkout',
  findings: fail ? [{ requirement, detail: 'Label not updated' }] : [], handoffs: [] });
async function fixture(fn: (open: () => ReturnType<typeof sequenceJournal>) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'esf-custom-test-'));
  try { await fn(() => sequenceJournal(dir, initialSequence('run', validateCustomWorkflow(workflow), base), [requirement])); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

test('parallel_readers_join_a_single_writer', () => fixture(async (open) => {
  const journal = open();
  const initial = await journal.snapshot();
  assert.deepEqual(nextPhases(initial.definition, initial), ['review-a', 'review-b']);
  await assert.rejects(journal.beginWrite('fix'), /not ready/);
  await assert.rejects(journal.recordPhaseResult('run', result('review-a', second)), /Invalid phase result/);
  await Promise.all(['review-a', 'review-b'].map((id) => journal.recordPhaseResult('run', result(id))));
  const joined = await journal.snapshot();
  assert.deepEqual(nextPhases(joined.definition, joined), ['fix']);
  await journal.beginWrite('fix');
  await assert.rejects(journal.beginWrite('fix'), /not ready/);
  await journal.recordPhaseResult('run', result('fix', first));
  assert.deepEqual((await journal.snapshot()).results.at(-1)?.handoffs, ['review-a-0', 'review-b-0']);
}));

test('a_pre_write_finding_reaches_the_writer_without_using_a_repair_round', () => fixture(async (open) => {
  const journal = open();
  await journal.recordPhaseResult('run', result('review-a'));
  await journal.recordPhaseResult('run', result('review-b', base, 0, true));
  const state = await journal.snapshot();
  assert.equal(state.blocked, undefined);
  assert.equal(state.round, 0);
  assert.deepEqual(nextPhases(state.definition, state), ['fix']);
  await journal.beginWrite('fix');
  await journal.recordPhaseResult('run', result('fix', first));
  await journal.recordPhaseResult('run', result('verify', first));
  const finished = await journal.snapshot();
  assert.equal(finished.complete, true);
  assert.deepEqual(finished.results.find((r) => r.phase === 'fix')?.handoffs, ['review-a-0', 'review-b-0']);
  assert.equal(finished.results.find((r) => r.phase === 'review-b')?.findings[0].requirement, requirement);
}));

test('an_explicit_pre_write_gate_still_blocks_the_writer', () => {
  const definition = validateCustomWorkflow({ ...workflow, phases: [{ ...workflow.phases[0], gate: true }, ...workflow.phases.slice(1)] });
  const state = initialSequence('run', definition, base);
  const a = applyPhaseResult(state, result('review-a', base, 0, true), [requirement]);
  const b = applyPhaseResult(a, result('review-b'), [requirement]);
  assert.ok(b.blocked);
  assert.deepEqual(nextPhases(definition, b), []);
  assert.equal(b.round, 0);
});

test('reject_concurrent_write_phases', () => {
  assert.throws(() => validateCustomWorkflow({ ...workflow, phases: [{ ...workflow.phases[0], mode: 'write' }, ...workflow.phases.slice(1)] }), /ordered/);
  assert.throws(() => validateCustomWorkflow({ ...workflow, phases: [{ ...workflow.phases[0], dependsOn: ['fix'] }, ...workflow.phases.slice(1)] }), /acyclic/);
  assert.throws(() => validateCustomWorkflow({ ...workflow, repair: { ...workflow.repair, maxRounds: Infinity } }), /bounded/);
});

for (const exhaust of [false, true]) test(exhaust ? 'round_limit_preserves_findings_for_manager' : 'changes_requested_returns_to_fix_then_verify_within_same_run', () => fixture(async (open) => {
  const journal = open();
  for (const id of ['review-a', 'review-b']) await journal.recordPhaseResult('run', result(id));
  await journal.beginWrite('fix');
  await journal.recordPhaseResult('run', result('fix', first));
  await journal.recordPhaseResult('run', result('verify', first, 0, true));
  const current = await journal.snapshot();
  assert.equal(current.round, 1);
  assert.deepEqual(nextPhases(current.definition, current), ['fix']);
  await journal.beginWrite('fix');
  await journal.recordPhaseResult('run', result('fix', second, 1));
  await journal.recordPhaseResult('run', result('verify', second, 1, exhaust));
  const finished = await journal.snapshot();
  assert.equal(finished.run, 'run');
  assert.deepEqual(nextPhases(finished.definition, finished), []);
  assert.equal(!!finished.complete, !exhaust);
  assert.equal(!!finished.blocked, exhaust);
  assert.equal(finished.results.filter((r) => r.phase === 'review-a').length, 1);
  assert.ok(finished.results.find((r) => r.phase === 'fix' && r.round === 1)?.handoffs.includes('verify-0'));
}));

test('resume_keeps_completed_sibling_and_original_definition', () => fixture(async (open) => {
  const receipt = await open().recordPhaseResult('run', result('review-a'));
  const resumed = open();
  const state = await resumed.snapshot();
  assert.deepEqual(state.definition, validateCustomWorkflow(workflow));
  assert.deepEqual(nextPhases(state.definition, state), ['review-b']);
  assert.deepEqual(await resumed.recordPhaseResult('run', result('review-a')), receipt);
  await assert.rejects(resumed.recordPhaseResult('another-run', result('review-b')), /does not belong/);
}));
