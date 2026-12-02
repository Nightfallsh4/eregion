import { ModelRuntime, SettingsManager, getAgentDir } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage, Context, Model } from '@earendil-works/pi-ai';
import { join } from 'node:path';

export type BrokerModel = Pick<Model<string>, 'reasoning' | 'contextWindow' | 'maxTokens'>;
export type DemoModel = { capabilities: BrokerModel; complete(context: Context, signal: AbortSignal): Promise<AssistantMessage> };

/** The sandbox does not choose the provider, destination, headers, or authentication. */
export async function operatorModel(selection: string, cwd: string): Promise<DemoModel> {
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
      const response = await runtime.completeSimple(model, context, { signal, maxTokens: Math.min(4096, model.maxTokens) });
      if (response.stopReason === 'error' || response.stopReason === 'aborted') throw new Error('Pi provider request did not complete');
      return response;
    },
  };
}
