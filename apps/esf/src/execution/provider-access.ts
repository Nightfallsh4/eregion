import { ModelRuntime, SettingsManager, getAgentDir } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage, AssistantMessageEvent, Context, Model, Usage } from '@earendil-works/pi-ai';
import { join } from 'node:path';
import { providerCompletion } from './model-request.js';

export type BrokerModel = Pick<Model<string>, 'reasoning' | 'contextWindow' | 'maxTokens'>;
export type DemoModel = {
  capabilities: BrokerModel;
  complete(context: Context, signal: AbortSignal): Promise<AssistantMessage>;
  stream?(context: Context, signal: AbortSignal, onEvent: (event: AssistantMessageEvent) => Promise<void>): Promise<AssistantMessage>;
};

/** The sandbox does not choose the provider, destination, headers, or authentication. */
export async function operatorModel(selection: string, cwd: string, observeAttempt?: (usage: Usage | undefined, elapsedMs: number) => void): Promise<DemoModel> {
  const agentDir = getAgentDir();
  const settings = SettingsManager.create(cwd, agentDir);
  const [provider, ...id] = (selection || `${settings.getDefaultProvider() ?? ''}/${settings.getDefaultModel() ?? ''}`).split('/');
  if (!provider || !id.join('/')) throw new Error('Choose a signed-in Pi model with --model <provider/id>');
  const runtime = await ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: join(agentDir, 'models.json') });
  const model = runtime.getModel(provider, id.join('/'));
  if (!model || !runtime.hasConfiguredAuth(provider)) throw new Error('The selected Pi model is unavailable or lacks a sign-in');
  return {
    capabilities: { reasoning: model.reasoning, contextWindow: model.contextWindow, maxTokens: Math.min(4096, model.maxTokens) },
    async complete(context, signal) {
      return providerCompletion(async () => {
        const start = performance.now();
        let usage: Usage | undefined;
        try {
          const result = await runtime.completeSimple(model, context, { signal, maxTokens: Math.min(4096, model.maxTokens) });
          if (result.usage.totalTokens > 0 || (result.stopReason !== 'error' && result.stopReason !== 'aborted')) usage = result.usage;
          return result;
        } finally {
          observeAttempt?.(usage, performance.now() - start);
        }
      }, signal);
    },
    async stream(context, signal, onEvent) {
      return providerCompletion(async () => {
        const start = performance.now();
        let usage: Usage | undefined;
        try {
          const response = runtime.streamSimple(model, context, { signal, maxTokens: Math.min(4096, model.maxTokens) });
          for await (const event of response) await onEvent(event);
          const result = await response.result();
          if (result.usage.totalTokens > 0 || (result.stopReason !== 'error' && result.stopReason !== 'aborted')) usage = result.usage;
          return result;
        } finally {
          observeAttempt?.(usage, performance.now() - start);
        }
      }, signal);
    },
  };
}
