import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { LibraryService } from '../../src/wiki/library.js';
import { ScheduledOutputAgent } from '../src/engine/scheduledOutputAgent.js';
import type { AgentLike } from '../src/engine/sessionManager.js';

it.each(['before', 'during'] as const)('does not publish scheduled output when cancelled %s the model turn', async when => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-scheduled-cancel-')));
  try {
    const output = path.join(root, 'output'); fs.mkdirSync(output);
    const oldFile = path.join(output, 'old.md'), oldBytes = Buffer.from('# Old report\r\nKeep original bytes.\r\n');
    fs.writeFileSync(oldFile, oldBytes);
    const controller = new AbortController(), history: unknown[] = [];
    const send = vi.fn(async (text: string, opts: Parameters<AgentLike['send']>[1]) => {
      controller.abort();
      const answer = 'Late model answer, not a completed scheduled report.';
      history.push({ role: 'user', content: text }, { role: 'assistant', content: answer });
      opts.events?.onAssistantText?.({ text: answer, final: true });
      return answer;
    });
    const agent: AgentLike = { send, exportHistory: () => history, restoreHistory: () => {} };
    const library = new LibraryService(root, { persist: false });
    const wrapper = new ScheduledOutputAgent(agent, library, { taskId: 'daily', subpath: 'daily' });
    const onAssistantText = vi.fn(), onToolRound = vi.fn();
    if (when === 'before') controller.abort();
    await expect(wrapper.send('Create a report', { signal: controller.signal, events: { onAssistantText, onToolRound } }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(send).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
    expect(fs.readdirSync(output)).toEqual(['old.md']);
    expect(fs.readFileSync(oldFile)).toEqual(oldBytes);
    expect(onAssistantText).not.toHaveBeenCalled();
    expect(onToolRound).not.toHaveBeenCalled();
    expect(wrapper.exportHistory()).toEqual(history);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
