import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ModelRequestFailure, providerCompletion } from '../../src/execution/model-request.js';

test('a transient provider failure retries only the model request', async () => {
  let calls = 0;
  const result = await providerCompletion(async () => ++calls === 1
    ? { stopReason: 'error', errorMessage: 'HTTP 503 internal details' }
    : { stopReason: 'stop' }, new AbortController().signal);
  assert.equal(result.stopReason, 'stop');
  assert.equal(calls, 2);
});

test('authentication failures are not retried or disclosed', async () => {
  let calls = 0;
  await assert.rejects(providerCompletion(async () => {
    calls++;
    return { stopReason: 'error', errorMessage: '401 Unauthorized: fixture-private-details' };
  }, new AbortController().signal), (error: Error) => {
    assert.ok(error instanceof ModelRequestFailure);
    assert.match(error.message, /sign-in/i);
    assert.doesNotMatch(error.message, /fixture-private-details/);
    return true;
  });
  assert.equal(calls, 1);
});
