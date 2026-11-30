import { beforeEach, expect, it, vi } from 'vitest';
const mock = vi.hoisted(() => ({ getText: vi.fn(), destroy: vi.fn() }));
vi.mock('pdf-parse', () => ({ PDFParse: class { getText = mock.getText; destroy = mock.destroy; } }));
import { pdfParseConverter } from '../src/wiki/converters/builtin/pdf.js';
beforeEach(() => { mock.getText.mockReset(); mock.destroy.mockReset().mockResolvedValue(undefined); });

it('uses only complete ordered physical page results and never falls back to guessed joined text', async () => {
  for (const result of [
    { total: 3, pages: [{ num: 1, text: 'one' }, { num: 3, text: 'three' }], text: 'fallback' },
    { total: 2, pages: [{ num: 2, text: 'two' }, { num: 1, text: 'one' }] },
    { total: 1, pages: [{ num: 1, text: null }] },
  ]) {
    mock.getText.mockResolvedValueOnce(result);
    await expect(pdfParseConverter.convert({ filePath: '/fixture.pdf', bytes: Buffer.alloc(0) }, {})).rejects.toThrow('incomplete');
  }
  expect(mock.destroy).toHaveBeenCalledTimes(3);
});

it('normalizes form-feed in page text so only real PDF boundaries introduce a page break', async () => {
  mock.getText.mockResolvedValue({ total: 2, pages: [{ num: 1, text: 'one\fnot a page' }, { num: 2, text: '' }] });
  const result = await pdfParseConverter.convert({ filePath: '/fixture.pdf', bytes: Buffer.alloc(0) }, {});
  expect(result.content).toBe('one\nnot a page\n\f\n'); expect(result.meta?.pages).toBe(2);
});

it('rejects a late extraction after cancellation and waits for parser cleanup', async () => {
  const controller = new AbortController(); let extracted!: (value: unknown) => void, released!: () => void;
  mock.getText.mockReturnValue(new Promise(resolve => { extracted = resolve; }));
  mock.destroy.mockReturnValue(new Promise<void>(resolve => { released = resolve; }));
  let settled = false;
  const operation = pdfParseConverter.convert({ filePath: '/fixture.pdf', bytes: Buffer.alloc(0) }, { signal: controller.signal });
  const checked = expect(operation).rejects.toThrow(); void operation.catch(() => { settled = true; });
  controller.abort(); extracted({ total: 1, pages: [{ num: 1, text: 'late' }] });
  await vi.waitFor(() => expect(mock.destroy).toHaveBeenCalledOnce());
  expect(settled).toBe(false); released(); await checked;
});
