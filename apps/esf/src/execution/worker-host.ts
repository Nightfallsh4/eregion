import { spawn } from 'node:child_process';
import { lstat, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Context } from '@earendil-works/pi-ai';
import { trustedEnv } from '../bootstrap/fixture.js';
import { atomicWrite } from '../project/config.js';
import type { RunObservation, RunSpec } from '../contracts.js';
import { processIdentity, type WorkerStatus } from './pi-adapter.js';
import { operatorModel } from './provider-access.js';
import { sandboxArgs } from './sandbox.js';
import { maxFrame, workerSocket } from './worker-wire.js';

const [dir, bubblewrap, mode, selection, resumeNative] = process.argv.slice(2);
const runtime = fileURLToPath(new URL('../../dist/worker', import.meta.url));
const nodeModules = fileURLToPath(new URL('../../node_modules', import.meta.url));
const testProvider = mode === 'fixture-test';
const { id, spec } = JSON.parse(await readFile(join(dir, 'intent.json'), 'utf8')) as { id: string; spec: RunSpec };
const identity = await processIdentity(process.pid);
if (!identity) throw new Error('Missing worker identity');
const owner = { pid: process.pid, identity };
let nativeRunId: string | undefined;
let permitted = false;
let denied = false;
let checkedCommit: string | undefined;
let handoff: string | undefined;
let nativeChecks: RunObservation['nativeChecks'];
let checks = 0;
let generations = 0;
let failed = 'The isolated /b worker did not return passing evidence';
const log: string[] = [];
const sockets = new Set<Socket>();
const deadline = AbortSignal.timeout(15 * 60_000);

async function status(phase: RunObservation['phase'], detail?: string, terminal = false) {
  const value: WorkerStatus = { id, phase, nativeRunId: nativeRunId || undefined, detail, handoff, nativeChecks,
    ...(phase === 'verified' ? { commit: checkedCommit } : {}), ...(terminal ? {} : { owner }) };
  const temporary = join(dir, 'status.next');
  await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
  await rename(temporary, join(dir, 'status.json'));
}

async function main() {
  await status('starting');
  if (spec.workflow !== 'b') throw new Error('This worker only supports /b');
  if (dirname(dirname(dir)) !== process.cwd() || await realpath(dir) !== dir || await realpath(spec.workspace.privateRepo) !== spec.workspace.privateRepo ||
    spec.workspace.privateRepo !== join(spec.project ? dir : process.cwd(), 'private-repo') || !(await lstat(spec.workspace.privateRepo)).isDirectory()) {
    throw new Error('Invalid worker workspace identity');
  }
  failed = 'The selected Pi model is unavailable; check the sign-in and model in the launcher';
  const model = testProvider ? (await import('../../tests/phase1/fixture-provider.js')).fixtureProvider() : await operatorModel(selection, process.cwd());
  failed = 'The isolated /b worker did not return passing evidence';
  const brokerDir = await mkdtemp(join(tmpdir(), 'esf-broker-'));
  const endpoint = join(brokerDir, 'worker.sock');
  async function dispatch(request: { kind?: string; messages?: Context['messages']; nativeRunId?: string; commit?: string; phase?: string }, signal: AbortSignal) {
    if (request.kind === 'capabilities') return model.capabilities;
    if (request.kind === 'activity' && spec.project && /^[\w.-]{1,100}$/.test(request.nativeRunId ?? '') &&
      (!nativeRunId || request.nativeRunId === nativeRunId) && /^[a-z][a-z -]{0,48}$/.test(request.phase ?? '')) {
      await atomicWrite(join(dir, 'activity.json'), JSON.stringify({ phase: request.phase, at: Date.now() }));
      return true;
    }
    if (request.kind === 'model' && !denied && !checkedCommit && ++generations <= 12 &&
      Array.isArray(request.messages) && request.messages.length <= 80) {
      return model.complete({ messages: request.messages }, AbortSignal.any([signal, AbortSignal.timeout(180_000), deadline]));
    }
    if (request.kind === 'before-check' && !denied && !checkedCommit && ++checks <= (spec.project ? 100 : 4) &&
      typeof request.nativeRunId === 'string' && /^[\w.-]{1,100}$/.test(request.nativeRunId) &&
      (!nativeRunId || request.nativeRunId === nativeRunId)) {
      nativeRunId = request.nativeRunId;
      if (!permitted) {
        await status('waiting-for-check');
        const wait = AbortSignal.any([signal, deadline, AbortSignal.timeout(10 * 60_000)]);
        while (!wait.aborted) {
          const choice = await readFile(join(dir, 'decision'), 'utf8').catch((error) => {
            if (error.code !== 'ENOENT') throw error;
            return '';
          });
          if (choice) {
            permitted = choice === 'approve';
            denied = !permitted;
            break;
          }
          await delay(100, undefined, { signal: wait });
        }
      }
      if (permitted) await status('checking');
      return permitted;
    }
    if (request.kind === 'result' && permitted && !checkedCommit && request.nativeRunId === nativeRunId && /^[a-f0-9]{40}$/.test(request.commit ?? '')) {
      checkedCommit = request.commit;
      const report = (request as { handoff?: unknown }).handoff;
      if (spec.project && typeof report === 'string') handoff = report.slice(0, 4000);
      const results = (request as { nativeChecks?: RunObservation['nativeChecks'] }).nativeChecks;
      if (spec.project && Array.isArray(results) && results.length === spec.project.required.length &&
        results.every((check, index) => check?.name === spec.project!.required[index] && check.exitCode === 0)) {
        nativeChecks = results.map(({ name, exitCode }) => ({ name, exitCode }));
      }
      return true;
    }
    throw new Error('Unrecognised or out-of-scope worker request');
  }
  const server = createServer((socket) => {
    if (sockets.size >= 4) return socket.destroy();
    sockets.add(socket);
    const disconnected = new AbortController();
    socket.on('error', () => socket.destroy());
    socket.once('close', () => { sockets.delete(socket); disconnected.abort(); });
    let frame = '';
    socket.setEncoding('utf8');
    const input = (chunk: string) => {
      frame += chunk;
      if (frame.length > maxFrame) return socket.destroy();
      const end = frame.indexOf('\n');
      if (end < 0) return;
      socket.off('data', input);
      void Promise.resolve().then(() => dispatch(JSON.parse(frame.slice(0, end)), disconnected.signal)).then(
        (result) => socket.end(JSON.stringify({ ok: true, result })),
        () => socket.end(JSON.stringify({ ok: false })),
      );
    };
    socket.on('data', input);
  });
  try {
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(endpoint, resolve));
    await status('build');
    const taskInput = join(brokerDir, 'task.json');
    if (spec.project) await writeFile(taskInput, JSON.stringify({ ...spec.project, resumeNative }), { flag: 'wx', mode: 0o600 });
    const args = sandboxArgs(spec.workspace.privateRepo, ['node', '/runtime/bin/esf/workflow.mjs'], [
      { host: runtime, guest: '/runtime', readonly: true },
      { host: nodeModules, guest: '/runtime/node_modules', readonly: true },
      { host: endpoint, guest: workerSocket, readonly: true },
      ...(spec.project ? [{ host: taskInput, guest: '/tmp/esf-task.json', readonly: true }] : []),
    ]);
    const child = spawn(bubblewrap, args, { stdio: ['ignore', 'ignore', 'pipe'], env: trustedEnv() });
    const stop = () => child.kill('SIGKILL');
    deadline.addEventListener('abort', stop, { once: true });
    if (spec.project) process.once('SIGTERM', stop);
    if (testProvider) child.stderr?.on('data', (chunk: Buffer) => { if (log.length < 20) log.push(chunk.toString().slice(0, 4000)); });
    else child.stderr?.resume();
    const code = await new Promise<number | null>((resolve, reject) => child.once('error', reject).once('close', resolve));
    deadline.removeEventListener('abort', stop);
    process.removeListener('SIGTERM', stop);
    if (spec.project && nativeRunId && !permitted && !denied) await status('waiting-for-check', undefined, true);
    else if (denied) await status('rejected', 'The required check was denied and was not run.', true);
    else if (code === 0 && checkedCommit) await status('verified', undefined, true);
    else throw new Error(failed);
  } finally {
    for (const socket of sockets) socket.destroy();
    server.close();
    await rm(brokerDir, { recursive: true, force: true });
  }
}

// A host-side run lease survives loss of the launch acknowledgment and
// prevents a second worker from entering the same workspace.
const lease = createServer((socket) => socket.destroy());
const leaseHeld = await new Promise<boolean>((resolve) => {
  lease.once('error', () => resolve(false));
  lease.listen({ path: `\0eregion-esf-run-${id}` }, () => resolve(true));
});
try { if (leaseHeld) await main(); }
catch (error) {
  if (testProvider) await writeFile(join(dir, 'diagnostic.log'), `${String(error)}\n${log.join('')}`, { mode: 0o600 }).catch(() => {});
  await status('blocked', failed, true).catch(() => {});
  process.exitCode = 1;
} finally { if (leaseHeld) lease.close(); }
