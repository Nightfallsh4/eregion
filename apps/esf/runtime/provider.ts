import { existsSync } from 'node:fs';
import { workerFileAllowed } from './tool-scope.js';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { BrokerModel } from '../src/execution/provider-access.js';
import { broker } from '../src/execution/worker-wire.js';

export default async function provider(pi: ExtensionAPI) {
  const capabilities = await broker<BrokerModel>({ kind: 'capabilities' });
  pi.registerProvider('esf', {
    api: 'esf-unix', baseUrl: 'http://127.0.0.1', apiKey: 'ipc-only',
    models: [{ id: 'fixture', name: 'ESF pinned model', ...capabilities, input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      void broker<AssistantMessage>({ kind: 'model', messages: context.messages }, options?.signal).then((response) => {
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
  const fixture = !existsSync('/tmp/esf-task.json');
  pi.on('tool_call', async (event) => {
    const { path } = event.input as { path?: string };
    if (!await workerFileAllowed('/workspace', event.toolName, path, fixture)) {
      return { block: true, reason: fixture ? 'This demo only permits Builder tools on status.txt' : 'This tool or path is outside the assigned repo file scope' };
    }
  });
}
