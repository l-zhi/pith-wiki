import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const [mode, parentFile, helperFile] = process.argv.slice(2);
if (mode === 'helper') {
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
  process.send('ready');
} else {
  fs.writeFileSync(parentFile, String(process.pid));
  const helper = spawn(process.execPath, [fileURLToPath(import.meta.url), 'helper'], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  await once(helper, 'message'); fs.writeFileSync(helperFile, String(helper.pid));
  process.stdin.on('end', () => process.exit(0));
  readline.createInterface({ input: process.stdin }).on('line', line => {
    const message = JSON.parse(line);
    if (message.id === undefined || mode === 'hold') return;
    const result = message.method === 'initialize'
      ? { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'process-tree', version: '1' } }
      : {};
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n');
  });
}
