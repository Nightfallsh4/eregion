import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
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
