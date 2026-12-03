import { readFileSync } from 'node:fs';
import type { RunSpec } from '../src/contracts.js';
import { workerFileAllowed } from './tool-scope.js';
import { gitInspection, inspectChanges } from './git-inspection.js';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { BrokerModel } from '../src/execution/provider-access.js';
import { broker } from '../src/execution/worker-wire.js';
import { Type } from 'typebox';

export default async function provider(pi: ExtensionAPI) {
  const project = (() => { try { return JSON.parse(readFileSync('/tmp/esf-task.json', 'utf8')) as RunSpec['project'] & { workflow: RunSpec['workflow'] }; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return undefined; } })();
  const role = process.env.ESF_ROLE;
  const guarded = !!project && (role === 'builder' || role === 'tester');
  const canInspect = !!project && (guarded || role === 'reviewer');
  if (canInspect) pi.registerTool({ name: 'esf_inspect_changes', label: 'Inspect repository changes',
    description: 'Read working-tree status, whitespace findings and the diff against HEAD for the assigned checkout. No shell command or approval is needed.',
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute(_id, _params, signal) {
      return { content: [{ type: 'text', text: await inspectChanges('/workspace', signal) }], details: {} };
    },
  });
  const format = (result: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(result) }], details: {} });
  if (guarded) {
    pi.registerTool({ name: 'esf_http', label: 'Request HTTP access',
      description: 'Read a bounded unauthenticated HTTP response through ESF. Requires a grant for the exact origin and method; no raw egress or redirects.',
      parameters: Type.Object({ url: Type.String(), method: Type.Union([Type.Literal('GET'), Type.Literal('HEAD')]), reason: Type.String() }),
      async execute(_id, params, signal) { return format(await broker({ ...params, kind: 'access-http', role }, signal)); },
    });
    pi.registerTool({ name: 'esf_connect', label: 'Request TCP reachability check',
      description: 'Ask ESF to test TCP reachability for one host and port. Requires its own destination grant, returns reachable/unreachable, and sends no data.',
      parameters: Type.Object({ host: Type.String(), port: Type.Integer(), reason: Type.String() }),
      async execute(_id, params, signal) { return format(await broker({ ...params, kind: 'access-connect', role }, signal)); },
    });
    pi.registerTool({ name: 'esf_env_check', label: 'Request test credentials for check',
      description: 'Run a pinned quality check with only named credentials from .env.test, .env or esf:<name>.env. Returns pass/fail only, never values or command output. File mode uses ESF_DOTENV_FILE.',
      parameters: Type.Object({ check: Type.String(), source: Type.String(), keys: Type.Array(Type.String()),
        accessMode: Type.Union([Type.Literal('command'), Type.Literal('file')]), reason: Type.String() }),
      async execute(_id, params, signal) { return format(await broker({ ...params, kind: 'access-env', role }, signal)); },
    });
  }
  const boundary = (next: 'tool' | 'model', signal?: AbortSignal) => project
    ? broker<{ interrupt: boolean; instructions: string[] }>({ kind: 'agent-boundary', role, next }, signal)
    : Promise.resolve({ interrupt: false, instructions: [] });
  const capabilities = await broker<BrokerModel>({ kind: 'capabilities' });
  pi.registerProvider('esf', {
    api: 'esf-unix', baseUrl: 'http://127.0.0.1', apiKey: 'ipc-only',
    models: [{ id: 'fixture', name: 'ESF pinned model', ...capabilities, input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      void boundary('model', options?.signal).then(({ instructions }) => {
        const messages = instructions.length ? [...context.messages, { role: 'user',
          content: `Operator intervention (within the approved scope):\n${instructions.join('\n')}`, timestamp: Date.now() }] : context.messages;
        const scope = project ? `\n\nESF workspace policy: read the pinned checkout at /workspace. No web or documentation lookup is available. Use the files in this checkout; do not emit a Get-Docs request for external documentation. Use these exact read-only Git commands (one at a time, no pipes or shell operators): ${gitInspection.join('; ')}.${canInspect ? ' Prefer esf_inspect_changes for a complete status, whitespace and diff inspection in one call.' : ''}${role === 'reviewer' ? ' Do not run quality commands or commit; the workflow handles those after review. For each reviewed acceptance criterion, report the evidence or what is missing. On failure include an issues array; each issue needs a stable id, a description of the defect, and actionable details. Never claim a pass without inspecting the evidence.' : ''}` : '';
        return broker<AssistantMessage>({ kind: 'model', role, systemPrompt: `${context.systemPrompt ?? ''}${scope}`, messages, tools: context.tools }, options?.signal);
      }).then((response) => {
        const message = { ...response, api: model.api, provider: model.provider, model: model.id };
        stream.push({ type: 'start', partial: message });
        stream.push({ type: 'done', reason: response.stopReason === 'toolUse' ? 'toolUse' : 'stop', message });
        stream.end(message);
      }).catch(() => {
        const error: AssistantMessage = { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
          timestamp: Date.now(), stopReason: 'error', errorMessage: 'The pinned ESF model request failed',
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
        stream.push({ type: 'error', reason: 'error', error });
        stream.end(error);
      });
      return stream;
    },
  });
  const calls = new Map<string, { at: number; label: string }>();
  pi.on('tool_call', async (event) => {
    const { path, command } = event.input as { path?: string; command?: string };
    if ((await boundary('tool')).interrupt) return { block: true, reason: 'An operator instruction is queued. Reconsider this tool after your next model turn.' };
    let allowed = false;
    if (canInspect && event.toolName === 'esf_inspect_changes' || guarded && ['esf_http', 'esf_connect', 'esf_env_check'].includes(event.toolName)) {
      allowed = true;
    } else if (project && event.toolName === 'bash' && command) {
      allowed = gitInspection.includes(command);
      if (!allowed && project.workflow !== 'b' && ['builder', 'tester'].includes(role ?? '') && project.required.some((name) => project.commands[name] === command)) {
        allowed = await broker<boolean>({ kind: 'before-check', nativeRunId: process.env.ESF_NATIVE_RUN_ID });
      }
    } else if (!(role === 'reviewer' && event.toolName !== 'read')) {
      const isDraft = typeof path === 'string' && /^(?:\/workspace\/)?acache\/esf-design\//.test(path);
      const protectedArtifact = typeof path === 'string' && /(?:^|\/)acache\/(?:workflow-runs|esf-design)(?:\/|$)/.test(path);
      if (event.toolName === 'read' || (role === 'designer' ? isDraft : !protectedArtifact)) allowed = await workerFileAllowed('/workspace', event.toolName, path, !project);
    }
    if (!allowed) {
      const reason = project && event.toolName === 'bash' && role === 'reviewer'
        ? `Use esf_inspect_changes to read status, whitespace findings, and diff together. Reviewer shell access is limited to these exact commands: ${gitInspection.join('; ')}`
        : 'This tool or path is outside the assigned role or repo scope';
      if (project) await broker({ kind: 'agent-tool', role, label: `${event.toolName}: ${command ?? path ?? ''}`, failed: true, output: reason }).catch(() => {});
      return { block: true, reason };
    }
    if (project) calls.set(event.toolCallId, { at: Date.now(), label: `${event.toolName}: ${command ?? path ?? ''}` });
  });
  pi.on('tool_result', async (event) => {
    const call = calls.get(event.toolCallId);
    if (!project || !call) return;
    calls.delete(event.toolCallId);
    const output = event.toolName === 'bash' ? event.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n').slice(-1200) : undefined;
    await broker({ kind: 'agent-tool', role, label: call.label, durationMs: Date.now() - call.at, failed: event.isError, output }).catch(() => {});
  });
}
