import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { streamEvents } from '../../src/http/events.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createDemoFixture } from '../../src/bootstrap/fixture.js';
import type { Action } from '../../src/contracts.js';
import { openEsfStore } from '../../src/durable-store.js';
import { startEsf, type EsfService } from '../../src/service.js';

const action: Action = { requestId: 'request-1', kind: 'chat.submit', input: { text: 'Change the demo status label from Ready to Available' } };

async function temp(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), 'esf-service-'));
  t.after(() => rm(path, { force: true, recursive: true }));
  return path;
}

async function service(t: TestContext) {
  const fixture = await createDemoFixture(join(await temp(t), 'demo'));
  const esf = await startEsf({ fixture });
  t.after(() => esf.close());
  return esf;
}

async function pair(esf: EsfService) {
  const ticket = new URL(await esf.pairingLink()).hash.slice(1);
  const response = await fetch(`${esf.origin}/api/v1/pair`, {
    method: 'POST', headers: { Origin: esf.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket }),
  });
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie');
  assert.match(cookie ?? '', /HttpOnly; SameSite=Strict/);
  return { ticket, cookie: cookie!.split(';')[0], csrf: (await response.json()).csrf };
}

function mutate(esf: EsfService, body: Action, headers: Record<string, string> = {}) {
  return fetch(`${esf.origin}/api/v1/actions`, {
    method: 'POST', headers: { Origin: esf.origin, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
}

test('reopen_recovers_the_same_receipt', async (t) => {
  const path = join(await temp(t), 'state.sqlite');
  const store = await openEsfStore(path);
  const receipt = await store.admit(action);
  await store.close();
  const reopened = await openEsfStore(path);
  t.after(() => reopened.close());
  assert.deepEqual(await reopened.admit(action), receipt);
  assert.equal((await reopened.snapshot()).cursor, receipt.cursor);
});

test('same_key_different_payload_is_conflict', async (t) => {
  const esf = await service(t);
  const { cookie, csrf } = await pair(esf);
  assert.equal((await mutate(esf, action, { Cookie: cookie, 'X-ESF-CSRF': csrf })).status, 202);
  const changed: Action = { ...action, input: { text: 'different' } };
  assert.equal((await mutate(esf, changed, { Cookie: cookie, 'X-ESF-CSRF': csrf })).status, 409);
});

test('unpaired_or_cross_origin_mutation_is_rejected', async (t) => {
  const esf = await service(t);
  const { cookie, csrf } = await pair(esf);
  const headers = { Cookie: cookie, 'X-ESF-CSRF': csrf };
  const before = await esf.store.snapshot();
  assert.equal((await mutate(esf, action)).status, 403);
  assert.equal((await mutate(esf, action, { Cookie: cookie })).status, 403);
  assert.equal((await mutate(esf, action, { ...headers, Origin: 'http://127.0.0.2:8000' })).status, 403);
  const wrongHost = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(`${esf.origin}/api/v1/actions`, {
      method: 'POST', headers: { ...headers, Host: 'not-local.test', Origin: esf.origin, 'Content-Type': 'application/json' },
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.once('error', reject).end(JSON.stringify(action));
  });
  assert.equal(wrongHost, 403);
  assert.deepEqual(await esf.store.snapshot(), before);
});

test('cookie_alone_does_not_grant_api_reads_and_sse_replays_committed_events', async (t) => {
  const esf = await service(t);
  const { cookie, csrf } = await pair(esf);
  for (const route of ['snapshot', 'events']) {
    const denied = await fetch(`${esf.origin}/api/v1/${route}`, { headers: { Cookie: cookie } });
    await denied.body?.cancel();
    assert.equal(denied.status, 403);
  }
  const headers = { Cookie: cookie, 'X-ESF-CSRF': csrf };
  assert.equal((await fetch(`${esf.origin}/api/v1/snapshot`, { headers })).status, 200);
  const admission = await mutate(esf, action, headers);
  assert.equal(admission.status, 202);
  const receipt = await admission.json();
  const replay = await fetch(`${esf.origin}/api/v1/events`, {
    headers: { ...headers, 'Last-Event-ID': '0' }, signal: AbortSignal.timeout(2_000),
  });
  assert.equal(replay.status, 200);
  const stream = replay.body!.getReader();
  try {
    let frame = '';
    while (!frame.includes('\n\n')) {
      const chunk = await stream.read();
      assert.ok(!chunk.done);
      frame += Buffer.from(chunk.value).toString('utf8');
    }
    assert.match(frame, new RegExp(`^id: ${receipt.cursor}\\nevent: snapshot\\n`));
    assert.deepEqual(JSON.parse(frame.split('\n')[2].slice('data: '.length)), await esf.store.snapshot());
  } finally { await stream.cancel(); }
});

test('a large SSE snapshot does not close the connection or drop later updates', async (t) => {
  const first = { cursor: 1, task: null, messages: [{ id: 'large', text: 'x'.repeat(400_000) }] };
  const second = { cursor: 2, task: null, messages: [{ id: 'next', text: 'next' }] };
  const server = createServer((req, res) => streamEvents(req, res, {
    async eventsSince(cursor) { return { reset: false, snapshots: [first, second].filter((row) => row.cursor > cursor) }; },
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const response = await fetch(`http://127.0.0.1:${address.port}`, { headers: { 'Last-Event-ID': '0' }, signal: AbortSignal.timeout(3000) });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  try {
    let text = '';
    while (text.split('\n\n').length < 3) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false, 'backpressure must not end the stream');
      text += chunk.value;
    }
    assert.deepEqual(text.split('\n\n').slice(0, 2).map((frame) => JSON.parse(frame.split('\n')[2].slice(6))), [first, second]);
  } finally { await reader.cancel(); }
});

test('pairing ticket cannot be redeemed twice', async (t) => {
  const esf = await service(t);
  const { ticket } = await pair(esf);
  const response = await fetch(`${esf.origin}/api/v1/pair`, {
    method: 'POST', headers: { Origin: esf.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket }),
  });
  assert.equal(response.status, 403);
});

test('service rejects a repo not provisioned by the fixture launcher', async (t) => {
  await assert.rejects(startEsf({ fixture: { root: await temp(t) } as never }), /fixture/i);
});
