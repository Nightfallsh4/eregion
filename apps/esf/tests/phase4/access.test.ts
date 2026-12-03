import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openAccessPolicy, resolveAccess, type AccessRequest } from '../../src/execution/access-policy.js';
import { mediatedConnect, mediatedHttp } from '../../src/execution/network-mediator.js';
import { resolveEnv, runEnvCheck } from '../../src/execution/env-provider.js';
import { executable } from '../../src/execution/sandbox.js';

const scope = { task: 'task-1', repo: 'web', requester: 'Builder', phase: 'build', reason: 'Verify local service' };
const request: AccessRequest = { ...scope, operation: { kind: 'http', origin: 'http://127.0.0.1:8000', method: 'GET' } };

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const state = await mkdtemp(join(tmpdir(), 'esf-access-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  return { state, policy: await openAccessPolicy(state) };
}

test('project_grant_does_not_cover_other_destination_or_operation', async (t) => {
  const { state, policy } = await fixture(t);
  const decision = await policy.requestAccess(request);
  await policy.decide(decision.id, 'project');
  const reopened = await openAccessPolicy(state);
  const grants = (await reopened.snapshot()).grants;
  assert.equal(resolveAccess({ ...request, task: 'task-2' }, grants), 'allowed');
  assert.equal(resolveAccess({ ...request, operation: { kind: 'connect', host: '127.0.0.1', port: 8000 } }, grants), 'pending');
  assert.equal(resolveAccess({ ...request, operation: { ...request.operation, kind: 'http', origin: 'http://127.0.0.1:8001', method: 'GET' } }, grants), 'pending');
  await reopened.revoke(grants[0].id);
  assert.equal(resolveAccess(request, (await policy.snapshot()).grants), 'pending');
});

test('denied_egress_never_reaches_endpoint_and_rejection_wins_conflict', async (t) => {
  const { policy } = await fixture(t);
  let hits = 0;
  const server = createServer((_req, res) => { hits++; res.end('fixture'); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/ready`;
  const initial = await mediatedHttp(policy, scope, { url, method: 'GET' });
  assert.equal(initial.status, 'pending');
  if (initial.status !== 'pending') return;
  const results = await Promise.allSettled([policy.decide(initial.id, 'reject', 'Use an offline check'), policy.decide(initial.id, 'project')]);
  assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'rejected']);
  assert.equal((await mediatedHttp(policy, scope, { url, method: 'GET' })).status, 'rejected');
  assert.equal(hits, 0);
  const other = { ...scope, task: 'task-2' };
  const next = await mediatedHttp(policy, other, { url, method: 'GET' });
  assert.equal(next.status, 'pending');
  if (next.status !== 'pending') return;
  await policy.decide(next.id, 'task');
  assert.deepEqual(await mediatedHttp(policy, other, { url, method: 'GET' }), { status: 'ok', code: 200, body: 'fixture' });
  assert.equal(hits, 1);
  const tcp = await mediatedConnect(policy, other, { host: '127.0.0.1', port: address.port });
  assert.equal(tcp.status, 'pending', 'an HTTP grant does not authorize a TCP connection');
  if (tcp.status !== 'pending') return;
  await policy.decide(tcp.id, 'task');
  assert.deepEqual(await mediatedConnect(policy, other, { host: '127.0.0.1', port: address.port }), { status: 'ok', connected: true });
  assert.equal(hits, 1, 'the TCP operation did not send an HTTP request');
});

test('dotenv_supplies_only_named_approved_values', async (t) => {
  const { state, policy } = await fixture(t);
  await writeFile(join(state, '.env.test'), 'FIXTURE_TOKEN=private-example\nPROVIDER_TOKEN=not-for-workers\n');
  const operation = { kind: 'env' as const, source: '.env.test', keys: ['FIXTURE_TOKEN'], mode: 'command' as const };
  const input = { ...scope, operation };
  const decision = await policy.requestAccess(input);
  await assert.rejects(resolveEnv(policy, input, state));
  await policy.decide(decision.id, 'task');
  assert.deepEqual({ ...await resolveEnv(policy, input, state) }, { FIXTURE_TOKEN: 'private-example' });
  await assert.rejects(resolveEnv(policy, { ...input, operation: { ...operation, mode: 'agent' } }, state));
  assert.doesNotMatch(JSON.stringify(await policy.snapshot()), /private-example|not-for-workers/);
});

test('approved_environment_runs_only_the_pinned_check_with_named_values_and_no_output', async (t) => {
  const { state, policy } = await fixture(t);
  await writeFile(join(state, '.env.test'), 'FIXTURE_TOKEN=private-example\nUNAPPROVED=not-for-workers\n');
  const operation = { kind: 'env' as const, source: '.env.test', keys: ['FIXTURE_TOKEN'], mode: 'command' as const, command: 'probe' };
  const input = { ...scope, operation };
  const check = { bubblewrap: executable('bwrap'), workspace: state, repoRoot: state, state,
    commands: { probe: 'test "$FIXTURE_TOKEN" = private-example && test -z "$UNAPPROVED$PI_API_KEY" && echo "$FIXTURE_TOKEN"' }, checks: ['probe'] };
  assert.equal((await runEnvCheck(policy, input, check)).status, 'pending');
  const [request] = (await policy.snapshot()).requests;
  await policy.decide(request.id, 'task');
  assert.deepEqual(await runEnvCheck(policy, input, check), { status: 'ok', passed: true });
  await assert.rejects(runEnvCheck(policy, { ...input, operation: { ...operation, command: 'unpinned' } }, check));
  const fileInput = { ...input, operation: { ...operation, mode: 'file' as const } };
  const fileCheck = { ...check, commands: { probe: `node -e 'const p=process.env.ESF_DOTENV_FILE; const fs=require("node:fs"); const e=require("node:util").parseEnv(fs.readFileSync(p,"utf8")); if(e.FIXTURE_TOKEN!=="private-example" || e.UNAPPROVED || process.env.FIXTURE_TOKEN) process.exit(1); try {fs.writeFileSync(p,"bad");process.exit(2)} catch {}'` } };
  const pending = await runEnvCheck(policy, fileInput, fileCheck);
  assert.equal(pending.status, 'pending');
  if (pending.status !== 'pending') return;
  await policy.decide(pending.id, 'task');
  assert.deepEqual(await runEnvCheck(policy, fileInput, fileCheck), { status: 'ok', passed: true });
});
