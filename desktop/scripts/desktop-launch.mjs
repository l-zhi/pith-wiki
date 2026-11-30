import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const RUNTIME_REVISION = 1;

/** A disposable development bundle. Never patch npm's Electron installation or
 * replace a cache directory that may still host a running development app. */
export function prepareMacRuntime({ electronExecutable, electronVersion, iconPath,
  cacheRoot = path.join(desktopRoot, '.cache', 'desktop-runtime'), execute = execFileSync }) {
  const executable = fs.realpathSync(electronExecutable);
  const source = path.resolve(executable, '../../..');
  if (!source.endsWith('.app') || path.dirname(executable) !== path.join(source, 'Contents', 'MacOS'))
    throw new Error('The development Electron executable is not inside a macOS application bundle.');
  const sourcePlist = path.join(source, 'Contents', 'Info.plist');
  const fingerprint = createHash('sha256').update(JSON.stringify({
    revision: RUNTIME_REVISION, source, version: electronVersion, arch: process.arch,
    plist: createHash('sha256').update(fs.readFileSync(sourcePlist)).digest('hex'),
    icon: createHash('sha256').update(fs.readFileSync(iconPath)).digest('hex'),
  })).digest('hex').slice(0, 24);
  const destination = path.join(cacheRoot, fingerprint);
  const appBundle = path.join(destination, 'Pith.app');
  const target = path.join(appBundle, 'Contents', 'MacOS', path.basename(executable));
  const ready = () => {
    try {
      return fs.readFileSync(path.join(destination, 'ready'), 'utf8') === fingerprint &&
        fs.statSync(target).isFile();
    } catch { return false; }
  };
  if (ready()) return target;
  fs.mkdirSync(cacheRoot, { recursive: true });
  const staging = fs.mkdtempSync(path.join(cacheRoot, '.prepare-'));
  try {
    const copy = path.join(staging, 'Pith.app');
    execute('/usr/bin/ditto', [source, copy], { stdio: 'pipe' });
    const plist = path.join(copy, 'Contents', 'Info.plist');
    for (const [key, value] of Object.entries({ CFBundleName: 'Pith', CFBundleDisplayName: 'Pith',
      CFBundleIdentifier: 'io.opensci.pith.development', CFBundleIconFile: 'pith.icns' }))
      execute('/usr/bin/plutil', ['-replace', key, '-string', value, plist], { stdio: 'pipe' });
    fs.copyFileSync(iconPath, path.join(copy, 'Contents', 'Resources', 'pith.icns'));
    // Metadata and resources changed: re-sign only our copy, retaining any
    // existing Electron entitlements. This is local ad-hoc signing, not release signing.
    execute('/usr/bin/codesign', ['--force', '--deep', '--sign', '-',
      '--preserve-metadata=entitlements,requirements,flags,runtime', copy], { stdio: 'pipe' });
    execute('/usr/bin/codesign', ['--verify', '--deep', '--strict', copy], { stdio: 'pipe' });
    fs.writeFileSync(path.join(staging, 'ready'), fingerprint);
    try { fs.renameSync(staging, destination); }
    catch (error) {
      // Concurrent starts may prepare the same version. Only use the winner
      // after it has atomically published its complete bundle.
      if (!ready()) throw error;
    }
    return target;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

export function developmentEnvironment(env = process.env, platform = process.platform, prepare = prepareMacRuntime) {
  if (platform !== 'darwin' || env.ELECTRON_EXEC_PATH) return { ...env };
  const electronVersion = require('electron/package.json').version;
  return { ...env, ELECTRON_EXEC_PATH: prepare({ electronExecutable: require('electron'), electronVersion,
    iconPath: path.join(desktopRoot, 'resources', 'icon.icns') }) };
}

async function main() {
  if (!['dev', 'preview'].includes(process.argv[2])) throw new Error('Usage: desktop-launch.mjs <dev|preview> [electron-vite options]');
  Object.assign(process.env, developmentEnvironment());
  const viteRoot = path.dirname(require.resolve('electron-vite/package.json'));
  const cli = path.join(viteRoot, 'bin', 'electron-vite.js');
  // Run the original CLI in this process: its signal handlers, child lifecycle
  // and exit codes remain authoritative, without a second launcher process.
  process.argv[1] = cli;
  await import(pathToFileURL(cli).href);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(`Unable to launch Pith: ${error.message}`); process.exitCode = 1; });
}
