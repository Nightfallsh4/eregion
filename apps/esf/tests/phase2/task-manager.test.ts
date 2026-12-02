import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fixtureGit as git } from '../../src/bootstrap/fixture.js';
import { enrolRepo, proposeRepoSetup } from '../../src/bootstrap/onboard-repo.js';
import { processIdentity } from '../../src/execution/pi-adapter.js';
import { startProjectManager, type ProjectSnapshot, type ManagerTurn } from '../../src/tasks/manager.js';

async function project(t: TestContext) {
  const temp = await mkdtemp(join(tmpdir(), 'esf-manager-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'project'); const state = join(temp, 'state');
  await mkdir(join(root, '.pi'), { recursive: true }); await mkdir(state, { mode: 0o700 });
  await git(root, 'init', '--initial-branch=dev', '--template=');
  await writeFile(join(root, 'status.txt'), 'Ready\n');
  await writeFile(join(root, 'README.md'), 'Fixture guidance: keep the status label concise.\n');
  await writeFile(join(root, '.pi/quality.json'), JSON.stringify({ commands: { unit: 'test -f status.txt' }, required: ['unit'], mergeTarget: 'dev' }));
  await git(root, 'add', '.'); await git(root, 'commit', '-m', 'Initial project');
  const proposal = await proposeRepoSetup({ root, state, path: '.', target: 'dev' });
  await enrolRepo({ root, state, proposalId: proposal.id });
  return { root, state };
}

const assign: ManagerTurn = async ({ message }) => message.text.startsWith('What if')
  ? { kind: 'clarify', reply: 'Would you like me to make that change?' }
  : { kind: 'task', title: 'Update the status label', instruction: message.text, reason: 'One bounded text change in status.txt.' };

type Manager = Awaited<ReturnType<typeof startProjectManager>>;
async function until(manager: Manager, predicate: (view: ProjectSnapshot) => boolean) {
  let view = await manager.snapshot();
  const until = Date.now() + 25_000;
  while (!predicate(view) && Date.now() < until) { await wait(100); view = await manager.snapshot(); }
  assert.ok(predicate(view), JSON.stringify(view));
  return view;
}

async function setup(t: TestContext, turn: ManagerTurn = assign) {
  const config = { ...await project(t), turn, testProvider: true };
  let manager = await startProjectManager(config);
  t.after(() => manager.close());
  return { config, get manager() { return manager; }, async reopen() { await manager.close(); manager = await startProjectManager(config); return manager; } };
}

test('unclear_intent_asks_before_creating_task', async (t) => {
  const { manager } = await setup(t);
  const message = { requestId: 'idea', text: 'What if the label were Available?' };
  const receipt = await manager.submitChat(message);
  const view = await until(manager, (s) => s.messages.some((m) => m.text.includes('Would you like')));
  assert.deepEqual(view.tasks, []);
  assert.deepEqual(await manager.submitChat(message), receipt);
  await assert.rejects(manager.submitChat({ ...message, text: 'Different text' }), /Request ID/);
});

test('chat_context_is_captured_on_send', async (t) => {
  const { manager } = await setup(t);
  await manager.submitChat({ requestId: 'task', text: 'Change status.txt from Ready to Available' });
  const task = (await until(manager, (s) => !!s.tasks.length)).tasks[0];
  const context = { kind: 'task' as const, id: task.id };
  const first = await manager.submitChat({ requestId: 'context', text: 'What if we change this?', context });
  context.id = 'elsewhere';
  const view = await until(manager, (s) => s.messages.some((m) => m.id === first.id));
  assert.deepEqual(view.messages.find((m) => m.id === first.id)?.context, { kind: 'task', id: task.id });
});

test('brief_does_not_gate_first_run_and_applies_to_next_launch', async (t) => {
  const { manager } = await setup(t);
  await manager.submitChat({ requestId: 'first', text: 'Change status.txt from Ready to Available' });
  const first = (await until(manager, (s) => s.tasks.length === 1)).tasks[0];
  await manager.decide({ requestId: 'approve-1', id: first.id, choice: 'approve', kind: 'route.resolve' });
  const running = (await until(manager, (s) => s.tasks[0].run?.phase === 'waiting-for-check')).tasks[0];
  assert.equal(running.run?.briefRevision, 0);
  await manager.submitChat({ requestId: 'remember', text: 'Remember this for the project: Keep labels concise.' });
  await until(manager, (s) => s.brief?.revision === 1);
  await manager.decide({ requestId: 'deny-1', id: running.run!.id, choice: 'reject', kind: 'decision.resolve' });
  await until(manager, (s) => s.tasks[0].status === 'blocked');
  await manager.submitChat({ requestId: 'second', text: 'Change status.txt from Ready to Available' });
  const second = (await until(manager, (s) => s.tasks.length === 2)).tasks[1];
  await manager.decide({ requestId: 'approve-2', id: second.id, choice: 'approve', kind: 'route.resolve' });
  const view = await until(manager, (s) => s.tasks[1].run?.phase === 'waiting-for-check');
  assert.equal(view.tasks[0].run?.briefRevision, 0);
  assert.equal(view.tasks[1].run?.briefRevision, 1);
  await manager.decide({ requestId: 'deny-2', id: view.tasks[1].run!.id, choice: 'reject', kind: 'decision.resolve' });
  await until(manager, (s) => s.tasks[1].status === 'blocked');
});

test('manual_stop_is_not_resumed_by_sign_in', async (t) => {
  const app = await setup(t);
  await app.manager.submitChat({ requestId: 'task', text: 'Change status.txt from Ready to Available' });
  const task = (await until(app.manager, (s) => s.tasks.length === 1)).tasks[0];
  await app.manager.decide({ requestId: 'approve', id: task.id, choice: 'approve', kind: 'route.resolve' });
  const before = (await until(app.manager, (s) => s.tasks[0].run?.phase === 'waiting-for-check')).tasks[0].run!;
  const { owner } = JSON.parse(await readFile(join(app.config.state, 'runs', before.id, 'status.json'), 'utf8'));
  await app.manager.applyTaskControl(task.id, 'stop', 'stop');
  await until(app.manager, (s) => s.tasks[0].status === 'stopped');
  assert.notEqual(await processIdentity(owner.pid), owner.identity, 'Stopped must release the worker at the saved checkpoint');
  const reopened = await app.reopen();
  assert.equal((await reopened.snapshot()).tasks[0].status, 'stopped');
  await assert.rejects(reopened.decide({ requestId: 'racing-decision', id: before.id, choice: 'approve', kind: 'decision.resolve' }));
  await reopened.applyTaskControl(task.id, 'restart', 'restart');
  const after = (await until(reopened, (s) => s.tasks[0].status === 'waiting-for-check')).tasks[0].run!;
  assert.equal(after.id, before.id);
  assert.deepEqual(after.completedPhases, before.completedPhases);
  assert.equal(after.completedPhases.length, 1);
  await reopened.decide({ requestId: 'deny', id: after.id, choice: 'reject', kind: 'decision.resolve' });
  await until(reopened, (s) => s.tasks[0].status === 'blocked');
});
