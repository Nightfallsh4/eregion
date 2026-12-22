import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { enrolRepo, proposeRepoSetup } from '../../src/bootstrap/onboard-repo.js';
import { selectConversationUpdate } from '../../src/project/conversation-policy.js';
import { startProjectManager } from '../../src/tasks/manager.js';
import { createServiceRepos } from '../phase4/fixture.js';

test('no_reminder_before_three_minutes', { timeout: 45_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'esf-notifications-'));
  const state = join(root, 'state');
  await mkdir(state); await createServiceRepos(root);
  const proposal = await proposeRepoSetup({ root, state, path: 'api', target: 'dev' });
  await enrolRepo({ root, state, proposalId: proposal.id });
  let now = Date.now();
  const config = { root, state, now: () => now, testProvider: true,
    turn: async () => ({ kind: 'task' as const, title: 'Update label', instruction: 'Change status.txt to Available', reason: 'Bounded edit.' }) };
  let manager = await startProjectManager(config);
  t.after(async () => { await manager.close(); await rm(root, { recursive: true, force: true }); });
  const when = async (predicate: (view: Awaited<ReturnType<typeof manager.snapshot>>) => boolean) => {
    for (let i = 0; i < 250; i++) {
      const view = await manager.snapshot();
      if (predicate(view)) return view;
      await delay(100);
    }
    assert.fail('Expected task state not reached');
  };
  await manager.submitChat({ requestId: 'first', text: 'Change status.txt to Available' });
  await manager.submitChat({ requestId: 'second', text: 'Same request, separate assignment' });
  const { tasks: [first, second] } = await when((view) => view.tasks.length === 2);
  assert.deepEqual(await manager.dueNotifications(new Date(now)), []);
  now += 179_999;
  assert.deepEqual(await manager.dueNotifications(new Date(now)), []);
  await manager.decide({ requestId: 'reject', kind: 'route.resolve', choice: 'reject', id: second.id });
  now++;
  const due = await manager.dueNotifications(new Date(now));
  assert.equal(due.length, 1);
  assert.equal(due[0].path, `/approvals/${first.id}`);
  await manager.close(); manager = await startProjectManager(config);
  assert.deepEqual(await manager.dueNotifications(new Date(now)), []);
  await assert.rejects(manager.markCompletionViewed(first.id, 'too-early'));
  await manager.decide({ requestId: 'approve', kind: 'route.resolve', choice: 'approve', id: first.id });
  const ready = await when((view) => view.tasks[0].status === 'waiting-for-check');
  await manager.decide({ requestId: 'check', kind: 'decision.resolve', choice: 'approve', id: ready.tasks[0].run!.id });
  const done = (await when((view) => view.tasks[0].status === 'done')).tasks[0];
  assert.deepEqual(await manager.dueNotifications(new Date(done.terminalAt! + 179_999)), []);
  const receipt = await manager.markCompletionViewed(first.id, 'viewed');
  await manager.close(); manager = await startProjectManager(config);
  assert.deepEqual(await manager.markCompletionViewed(first.id, 'viewed'), receipt);
  assert.deepEqual(await manager.dueNotifications(new Date(done.terminalAt! + 180_000)), []);
});

test('conversation modes filter operational chatter without changing direct replies', () => {
  const ordinary = { kind: 'phase' as const, text: 'Building', taskId: 'task' };
  const done = { kind: 'outcome' as const, text: 'Landed', taskId: 'task' };
  const decision = { kind: 'decision' as const, text: 'Need approval', taskId: 'task' };
  assert.equal(selectConversationUpdate(ordinary, 'Focused'), null);
  assert.deepEqual(selectConversationUpdate(ordinary, 'Verbose'), ordinary);
  assert.equal(selectConversationUpdate(done, 'Quiet'), null);
  assert.deepEqual(selectConversationUpdate(done, 'Focused'), done);
  assert.deepEqual(selectConversationUpdate(decision, 'Quiet'), decision);
});
