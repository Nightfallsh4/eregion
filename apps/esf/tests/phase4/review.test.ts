import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fixtureGit as git } from '../../src/bootstrap/fixture.js';
import { landBatch, prepareLandingBatch } from '../../src/execution/landing-batch.js';
import { startIntegrationReview, verifyReviewTuple, type ReviewReceipt } from '../../src/review/reviewer.js';
import { previews } from '../../src/review/preview.js';
import { createServiceRepos, routes, scenario } from './fixture.js';

const refs = [{ repo: 'web', commit: 'a'.repeat(40) }, { repo: 'api', commit: 'b'.repeat(40) }];
const passing: ReviewReceipt = { id: 'review', taskId: 'task', refs, verdict: 'passed', scenario: { entry: 'web', instructions: 'Open home', checks: [{ repo: 'web', path: '/', contains: 'From API', requirement: 'Show API data' }] }, findings: [{ repo: 'web', path: '/', requirement: 'Show API data', expected: 'HTTP 200 containing From API', observed: 'HTTP 200', passed: true }] };

test('different_candidate_invalidates_combined_evidence', () => {
  assert.equal(verifyReviewTuple(passing, [...refs].reverse()), true);
  assert.equal(verifyReviewTuple(passing, [{ ...refs[0], commit: 'c'.repeat(40) }, refs[1]]), false);
  assert.equal(verifyReviewTuple(passing, [refs[0], refs[0]]), false);
  assert.equal(verifyReviewTuple(passing, refs.slice(0, 1)), false);
});

test('readiness_failure_cannot_authorize_landing', () => {
  assert.equal(verifyReviewTuple({ ...passing, verdict: 'failed', findings: [] }, refs), false);
  assert.equal(verifyReviewTuple({ ...passing, findings: [] }, refs), false);
});

async function fixture(t: TestContext, readinessFailure = false, offlineScratch = false) {
  const root = await mkdtemp(join(tmpdir(), 'esf-review-unit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, '.state');
  await mkdir(state, { mode: 0o700 });
  await createServiceRepos(root, readinessFailure, 0, offlineScratch);
  const assignments = await Promise.all(routes.map(async (path, i) => {
    const repo = join(root, path);
    const commit = await git(repo, 'rev-parse', 'dev');
    const runId = `00000000-0000-0000-0000-00000000000${i}`;
    await git(repo, 'switch', '-c', `esf/${runId}`);
    await writeFile(join(repo, 'status.txt'), 'Available\n');
    await git(repo, 'commit', '-am', 'Update label');
    const featureCommit = await git(repo, 'rev-parse', 'HEAD');
    await git(repo, 'switch', 'dev');
    return { root, state, enrollment: { path, target: 'dev' as const, commit }, runId, featureCommit };
  }));
  const taskId = '00000000-0000-0000-0000-000000000009';
  const batch = await prepareLandingBatch({ state, taskId, assignments, integrationRequired: true });
  assert.equal(batch.kind, 'verified');
  return { batch, spec: { taskId, candidates: batch.candidates, scenario }, refs: () => Promise.all(routes.map((path) => git(join(root, path), 'rev-parse', 'dev'))) };
}

test('review_uses_pinned_candidate_tuple_and_stops_services', async (t) => {
  const f = await fixture(t);
  const initial = await f.refs();
  assert.equal((await landBatch(f.batch)).status, 'blocked');
  const review = await startIntegrationReview(f.spec);
  assert.equal(review.verdict, 'passed', JSON.stringify(review));
  assert.equal(review.findings[0]?.output, 'web=Available, API=Available');
  assert.deepEqual(await f.refs(), initial);
  assert.equal((await landBatch({ ...f.batch, integration: review })).status, 'done');
  assert.deepEqual(await f.refs(), review.refs.map(({ commit }) => commit));
});

test('failed_service_readiness_blocks_both_targets', async (t) => {
  const f = await fixture(t, true);
  const initial = await f.refs();
  const review = await startIntegrationReview(f.spec);
  assert.match(review.error ?? '', /readiness failed.*api/);
  assert.equal((await landBatch({ ...f.batch, integration: review })).status, 'blocked');
  assert.deepEqual(await f.refs(), initial);
});

test('only a pinned integration command can authorize a command check', async (t) => {
  const command = { entry: 'web', instructions: 'Run the pinned check after readiness.',
    checks: [{ repo: 'web', path: '/', kind: 'command' as const, requirement: 'Scratch service initialized' }] };
  const unconfigured = await fixture(t);
  const rejected = await startIntegrationReview({ ...unconfigured.spec, scenario: command });
  assert.match(rejected.error ?? '', /no approved integration command/);
  assert.equal((await landBatch({ ...unconfigured.batch, integration: rejected })).status, 'blocked');
  const configured = await fixture(t, false, true);
  const review = await startIntegrationReview({ ...configured.spec, scenario: command });
  assert.equal(review.findings[0]?.observed, 'Review command exited with code 0', JSON.stringify(review));
  assert.equal((await landBatch({ ...configured.batch, integration: review })).status, 'done');
});

test('reopen_preview_recreates_documented_scenario', async (t) => {
  const f = await fixture(t, false, true);
  const review = await startIntegrationReview(f.spec);
  assert.equal(review.verdict, 'passed', JSON.stringify(review));
  const preview = previews();
  t.after(() => preview.close());
  assert.equal(await preview.status(review.id), null);
  for (let i = 0; i < 2; i++) {
    const { url } = await preview.startPreview(review, f.spec);
    assert.equal(new URL(url).hostname, '127.0.0.2');
    assert.equal(await (await fetch(url)).text(), 'web=Available, API=Available');
    const info = await fetch(new URL('/inspect', url), { headers: { Cookie: 'dashboard-token=fixture' } });
    assert.deepEqual(await info.json(), { writable: false, cookie: null, providerToken: null });
    await preview.stopPreview(review.id);
    await assert.rejects(fetch(url));
  }
  assert.equal(review.verdict, 'passed');
});
