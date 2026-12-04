import { expect, it } from 'vitest';
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { DEFAULT_MAX_CONTEXT_TOKENS, type Config } from '../../src/config.js';
import { resolvePiModels } from '../../src/llm/piAiTransport.js';
import { PiCoreAgent } from '../src/engine/piCoreAgent.js';
import { ContextBudgetError } from '../src/engine/conversationContext.js';

it.each([false, true])('handles large tool results with the new default while retaining known smaller windows (small=%s)', async small => {
  expect(DEFAULT_MAX_CONTEXT_TOKENS).toBe(512_000);
  const config = { baseURL: 'https://unused.invalid/v1', model: 'test', maxContextTokens: DEFAULT_MAX_CONTEXT_TOKENS } as Config;
  const compatible = await resolvePiModels(config);
  const faux = fauxProvider(); const models = createModels(); models.setProvider(faux.provider);
  const agent = new PiCoreAgent({ models,
    model: { ...faux.getModel(), maxTokens: compatible.model.maxTokens, contextWindow: small ? 256000 : compatible.model.contextWindow },
    systemPrompt: 'pith', tools: [{ name: 'wiki_list', description: 'List metadata', parameters: { type: 'object', properties: {} },
      execute: async () => ({ ok: true, items: [{ summary: 'x'.repeat(160000) }] }) }],
  });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('wiki_list', {}, { id: 'first' }), fauxToolCall('wiki_list', {}, { id: 'second' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('已读取两批结果')]),
  ]);
  if (small) await expect(agent.send('查看资料')).rejects.toThrow(ContextBudgetError);
  else expect(await agent.send('查看资料')).toBe('已读取两批结果');
  expect(agent.exportHistory().filter(message => message !== null && typeof message === 'object' &&
    'role' in message && message.role === 'tool')).toHaveLength(2);
});
