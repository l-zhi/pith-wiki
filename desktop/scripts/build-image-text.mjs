import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// Build-time only. The shipped app never invokes a compiler or downloads OCR models.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export function buildImageText(destination = path.join(root, '.cache/native/image-text')) {
  if (process.platform !== 'darwin') return undefined;
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const work = fs.mkdtempSync(path.join(path.dirname(destination), 'image-text-build-'));
  const run = (command, args) => {
    const result = spawnSync(command, args, { encoding: 'utf8', timeout: 120_000 });
    if (result.error || result.status !== 0) throw new Error(`Local OCR build failed: ${result.error?.message ?? result.stderr}`);
  };
  try {
    for (const arch of ['arm64', 'x86_64']) run('/usr/bin/xcrun', ['swiftc', '-O', '-target', `${arch}-apple-macosx11.0`,
      path.join(root, 'native/image-text.swift'), '-o', path.join(work, arch)]);
    run('/usr/bin/lipo', ['-create', path.join(work, 'arm64'), path.join(work, 'x86_64'), '-output', path.join(work, 'image-text')]);
    fs.chmodSync(path.join(work, 'image-text'), 0o755);
    fs.renameSync(path.join(work, 'image-text'), destination);
    return destination;
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) buildImageText();
