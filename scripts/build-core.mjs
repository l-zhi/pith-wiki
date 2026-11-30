import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = new URL('../', import.meta.url);
// tsc alone retains deleted source files in dist. Only clean this generated tree.
fs.rmSync(new URL('dist/', root), { recursive: true, force: true });
const result = spawnSync(process.execPath, [fileURLToPath(new URL('node_modules/typescript/bin/tsc', root))],
  { cwd: fileURLToPath(root), stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
fs.chmodSync(new URL('dist/bin/pith-mcp.js', root), 0o755);
