import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { enqueueFromWatch } from '../src/wiki/queue/watcher.js';
import { runQueue } from '../src/wiki/queue/runner.js';
import { listSourceDocuments, readSourceDocument } from '../src/wiki/sourceDocuments.js';
import { emlMailparserConverter, htmlTurndownConverter } from '../src/wiki/converters/index.js';
import type { HydrationService } from '../src/wiki/hydration.js';

// Resolve the ZIP writer already shipped with the DOCX parser; no new runtime dependency.
const require = createRequire(import.meta.url);
const JSZip = createRequire(require.resolve('mammoth'))('jszip');
async function docx(text: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file('word/document.xml', `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}

const encryptedMail = (type: string) => Buffer.from(`From: reader@example.test\r\nSubject: Private mail\r\nMIME-Version: 1.0\r\nContent-Type: ${type}\r\nContent-Transfer-Encoding: base64\r\n\r\nY2lwaGVydGV4dA==\r\n`);
const pgpMail = Buffer.from('Subject: PGP mail\r\nMIME-Version: 1.0\r\nContent-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary="cipher"\r\n\r\n--cipher\r\nContent-Type: application/pgp-encrypted\r\n\r\nVersion: 1\r\n--cipher\r\nContent-Type: application/octet-stream\r\n\r\n-----BEGIN PGP MESSAGE-----\r\nciphertext\r\n-----END PGP MESSAGE-----\r\n--cipher--\r\n');
const codeOnlyHtml = Buffer.from('<html><head><title>Metadata only</title><style>body { color: red }</style></head><body><script>window.secret = "NOT ARTICLE TEXT"</script></body></html>');

let root: string, library: LibraryService, queue: QueueStore;
const hydrate = vi.fn(async () => { throw new Error('Model must not run'); });
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-format-boundaries-')));
  library = new LibraryService(path.join(root, 'wiki'), { persist: false });
  queue = new QueueStore(path.join(root, 'queue.json')); hydrate.mockClear();
  fs.mkdirSync(path.join(root, 'logs'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const run = () => runQueue({ store: queue, library, hydrator: { hydrate } as unknown as HydrationService,
  concurrency: 1, maxAttempts: 3, backoffMs: [], signal: new AbortController().signal,
  logDir: path.join(root, 'logs'), log: () => {} });

it('keeps valid Chinese DOCX text readable after queue restart and original disappearance', async () => {
  const file = path.join(root, 'source.docx'), bytes = await docx('有效文档：项目验收清单 &amp; progress');
  fs.writeFileSync(file, bytes);
  enqueueFromWatch(queue, file, 'work', 'add', undefined, 'source'); await run();
  expect(fs.readFileSync(file)).toEqual(bytes);
  expect(Object.values(queue.load().jobs)[0].status).toBe('completed');
  fs.unlinkSync(file); queue = new QueueStore(queue.path);
  const documents = listSourceDocuments(library, queue, { workspaceRoot: root, wikiRoot: library.getWikiRoot(), maxPayloadBytes: 10000 });
  expect(documents).toHaveLength(1);
  const preview = readSourceDocument(documents[0], { workspaceRoot: root, wikiRoot: library.getWikiRoot(), maxPayloadBytes: 10000 });
  expect(preview.available).toBe(true);
  expect(preview.text).toContain('有效文档：项目验收清单 & progress');
  expect(hydrate).not.toHaveBeenCalled(); expect(library.list()).toEqual([]);
});

it.each([
  ['empty.docx', () => docx('')],
  ['script-only.html', async () => codeOnlyHtml],
  ['smime.eml', async () => encryptedMail('application/pkcs7-mime; smime-type=enveloped-data')],
  ['legacy-smime.eml', async () => encryptedMail('application/x-pkcs7-mime; smime-type=enveloped-data')],
  ['opaque-signed.eml', async () => encryptedMail('application/pkcs7-mime; smime-type=signed-data')],
  ['pgp.eml', async () => pgpMail],
] as const)('%s cannot be reported as parsed or sent to the model', async (name, makeBytes) => {
  const file = path.join(root, name), bytes = await makeBytes(); fs.writeFileSync(file, bytes);
  enqueueFromWatch(queue, file, 'work', 'add', undefined, 'wiki'); await run();
  const job = Object.values(queue.load().jobs)[0];
  expect(job.status).toBe('dead'); expect(job.attemptCount).toBe(1);
  expect(job.parsedSource).toBeUndefined();
  expect(hydrate).not.toHaveBeenCalled(); expect(library.list()).toEqual([]);
  expect(fs.readFileSync(file)).toEqual(bytes);
});

it('HTML preserves article text, links and code examples but excludes executable and style blocks', async () => {
  const result = await htmlTurndownConverter.convert({ filePath: '/unused.html', bytes: Buffer.from('<h1>正文</h1><style>NO_STYLE_TEXT</style><script>NO_SCRIPT_TEXT</script><p>阅读 <a href="https://example.test">来源</a></p><pre><code>&lt;script&gt;example&lt;/script&gt;</code></pre>') }, {});
  expect(result.content).toContain('# 正文'); expect(result.content).toContain('[来源](https://example.test)');
  expect(result.content).toContain('<script>example</script>');
  expect(result.content).not.toMatch(/NO_STYLE_TEXT|NO_SCRIPT_TEXT/);
});

it('header-only mail and readable detached-signature mail remain supported', async () => {
  const headerOnly = await emlMailparserConverter.convert({ filePath: '/empty.eml', bytes: Buffer.from('Subject: Header only\r\n\r\n') }, {});
  expect(headerOnly.content).toContain('Header only');
  const signed = await emlMailparserConverter.convert({ filePath: '/signed.eml', bytes: Buffer.from('Subject: Signed mail\r\nContent-Type: multipart/signed; boundary="signed"; protocol="application/pkcs7-signature"\r\n\r\n--signed\r\nContent-Type: text/plain\r\n\r\nReadable signed body\r\n--signed\r\nContent-Type: application/pkcs7-signature\r\n\r\nsignature\r\n--signed--\r\n') }, {});
  expect(signed.content).toContain('Readable signed body');
});

it.each([
  ['legacy.html', 'html-turndown', codeOnlyHtml],
  ['legacy.eml', 'eml-mailparser', pgpMail],
] as const)('reuses existing Wiki and original cache for %s without reparsing', async (name, convertedBy, bytes) => {
  const file = path.join(root, name), cachePath = path.join(root, 'legacy-cache.md');
  fs.writeFileSync(file, bytes); fs.writeFileSync(cachePath, 'Old source cache\r\n');
  library.put({ id: 'legacy', title: 'Existing Wiki', content: 'Keep manual edits', summary: '', tags: ['保留'], links: [],
    collection: 'work', updated: '2026-01-01', source: { type: 'file', value: file, cachePath, convertedBy, convertedVersion: '1' } });
  const wikiPath = path.join(library.getWikiRoot(), 'work/legacy.md'), before = fs.readFileSync(wikiPath);
  enqueueFromWatch(queue, file, 'work', 'change', undefined, 'wiki'); await run();
  expect(Object.values(queue.load().jobs)[0].status).toBe('completed');
  expect(fs.readFileSync(wikiPath)).toEqual(before);
  expect(fs.readFileSync(cachePath, 'utf8')).toBe('Old source cache\r\n');
  expect(fs.readFileSync(file)).toEqual(bytes); expect(hydrate).not.toHaveBeenCalled();
});
