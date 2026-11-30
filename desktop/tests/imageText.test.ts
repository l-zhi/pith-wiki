import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { imageTextConverter, sourceAvailabilityChecker, watchPlaceholderResolver, sourceBytesReader } from '../src/engine/imageText.js';

let dir: string;
const result = { width: 100, height: 100, format: 'png', orientation: 1, revision: 3, languages: ['zh-Hans'],
  lines: [{ text: '碧玉桥原文', confidence: 0.9, box: [0.1, 0.1, 0.5, 0.2] }] };
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-image-adapter-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
function helper(script: string) {
  const binary = path.join(dir, 'image helper');
  fs.writeFileSync(binary, `#!${process.execPath}\n${script}`, { mode: 0o700 }); return binary;
}
const input = { filePath: '/unused/image.png', bytes: Buffer.from('synthetic bytes') };

// Existence must mean the complete PID was published. Cancelling between open
// and write used to leave an empty marker; Number('') is process group 0.
function publishPid(marker: string): string {
  const temporary = JSON.stringify(`${marker}.tmp`), target = JSON.stringify(marker);
  return `require('fs').writeFileSync(${temporary},String(process.pid));require('fs').renameSync(${temporary},${target});`;
}
function expectExited(marker: string) {
  if (!fs.existsSync(marker)) return;
  const pid = Number(fs.readFileSync(marker, 'utf8'));
  expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
  expect(() => process.kill(pid, 0)).toThrow();
}

async function stopAndDrain<T>(work: Promise<T>, marker: string, action: 'cancel' | 'timeout', controller: AbortController) {
  const settled = work.then(value => ({ value, error: undefined }), error => ({ value: undefined, error: error as Error }));
  let result: Awaited<typeof settled>;
  try {
    if (action === 'cancel') {
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(marker) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
      expect(fs.existsSync(marker)).toBe(true);
    }
  } finally {
    if (action === 'cancel') controller.abort();
    result = await settled;
  }
  return result;
}

it('passes bytes on stdin and verifies structured text; validation does not start recognition', async () => {
  const binary = helper(`let bytes=[];process.stdin.on('data',b=>bytes.push(b));process.stdin.on('end',()=>{
    if(Buffer.concat(bytes).toString()!=='synthetic bytes'||process.env.HOME||process.env.WEREAD_API_KEY)process.exit(3);
    const result=${JSON.stringify(result)};if(process.argv.includes('--validate'))result.lines=[];
    process.stdout.write(JSON.stringify(result)); });`);
  const converter = imageTextConverter(binary);
  await expect(converter.validateInput!(input, {})).resolves.toBeUndefined();
  expect(await converter.convert(input, {})).toMatchObject({ content: '碧玉桥原文', meta: { parser: 'Apple Vision', image: result } });
});

it.each([
  ['invalid', 'process.stdout.write("not json")', '无效结果'],
  ['shape', 'process.stdout.write("{}")', '无效结果'],
  ['damaged', 'process.stdout.write(JSON.stringify({error:"invalid_image"}));process.exitCode=1', '图片不完整'],
  ['unknown', 'process.stdout.write(JSON.stringify({error:"private credentials"}));process.exitCode=1', '本地图片识别失败'],
] as const)('rejects %s output instead of publishing a successful conversion', async (_name, script, message) => {
  await expect(imageTextConverter(helper(script)).convert(input, {})).rejects.toThrow(message);
});

it('does not turn an empty recognition into an empty Wiki', async () => {
  const binary = helper(`process.stdout.write(${JSON.stringify(JSON.stringify({ ...result, lines: [] }))});`);
  await expect(imageTextConverter(binary).convert(input, {})).rejects.toThrow('没有识别到文字');
});

it('reports a missing executable without including image bytes or a raw OS error', async () => {
  await expect(imageTextConverter(path.join(dir, 'missing')).convert(input, {})).rejects.toThrow('组件不可用');
});

it.each(['cancel', 'timeout'] as const)('kills and drains the OCR subprocess on %s before returning', async action => {
  const marker = path.join(dir, 'started'); const late = path.join(dir, 'late');
  const binary = helper(`const fs=require('fs');${publishPid(marker)}
    setTimeout(()=>fs.writeFileSync(${JSON.stringify(late)},'late'),10000);`);
  const controller = new AbortController(); const converter = imageTextConverter(binary, action === 'timeout' ? 300 : 10000);
  const work = converter.convert(input, { signal: controller.signal });
  // CPU contention can delay process startup beyond two seconds. Observe the
  // real ready marker, and always drain the child even if that observation fails.
  const { error: failure } = await stopAndDrain(work, marker, action, controller);
  expect(failure).toBeInstanceOf(Error);
  expect(failure!.message).toContain(action === 'timeout' ? '超时' : '取消');
  expectExited(marker);
  expect(fs.existsSync(late)).toBe(false);
}, 15000);

it('rejects output beyond its bounded response limit', async () => {
  await expect(imageTextConverter(helper('process.stdout.write("x".repeat(9*1024*1024));')).convert(input, {})).rejects.toThrow('结果过大');
});

it('does not spawn when already cancelled', async () => {
  const controller = new AbortController(); controller.abort(new Error('stopped before spawn'));
  await expect(imageTextConverter('/unused').convert(input, { signal: controller.signal })).rejects.toThrow('stopped before spawn');
});

it.each(['ready', 'waiting_download', 'downloading'])('reads native %s metadata with a path on stdin, never shell text or credentials', async state => {
  const binary = helper(`let chunks=[];process.stdin.on('data',b=>chunks.push(b));process.stdin.on('end',()=>{
    const input=JSON.parse(Buffer.concat(chunks));
    if(!process.argv.includes('--source-availability')||input.path!=='/a b/$(danger).png'||input.requestDownload!==true||process.env.HOME||process.env.WEREAD_API_KEY)process.exit(2);
    process.stdout.write(JSON.stringify({state:${JSON.stringify(state)}}));});`);
  expect(await sourceAvailabilityChecker(binary)('/a b/$(danger).png')).toEqual({ state });
});

it.each(['{}', '{"state":"unavailable","reason":"secret OS error"}', 'invalid'])('fails closed on metadata result %s', async data => {
  const binary = helper(`process.stdout.write(${JSON.stringify(data)});`);
  const result = await sourceAvailabilityChecker(binary)('/a.png');
  expect(result.state).toBe('unavailable'); expect(JSON.stringify(result)).not.toContain('secret');
});

it.each(['cancel', 'timeout'] as const)('drains a metadata process on %s', async action => {
  const marker = path.join(dir, 'metadata-start');
  const binary = helper(`${publishPid(marker)}setTimeout(()=>{},10000);`);
  const controller = new AbortController();
  const work = sourceAvailabilityChecker(binary, action === 'timeout' ? 300 : 10000)('/file.md', controller.signal);
  const result = await stopAndDrain(work, marker, action, controller);
  if (action === 'cancel') expect(result.error).toBeInstanceOf(Error);
  else { expect(result.error).toBeUndefined(); expect(result.value).toMatchObject({ state: 'unavailable' }); }
  expectExited(marker);
}, 15000);

it('resolves a verified logical source using metadata-only input with download explicitly disabled', async () => {
  const file = path.join(dir, '.a b.md.icloud'); const expected = path.join(dir, 'a b.md');
  const binary = helper(`let chunks=[];process.stdin.on('data',b=>chunks.push(b));process.stdin.on('end',()=>{
    const input=JSON.parse(Buffer.concat(chunks));
    if(!process.argv.includes('--resolve-placeholder')||input.path!==${JSON.stringify(file)}||input.requestDownload!==false)process.exit(2);
    process.stdout.write(JSON.stringify({source:${JSON.stringify(expected)}}));});`);
  expect(await watchPlaceholderResolver(binary)(file)).toBe(expected);
});

it.each([null, '/outside/replaced.md', 'invalid'])('validates placeholder identity returned as %s', async source => {
  const binary = helper(`process.stdout.write(${JSON.stringify(source === 'invalid' ? '{}' : JSON.stringify({ source }))});`);
  const work = watchPlaceholderResolver(binary)(path.join(dir, '.note.md.icloud'));
  if (source === null) expect(await work).toBeNull(); else await expect(work).rejects.toThrow('无法核实');
});

it.each(['md', 'PNG'])('reads an exact binary %s payload with the correct bound and a path on stdin', async extension => {
  const file = `/a b/$(no-shell).${extension}`; const bytes = Buffer.from([0, 10, 255, 128, 1, 10]);
  const binary = helper(`let chunks=[];process.stdin.on('data',b=>chunks.push(b));process.stdin.on('end',()=>{
    const input=JSON.parse(Buffer.concat(chunks));
    if(!process.argv.includes('--read-source')||input.path!==${JSON.stringify(file)}||input.maxBytes!==${(extension === 'PNG' ? 64 : 256) * 1024 * 1024}||process.env.HOME||process.env.WEREAD_API_KEY)process.exit(2);
    process.stdout.write(JSON.stringify({state:'ready',byteLength:6})+'\\n');process.stdout.write(Buffer.from([0,10,255,128,1,10]));});`);
  expect(await sourceBytesReader(binary)(file)).toEqual({ state: 'ready', bytes });
});

it.each([
  ['truncated', `process.stdout.write('{"state":"ready","byteLength":5}\\npart')`],
  ['extra', `process.stdout.write('{"state":"ready","byteLength":2}\\nextra')`],
  ['empty', `process.stdout.write('{"state":"ready","byteLength":0}\\n')`],
  ['no header', `process.stdout.write('plain source text')`],
  ['oversized header', `process.stdout.write(' '.repeat(4100))`],
  ['payload while waiting', `process.stdout.write('{"state":"waiting_download"}\\nprivate partial bytes')`],
  ['failed exit', `process.stdout.write('{"state":"ready","byteLength":4}\\ntext');process.exitCode=1`],
] as const)('does not publish a source body with %s', async (_name, script) => {
  const result = await sourceBytesReader(helper(script))('/source.md');
  expect(result).toMatchObject({ state: 'unavailable' }); expect(result).not.toHaveProperty('bytes');
  expect(JSON.stringify(result)).not.toContain('private');
});

it.each(['waiting_download', 'downloading', 'unavailable'])('preserves a read-stage %s outcome without content', async state => {
  const binary = helper(`process.stdout.write(JSON.stringify({state:${JSON.stringify(state)},reason:'source_changed'})+'\\n');`);
  const result = await sourceBytesReader(binary)('/source.md'); expect(result.state).toBe(state);
  expect(result).not.toHaveProperty('bytes'); if (state === 'unavailable') expect(result).toMatchObject({ reason: expect.stringContaining('被修改或替换') });
});

it.each(['cancel', 'timeout'] as const)('kills and drains a partial content read on %s before returning', async action => {
  const marker = path.join(dir, 'reading'); const late = path.join(dir, 'late-body');
  const binary = helper(`const fs=require('fs');${publishPid(marker)}
    process.stdout.write('{"state":"ready","byteLength":100}\\npartial');setTimeout(()=>fs.writeFileSync(${JSON.stringify(late)},'late'),10000);`);
  const controller = new AbortController();
  const work = sourceBytesReader(binary, action === 'timeout' ? 300 : 10000)('/source.md', controller.signal);
  const result = await stopAndDrain(work, marker, action, controller);
  if (action === 'cancel') expect(result.error).toBeInstanceOf(Error);
  else { expect(result.error).toBeUndefined(); expect(result.value).toMatchObject({ state: 'unavailable' }); }
  expectExited(marker);
  expect(fs.existsSync(late)).toBe(false);
}, 15000);

it('rejects an image body beyond the output budget without retaining bytes', async () => {
  const binary = helper(`process.stdout.write('{"state":"ready","byteLength":67117056}\\n');process.stdout.write(Buffer.alloc(67117056));`);
  const result = await sourceBytesReader(binary)('/source.png'); expect(result.state).toBe('unavailable'); expect(result).not.toHaveProperty('bytes');
});
