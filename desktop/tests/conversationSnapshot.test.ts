import { describe, expect, it } from 'vitest';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from '@earendil-works/pi-ai';
import { PiCoreAgent } from '../src/engine/piCoreAgent.js';

function setup() {
  const faux = fauxProvider(); const models = createModels(); models.setProvider(faux.provider);
  const agent = new PiCoreAgent({ models, model: faux.getModel() as never, systemPrompt: 'private system instructions',
    tools: [{ name: 'wiki_get', description: 'read', parameters: { type: 'object', properties: { id: { type: 'string' } } },
      execute: async () => ({ rawPayload: 'large source that should stay out of digest input' }) }] });
  return { agent, faux };
}

describe('conversation digest snapshot', () => {
  it('is empty before conversation and after reset', () => {
    const { agent } = setup();
    expect(agent.snapshot()).toBe('');
    agent.restoreHistory([{ role: 'user', content: 'hello' }]);
    expect(agent.snapshot()).toContain('hello');
    agent.reset(); expect(agent.snapshot()).toBe('');
  });

  it('restores the ordered conversation text without system instructions or private reasoning', () => {
    const { agent } = setup();
    agent.restoreHistory([
      { role: 'system', content: 'legacy system instructions' },
      { role: 'user', content: 'turn1-user' },
      { role: 'assistant', content: 'turn1-answer', reasoning_content: 'private reasoning' },
      { role: 'user', content: 'turn2-user' },
      { role: 'assistant', content: 'turn2-answer' },
    ]);
    const before = agent.exportHistory();
    expect(agent.snapshot()).toBe('## User\n\nturn1-user\n\n## Assistant\n\nturn1-answer\n\n## User\n\nturn2-user\n\n## Assistant\n\nturn2-answer');
    expect(agent.exportHistory()).toEqual(before);
  });

  it('retains tool names and arguments, omitting raw results and empty assistant sections', () => {
    const { agent } = setup();
    agent.restoreHistory([
      { role: 'user', content: 'read notes' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'read', type: 'function',
        function: { name: 'wiki_get', arguments: '{"id":"note"}' } }] },
      { role: 'tool', tool_call_id: 'read', content: '{"hugePayload":"private raw data"}' },
    ]);
    expect(agent.snapshot()).toBe('## User\n\nread notes\n\n### Tool: wiki_get\n\n```json\n{"id":"note"}\n```');
    expect(agent.exportHistory()).toContainEqual(expect.objectContaining({ role: 'tool', content: expect.stringContaining('hugePayload') }));
  });

  it('uses the same contract after a real pi tool turn and after reopening its history', async () => {
    const { agent, faux } = setup();
    faux.setResponses([
      fauxAssistantMessage([fauxThinking('private reasoning'), fauxText('Reading the note'), fauxToolCall('wiki_get', { id: 'note' }, { id: 'read' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxText('The note describes the project.')]),
    ]);
    await agent.send('Summarize note');
    const snapshot = agent.snapshot();
    expect(snapshot).toContain('## Assistant\n\nReading the note');
    expect(snapshot).toContain('### Tool: wiki_get');
    expect(snapshot).toContain('{"id":"note"}');
    expect(snapshot).toContain('The note describes the project.');
    expect(snapshot).not.toMatch(/private reasoning|rawPayload|system instructions/);
    const reopened = setup().agent; reopened.restoreHistory(JSON.parse(JSON.stringify(agent.exportHistory())));
    expect(reopened.snapshot()).toBe(snapshot);
  });
});
