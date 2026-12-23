import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Context, AssistantMessage } from '@earendil-works/pi-ai';
import { modelManagerTurn } from '../../src/tasks/manager.js';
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

test('baseline captures the actual PM provider request with historical and task markers', async () => {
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
  assert.match(request, /OLD-HISTORY-SENTINEL/);
  assert.match(request, /TASK-BODY-SENTINEL/);
  assert.match(request, /Hello/);
});
