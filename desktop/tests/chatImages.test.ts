import { describe, expect, it, vi } from 'vitest';
import { createModels, fauxAssistantMessage, fauxProvider, type Api, type Context, type Model } from '@earendil-works/pi-ai';
import type { ChatImage } from '@core/llm/chatImages.js';
import type { Config } from '@core/config.js';
import { resolvePiModels } from '@core/llm/piAiTransport.js';
import { compilePresets, Sanitizer } from '@core/security/index.js';
import { createStreamRestorer } from '@core/security/streamRestore.js';
import { PiCoreAgent } from '../src/engine/piCoreAgent.js';
import { deriveDisplay } from '../src/engine/sessionManager.js';

const PHONE = '13800138000';

describe('chat image attachments', () => {
  const image: ChatImage = {
    mimeType: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRkcAAAAASUVORK5CYII=',
  };

  it.each([
    ['https://api.deepseek.com', 'deepseek-flash', ['text', 'image']],
    ['https://api.deepseek.com/v1/', 'deepseek-v4-flash', ['text', 'image']],
    ['https://api.deepseek.com/v1', 'deepseek-v4-flash-vision-exp', ['text', 'image']],
    ['https://api.deepseek.com/v1', 'deepseek-chat', ['text']],
    ['https://api.deepseek.com/v1', 'deepseek-v4-pro', ['text']],
    ['https://api.deepseek.com/anthropic', 'deepseek-flash', ['text']],
    ['https://api.deepseek.com.example.test/v1', 'deepseek-flash', ['text']],
  ] as const)('recognizes image capability for %s and %s', async (baseURL, model, input) => {
    const runtime = await resolvePiModels({ baseURL, model, apiKey: 'fixture' } as Config);
    expect(runtime.model.input).toEqual(input);
    expect(runtime.model.id).toBe(model);
  });

  it('sends official DeepSeek Flash an image_url content block through the configured API', async () => {
    const fetch = vi.fn(async (_url, options) => {
      const body = JSON.parse(options.body);
      expect(body.model).toBe('deepseek-flash');
      expect(body.messages.at(-1)).toEqual({ role: 'user', content: [
        { type: 'text', text: 'Describe this screenshot' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${image.data}` } },
      ] });
      const chunk = (delta: object, reason: string | null) => JSON.stringify({
        id: 'fixture', object: 'chat.completion.chunk', created: 0, model: 'deepseek-flash',
        choices: [{ index: 0, delta, finish_reason: reason }],
      });
      return new Response(`data: ${chunk({ role: 'assistant', content: 'Received' }, null)}\n\ndata: ${chunk({}, 'stop')}\n\ndata: [DONE]\n\n`,
        { headers: { 'Content-Type': 'text/event-stream' } });
    });
    vi.stubGlobal('fetch', fetch);
    try {
      const runtime = await resolvePiModels({ baseURL: 'https://api.deepseek.com/v1', model: 'deepseek-flash', apiKey: 'fixture' } as Config);
      const agent = new PiCoreAgent({ models: runtime.models, model: runtime.model as Model<Api>, apiKey: 'fixture',
        customEndpoint: runtime.custom, tools: [], systemPrompt: 'Fixture' });
      await expect(agent.send('Describe this screenshot', { images: [image] })).resolves.toBe('Received');
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it.each(['vision', 'ocr'] as const)('sends the intended input in %s mode and retains the image on reload', async mode => {
    const faux = fauxProvider({ models: [{ id: 'fixture-images', input: mode === 'vision' ? ['text', 'image'] : ['text'] }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const recognizeImage = vi.fn(async () => `OCR fixture ${PHONE}`);
    const sanitizer = new Sanitizer(
      compilePresets({ phone: 'mask', idCard: 'off', bankCard: 'off', email: 'off', apiKey: 'off' }),
    );
    const security = {
      maskText: (text: string) => sanitizer.sanitize(text).text,
      restoreText: (text: string) => sanitizer.restore(text).text,
      createRestorer: () => createStreamRestorer(sanitizer),
    };
    const makeAgent = () => new PiCoreAgent({ models, model: faux.getModel() as Model<Api>,
      systemPrompt: 'Fixture', tools: [], recognizeImage, security });
    const requests: Context[] = [];
    const respond = (context: Context) => { requests.push(context); return fauxAssistantMessage('Received'); };
    faux.setResponses([respond, respond]);
    const agent = makeAgent();
    expect(await agent.send('', { images: [image] })).toBe('Received');
    const firstRequest = JSON.stringify(requests[0]);
    if (mode === 'vision') {
      expect(requests[0].messages.at(-1)).toMatchObject({ role: 'user', content: [{ type: 'image', ...image }] });
      expect(recognizeImage).not.toHaveBeenCalled();
    } else {
      expect(firstRequest).toContain('OCR fixture');
      expect(firstRequest).not.toContain(PHONE);
      expect(firstRequest).not.toContain(image.data);
      expect(firstRequest).not.toContain('"imageText"');
      expect(recognizeImage).toHaveBeenCalledTimes(1);
    }
    const history = agent.exportHistory();
    expect(deriveDisplay(history)[0]).toEqual({ role: 'user', text: '', images: [image] });
    const reloaded = makeAgent();
    reloaded.restoreHistory(history);
    expect(reloaded.exportHistory()).toEqual(history);
    await reloaded.send('Follow-up');
    expect(JSON.stringify(requests[1])).not.toContain(image.data);
  });
});
