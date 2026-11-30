import { expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall,
  type Context as PiContext } from '@earendil-works/pi-ai';
import { PiCoreAgent } from '../src/engine/piCoreAgent.js';
import { SessionManager } from '../src/engine/sessionManager.js';
import { SessionStore } from '../src/engine/sessionStore.js';

it('retains tool failures through JSONL restart without replaying the failed operation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-tool-failure-'));
  try {
    const faux = fauxProvider(), models = createModels(); models.setProvider(faux.provider);
    const execute = vi.fn(async () => { throw new Error('Operation failed before any write'); });
    const makeAgent = () => ({ agent: new PiCoreAgent({ models, model: faux.getModel(), systemPrompt: 'pith',
      tools: [{ name: 'write', description: 'Write', parameters: { type: 'object' }, execute }] }), model: 'fake' });
    const store = new SessionStore(root), manager = new SessionManager(store, makeAgent, () => {});
    const session = manager.create();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('write', {}, { id: 'failed-write' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxText('写入失败，尚未完成。')]),
    ]);
    expect(await manager.send(session.id, '执行写入')).toEqual({ error: undefined });
    expect(execute).toHaveBeenCalledOnce();
    const original = fs.readFileSync(path.join(root, `${session.id}.jsonl`));
    expect(store.load(session.id)?.messages.find(message => (message as { role?: string }).role === 'tool'))
      .toMatchObject({ tool_call_id: 'failed-write', isError: true });
    const requests: PiContext[] = [];
    faux.setResponses([async context => {
      requests.push(context);
      return fauxAssistantMessage([fauxText('先前工具失败，不重复写入。')]);
    }]);
    const restarted = new SessionManager(new SessionStore(root), makeAgent, () => {});
    expect(await restarted.send(session.id, '核对先前结果，不要重试')).toEqual({ error: undefined });
    expect(requests).toHaveLength(1);
    expect(requests[0].messages.find(message => message.role === 'toolResult'))
      .toMatchObject({ toolCallId: 'failed-write', isError: true });
    expect(execute).toHaveBeenCalledOnce();
    expect(fs.readFileSync(path.join(root, `${session.id}.jsonl`)).subarray(0, original.length)).toEqual(original);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
