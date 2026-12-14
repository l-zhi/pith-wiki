import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { previewConfigFile } from '@core/config.js';
import { buildConverterPipeline, EmptyConversionError, type Converter } from '@core/wiki/converters/index.js';
import { LibraryService } from '@core/wiki/library.js';
import { processJob } from '@core/wiki/queue/processJob.js';
import { readParsedSource } from '@core/wiki/queue/parsedSource.js';
import { hasPhysicalPages, sourcePdfPages } from '@core/wiki/sourceAnchor.js';
import type { HydrationService } from '@core/wiki/hydration.js';
import { requiresVisualConsent, visualTarget, toPayload, type Draft } from '../src/renderer/src/views/settingsDraft.js';
import { textPdf } from '../../tests/fixtures/pdf.js';
import { visualConverters } from '../src/engine/visualImport.js';
import { approvedVisionRoute, createVisionReader, type VisionReader } from '../src/engine/visualModel.js';

// Replace fixed-length placeholder streams with inline RGB images, preserving xref offsets.
function scanPdf(pages: string[]): Buffer {
  const marker = 'SCAN'.repeat(32);
  const pdf = textPdf(pages.map(p => p === 'scan' ? marker : p)).toString('ascii');
  const image = 'q 500 0 0 650 50 50 cm BI /W 2 /H 2 /CS /RGB /BPC 8 /F /AHx ID FF000000FF000000FFFFFFFF> EI Q';
  return Buffer.from(pdf.replace(/^BT .*SCAN.* ET$/gm, stream => image.padEnd(stream.length)));
}

const canvas = createCanvas(120, 100);
canvas.getContext('2d').fillRect(30, 30, 60, 50);
const input = { filePath: 'image.png', bytes: canvas.toBuffer('image/png') };
const response = { text: 'Quarter 2', description: 'Upward trend' };
function model(mode: VisionReader['mode'] = 'auto') {
  return { mode, version: '1-fixture', read: vi.fn(async (_jpeg: Buffer) => response) };
}
function localOCR(content: string, confidence = 1): Converter {
  return { name: 'test-ocr', extensions: ['.png'], validateInput: async () => {},
    convert: vi.fn(async () => {
      if (!content) throw new EmptyConversionError('blank');
      return { content, meta: { image: { width: 800, height: 800, lines: [{ confidence, box: [0, 0, 1, 1] }] } } };
    }) };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('image import', () => {
  it('prefers readable OCR and keeps preview offline even with vision-first enabled', async () => {
    const reader = model();
    const local = localOCR('long readable document');
    const [image] = visualConverters(local, reader);
    expect((await image.wikiVariant!.convert(input, {})).content).toBe('long readable document');
    expect(reader.read).not.toHaveBeenCalled();
    const direct = model('vision');
    const [first] = visualConverters(local, direct);
    await first.convert(input, {});
    expect(direct.read).not.toHaveBeenCalled();
    await first.wikiVariant!.convert(input, {});
    expect(local.convert).toHaveBeenCalledTimes(2);
    expect(direct.read).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, localOCR(''), localOCR('tiny'), localOCR('uncertain enough to escalate', 0.2)])(
    'supports missing, empty, sparse or uncertain local OCR (%#)', async local => {
      const reader = model();
      const [image] = visualConverters(local, reader);
      const result = await image.wikiVariant!.convert(input, {});
      expect(result).toMatchObject({ content: response.text, meta: { visualNotes: response.description } });
      expect(reader.read).toHaveBeenCalledWith(expect.any(Buffer), expect.anything());
      expect(reader.read.mock.calls[0][0].readUInt16BE()).toBe(0xffd8);
    });

  it('validates and recognizes a JPEG even if the native component is unavailable', async () => {
    const reader = model();
    const unavailable = async () => { throw new Error('component unavailable'); };
    const local = { ...localOCR(''), validateInput: unavailable, convert: unavailable };
    const image = visualConverters(local, reader)[0].wikiVariant!;
    const jpeg = { bytes: await canvas.encode('jpeg'), filePath: 'sample.jpg' };
    await image.validateInput!(jpeg, {});
    expect((await image.convert(jpeg, {})).content).toBe(response.text);
    expect(reader.read).toHaveBeenCalledTimes(1);
    local.validateInput = async () => { throw new EmptyConversionError('invalid pixels'); };
    await expect(image.validateInput!(jpeg, {})).rejects.toThrow('invalid pixels');
  });

  it('does not send corrupt images, revoked sources or cancelled work', async () => {
    const reader = model();
    const converter = visualConverters(undefined, reader)[0].wikiVariant!;
    await expect(converter.convert({ ...input, bytes: input.bytes.subarray(0, -2) }, {})).rejects.toThrow();
    await expect(converter.convert(input, { assertCurrent() { throw new Error('revoked'); } })).rejects.toThrow('revoked');
    await expect(converter.convert(input, { signal: AbortSignal.abort() })).rejects.toThrow();
    expect(reader.read).not.toHaveBeenCalled();
  });

  it('keeps the original and transcription, separates notes, reuses cache and isolates source jobs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-image-job-'));
    try {
      const wikiRoot = path.join(dir, 'wiki');
      const file = path.join(dir, input.filePath);
      fs.writeFileSync(file, input.bytes);
      fs.mkdirSync(wikiRoot);
      const reader = model('vision');
      const { registry, cache } = buildConverterPipeline({ wikiRoot, cacheConverted: true,
        extras: visualConverters(localOCR('offline transcription'), reader) });
      const hydrate = vi.fn(async () => { throw new Error('offline'); });
      const onParsed = vi.fn(), onOriginal = vi.fn();
      const ctx = { collection: 'work', force: false, converterRegistry: registry, cache,
        library: new LibraryService(wikiRoot), hydrator: { hydrate } as unknown as HydrationService,
        existingEntries: [], existingPaths: new Set<string>(), claimedIds: new Set<string>(), onParsed, onOriginal };
      await processJob(file, { ...ctx, processing: 'source' });
      expect(reader.read).not.toHaveBeenCalled();
      expect(hydrate).not.toHaveBeenCalled();
      const retained = onParsed.mock.calls[0][0];
      expect(readParsedSource(wikiRoot, retained)).toBe('offline transcription');
      await processJob(file, { ...ctx, wikiRequestedAt: new Date().toISOString(), parsedSource: retained });
      expect(reader.read).not.toHaveBeenCalled();
      for (let i = 0; i < 2; i++) {
        const result = await processJob(file, ctx);
        expect(result).toMatchObject({ status: 'failed', reason: expect.stringContaining('offline') });
        expect(hydrate).toHaveBeenLastCalledWith(expect.objectContaining({ rawContent: response.text, visualNotes: response.description }));
        expect(readParsedSource(wikiRoot, onParsed.mock.calls.at(-1)![0])).toBe(response.text);
      }
      expect(reader.read).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(onOriginal.mock.calls[0][0].cachePath)).toEqual(input.bytes);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('scan pages', () => {
  it('recognizes only inline scans and preserves numbering, empty pages and literal text', async () => {
    const reader = model();
    const pdf = visualConverters(undefined, reader)[1].wikiVariant!;
    const result = await pdf.convert({ filePath: 'mix.pdf', bytes: scanPdf(['one', 'scan', '', 'four']) }, {});
    expect(reader.read).toHaveBeenCalledTimes(1);
    expect(result.content.split('\n\f\n').map(p => p.trim())).toEqual(['one', response.text, '', 'four']);
    expect(result.meta?.visualNotes).toBe('Page 2: Upward trend');
    expect(hasPhysicalPages(pdf.name, pdf.version)).toBe(true);
    expect(sourcePdfPages(result.content)).toHaveLength(4);
  });

  it('preserves a local-only mixed document even if a scan has no words', async () => {
    const pdf = visualConverters(localOCR(''))[1];
    const result = await pdf.convert({ bytes: scanPdf(['one', 'scan', 'three']), filePath: 'plain.pdf' }, {});
    expect(result.content.split('\f').map(p => p.trim())).toEqual(['one', '', 'three']);
  });

  it('checks the scan cap before any model call', async () => {
    const reader = model();
    const pdf = visualConverters(undefined, reader)[1].wikiVariant!;
    const bytes = scanPdf(Array(31).fill('scan'));
    await expect(pdf.convert({ filePath: 'book.pdf', bytes }, {})).rejects.toThrow('30');
    expect(reader.read).not.toHaveBeenCalled();
  });
});

describe('vision destination approval', () => {
  const wiki = { model: 'deepseek-flash', baseURL: 'https://api.deepseek.com', apiKey: 'fixture' };
  const separate = { model: 'other-vl', baseURL: 'http://127.0.0.1:9991/v1', apiKey: 'fixture' };
  function config() {
    return previewConfigFile({ providers: { wiki, separate }, activeProvider: 'separate', hydrationProvider: 'wiki',
      visualParsing: { mode: 'auto', provider: '', baseURL: wiki.baseURL, model: wiki.model },
      readOnly: true, securityRulesFiles: [] }, { activeProvider: 'separate' });
  }

  it('keeps destination approval tied to the current draft and supports opt-out', () => {
    const d: Draft = { activeProvider: 'chat', hydrationProvider: 'wiki', expectedRevision: 'fixture',
      wikiMcpEnabled: false, notifications: { enabled: false, sound: false }, readOnly: false, reviewProvider: '',
      providers: [{ name: 'wiki', kind: 'openai', baseURL: wiki.baseURL, model: wiki.model,
        supportsJsonMode: true, newApiKey: '' }], watchDirs: [] };
    expect(toPayload(d).visualParsing).toBeNull();
    d.visualParsing = { mode: 'auto', provider: '', baseURL: '', model: '' };
    expect(requiresVisualConsent(d)).toBe(true);
    Object.assign(d.visualParsing, visualTarget(d));
    expect(requiresVisualConsent(d)).toBe(false);
    d.providers[0].model = 'changed';
    expect(requiresVisualConsent(d)).toBe(true);
    d.providers[0].baseURL = 'http://example.org';
    expect(visualTarget(d)).toBeUndefined();
  });

  it('follows Wiki, fails closed after a destination change or unsupported DeepSeek model', () => {
    const c = config();
    expect(createVisionReader({ ...c, visualParsing: undefined })).toBeUndefined();
    expect(approvedVisionRoute(c)?.model).toBe(wiki.model);
    expect(() => approvedVisionRoute({ ...c, hydrationProvider: 'separate' })).toThrow('重新确认');
    c.providers.wiki.model = c.visualParsing!.model = 'deepseek-chat';
    expect(() => approvedVisionRoute(c)).toThrow('Flash');
  });

  it('uses the selected API with a single sanitized failure and no redirects', async () => {
    const c = config();
    c.visualParsing = { mode: 'vision', provider: 'separate', model: separate.model, baseURL: separate.baseURL };
    const reader = createVisionReader(c)!;
    const request = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(response) } }],
    }), { headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', request);
    const bytes = await canvas.encode('jpeg');
    expect(await reader.read(bytes, {})).toEqual(response);
    const [url, init] = request.mock.calls[0];
    expect(String(url)).toBe(separate.baseURL + '/chat/completions');
    expect(init?.redirect).toBe('error');
    const body = JSON.parse(String(init?.body));
    expect(body.model).toBe(separate.model);
    expect(body.messages[0].content[1].image_url.url).toBe('data:image/jpeg;base64,' + bytes.toString('base64'));
    request.mockResolvedValueOnce(new Response('sensitive-provider-details', { status: 500 }));
    await expect(reader.read(bytes, {})).rejects.toThrow(/^视觉解析未完成/);
    expect(request).toHaveBeenCalledTimes(2);
  });
});
