import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { AssistantMessage, AssistantMessageEvent, Context, ToolCall } from '@earendil-works/pi-ai';
import { fixtureGit as git } from '../../src/bootstrap/fixture.js';
import { enrolRepo, proposeRepoSetup } from '../../src/bootstrap/onboard-repo.js';
import { startProjectManager, type ProjectSnapshot } from '../../src/tasks/manager.js';

type Manager = Awaited<ReturnType<typeof startProjectManager>>;
const enabled = { reasoning: false, contextWindow: 128_000, maxTokens: 4096 };
const respond = (...content: AssistantMessage['content']) => ({ content, stopReason: 'stop' } as AssistantMessage);
const text = (value: string) => respond({ type: 'text', text: value });
const call = (name: string, args: ToolCall['arguments']) => respond({ type: 'toolCall', id: name, name, arguments: args });
const last = (context: Context) => context.messages.at(-1);
async function setup(t: TestContext, complete: (context: Context) => Promise<AssistantMessage> | AssistantMessage,
  stream?: (context: Context, signal: AbortSignal, onEvent: (event: AssistantMessageEvent) => Promise<void>) => Promise<AssistantMessage>) {
  const temp = await mkdtemp(join(tmpdir(), 'esf-pm-conversation-'));
  const root = join(temp, 'project'); const state = join(temp, 'state');
  await mkdir(join(root, '.pi'), { recursive: true }); await mkdir(state, { mode: 0o700 });
  await git(root, 'init', '--initial-branch=dev', '--template=');
  await writeFile(join(root, 'status.txt'), 'Ready\n');
  await writeFile(join(root, '.pi/quality.json'), JSON.stringify({ commands: { unit: 'test -f status.txt' }, required: ['unit'], mergeTarget: 'dev' }));
  await git(root, 'add', '.'); await git(root, 'commit', '-m', 'Initial project');
  const proposal = await proposeRepoSetup({ root, state, path: '.', target: 'dev' });
  await enrolRepo({ root, state, proposalId: proposal.id });
  const config = { root, state, testProvider: true, loadModel: async () => ({ capabilities: enabled, complete: async (ctx: Context) => complete(ctx), ...(stream ? { stream } : {}) }) };
  let manager = await startProjectManager(config);
  t.after(async () => { await manager.close(); await rm(temp, { recursive: true, force: true }); });
  return { root, get manager() { return manager; }, async reopen() { await manager.close(); manager = await startProjectManager(config); } };
}
async function until(manager: Manager, predicate: (snapshot: ProjectSnapshot) => boolean, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  let snapshot = await manager.snapshot();
  while (!predicate(snapshot) && Date.now() < deadline) { await wait(80); snapshot = await manager.snapshot(); }
  assert.ok(predicate(snapshot), JSON.stringify({ tasks: snapshot.tasks.map((task) => task.status), messages: snapshot.messages.map((message) => message.text) }));
  return snapshot;
}

const taskArgs = { title: 'Status label', instruction: 'Change status.txt from Ready to Available', integrationRequired: false,
  assignments: [{ repo: '.', workflow: 'b', reason: 'Small change', instruction: 'Change status.txt from Ready to Available' }] };

test('plain_reply_cannot_create_work_or_a_question', async (t) => {
  const { manager } = await setup(t, () => text(JSON.stringify({ kind: 'task', ...taskArgs })));
  await manager.submitChat({ requestId: 'plain', text: 'Discuss this' });
  const view = await until(manager, (doc) => doc.messages.some((message) => message.role === 'manager'));
  assert.equal(view.tasks.length, 0);
  assert.equal(view.questions?.length, 0);
  assert.match(view.messages.at(-1)!.text, /Status label/);
});

test('provider_text_is_visible_before_the_project_manager_turn_finishes', async (t) => {
  let release!: () => void;
  const finished = new Promise<void>((resolve) => { release = resolve; });
  const app = await setup(t, () => text('The non-streaming path was used.'), async (_context, _signal, onEvent) => {
    await onEvent({ type: 'text_delta', contentIndex: 0, delta: 'Streaming reply', partial: {} } as AssistantMessageEvent);
    await finished;
    return text('Streaming reply.');
  });
  try {
    await app.manager.submitChat({ requestId: 'streaming-reply', text: 'Reply in plain text' });
    const partial = await until(app.manager, (doc) => doc.messages.some((row) => row.text === 'Streaming reply'), 300);
    assert.equal(partial.messages.at(-1)?.text, 'Streaming reply');
    release();
    await until(app.manager, (doc) => doc.messages.some((row) => row.text === 'Streaming reply.'));
  } finally { release(); }
});

test('interrupt_stops_an_active_project_manager_reply_and_keeps_the_partial_conversation', async (t) => {
  let started!: () => void;
  const active = new Promise<void>((resolve) => { started = resolve; });
  const app = await setup(t, () => text('The non-streaming path was used.'), async (_context, signal, onEvent) => {
    await onEvent({ type: 'text_delta', contentIndex: 0, delta: 'Partial reply', partial: {} } as AssistantMessageEvent);
    started();
    await new Promise<never>((_resolve, reject) => {
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    throw new Error('Interrupted stream resumed unexpectedly.');
  });
  const interrupt = (app.manager as unknown as { interruptChat?: (requestId: string, expectedGeneration: number) => Promise<unknown> }).interruptChat;
  assert.equal(typeof interrupt, 'function');
  if (typeof interrupt !== 'function') return;
  await app.manager.submitChat({ requestId: 'interruptible', text: 'Take a long time to answer' });
  await active;
  await until(app.manager, (doc) => (doc as ProjectSnapshot & { responding?: boolean }).responding === true);
  await interrupt.call(app.manager, 'interrupt', 0);
  const view = await until(app.manager, (doc) => (doc as ProjectSnapshot & { responding?: boolean }).responding === false &&
    doc.messages.some((row) => row.text === 'The Project Manager response was interrupted.'));
  assert.equal(view.messages.some((row) => row.text === 'Partial reply'), true);
  assert.equal(view.messages.some((row) => row.text === 'The Project Manager response was interrupted.'), true);
});

test('tool_receipts_visible_in_quiet_mode and failed_tool_has_visible_receipt', async (t) => {
  const { manager } = await setup(t, (ctx) => last(ctx)?.role === 'toolResult' ? text('No matching task.') : call('get_task', { taskId: 'unknown' }));
  const initial = await manager.snapshot();
  await manager.saveAppearance('quiet', { ...initial.appearance, conversation: 'Quiet' });
  await manager.submitChat({ requestId: 'lookup', text: 'Find task' });
  const view = await until(manager, (doc) => doc.messages.some((row) => row.tool?.state === 'failed'));
  assert.equal(view.conversation?.filter((row) => row.tool?.tool === 'get_task').length, 1);
  const events = await manager.eventsSince(initial.cursor);
  assert.equal(events.snapshots[0].project.conversation?.find((row) => row.tool)?.tool?.state, 'failed');
});

test('clear preserves bound questions, survives reopen, and rejects stale generation', async (t) => {
  let first = true;
  const app = await setup(t, (ctx) => {
    if (first) { first = false; return call('ask_operator', { question: 'Which label?' }); }
    assert.match(String(last(ctx)?.content), /Which label\?/);
    return text('The bound answer was received.');
  });
  await app.manager.submitChat({ requestId: 'question', text: 'Change the label' });
  const before = await until(app.manager, (doc) => !!doc.questions?.length);
  const question = before.questions![0];
  const reset = await app.manager.clearChat('reset', 0);
  assert.equal(reset.generation, 1);
  assert.deepEqual(await app.manager.clearChat('reset', 0), reset);
  const events = await app.manager.eventsSince(before.cursor);
  assert.deepEqual(events.snapshots[0].project.messages, []);
  await assert.rejects(app.manager.clearChat('stale-reset', 0), /Conversation changed/);
  await assert.rejects(app.manager.submitChat({ requestId: 'stale', text: 'Old tab', expectedGeneration: 0 }), /Conversation changed/);
  await app.reopen();
  assert.deepEqual((await app.manager.snapshot()).messages, []);
  assert.equal((await app.manager.snapshot()).questions?.[0].id, question.id);
  await app.manager.submitChat({ requestId: 'answer', text: 'Available', answerTo: question.id, expectedGeneration: 1 });
  await until(app.manager, (doc) => doc.messages.some((row) => row.text.includes('bound answer was received')));
  await assert.rejects(app.manager.submitChat({ requestId: 'duplicate', text: 'Available', answerTo: question.id, expectedGeneration: 1 }), /no longer waiting/);
});

test('clear_rejects_busy_or_stale_generation', async (t) => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const app = await setup(t, async () => { await pending; return text('Finished.'); });
  try {
    await app.manager.submitChat({ requestId: 'busy', text: 'Wait' });
    await assert.rejects(app.manager.clearChat('busy-clear', 0), /Wait for the Project Manager/);
  } finally { finish(); }
  await until(app.manager, (doc) => doc.messages.some((row) => row.text === 'Finished.'));
  await app.manager.clearChat('now-clear', 0);
});

test('committed task survives provider failure without duplicate work', async (t) => {
  const app = await setup(t, (ctx) => {
    if (last(ctx)?.role === 'toolResult') throw new Error('Injected disconnect after commit');
    return call('start_task', taskArgs);
  });
  const submission = { requestId: 'start', text: taskArgs.instruction };
  const receipt = await app.manager.submitChat(submission);
  const snapshot = await until(app.manager, (doc) => doc.messages.some((row) => row.text.includes('An action was recorded')));
  assert.doesNotMatch(snapshot.messages.at(-1)!.text, /send it again/i);
  assert.equal(snapshot.tasks.length, 1);
  assert.equal(snapshot.tasks[0].status, 'needs-approval');
  assert.equal(snapshot.messages.filter((message) => message.tool?.tool === 'start_task' && message.tool.state === 'succeeded').length, 1);
  await app.reopen();
  assert.deepEqual(await app.manager.submitChat(submission), receipt);
  assert.equal((await app.manager.snapshot()).tasks.length, 1);
});

test('feature_ready_queues_one_visible_pm_review and can read pinned evidence', async (t) => {
  const app = await setup(t, (ctx) => {
    const request = String(ctx.messages[0].content);
    const reviewId = /Review requested: ([\w-]+)/.exec(request)?.[1];
    if (!reviewId) return ctx.messages.length === 1 ? call('start_task', taskArgs) : text('Task routed.');
    const results = ctx.messages.filter((message) => message.role === 'toolResult');
    if (!results.length) return call('get_review_evidence', { reviewId, section: 'requirements' });
    if (results.length === 1) return call('get_review_evidence', { reviewId, section: 'diff' });
    assert.match(JSON.stringify(results[1].content), /\+Available/);
    return call('submit_review', { reviewId, accept: true, reason: 'The pinned diff changes Ready to Available.' });
  });
  await app.manager.settings('automatic', 1, 'automatic');
  await app.manager.submitChat({ requestId: 'start', text: taskArgs.instruction });
  const waiting = (await until(app.manager, (doc) => doc.tasks[0]?.status === 'waiting-for-check', 30_000)).tasks[0];
  assert.equal(waiting.route.choice, 'approve');
  assert.equal((await git(app.root, 'show', 'dev:status.txt')).trim(), 'Ready');
  await app.manager.decide({ requestId: 'check', kind: 'decision.resolve', id: waiting.run!.id, choice: 'approve' });
  const view = await until(app.manager, (doc) => doc.tasks[0]?.status === 'done', 35_000);
  assert.equal(view.tasks.length, 1, 'Passive workflow progress must not call the PM model');
  assert.equal(view.conversation?.filter((row) => row.alert?.kind === 'review_requested').length, 1);
  assert.equal(view.conversation?.filter((row) => row.tool?.tool === 'submit_review' && row.tool.state === 'succeeded').length, 1);
  assert.equal((await git(app.root, 'show', 'dev:status.txt')).trim(), 'Available');
});

test('clear preserves the pending review and a cancelled run rejects a late verdict', async (t) => {
  let releaseOld!: () => void; let releaseNew!: () => void;
  const old = new Promise<void>((resolve) => { releaseOld = resolve; });
  const fresh = new Promise<void>((resolve) => { releaseNew = resolve; });
  let oldStarted = false; let verdictStarted = false;
  const app = await setup(t, async (ctx) => {
    const reviewId = /Review requested: ([\w-]+)/.exec(String(ctx.messages[0].content))?.[1];
    if (!reviewId) return ctx.messages.length === 1 ? call('start_task', taskArgs) : text('Task routed.');
    if (!oldStarted) { oldStarted = true; await old; return call('get_review_evidence', { reviewId, section: 'requirements' }); }
    const results = ctx.messages.filter((message) => message.role === 'toolResult');
    if (!results.length) return call('get_review_evidence', { reviewId, section: 'requirements' });
    if (results.length === 1) return call('get_review_evidence', { reviewId, section: 'diff' });
    if (results.length > 2) return text('Review could not continue.');
    verdictStarted = true;
    await fresh;
    return call('submit_review', { reviewId, accept: true, reason: 'The pinned diff changes Ready to Available.' });
  });
  try {
    await app.manager.submitChat({ requestId: 'start', text: taskArgs.instruction });
    const routed = (await until(app.manager, (doc) => !!doc.tasks.length)).tasks[0];
    await app.manager.decide({ requestId: 'route', kind: 'route.resolve', id: routed.id, expectedRevision: routed.route.revision, choice: 'approve' });
    const waiting = (await until(app.manager, (doc) => doc.tasks[0]?.status === 'waiting-for-check', 30_000)).tasks[0];
    await app.manager.decide({ requestId: 'check', kind: 'decision.resolve', id: waiting.run!.id, choice: 'approve' });
    const before = await until(app.manager, () => oldStarted, 30_000);
    const alert = before.conversation?.find((row) => row.alert)!;
    await app.manager.clearChat('clear-review', 0);
    const cleared = await app.manager.snapshot();
    assert.deepEqual(cleared.conversation?.map((row) => row.alert?.reviewId), [alert.alert?.reviewId]);
    assert.notEqual(cleared.conversation?.[0].id, alert.id);
    releaseOld();
    await until(app.manager, () => verdictStarted);
    await app.manager.applyTaskControl(routed.id, 'cancel', 'cancel-review');
    releaseNew();
    const cancelled = await until(app.manager, (doc) => doc.tasks[0].status === 'cancelled' && doc.messages.some((row) => row.tool?.tool === 'submit_review' && row.tool.state === 'failed'));
    assert.equal(cancelled.tasks[0].repairs?.length ?? 0, 0);
    assert.equal(cancelled.conversation?.some((row) => row.tool?.generation === 0), false);
    assert.equal((await git(app.root, 'show', 'dev:status.txt')).trim(), 'Ready');
  } finally { releaseOld(); releaseNew(); }
});
