import type { DemoModel } from '../../src/execution/provider-access.js';

export function fixtureProvider(): DemoModel {
  return {
    capabilities: { reasoning: false, contextWindow: 16000, maxTokens: 2048 },
    async complete(context) {
      const usedTool = context.messages.some((message) => message.role === 'toolResult');
      return {
        role: 'assistant', api: 'esf-unix', provider: 'esf', model: 'fixture', timestamp: Date.now(),
        stopReason: usedTool ? 'stop' : 'toolUse',
        content: usedTool ? [{ type: 'text', text: 'Changed status.txt from Ready to Available.' }]
          : [{ type: 'toolCall', id: 'fixture-change-1', name: 'write', arguments: { path: 'status.txt', content: 'Available\n' } }],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
    },
  };
}
