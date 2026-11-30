import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
const mocks = vi.hoisted(() => ({ choose: vi.fn(), execute: vi.fn() }));
vi.mock('electron', () => ({ dialog: { showOpenDialog: mocks.choose } }));
vi.mock('node:child_process', () => ({ execFile: mocks.execute }));
import { openSourceWith } from '../src/main/openSourceWith';
let root: string;
let file: string;
let application: string;
const owner = {} as BrowserWindow;
beforeEach(async () => {
  vi.stubGlobal('process', { ...process, platform: 'darwin' });
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'pith-open-with-'));
  file = path.join(root, 'notes $(not-a-command).md');
  application = path.join(root, 'My Reader.app');
  await fs.writeFile(file, 'original'); await fs.mkdir(application);
  mocks.choose.mockResolvedValue({ canceled: false, filePaths: [application] });
  mocks.execute.mockImplementation((...args: unknown[]) => (args.at(-1) as Function)(null, '', ''));
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); vi.clearAllMocks(); vi.unstubAllGlobals(); });
it('passes the chosen application and real file as separate arguments without changing the file', async () => {
  expect(await openSourceWith(owner, file, () => true)).toEqual({ ok: true });
  expect(mocks.execute).toHaveBeenCalledWith('/usr/bin/open', ['-a', await fs.realpath(application), await fs.realpath(file)],
    expect.objectContaining({ shell: false, timeout: 15000 }), expect.any(Function));
  expect(await fs.readFile(file, 'utf8')).toBe('original');
});
it('does not launch on cancellation or if the window becomes inactive during selection', async () => {
  mocks.choose.mockResolvedValueOnce({ canceled: true, filePaths: [] });
  expect(await openSourceWith(owner, file, () => true)).toMatchObject({ cancelled: true });
  let active = true;
  mocks.choose.mockImplementationOnce(async () => { active = false; return { canceled: false, filePaths: [application] }; });
  expect(await openSourceWith(owner, file, () => active)).toMatchObject({ cancelled: true });
  expect(mocks.execute).not.toHaveBeenCalled();
});
it('rejects URLs, relative paths, missing files and directories before showing a chooser', async () => {
  for (const target of ['https://example.com/doc', 'relative.md', path.join(root, 'missing.md'), root])
    expect(await openSourceWith(owner, target, () => true)).toMatchObject({ ok: false });
  expect(mocks.choose).not.toHaveBeenCalled(); expect(mocks.execute).not.toHaveBeenCalled();
});
it('rejects a non-application selection and a removed source, and reports launch failures', async () => {
  mocks.choose.mockResolvedValueOnce({ canceled: false, filePaths: [file] });
  expect(await openSourceWith(owner, file, () => true)).toMatchObject({ ok: false });
  expect(mocks.execute).not.toHaveBeenCalled();
  mocks.execute.mockImplementationOnce((...args: unknown[]) => (args.at(-1) as Function)(new Error('launch failed')));
  expect(await openSourceWith(owner, file, () => true)).toMatchObject({ ok: false, error: expect.any(String) });
  mocks.execute.mockClear();
  mocks.choose.mockImplementationOnce(async () => { await fs.unlink(file); return { canceled: false, filePaths: [application] }; });
  expect(await openSourceWith(owner, file, () => true)).toMatchObject({ ok: false });
  expect(mocks.execute).not.toHaveBeenCalled();
});
it('leaves other platforms on the existing default-app flow', async () => {
  vi.stubGlobal('process', { ...process, platform: 'win32' });
  expect(await openSourceWith(owner, file, () => true)).toMatchObject({ ok: false });
  expect(mocks.choose).not.toHaveBeenCalled(); expect(mocks.execute).not.toHaveBeenCalled();
});
