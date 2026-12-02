import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fixtureGit as git } from '../../src/bootstrap/fixture.js';
import { prepareCandidate, verifyCandidate } from '../../src/execution/merge-candidate.js';
import { landCandidate } from '../../src/execution/local-landing.js';

async function assignment(t: TestContext, check = 'git rev-parse HEAD; test "$(cat status.txt)" = Available') {
  const temp = await mkdtemp(join(tmpdir(), 'esf-land-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'repo'); const state = join(temp, 'state');
  await mkdir(join(root, '.pi'), { recursive: true }); await mkdir(state, { mode: 0o700 });
  await git(root, 'init', '--initial-branch=dev', '--template=');
  await writeFile(join(root, '.pi/quality.json'), JSON.stringify({ commands: { unit: check }, required: ['unit'], mergeTarget: 'dev' }));
  await writeFile(join(root, 'status.txt'), 'Ready\n');
  await writeFile(join(root, 'README.md'), 'Initial\n');
  await git(root, 'add', '.'); await git(root, 'commit', '-m', 'Initial');
  const base = await git(root, 'rev-parse', 'HEAD');
  const runId = 'abc12345-1234-1234-1234-123456789abc';
  const branch = `esf/${runId}`;
  await git(root, 'switch', '-c', branch);
  await writeFile(join(root, 'status.txt'), 'Available\n');
  await git(root, 'commit', '-am', 'Feature');
  const featureCommit = await git(root, 'rev-parse', 'HEAD');
  await git(root, 'switch', 'dev');
  return { root, state, enrollment: { path: '.', target: 'dev' as const, commit: base }, runId, featureCommit };
}

test('feature_success_is_not_done_until_exact_candidate_verified_and_landed', async (t) => {
  const a = await assignment(t);
  const candidate = await prepareCandidate(a);
  assert.equal(await git(a.root, 'rev-parse', 'dev'), a.enrollment.commit);
  await assert.rejects(landCandidate({ ...candidate, evidence: { candidate: candidate.commit, checks: [], passed: true } }), /verification/i);
  const evidence = await verifyCandidate(candidate);
  assert.equal(evidence.checks[0].output.trim(), candidate.commit);
  assert.equal(await readFile(join(a.root, 'status.txt'), 'utf8'), 'Ready\n');
  const landed = await landCandidate({ ...candidate, evidence });
  assert.equal(landed.commit, evidence.candidate);
  assert.equal(await git(a.root, 'rev-parse', 'dev'), landed.commit);
  assert.equal(await readFile(join(a.root, 'status.txt'), 'utf8'), 'Available\n');
  assert.deepEqual(await landCandidate({ ...candidate, evidence }), landed);
});

test('portable_esf_files_do_not_make_a_root_repository_dirty', async (t) => {
  const a = await assignment(t);
  await mkdir(join(a.root, '.esf'));
  await writeFile(join(a.root, '.esf/project.json'), '{"repo":{"path":".","target":"dev"}}');
  await writeFile(join(a.root, '.esf/project-brief.md'), 'Keep labels concise.\n');
  const candidate = await prepareCandidate(a);
  const evidence = await verifyCandidate(candidate);
  await writeFile(join(a.root, '.esf/operator-notes.txt'), 'Keep this unrelated file');
  await assert.rejects(landCandidate({ ...candidate, evidence }), /dirty/i);
  await rm(join(a.root, '.esf/operator-notes.txt'));
  assert.equal((await landCandidate({ ...candidate, evidence })).commit, evidence.candidate);
  assert.equal(await readFile(join(a.root, '.esf/project-brief.md'), 'utf8'), 'Keep labels concise.\n');
});

test('dirty_target_waits_for_explicit_retry', async (t) => {
  const a = await assignment(t);
  const candidate = await prepareCandidate(a);
  const evidence = await verifyCandidate(candidate);
  await writeFile(join(a.root, 'README.md'), 'Unsaved operator change\n');
  await assert.rejects(landCandidate({ ...candidate, evidence }), /dirty/i);
  assert.equal(await readFile(join(a.root, 'README.md'), 'utf8'), 'Unsaved operator change\n');
  await writeFile(join(a.root, 'README.md'), 'Initial\n');
  assert.equal(await git(a.root, 'rev-parse', 'dev'), a.enrollment.commit);
  assert.equal((await landCandidate({ ...candidate, evidence })).commit, evidence.candidate);
});

test('target_moved_rechecks_candidate', async (t) => {
  const a = await assignment(t);
  const first = await prepareCandidate(a);
  const evidence = await verifyCandidate(first);
  await writeFile(join(a.root, 'README.md'), 'New target content\n');
  await git(a.root, 'commit', '-am', 'Unrelated target change');
  const newBase = await git(a.root, 'rev-parse', 'dev');
  await assert.rejects(landCandidate({ ...first, evidence }), /moved/i);
  const second = await prepareCandidate(a);
  assert.notEqual(second.commit, first.commit);
  assert.equal(second.base, newBase);
  const fresh = await verifyCandidate(second);
  assert.equal(fresh.checks[0].output.trim(), second.commit);
  assert.equal((await landCandidate({ ...second, evidence: fresh })).commit, second.commit);
  assert.equal(await git(a.root, 'show', 'dev:README.md'), 'New target content');
});

test('failing_candidate_cannot_be_landed', async (t) => {
  const a = await assignment(t, 'echo verification failed; exit 3');
  const candidate = await prepareCandidate(a);
  const evidence = await verifyCandidate(candidate);
  assert.equal(evidence.passed, false);
  assert.match(evidence.checks[0].output, /verification failed/);
  await assert.rejects(landCandidate({ ...candidate, evidence }), /verification/i);
  assert.equal(await git(a.root, 'rev-parse', 'dev'), a.enrollment.commit);
});
