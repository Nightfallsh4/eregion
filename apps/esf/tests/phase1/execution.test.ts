import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { createDemoFixture, fixtureGit } from '../../src/bootstrap/fixture.js';
import { openEsfStore } from '../../src/durable-store.js';
import { PiWorkflowAdapter, runDirectory } from '../../src/execution/pi-adapter.js';
import { probeIsolation, sandboxArgs } from '../../src/execution/sandbox.js';
import { prepareWorkspace, publishFeature } from '../../src/execution/workspace.js';

const exec = promisify(execFile);

test('isolation uses the pinned worker Pi rather than global Pi on PATH', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'esf-global-pi-'));
  const previous = process.env.PATH;
  t.after(async () => {
    if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous;
    await rm(dir, { recursive: true, force: true });
  });
  await symlink('/usr/bin/true', join(dir, 'pi'));
  process.env.PATH = `${dir}:${previous ?? ''}`;
  assert.ok((await probeIsolation()).bubblewrap);
});
async function fixture(t: TestContext) {
  const temp = await mkdtemp(join(tmpdir(), 'esf-exec-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  return createDemoFixture(join(temp, 'fixture'));
}

const sandbox = (workspace: Awaited<ReturnType<typeof prepareWorkspace>>, command: string[]) =>
  exec('bwrap', sandboxArgs(workspace.privateRepo, command), { timeout: 5_000, env: { ...process.env, OPENAI_API_KEY: 'test-only-unmounted-value' } });

test('lost_launch_ack_does_not_spawn_again', async (t) => {
  const demo = await fixture(t);
  const workspace = await prepareWorkspace({ fixture: demo });
  const spec = { assignmentId: 'fixture', attempt: 1, workflow: 'b' as const, workspace };
  const path = join(demo.root, 'state.sqlite');
  const store = await openEsfStore(path);
  const id = await store.reserveRun(spec);
  let spawnCount = 0;
  const launcher = async () => { spawnCount++; throw new Error('lost acknowledgment'); };
  const first = new PiWorkflowAdapter(store, demo, launcher);
  await assert.rejects(first.start(id, spec), /lost acknowledgment/);
  await store.close();
  const reopened = await openEsfStore(path);
  t.after(() => reopened.close());
  assert.equal(await reopened.reserveRun(spec), id);
  const adapter = new PiWorkflowAdapter(reopened, demo, launcher);
  const resumed = await adapter.resume(id);
  assert.equal(spawnCount, 1);
  assert.equal(resumed.id, id);
  await assert.rejects(adapter.start('unreserved', spec), /reservation/i);
});

test('workspace_only_sees_base_history_and_own_commits', async (t) => {
  const demo = await fixture(t);
  await fixtureGit(demo.repo, 'switch', '-c', 'unrelated');
  await fixtureGit(demo.repo, 'commit', '--allow-empty', '-m', 'Unrelated private history');
  const unrelated = await fixtureGit(demo.repo, 'rev-parse', 'HEAD');
  await fixtureGit(demo.repo, 'switch', 'dev');
  const secret = join(demo.root, 'credentials.json');
  await writeFile(secret, 'not a worker input');
  const workspace = await prepareWorkspace({ fixture: demo });
  assert.match(await fixtureGit(demo.repo, 'worktree', 'list', '--porcelain'), /refs\/heads\/esf-demo|detached/);
  const { stdout } = await sandbox(workspace, ['sh', '-ec', `git cat-file -t ${demo.base}; git for-each-ref --format='%(refname)'; test -z "\${OPENAI_API_KEY:-}"; test ! -e /workspace/.git/objects/info/alternates`]);
  assert.equal(stdout.trim(), 'commit\nrefs/heads/esf-demo');
  await assert.rejects(sandbox(workspace, ['git', 'cat-file', '-t', unrelated]));
  await assert.rejects(sandbox(workspace, ['sh', '-ec', 'test -r "$1"', 'sh', secret]));
  await assert.rejects(sandbox(workspace, ['sh', '-ec', 'test -r "$1"', 'sh', join(demo.repo, 'status.txt')]));
  const hostOnly = createServer();
  t.after(() => { hostOnly.close(); });
  await new Promise<void>((resolve) => hostOnly.listen(0, '127.0.0.1', resolve));
  const address = hostOnly.address();
  assert.ok(address && typeof address !== 'string');
  await sandbox(workspace, ['node', '-e', `
    const s = require('node:net').connect(${address.port}, '127.0.0.1');
    s.on('connect', () => process.exit(1));
    s.on('error', e => process.exit(['ENETUNREACH', 'ECONNREFUSED'].includes(e.code) ? 0 : 2));
  `]);
});

test('feature_commit_publishes_only_to_assigned_ref', async (t) => {
  const demo = await fixture(t);
  await fixtureGit(demo.repo, 'branch', 'untouched');
  const workspace = await prepareWorkspace({ fixture: demo });
  await writeFile(join(workspace.privateRepo, 'status.txt'), 'Available\n');
  await sandbox(workspace, ['sh', '-ec', 'git -c user.name=Builder -c user.email=builder@localhost commit -am "Change demo label"']);
  const { stdout } = await sandbox(workspace, ['git', 'rev-parse', 'HEAD']);
  const candidate = stdout.trim();
  const published = await publishFeature(demo, workspace);
  assert.equal(published, candidate);
  assert.equal(await fixtureGit(demo.repo, 'rev-parse', 'esf-demo'), published);
  assert.equal(await fixtureGit(demo.repo, 'rev-parse', 'dev'), demo.base);
  assert.equal(await fixtureGit(demo.repo, 'rev-parse', 'untouched'), demo.base);
});

test('real_just_build_worker_waits_then_records_check_and_feature_commit', { timeout: 30_000 }, async (t) => {
  const demo = await fixture(t);
  const workspace = await prepareWorkspace({ fixture: demo });
  const store = await openEsfStore(join(demo.root, 'state.sqlite'));
  t.after(() => store.close());
  const spec = { assignmentId: 'real', attempt: 1, workflow: 'b' as const, workspace };
  const id = await store.reserveRun(spec);
  const adapter = new PiWorkflowAdapter(store, demo, undefined, { testProvider: true });
  await adapter.start(id, spec);
  const dir = runDirectory(demo, id);
  async function waitFor(phase: string) {
    for (let n = 0; n < 200; n++) {
      const observed = await adapter.inspect(id);
      if (observed?.phase === 'blocked') {
        const log = await readFile(join(dir, 'diagnostic.log'), 'utf8').catch(() => 'No worker diagnostic');
        assert.fail(`${observed.detail}\n${log}`);
      }
      if (observed?.phase === phase) return observed;
      await delay(70);
    }
    assert.fail(`Run did not reach ${phase}`);
  }
  const waiting = await waitFor('waiting-for-check');
  assert.ok(waiting.nativeRunId);
  assert.equal(await readFile(join(workspace.privateRepo, 'status.txt'), 'utf8'), 'Available\n');
  assert.equal(await fixtureGit(demo.repo, 'rev-parse', 'esf-demo'), demo.base);
  await writeFile(join(dir, 'decision'), 'approve', { flag: 'wx', mode: 0o600 });
  const result = await waitFor('verified');
  assert.equal(result.nativeRunId, waiting.nativeRunId);
  assert.ok(result.commit);
  assert.equal(await publishFeature(demo, workspace, result.commit), result.commit);
  assert.equal(await fixtureGit(demo.repo, 'rev-parse', 'dev'), demo.base);
});

test('absent_bubblewrap_or_incompatible_pi_fail_closed', async () => {
  await assert.rejects(probeIsolation({ bwrap: '/not-installed' }), /Bubblewrap/i);
  await assert.rejects(probeIsolation({ pi: '/usr/bin/true' }), /Pi 1\.5\.0/i);
});
