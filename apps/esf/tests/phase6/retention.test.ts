import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { fixtureGit as git } from '../../src/bootstrap/fixture.js';
import { enrolRepo, proposeRepoSetup } from '../../src/bootstrap/onboard-repo.js';
import { createPinnedWorktree, seedRepo } from '../../src/execution/project-git.js';
import { removeMergedWorkspace } from '../../src/execution/worktree-cleanup.js';
import { expireArtifacts, expiryDates, expireReview } from '../../src/review/retention.js';
import { startProjectManager, type ProjectTask } from '../../src/tasks/manager.js';
import { cancelled, requestCancellation, settleCancellation, terminalTime } from '../../src/tasks/lifecycle.js';
import { createServiceRepos } from '../phase4/fixture.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'esf-retention-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  await mkdir(state);
  return { root, state };
}
const terminal = Date.parse('2026-01-31T12:00:00Z');
const largeDue = new Date('2026-02-14T12:00:00Z');
const allDue = new Date('2026-04-30T12:00:00Z');

test('artifact_symlink_cannot_delete_outside_root', async (t) => {
  const { root, state } = await fixture(t);
  await writeFile(join(root, 'saved.log'), 'operator file');
  await symlink(root, join(state, 'escape'));
  await symlink(join(root, 'saved.log'), join(state, 'link'));
  await writeFile(join(state, 'log'), 'retained output');
  const files = ['escape/saved.log', 'link', '../saved.log', 'log'].map((path) => ({ path, tier: 'large' as const }));
  assert.deepEqual(await expireArtifacts(state, files, undefined, allDue), { expired: [], retained: [] });
  assert.deepEqual(await expireArtifacts(state, files, terminal, new Date(+largeDue - 1)), { expired: [], retained: [] });
  const report = await expireArtifacts(state, files, terminal, largeDue);
  assert.deepEqual(report.expired.sort(), ['link', 'log']);
  assert.deepEqual(report.retained.sort(), ['../saved.log', 'escape/saved.log']);
  assert.equal(await readFile(join(root, 'saved.log'), 'utf8'), 'operator file');
  assert.deepEqual(expiryDates(terminal), { large: +largeDue, standard: +allDue });
});

test('expired_review_leaves_minimal_summary_and_tombstones', () => {
  const review = { id: 'review', taskId: 'task', refs: [{ repo: 'api', commit: '123' }], verdict: 'passed' as const,
    scenario: { entry: 'api', instructions: 'Inspect the labels', checks: [] },
    findings: [{ repo: 'api', path: '/', requirement: 'Show label', expected: 'Ready', observed: 'Ready', passed: true, output: 'payload' }] };
  const large = expireReview(review, terminal, largeDue);
  assert.equal(large.previewExpired, true);
  assert.equal(large.findings[0].output, undefined);
  assert.equal(large.findings[0].requirement, 'Show label');
  const complete = expireReview(large, terminal, allDue);
  assert.deepEqual(complete.refs, review.refs);
  assert.equal(complete.verdict, 'passed');
  assert.equal(complete.detailsExpired, true);
  assert.deepEqual(complete.findings, []);
});

test('clean_verified_merged_worktree_is_removed', async (t) => {
  const { root, state } = await fixture(t);
  await createServiceRepos(root);
  const repo = join(root, 'api');
  const base = await git(repo, 'rev-parse', 'HEAD');
  const id = randomUUID();
  const dir = join(state, 'runs', id);
  await mkdir(dir, { recursive: true });
  const mirror = join(dir, 'checkout-source');
  await seedRepo(repo, 'refs/heads/dev', base, mirror);
  const worktree = await createPinnedWorktree(dir, mirror, base);
  const featureRef = `refs/heads/esf/${id}`;
  await git(repo, 'update-ref', featureRef, base);
  await writeFile(join(worktree, 'operator.txt'), 'keep');
  const input = { root, state, id, repo: 'api', feature: base, receipt: { target: 'dev' as const, commit: base, base, landedAt: terminal },
    workspace: { worktree, base, featureRef, privateRepo: join(dir, 'private-repo') } };
  assert.equal(await removeMergedWorkspace(input), 'retained');
  await rm(join(worktree, 'operator.txt'));
  assert.equal(await removeMergedWorkspace(input), 'removed');
  assert.equal(await removeMergedWorkspace(input), 'missing');
  assert.equal(await git(repo, 'rev-parse', featureRef), base);
});

test('cancel_retains_unmerged_checkout_when_files_expire', { timeout: 35_000 }, async (t) => {
  const { root, state } = await fixture(t);
  await createServiceRepos(root);
  const proposal = await proposeRepoSetup({ root, state, path: 'api', target: 'dev' });
  await enrolRepo({ root, state, proposalId: proposal.id });
  const config = { root, state, testProvider: true, now: () => terminal,
    turn: async () => ({ kind: 'task' as const, title: 'Update label', instruction: 'Change status.txt to Available', reason: 'One text edit.' }) };
  let manager = await startProjectManager(config);
  t.after(() => manager.close());
  await manager.submitChat({ requestId: 'send', text: 'Change status.txt to Available' });
  const task = await until(() => manager.snapshot(), (view) => !!view.tasks[0]);
  const [{ id }] = task.tasks;
  await manager.decide({ requestId: 'approve', kind: 'route.resolve', choice: 'approve', id });
  const running = await until(() => manager.snapshot(), (view) => view.tasks[0].run?.phase === 'waiting-for-check');
  const { id: runId, nativeRunId } = running.tasks[0].run!;
  const dir = join(state, 'runs', runId);
  const checkout = join(dir, 'checkout');
  const activity = join(dir, 'private-repo', 'acache', 'workflow-runs', nativeRunId!, 'activity.jsonl');
  const nativeState = join(dir, 'private-repo', 'acache', 'workflow-runs', nativeRunId!, 'state.json');
  await writeFile(activity, 'fixture native log');
  await manager.applyTaskControl(id, 'stop', 'stop');
  await until(() => manager.snapshot(), (view) => view.tasks[0].status === 'stopped');
  await manager.expireArtifacts(allDue);
  assert.equal(await readFile(activity, 'utf8'), 'fixture native log');
  const initialTarget = await git(join(root, 'api'), 'rev-parse', 'dev');
  await manager.applyTaskControl(id, 'cancel', 'cancel');
  await until(() => manager.snapshot(), (view) => view.tasks[0].status === 'cancelled');
  await assert.rejects(manager.applyTaskControl(id, 'restart', 'restart'));
  await manager.expireArtifacts(largeDue);
  await assert.rejects(readFile(activity), { code: 'ENOENT' });
  assert.ok(await readFile(nativeState, 'utf8'));
  await manager.expireArtifacts(allDue);
  await assert.rejects(readFile(nativeState), { code: 'ENOENT' });
  assert.equal(await readFile(join(checkout, 'status.txt'), 'utf8'), 'Ready\n');
  assert.equal((await manager.snapshot()).tasks[0].title, 'Update label');
  assert.equal(await git(join(root, 'api'), 'rev-parse', 'dev'), initialTarget);
  await rm(checkout, { recursive: true });
  await manager.close();
  manager = await startProjectManager(config);
  await manager.expireArtifacts(allDue);
  assert.equal((await manager.snapshot()).tasks[0].run?.workspaceStatus, 'missing');
  await assert.rejects(readFile(join(checkout, 'status.txt')), { code: 'ENOENT' });
});

test('a landing already in flight remains Done if it lands every required revision', () => {
  const row: ProjectTask = { id: 'task', number: 1, title: 'Label', messageId: 'message', instruction: 'Change label',
    route: { repo: 'api', target: 'dev', workflow: 'b', reason: 'Small edit', choice: 'approve' }, manualStop: false, decision: 'approve', status: 'verifying' };
  requestCancellation(row, [row], terminal);
  row.status = 'done';
  row.merge = { receipt: { base: 'base', commit: 'last', target: 'dev', landedAt: terminal + 1 } };
  row.terminalAt = terminal + 1;
  assert.equal(terminalTime(row, [row]), undefined, 'an in-flight landing receipt does not settle cancellation on its own');
  settleCancellation(row, [row], terminal + 2);
  assert.equal(row.status, 'done');
  assert.equal(cancelled(row), false);
  assert.equal(row.cancelRequestedAt, undefined);
  assert.equal(terminalTime(row, [row]), terminal + 1);
});

async function until<T>(load: () => Promise<T>, predicate: (value: T) => boolean) {
  for (let attempt = 0; attempt < 260; attempt++) {
    const value = await load();
    if (predicate(value)) return value;
    await delay(100);
  }
  assert.fail('Expected persistent state was not reached');
}
