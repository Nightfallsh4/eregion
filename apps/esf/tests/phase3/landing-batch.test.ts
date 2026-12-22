import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fixtureGit as git } from '../../src/bootstrap/fixture.js';
import { landBatch, observedBatchLandings, reconcileLanding, verifyLandingBatch } from '../../src/execution/landing-batch.js';

async function fixture(t: TestContext, failing = false) {
  const root = await mkdtemp(join(tmpdir(), 'esf-batch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, '.state');
  await mkdir(state, { mode: 0o700 });
  const assignments = await Promise.all(['api', 'web'].map(async (path, index) => {
    const repo = join(root, path);
    await mkdir(join(repo, '.pi'), { recursive: true });
    await git(repo, 'init', '--initial-branch=dev', '--template=');
    await writeFile(join(repo, '.pi/quality.json'), JSON.stringify({ commands: { unit: failing && index === 1 ? 'exit 1' : 'test -f status.txt' }, required: ['unit'], mergeTarget: 'dev' }));
    await writeFile(join(repo, 'status.txt'), 'Ready\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-m', 'Initial');
    const commit = await git(repo, 'rev-parse', 'HEAD');
    const runId = `00000000-0000-0000-0000-00000000000${index}`;
    await git(repo, 'switch', '-c', `esf/${runId}`);
    await writeFile(join(repo, 'status.txt'), 'Available\n');
    await git(repo, 'commit', '-am', 'Feature');
    const featureCommit = await git(repo, 'rev-parse', 'HEAD');
    await git(repo, 'switch', 'dev');
    return { root, state, enrollment: { path, target: 'dev' as const, commit }, runId, featureCommit };
  }));
  const plan = { state, taskId: '00000000-0000-0000-0000-000000000009', assignments, integrationRequired: false };
  const refs = () => Promise.all(assignments.map(({ enrollment }) => git(join(root, enrollment.path), 'rev-parse', 'dev')));
  return { root, plan, refs };
}

test('dirty_second_repo_blocks_first_ref_update', async (t) => {
  const f = await fixture(t);
  const initial = await f.refs();
  const verified = await verifyLandingBatch(f.plan);
  assert.equal(verified.kind, 'verified');
  await writeFile(join(f.root, 'web/status.txt'), 'Operator edit\n');
  const result = await landBatch(verified);
  assert.equal(result.status, 'blocked');
  assert.match(result.blocker ?? '', /web.*dirty/i);
  assert.deepEqual(await f.refs(), initial);
});

test('one_candidate_fails_neither_moves', async (t) => {
  const f = await fixture(t, true);
  const initial = await f.refs();
  const result = await verifyLandingBatch(f.plan);
  assert.equal(result.kind, 'blocked');
  assert.deepEqual(await f.refs(), initial);
});

test('crash_after_first_merge_recovers_only_pending_repo', async (t) => {
  const f = await fixture(t);
  const verified = await verifyLandingBatch(f.plan);
  assert.equal(verified.kind, 'verified');
  // Simulate a lost receipt: the first ref advanced after the durable intent.
  const interrupted = await landBatch(verified, { afterUpdate(repo) { if (repo === 'api') throw new Error('Interrupted'); } });
  assert.equal(interrupted.status, 'partial');
  assert.deepEqual(await f.refs(), [f.plan.assignments[0].featureCommit, f.plan.assignments[1].enrollment.commit]);
  const reconciled = await reconcileLanding(f.plan.state, f.plan.taskId);
  assert.equal(reconciled.status, 'done');
  assert.deepEqual(await f.refs(), f.plan.assignments.map((assignment) => assignment.featureCommit));
});

test('cancelled batch keeps the first landing and never moves the second target', async (t) => {
  const f = await fixture(t);
  const verified = await verifyLandingBatch(f.plan);
  assert.equal(verified.kind, 'verified');
  let cancelled = false;
  const result = await landBatch(verified, { async mayLand() { return !cancelled; }, afterUpdate() { cancelled = true; } });
  assert.equal(result.status, 'partial');
  assert.deepEqual((await observedBatchLandings(f.plan.state, f.plan.taskId)).map(({ repo }) => repo), ['api']);
  assert.deepEqual(await f.refs(), [f.plan.assignments[0].featureCommit, f.plan.assignments[1].enrollment.commit]);
});

test('target_move_before_any_intent_requires_fresh_candidates', async (t) => {
  const f = await fixture(t);
  const verified = await verifyLandingBatch(f.plan);
  assert.equal(verified.kind, 'verified');
  await git(join(f.root, 'web'), 'commit', '--allow-empty', '-m', 'Advance target');
  const refs = await f.refs();
  const result = await landBatch(verified);
  assert.equal(result.status, 'blocked');
  assert.equal(result.reverify, true);
  assert.deepEqual(await f.refs(), refs);
  const fresh = await verifyLandingBatch(f.plan);
  assert.equal(fresh.kind, 'verified');
  assert.equal(fresh.candidates[1].base, refs[1]);
  assert.equal((await landBatch(fresh)).status, 'done');
});

test('moved_pending_target_is_reverified_without_repeating_a_partial_landing', async (t) => {
  const f = await fixture(t);
  const verified = await verifyLandingBatch(f.plan);
  assert.equal(verified.kind, 'verified');
  const first = await landBatch(verified, { afterUpdate() { throw new Error('Interrupt between repos'); } });
  assert.equal(first.status, 'partial');
  await git(join(f.root, 'web'), 'commit', '--allow-empty', '-m', 'Advance pending target');
  const moved = await landBatch(verified);
  assert.equal(moved.status, 'partial');
  assert.deepEqual(moved.staleRepos, ['web']);
  const refreshed = await verifyLandingBatch({ ...f.plan, assignments: [f.plan.assignments[1]] });
  assert.equal(refreshed.kind, 'verified');
  const done = await landBatch({ ...verified, candidates: [verified.candidates[0], refreshed.candidates[0]] });
  assert.equal(done.status, 'done');
  assert.deepEqual(done.landed[0], first.landed[0]);
});

test('integration_required_without_combined_evidence_is_blocked', async (t) => {
  const f = await fixture(t);
  const initial = await f.refs();
  const result = await verifyLandingBatch({ ...f.plan, integrationRequired: true });
  assert.equal(result.kind, 'blocked');
  if (result.kind === 'blocked') assert.match(result.blocker, /integration/i);
  assert.deepEqual(await f.refs(), initial);
});
