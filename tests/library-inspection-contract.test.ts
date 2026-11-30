import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import { inspectBackup } from '../src/maintenance/backup.js';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
it('matches an independent physical manifest and reads legacy entries without changing any file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-inspection-contract-'));
  const root = path.join(dir, 'wiki');
  const files = new Map<string, Buffer>([
    ['书籍/深入/中文.md', Buffer.from('\uFEFF---\r\nid: 中文\r\ntitle: 旧中文条目\r\ntags: [旧标签]\r\nlinks: [same]\r\ndate: 2020-01-02\r\ncustom: {preserve: [1, two]}\r\nsource:\r\n  type: file\r\n  value: /missing/source.pdf\r\n---\r\n人工保留的  双空格。\r\n')],
    ['work/one.md', Buffer.from('---\nid: same\ntitle: First physical Wiki\nunknown: keep\n---\nFirst body\n')],
    ['work/nested/two.md', Buffer.from('---\nid: same\ntitle: Second physical Wiki\nunknown: keep too\n---\nSecond body\n')],
    ['work/broken.md', Buffer.from('---\ninvalid: [\n---\nDo not rewrite\n')],
    ['loose.md', Buffer.from('Root Markdown outside a collection\n')],
    ['work/.cache/source.md', Buffer.from('Only readable original\r\n')],
    ['work/image.png', Buffer.from([0, 1, 255, 3])],
    ['output/transcripts/raw.md', Buffer.from('Raw transcript, deliberately excluded')],
    ['.history/old.md', Buffer.from('Historical version, deliberately excluded')],
    ['index.json', Buffer.from('{"version":0,"unknown":"old index bytes"}\n')],
  ]);
  try {
    for (const [relative, bytes] of files) { fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true }); fs.writeFileSync(path.join(root, relative), bytes); }
    const before = await inspectBackup([root]);
    const expected = [...files].map(([relative, bytes]) => ({ path: relative, bytes: bytes.length, sha256: hash(bytes) })).sort((a, b) => a.path.localeCompare(b.path));
    expect(before.issues).toEqual([]);
    expect(before.roots[0].entries.filter(e => e.kind === 'file').map(e => ({ path: e.path, bytes: e.bytes, sha256: e.sha256 })).sort((a, b) => a.path.localeCompare(b.path))).toEqual(expected);
    // inspect() must not rebuild a cache even with normal persistence enabled.
    const inspector = new LibraryService(root, { ignoredDirs: [path.join(root, 'output/transcripts')] });
    const report = inspector.inspect(); inspector.flushIndex();
    const expectedMarkdown = expected.filter(e => e.path.endsWith('.md') && !e.path.startsWith('.history/') && !e.path.startsWith('output/transcripts/'));
    expect(report.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })).sort((a, b) => a.path.localeCompare(b.path))).toEqual(expectedMarkdown);
    expect(report.files.find(e => e.path === 'work/.cache/source.md')?.kind).toBe('sidecar');
    expect(report.issues.map(({ path, code }) => ({ path, code })).sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: 'loose.md', code: 'invalid' }, { path: 'work/broken.md', code: 'invalid' }, { path: 'work/one.md', code: 'duplicate-id' },
    ]);
    expect(report.excludedDirectories.sort()).toEqual(['.history', 'output/transcripts']);
    for (let restart = 0; restart < 2; restart++) {
      const reader = new LibraryService(root, { persist: false, ignoredDirs: [path.join(root, 'output/transcripts')] });
      expect(reader.list()).toHaveLength(3);
      expect(reader.get('same')).toBeNull();
      expect(reader.get('same', 'work', 'work/one.md')?.content.trim()).toBe('First body');
      expect(reader.get('same', 'work', 'work/nested/two.md')?.content.trim()).toBe('Second body');
      expect(reader.get('中文', '书籍', '书籍/深入/中文.md')).toMatchObject({ title: '旧中文条目', tags: ['旧标签'], links: ['same'], date: '2020-01-02',
        source: { type: 'file', value: '/missing/source.pdf' } });
      reader.flushIndex();
    }
    expect(await inspectBackup([root])).toEqual(before);
    for (const [relative, bytes] of files) expect(fs.readFileSync(path.join(root, relative))).toEqual(bytes);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it('reports unreadable directories and symlinks without following them or treating a partial inventory as complete', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-inspection-errors-'));
  const root = path.join(dir, 'wiki'), blocked = path.join(root, 'blocked');
  try {
    fs.mkdirSync(blocked, { recursive: true });
    fs.writeFileSync(path.join(blocked, 'keep.md'), 'Unchanged');
    fs.symlinkSync(dir, path.join(root, 'outside'));
    const readdir = fs.readdirSync;
    vi.spyOn(fs, 'readdirSync').mockImplementation((...args: Parameters<typeof fs.readdirSync>) => {
      if (String(args[0]) === blocked) throw Object.assign(new Error('Fixture permission denied'), { code: 'EACCES' });
      return readdir(...args);
    });
    const report = new LibraryService(root).inspect();
    expect(report.files).toEqual([]);
    expect(report.issues.map(({ path, code }) => ({ path, code }))).toEqual([{ path: 'blocked', code: 'unreadable' }, { path: 'outside', code: 'symlink' }]);
    expect(fs.readFileSync(path.join(blocked, 'keep.md'), 'utf8')).toBe('Unchanged');
    expect(fs.existsSync(path.join(root, 'index.json'))).toBe(false);
    const missing = path.join(dir, 'absent');
    expect(new LibraryService(missing).inspect().issues).toEqual([expect.objectContaining({ code: 'unreadable' })]);
    expect(fs.existsSync(missing)).toBe(false);
  } finally { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); }
});
