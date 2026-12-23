import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Context, AssistantMessage } from '@earendil-works/pi-ai';
import { modelManagerTurn, type ProjectTask } from '../../src/tasks/manager.js';
import { readManagerTool } from '../../src/tasks/manager-tools.js';
import { summarizeUsage } from '../fixtures/pm-completion.js';

// Dropping a retry or an extra tool round must not make an interaction look cheaper.
test('usage totals include every reported attempt and preserve unknown usage', async () => {
  const result = summarizeUsage([
    { scenario: 'routine', turnId: 'one', attempt: 1, input: 100, output: 10, cacheRead: 20, cacheWrite: 3, elapsedMs: 8 },
    { scenario: 'routine', turnId: 'one', attempt: 2, input: 120, output: 12, cacheRead: 30, cacheWrite: 0, elapsedMs: 9 },
    { scenario: 'routine', turnId: 'one', attempt: 3, input: undefined, output: undefined, elapsedMs: 4 },
  ]);
  assert.deepEqual(result, { calls: 3, input: 220, output: 22, cacheRead: 50, cacheWrite: 3, elapsedMs: 21, unknownUsageCalls: 1, incompleteCacheCalls: 1 });
});

test('plain_turn_omits_transcript_queue_and_task', async () => {
  let captured: Context | undefined;
  const engine = { capabilities: { reasoning: false, contextWindow: 128000, maxTokens: 4096 }, async complete(context: Context) {
    captured = context;
    return { content: [{ type: 'text', text: '{"kind":"reply","reply":"All right."}' }] } as AssistantMessage;
  } };
  const repo = { path: '.', target: 'dev' as const, commit: 'abc' };
  const turn = modelManagerTurn('.', '', async () => engine);
  await turn({ message: { id: 'current', role: 'operator', text: 'Hello' }, history: [{ id: 'old', role: 'manager', text: 'OLD-HISTORY-SENTINEL' }],
    task: { id: 'task', instruction: 'TASK-BODY-SENTINEL' } as never, repo, repos: [repo] });
  assert.ok(captured);
  const request = JSON.stringify(captured);
  assert.doesNotMatch(request, /OLD-HISTORY-SENTINEL|TASK-BODY-SENTINEL/);
  assert.match(request, /Hello/);
  assert.ok(captured.tools?.some((tool) => tool.name === 'list_work'));
  assert.match(captured.messages.map((message) => 'content' in message ? String(message.content) : '').join(), /task/);
});

test('budget_exhaustion_does_not_dispatch_an_incomplete_call', async () => {
  const repo = { path: '.', target: 'dev' as const, commit: 'abc' };
  let dispatched = 0;
  const turn = modelManagerTurn('.', '', async () => ({ capabilities: { reasoning: false, contextWindow: 128000, maxTokens: 4096 },
    async complete() { return { stopReason: 'length', content: [{ type: 'toolCall', id: 'cut', name: 'list_work', arguments: {} }] } as AssistantMessage; } }));
  assert.equal((await turn({ message: { id: 'x', role: 'operator', text: 'Status?' }, history: [], repo, repos: [repo],
    executeTool: async () => { dispatched++; return { text: 'unexpected' }; } })).kind, 'reply');
  assert.equal(dispatched, 0);
});

test('reads_are_scoped_paginated_and_bounded', () => {
  const tasks = Array.from({ length: 28 }, (_, i) => ({ id: `t${i}`, number: i + 1, title: `Task ${i}`, instruction: `private instruction ${i}`,
    route: { repo: '.', revision: 1 }, status: 'approved' }) as ProjectTask);
  const sources = { tasks, messages: [], turns: ['turn-1', 'turn-2'], capabilities: undefined };
  const first = readManagerTool(sources, 'list_work', {});
  assert.match(first.text, /Next cursor: t18$/);
  assert.doesNotMatch(first.text, /private instruction|Task 17/);
  const second = readManagerTool(sources, 'list_work', { cursor: 't18', limit: 1 });
  assert.match(second.text, /Task 17.*\nNext cursor: t17$/);
  assert.equal(readManagerTool(sources, 'list_work', { limit: 26 }).error, true);
  assert.equal(readManagerTool(sources, 'get_task', { taskId: 'outside' }).error, true);
  assert.match(readManagerTool(sources, 'get_task', { taskId: 't0', section: 'requirements' }).text, /private instruction 0/);
  assert.match(readManagerTool(sources, 'get_turn_queue', {}).text, /turn-2/);
});

test('run evidence renders nested check receipts without JSON or lost fields', () => {
  const run = { id: 'run', phase: 'feature-ready', completedPhases: ['test'], briefRevision: 1, evidence: [{ requirement: 'Show Available',
    source: 'tester', revision: 'pinned-feature', outcome: 'pass', checks: [{ name: 'unit', exitCode: 0 }] }] };
  const task = { id: 'task', route: { repo: '.' }, run } as ProjectTask;
  const result = readManagerTool({ tasks: [task], messages: [], turns: [], capabilities: undefined }, 'get_run', { runId: 'run', section: 'evidence' });
  assert.match(result.text, /Show Available.*pinned-feature/);
  assert.match(result.text, /unit: exit 0/);
  assert.doesNotMatch(result.text, /\[object Object\]/);
});
