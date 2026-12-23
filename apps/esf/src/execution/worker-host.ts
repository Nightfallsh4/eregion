import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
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
import { ModelRequestFailure } from './model-request.js';
import { sandboxArgs } from './sandbox.js';
import { maxFrame, workerSocket } from './worker-wire.js';
import { loadPhaseCheckpoint, savePhaseCheckpoint, validCheckpointPayload, type Checkpoint } from './run-checkpoint.js';
import { displayText, isAgentRole, openAgentSession } from './agent-session.js';
import { openAccessPolicy } from './access-policy.js';
import { mediatedConnect, mediatedHttp } from './network-mediator.js';
import { runEnvCheck } from './env-provider.js';
import { promisify } from 'node:util';
import { initialSequence, nextPhases, phaseInputs, sequenceJournal, type PhaseResult } from './custom-sequence.js';
import { permitsProjectTool, projectToolName, type ProjectTool } from '../project/capabilities.js';
import type { CustomPhase } from '../project/workflow-schema.js';

const [dir, bubblewrap, mode, selection, resumeNative] = process.argv.slice(2);
const runtime = fileURLToPath(new URL('../../dist/worker', import.meta.url));
const nodeModules = fileURLToPath(new URL('../../node_modules', import.meta.url));
const testProvider = mode === 'fixture-test';
const fixtureApprovalMs = testProvider ? Number(process.env.ESF_TEST_CHECK_APPROVAL_MS) : NaN;
const approvalMs = fixtureApprovalMs > 0 && fixtureApprovalMs < 60_000 ? Math.trunc(fixtureApprovalMs) : 10 * 60_000;
const { id, spec } = JSON.parse(await readFile(join(dir, 'intent.json'), 'utf8')) as { id: string; spec: RunSpec };
const identity = await processIdentity(process.pid);
if (!identity) throw new Error('Missing worker identity');
const owner = { pid: process.pid, identity };
let nativeRunId: string | undefined;
let permitted = false;
let denied: 'design' | 'check' | undefined;
let checkedCommit: string | undefined;
let unchangedRepairBase: RunSpec['repairBase'];
let checkpoint: Checkpoint | undefined;
let handoff: string | undefined;
let nativeChecks: RunObservation['nativeChecks'];
let nativeHandoff: RunObservation['nativeHandoff'];
let design: RunObservation['design'];
let approvalEndsAt: number | undefined;
let suspended = false;
let checks = 0;
let generations = 0;
let failed = 'The isolated /b worker did not return passing evidence';
const log: string[] = [];
const sockets = new Set<Socket>();
const runEndsAt = Date.now() + 15 * 60_000;
const deadline = AbortSignal.timeout(runEndsAt - Date.now());

async function status(phase: RunObservation['phase'], detail?: string, terminal = false) {
  const value: WorkerStatus = { id, phase, nativeRunId: nativeRunId || undefined, detail, handoff, nativeChecks, nativeHandoff, design,
    checkpoint: permitted || denied ? undefined : checkpoint,
    ...(phase === 'waiting-for-check' && approvalEndsAt && spec.project ? { checkApproval: {
      expiresAt: approvalEndsAt,
      checks: spec.project.required.map((name) => ({ name, command: displayText(spec.project!.commands[name], 4000) })),
    } } : {}), ...(phase === 'verified' ? { commit: unchangedRepairBase ? undefined : checkedCommit, unchangedRepairBase } : {}), ...(terminal ? {} : { owner }) };
  await atomicWrite(join(dir, 'status.json'), JSON.stringify(value));
}

async function main() {
  await status('starting');
  if (!spec.project && spec.workflow !== 'b') throw new Error('The demo only supports /b');
  if (dirname(dirname(dir)) !== process.cwd() || await realpath(dir) !== dir || await realpath(spec.workspace.privateRepo) !== spec.workspace.privateRepo ||
    spec.workspace.privateRepo !== join(spec.project ? dir : process.cwd(), 'private-repo') || !(await lstat(spec.workspace.privateRepo)).isDirectory()) {
    throw new Error('Invalid worker workspace identity');
  }
  failed = 'The selected Pi model is unavailable; check the sign-in and model in the launcher';
  const model = testProvider ? (await import('../../tests/phase1/fixture-provider.js')).fixtureProvider(spec.workflow) : await operatorModel(selection, process.cwd());
  failed = `The isolated /${spec.workflow} worker did not return passing evidence`;
  const agents = spec.project && await openAgentSession(dir);
  const policy = spec.access && spec.project && await openAccessPolicy(process.cwd());
  let accessInFlight = false;
  let accessCalls = 0;
  const lastSystemPrompt = new Map<string, string>();
  let modelFailure: { role: string; detail: string } | undefined;
  let unpinnedNpmTest = false;
  const brokerDir = await mkdtemp(join(tmpdir(), 'esf-broker-'));
  const endpoint = join(brokerDir, 'worker.sock');
  async function dispatch(request: { kind?: string; messages?: Context['messages']; nativeRunId?: string; commit?: string; phase?: string;
    role?: string; state?: string; next?: string; label?: string; durationMs?: number; failed?: boolean; missingIssues?: boolean; unchangedRepair?: boolean; output?: string; checkpoint?: unknown;
    systemPrompt?: string; tools?: Context['tools']; source?: string; summary?: string; entry?: string; text?: string;
    name?: string; method?: string; url?: string; reason?: string; keys?: string[]; accessMode?: string; check?: string; host?: string; port?: number }, signal: AbortSignal) {
    if (request.kind === 'capabilities') return model.capabilities;
    if (request.kind === 'activity' && spec.project && /^[\w.-]{1,100}$/.test(request.nativeRunId ?? '') &&
      (!nativeRunId || request.nativeRunId === nativeRunId) && /^[a-z][a-z -]{0,48}$/.test(request.phase ?? '')) {
      nativeRunId ??= request.nativeRunId;
      await atomicWrite(join(dir, 'activity.json'), JSON.stringify({ phase: request.phase, at: Date.now() }));
      return true;
    }
    const role = request.role === 'getDocs' ? 'get-docs' : request.role;
    if (agents && isAgentRole(role)) {
      if (request.kind === 'unpinned-npm-test' && role === 'tester' && spec.project && !spec.project.sequence &&
        (spec.workflow === 'pbt' || spec.workflow === 'dpbt') && nativeRunId && request.nativeRunId === nativeRunId &&
        !spec.project.required.some((name) => spec.project!.commands[name] === 'npm test')) {
        unpinnedNpmTest = true;
        return true;
      }
      if (request.kind === 'agent-event' && /^(?:started|finished)$/.test(request.state ?? '') && /^[\w -]{1,70}$/.test(request.phase ?? '')) {
        if (role === 'tester' && request.state === 'started' && request.phase?.startsWith('test-verification-')) unpinnedNpmTest = false;
        await agents.event(role, request.phase!, request.state === 'started'); return true;
      }
      if (request.kind === 'agent-entry' && (request.entry === 'prompt' || request.entry === 'handoff-sent' || request.entry === 'handoff-received') &&
        typeof request.label === 'string' && typeof request.text === 'string' && request.text.length <= 8000) {
        await agents.record(role, { kind: request.entry, label: request.label, text: request.text });
        return true;
      }
      if (request.kind === 'agent-boundary' && (request.next === 'tool' || request.next === 'model')) {
        return agents.boundary(role, request.next, AbortSignal.any([signal, deadline]));
      }
      if (request.kind === 'agent-tool' && typeof request.label === 'string') {
        await agents.record(role, { kind: 'tool', text: `${request.label}${typeof request.output === 'string' ? `\n${request.output}` : ''}`,
          outcome: request.failed ? 'Failed' : 'Passed', durationMs: Math.min(900_000, Math.max(0, Number(request.durationMs) || 0)) });
        return true;
      }
    }
    const registered = spec.project?.pins?.tools.filter((c) => (c.definition as ProjectTool).role === role) ?? [];
    const projectTool = registered.find((c) => projectToolName(c) === request.name)?.definition as ProjectTool | undefined;
    if (request.kind === 'access-project-tool' && (!projectTool || !permitsProjectTool(projectTool, role, request.method, request.url))) {
      return { status: 'denied' };
    }
    if (['access-http', 'access-connect', 'access-env', 'access-project-tool'].includes(request.kind ?? '') && policy && spec.access && spec.project &&
      (role === 'builder' || role === 'tester') && !denied && !checkedCommit && !accessInFlight && ++accessCalls <= 32 &&
      typeof request.reason === 'string' && request.reason.trim() && request.reason.length <= 1000) {
      accessInFlight = true;
      try {
        const wait = AbortSignal.any([signal, deadline, AbortSignal.timeout(9 * 60_000)]);
        const scope = { task: spec.access.task, repo: spec.access.repo, requester: role, phase: 'workflow', reason: displayText(request.reason, 1000) };
        const attempt = (request.kind === 'access-http' || request.kind === 'access-project-tool') && typeof request.url === 'string' && request.url.length <= 2048 &&
          (request.method === 'GET' || request.method === 'HEAD')
          ? () => mediatedHttp(policy, scope, { url: request.url!, method: request.method as 'GET' | 'HEAD' }, wait)
          : request.kind === 'access-connect' && typeof request.host === 'string' && typeof request.port === 'number'
            ? () => mediatedConnect(policy, scope, { host: request.host!, port: request.port! }, wait)
          : request.kind === 'access-env' && typeof request.check === 'string' && typeof request.source === 'string' && Array.isArray(request.keys) &&
            (request.accessMode === 'command' || request.accessMode === 'file')
            ? () => runEnvCheck(policy, { ...scope, operation: { kind: 'env', command: request.check, source: request.source!, keys: request.keys!, mode: request.accessMode as 'command' | 'file' } },
              { workspace: spec.workspace.privateRepo, repoRoot: spec.access!.repoRoot, state: process.cwd(), bubblewrap, commands: spec.project!.commands, checks: spec.project!.envChecks ?? spec.project!.required }, wait)
            : undefined;
        if (!attempt) throw new TypeError('Invalid guarded operation');
        while (!wait.aborted) {
          const result = await attempt();
          if (result.status !== 'pending') return result;
          await delay(250, undefined, { signal: wait });
        }
      } finally { accessInFlight = false; }
    }
    if (request.kind === 'design' && spec.project && spec.workflow.startsWith('d') && !design &&
      typeof request.source === 'string' && request.source.length > 0 && request.source.length <= 24_000 && typeof request.summary === 'string') {
      design = { source: displayText(request.source, 24_000), digest: createHash('sha256').update(request.source).digest('hex'), summary: displayText(request.summary, 1600) };
      await status('waiting-for-design');
      const wait = AbortSignal.any([signal, deadline]);
      while (!wait.aborted) {
        const decision = await readFile(join(dir, 'design-decision'), 'utf8').catch((error) => { if (error.code !== 'ENOENT') throw error; return ''; });
        if (decision === `approve:${design.digest}`) { await status('build'); return true; }
        if (decision === `reject:${design.digest}`) { denied = 'design'; return false; }
        await delay(120, undefined, { signal: wait });
      }
    }
    if (request.kind === 'model' && !denied && !checkedCommit && ++generations <= (spec.project ? 140 : 12) &&
      Array.isArray(request.messages) && request.messages.length <= 100) {
      const allow = ['read', 'write', 'edit', 'bash'];
      if (spec.project && (role === 'reviewer' || role === 'builder' || role === 'tester')) allow.push('esf_inspect_changes');
      if (policy && (role === 'builder' || role === 'tester')) allow.push('esf_http', 'esf_connect', 'esf_env_check');
      allow.push(...registered.map(projectToolName));
      const tools = Array.isArray(request.tools) ? request.tools.filter((tool) => tool && allow.includes(tool.name)).slice(0, allow.length) : undefined;
      const systemPrompt = typeof request.systemPrompt === 'string' ? request.systemPrompt.slice(0, 30_000) : undefined;
      if (agents && isAgentRole(role) && systemPrompt && lastSystemPrompt.get(role) !== systemPrompt) {
        lastSystemPrompt.set(role, systemPrompt);
        await agents.record(role, { kind: 'prompt', label: 'System prompt supplied to this agent', text: systemPrompt });
      }
      const limit = AbortSignal.timeout(180_000);
      const response = await model.complete({ messages: request.messages, tools, systemPrompt },
        AbortSignal.any([signal, limit, deadline])).catch((error: unknown) => {
          if (!signal.aborted && isAgentRole(role)) {
            const detail = error instanceof ModelRequestFailure ? error.message
              : limit.aborted ? 'The model did not respond in time. Try again shortly.'
              : deadline.aborted ? 'The workflow reached its time limit while waiting for the model.'
              : 'The model request did not complete. Check the selected model and provider in Pi before retrying.';
            modelFailure = { role, detail };
          }
          throw error;
        });
      if (modelFailure?.role === role) modelFailure = undefined;
      if (agents && isAgentRole(role)) {
        const text = response.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n');
        if (text) await agents.record(role, { kind: 'message', text });
      }
      return response;
    }
    if (request.kind === 'phase-checkpoint' && spec.project && !spec.project.sequence && !spec.repairBase && !permitted && !denied &&
      nativeRunId && request.nativeRunId === nativeRunId && validCheckpointPayload(spec.workflow, request.checkpoint)) {
      checkpoint = await savePhaseCheckpoint(dir, id, nativeRunId, spec, request.checkpoint);
      await status('build');
      return true;
    }
    if (request.kind === 'before-check' && !denied && !checkedCommit && ++checks <= (spec.project ? 100 : 4) &&
      typeof request.nativeRunId === 'string' && /^[\w.-]{1,100}$/.test(request.nativeRunId) &&
      (!nativeRunId || request.nativeRunId === nativeRunId)) {
      nativeRunId = request.nativeRunId;
      if (!permitted) {
        approvalEndsAt ??= Math.min(runEndsAt, Date.now() + approvalMs);
        await status('waiting-for-check');
        const wait = AbortSignal.any([signal, deadline, AbortSignal.timeout(Math.max(0, approvalEndsAt - Date.now()))]);
        while (!wait.aborted && Date.now() < approvalEndsAt) {
          const choice = await readFile(join(dir, 'decision'), 'utf8').catch((error) => {
            if (error.code !== 'ENOENT') throw error;
            return '';
          });
          if (wait.aborted || Date.now() >= approvalEndsAt) break;
          if (choice) {
            permitted = choice === 'approve';
            if (!permitted) denied = 'check';
            break;
          }
          await delay(100, undefined, { signal: wait });
        }
      }
      if (permitted) await status('checking');
      return permitted;
    }
    if (request.kind === 'incomplete-review' && spec.project && spec.workflow.endsWith('r') && !permitted && !checkedCommit && nativeRunId && request.nativeRunId === nativeRunId) {
      failed = request.missingIssues === true
        ? 'The Reviewer reported a failure without actionable findings. No checks or landing ran; inspect the Reviewer conversation.'
        : 'The Reviewer did not provide acceptance-criteria or Git diff evidence. No checks or landing ran; inspect the Reviewer conversation.';
      return true;
    }
    if (request.kind === 'no-changes' && spec.project && !denied && !checkedCommit && nativeRunId && request.nativeRunId === nativeRunId) {
      failed = 'The workflow produced no changes to commit. Inspect the agent conversation and check that file paths are relative to the assigned repository.';
      return true;
    }
    if (request.kind === 'result' && permitted && !checkedCommit && request.nativeRunId === nativeRunId && /^[a-f0-9]{40}$/.test(request.commit ?? '')) {
      const report = (request as { handoff?: RunObservation['nativeHandoff'] }).handoff;
      if (spec.project && report && typeof report.summary === 'string' && typeof report.phase === 'string') {
        handoff = displayText(report.summary, 4000);
        nativeHandoff = { phase: report.phase, summary: handoff, testStage: typeof report.testStage === 'string' ? report.testStage : undefined,
          status: typeof report.status === 'string' ? report.status : undefined,
          reviewedAcceptanceCriteria: Array.isArray(report.reviewedAcceptanceCriteria) ? report.reviewedAcceptanceCriteria.filter((value) => typeof value === 'string').slice(0, 40).map((value) => displayText(value, 2500)) : undefined };
      }
      const results = (request as { nativeChecks?: RunObservation['nativeChecks'] }).nativeChecks;
      if (spec.project && Array.isArray(results) && results.length === spec.project.required.length &&
        results.every((check, index) => check?.name === spec.project!.required[index] && check.exitCode === 0)) {
        nativeChecks = results.map(({ name, exitCode }) => ({ name, exitCode }));
      }
      if (request.unchangedRepair === true) {
        const repair = spec.repairBase;
        const phase = spec.workflow.endsWith('r') ? 'review' : spec.workflow === 'b' ? 'build' : 'test';
        if (!repair || spec.project?.sequence || repair.commit !== request.commit || repair.commit !== spec.workspace.base || !nativeChecks ||
          nativeHandoff?.phase !== phase || phase !== 'build' && nativeHandoff.status !== 'pass' ||
          phase === 'test' && nativeHandoff.testStage !== 'verification') throw new Error('Unverified repair base');
        unchangedRepairBase = repair;
      }
      checkedCommit = request.commit;
      return true;
    }
    throw new Error('Unrecognised or out-of-scope worker request');
  }
  const server = createServer((socket) => {
    if (sockets.size >= 20) return socket.destroy();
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
    if (spec.project?.sequence) {
      const project = spec.project;
      const requirements = project.requirements ?? [project.request];
      const journal = sequenceJournal(dir, initialSequence(id, project.sequence!, spec.workspace.base), requirements);
      await journal.initialise();
      const hold = new AbortController();
      const stopCustom = () => { suspended = true; hold.abort(); };
      const signal = AbortSignal.any([deadline, hold.signal]);
      process.once('SIGTERM', stopCustom);
      const spawnStep = async <T>(revision: string, round: number, phase?: CustomPhase, previous: PhaseResult[] = []): Promise<T> => {
        const taskFile = join(brokerDir, `${round}-${phase?.id ?? 'quality'}.json`);
        const check = !phase;
        await writeFile(taskFile, JSON.stringify({ ...project, workflow: spec.workflow, revision, base: spec.workspace.base, round, phase, runEndsAt,
          previous: previous.map(({ phase, round, evidence, findings }) => ({ phase, round, evidence, findings })) }), { flag: 'wx', mode: 0o600 });
        const args = sandboxArgs(null, ['node', '/runtime/bin/esf/workflow.mjs', check ? '--custom-check' : '--custom-phase'], [
          { host: spec.workspace.privateRepo, guest: '/workspace', readonly: phase?.mode === 'read' },
          { host: runtime, guest: '/runtime', readonly: true },
          { host: nodeModules, guest: '/runtime/node_modules', readonly: true },
          { host: endpoint, guest: workerSocket, readonly: true },
          { host: taskFile, guest: '/tmp/esf-task.json', readonly: true },
        ]);
        const { stdout } = await promisify(execFile)(bubblewrap, args, { encoding: 'utf8', env: trustedEnv(), maxBuffer: 64 * 1024, signal, killSignal: 'SIGKILL' });
        return JSON.parse(stdout) as T;
      };
      try {
        while (true) {
          signal.throwIfAborted();
          const state = await journal.snapshot();
          if (state.blocked) { await status('blocked', state.blocked, true); return; }
          if (state.pendingWrite) throw new Error('Cannot replay an uncertain custom writer');
          if (state.complete) {
            if (!await dispatch({ kind: 'before-check', nativeRunId: id }, signal)) throw new Error('Custom check was not approved');
            await writeFile(join(dir, 'custom-check-started.json'), 'true', { flag: 'wx', mode: 0o600 });
            const result = await spawnStep<{ commit: string; nativeChecks: RunObservation['nativeChecks'] }>(state.revision, state.round);
            if (!result.nativeChecks) throw new Error('Missing check receipts');
            const summary = state.results.filter((r) => r.outcome === 'pass').map((r) => `${r.phase} (round ${r.round}): ${r.evidence}`).join('\n');
            const report = { ...result, kind: 'result', nativeRunId: id, handoff: { phase: 'review', summary, status: 'pass' } };
            await dispatch(report, signal);
            if (!checkedCommit || !nativeChecks) throw new Error('Custom result did not match the pinned quality profile');
            await status('verified', undefined, true);
            return;
          }
          const ready = nextPhases(state.definition, state);
          if (!ready.length) throw new Error('No safe next phase');
          const phases = state.definition.phases.filter((p) => ready.includes(p.id));
          const settled = await Promise.allSettled(phases.map(async (phase) => {
            if (phase.mode === 'write') await journal.beginWrite(phase.id);
            const result = await spawnStep<PhaseResult>(state.revision, state.round, phase, phaseInputs(state, phase.id));
            const findings = Array.isArray(result.findings) ? result.findings.map((f) => ({ requirement: f.requirement,
              detail: typeof f.detail === 'string' ? displayText(f.detail, 600) : f.detail })) : result.findings;
            await journal.recordPhaseResult(id, { phase: phase.id, round: state.round, revision: result.revision, outcome: result.outcome,
              evidence: typeof result.evidence === 'string' ? displayText(result.evidence, 1200) : result.evidence, findings, handoffs: [] });
          }));
          const rejected = settled.find((entry) => entry.status === 'rejected');
          if (rejected) throw rejected.reason;
        }
      } catch (error) {
        if (suspended && approvalEndsAt && !permitted && !denied) await status('waiting-for-check', undefined, true);
        else if (denied) await status('rejected', 'The required checks were denied and did not run.', true);
        else {
          const state = await journal.snapshot();
          failed = state.pendingWrite ? 'An incomplete custom writer was not replayed; inspect the retained workspace.'
            : approvalEndsAt ? 'Custom required checks did not complete with passing receipts.' : 'A custom phase did not report valid evidence; completed handoffs were preserved.';
          throw error;
        }
      } finally { process.removeListener('SIGTERM', stopCustom); }
      return;
    }
    const taskInput = join(brokerDir, 'task.json');
    const resumePhase = spec.resumeFrom && await (async ({ runId, checkpointId }) => {
      if (!/^[a-f0-9-]{36}$/.test(runId) || runId === id) throw new Error('Invalid checkpoint source run');
      const sourceDir = join(dirname(dir), runId);
      const prior = JSON.parse(await readFile(join(sourceDir, 'intent.json'), 'utf8')) as { id: string; spec: RunSpec };
      if (prior.id !== runId || prior.spec.assignmentId !== spec.assignmentId || prior.spec.workspace.base !== spec.workspace.base ||
        prior.spec.workflow !== spec.workflow || JSON.stringify(prior.spec.project) !== JSON.stringify(spec.project)) throw new Error('Stale checkpoint launch intent');
      return loadPhaseCheckpoint(sourceDir, runId, prior.spec, checkpointId);
    })(spec.resumeFrom);
    if (spec.project) await writeFile(taskInput, JSON.stringify({ ...spec.project, workflow: spec.workflow, repairBase: spec.repairBase, resumeNative, resumePhase, runEndsAt }), { flag: 'wx', mode: 0o600 });
    const args = sandboxArgs(spec.workspace.privateRepo, ['node', '/runtime/bin/esf/workflow.mjs'], [
      { host: runtime, guest: '/runtime', readonly: true },
      { host: nodeModules, guest: '/runtime/node_modules', readonly: true },
      { host: endpoint, guest: workerSocket, readonly: true },
      ...(spec.project ? [{ host: taskInput, guest: '/tmp/esf-task.json', readonly: true }] : []),
    ]);
    const child = spawn(bubblewrap, args, { stdio: ['ignore', 'ignore', 'pipe'], env: trustedEnv() });
    const stop = () => child.kill('SIGKILL');
    const suspend = () => { suspended = true; stop(); };
    deadline.addEventListener('abort', stop, { once: true });
    if (spec.project) process.once('SIGTERM', suspend);
    if (testProvider) child.stderr?.on('data', (chunk: Buffer) => { if (log.length < 20) log.push(chunk.toString().slice(0, 4000)); });
    else child.stderr?.resume();
    const code = await new Promise<number | null>((resolve, reject) => child.once('error', reject).once('close', resolve));
    deadline.removeEventListener('abort', stop);
    process.removeListener('SIGTERM', suspend);
    if (suspended && spec.project && spec.workflow === 'b' && approvalEndsAt && nativeRunId && !permitted && !denied) await status('waiting-for-check', undefined, true);
    else if (approvalEndsAt && !permitted && !denied) {
      failed = Date.now() >= approvalEndsAt ? 'Check approval expired. No required checks were run and nothing landed.'
        : 'The worker stopped while waiting for check approval. No required checks were run and nothing landed.';
      throw new Error(failed);
    }
    else if (denied) await status('rejected', denied === 'check' ? 'The required check was denied and was not run.' : 'The design was rejected and the build did not start.', true);
    else if (code === 0 && checkedCommit) await status('verified', undefined, true);
    else {
      if (modelFailure) failed = `The ${modelFailure.role} model request failed. ${modelFailure.detail}`;
      else if (unpinnedNpmTest && failed === `The isolated /${spec.workflow} worker did not return passing evidence`) {
        failed = 'The Tester could not complete verification: npm test is not pinned as a required check in this repository’s .pi/quality.json. To run the suite, add it to the target branch’s required checks, then retry and approve the checks.';
      }
      throw new Error(failed);
    }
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
try {
  if (leaseHeld) {
    const cancelled = await lstat(join(dir, 'cancelled')).then(() => true).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return false;
    });
    if (!cancelled) await main();
  }
}
catch (error) {
  if (testProvider) await writeFile(join(dir, 'diagnostic.log'), `${String(error)}\n${log.join('')}`, { mode: 0o600 }).catch(() => {});
  await status('blocked', failed, true).catch(() => {});
  process.exitCode = 1;
} finally { if (leaseHeld) lease.close(); }
