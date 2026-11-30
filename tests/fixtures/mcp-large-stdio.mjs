import fs from 'node:fs';
import readline from 'node:readline';
import { once } from 'node:events';
import { setImmediate } from 'node:timers/promises';

const [mode, pidFile, callsFile] = process.argv.slice(2);
fs.writeFileSync(pidFile, String(process.pid));
const huge = 'x'.repeat(9 * 1024 * 1024);
const send = async value => {
  const bytes = Buffer.from(JSON.stringify(value) + (mode === 'fragmented' ? '\r\n' : '\n'));
  if (mode === 'fragmented') {
    for (let i = 0; i < bytes.length; i++) { process.stdout.write(bytes.subarray(i, i + 1)); await setImmediate(); }
  } else if (!process.stdout.write(bytes)) await once(process.stdout, 'drain');
};
if (mode === 'stubborn') {
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
} else process.stdin.on('end', () => process.exit(0));
if (mode === 'unterminated' || mode === 'stubborn') process.stdout.write(huge);
const input = readline.createInterface({ input: process.stdin });
input.on('line', async line => {
  if (mode === 'unterminated' || mode === 'stubborn') return;
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  let result;
  if (message.method === 'initialize') {
    if (mode === 'malformed') { process.stdout.write('private-server-detail: not JSON\n'); return; }
    if (mode === 'many') for (let i = 0; i < 10000; i++) {
      await send({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'h'.repeat(1024) } });
    }
    result = { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: mode === 'initialize' ? huge : 'fixture', version: '1' } };
  } else if (message.method === 'tools/list') result = { tools: [{ name: 'large', description: '中文🌱', inputSchema: { type: 'object' } }] };
  else if (message.method === 'tools/call') {
    fs.appendFileSync(callsFile, 'called\n'); result = { content: [{ type: 'text', text: huge }] };
  } else return;
  await send({ jsonrpc: '2.0', id: message.id, result });
});
// Pipe closure is expected when the client rejects a large message.
process.stdout.on('error', () => {});
