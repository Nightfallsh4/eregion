import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { normalizeHandoff, validateReviewHandoff } from '../../../../extensions/eregion/one-for-all/handoffs.js';
import { workerFileAllowed } from '../../runtime/tool-scope.js';
import { fixtureGit as git } from '../../src/bootstrap/fixture.js';
import { recordFreshRepair, finishFreshRepair, repairEscalated } from '../../src/tasks/repairs.js';
import { normaliseHandoff, requestRepoSummary } from '../../src/tasks/handoff.js';

test('project_tools_are_not_limited_to_the_demo_but_stay_inside_the_repo', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'esf-tool-scope-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await mkdir(join(workspace, 'src'));
  await mkdir(join(workspace, '.git'));
  await writeFile(join(workspace, 'src/app.ts'), 'export const label = "Ready";');
  await writeFile(join(workspace, '.git/config'), 'private');
  await symlink('../.git/config', join(workspace, 'src/linked.ts'));
  assert.equal(await workerFileAllowed(workspace, 'edit', 'src/app.ts', false), true);
  assert.equal(await workerFileAllowed(workspace, 'write', 'new/deep/test.ts', false), true);
  assert.equal(await workerFileAllowed(workspace, 'read', 'src/app.ts', true), false);
  assert.equal(await workerFileAllowed(workspace, 'write', 'status.txt', true), true);
  for (const path of ['../peer/file.ts', '.pi/quality.json', '.git/config', '.env.test', 'src/linked.ts', '/etc/passwd']) {
    assert.equal(await workerFileAllowed(workspace, 'write', path, false), false, path);
  }
  assert.equal(await workerFileAllowed(workspace, 'bash', 'src/app.ts', false), false);
});

const report = {
  revision: 'a'.repeat(40), requirements: ['Status label changed'], completed: true,
  required: ['unit'], checks: [{ name: 'unit', exitCode: 0 }],
};

test('tester_result_and_quality_are_pbt_evidence', () => {
  const tester = { phase: 'test', testStage: 'verification', status: 'pass', summary: 'Verified status label.' } as const;
  const evidence = normaliseHandoff({ ...report, workflow: 'pbt', handoffs: [tester] });
  assert.equal(evidence[0].outcome, 'pass');
  assert.equal(evidence[0].source, 'tester');
  assert.equal(evidence[0].revision, report.revision);
  assert.equal(normaliseHandoff({ ...report, workflow: 'pbt', handoffs: [{ ...tester, testStage: 'authoring' }] })[0].outcome, 'unproven');
  assert.equal(normaliseHandoff({ ...report, workflow: 'dpbt', handoffs: [tester], checks: [{ name: 'unit', exitCode: 1 }] })[0].outcome, 'fail');
});

test('reviewer_handoff_drives_pbr_completion', () => {
  const review = { phase: 'review', status: 'pass', summary: 'Reviewed status label.', reviewedAcceptanceCriteria: ['Status label changed'] };
  const common = { ...report, workflow: 'pbr' as const, handoffs: [review] };
  assert.equal(normaliseHandoff(common)[0].source, 'reviewer');
  assert.equal(normaliseHandoff(common)[0].outcome, 'pass');
  assert.equal(normaliseHandoff({ ...common, handoffs: [{ ...review, reviewedAcceptanceCriteria: [] }] })[0].outcome, 'unproven');
  assert.equal(normaliseHandoff({ ...common, handoffs: [{ ...review, phase: 'build' }] })[0].outcome, 'unproven');
});

test('reviewer findings with a title and details stay actionable', () => {
  const handoff = normalizeHandoff({ phase: 'review', iteration: 1, status: 'fail', summary: 'Migration testing is incomplete.',
    reviewedAcceptanceCriteria: ['Existing tasks survive the upgrade'], gitDiffSummary: 'Migration code changed.',
    issues: [{ title: 'Add legacy schema regression test', details: 'Insert a legacy row and verify it survives the migration.' }] }, 'review', 1);
  assert.ok(handoff);
  validateReviewHandoff(handoff, { requireCommit: false, requireQuality: false });
  assert.equal(handoff.issues?.[0]?.description, 'Add legacy schema regression test');
  assert.match(handoff.issues?.[0]?.details ?? '', /legacy row/);
});

test('no_fourth_fresh_fix_for_same_requirement', () => {
  const attempts = [] as ReturnType<typeof recordFreshRepair>;
  for (const runId of ['fix-1', 'fix-2', 'fix-3']) {
    recordFreshRepair(attempts, 'criterion-a', runId);
    recordFreshRepair(attempts, 'criterion-a', runId); // same durable launch / resumed phase
    finishFreshRepair(attempts, runId, 'failed');
    finishFreshRepair(attempts, runId, 'failed');
  }
  assert.equal(attempts.length, 3);
  assert.equal(repairEscalated(attempts, 'criterion-a'), true);
  assert.throws(() => recordFreshRepair(attempts, 'criterion-a', 'fix-4'), /three/i);
  assert.equal(repairEscalated(attempts, 'criterion-b'), false);
});

test('summary_passes_answer_without_mounting_peer_repo', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'esf-summary-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'api');
  await mkdir(repo);
  await git(repo, 'init', '--initial-branch=dev', '--template=');
  await writeFile(join(repo, 'README.md'), 'The public label is Available.');
  await git(repo, 'add', '.'); await git(repo, 'commit', '-m', 'Public contract');
  const commit = await git(repo, 'rev-parse', 'HEAD');
  const runId = '00000000-0000-0000-0000-000000000001';
  await git(repo, 'branch', `esf/${runId}`, commit);
  await writeFile(join(repo, 'README.md'), 'Do not read the uncommitted checkout.');
  const answer = await requestRepoSummary({ root, repo: 'api', runId, commit, question: 'What is the public label?', handoff: 'Updated the label.' }, async (input) => {
    assert.equal(input.docs['README.md'], 'The public label is Available.');
    assert.equal('root' in input, false);
    return 'Use Available.';
  });
  assert.deepEqual(answer, { repo: 'api', runId, commit, question: 'What is the public label?', answer: 'Use Available.' });
  await git(repo, 'branch', '-D', `esf/${runId}`);
  await assert.rejects(requestRepoSummary({ root, repo: 'api', runId, commit, question: 'What is the public label?' }, async () => assert.fail('Invalid ref reached the summariser')));
});
