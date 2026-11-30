import { spawn, type ChildProcess } from 'node:child_process';
import { getDefaultEnvironment, type StdioServerParameters } from '@modelcontextprotocol/sdk/client/stdio.js';
import { deserializeMessage, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

function errnoCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  // Keep diagnostics useful without forwarding arbitrary exception messages.
  return typeof code === 'string' && /^E[A-Z0-9]{1,31}$/.test(code) ? code : 'UNKNOWN';
}

/** SDK-compatible framing with a bound before JSON decoding. Own the pipes via
 * the public Transport contract instead of accessing SDK-private process fields.
 * The caller resolves the executable and owns authorization/lifetime policy.
 */
export function boundedStdioTransport(server: StdioServerParameters, maxBytes: number, onLimit: () => void): Transport {
  let child: ChildProcess | undefined;
  let started = false, stopping = false, ended = false;
  const grouped = process.platform !== 'win32';
  let buffer = Buffer.alloc(0), length = 0;
  let closePromise: Promise<void> | undefined;
  let groupProbeDenied = false;
  const finish = () => {
    if (ended) return;
    ended = true; stopping = true; buffer = Buffer.alloc(0); length = 0;
    transport.onclose?.();
    // A crashed or normally-exited server may leave helpers in its group.
    // Cleanup belongs to the transport even if no caller is awaiting a request.
    if (child && !closePromise) void transport.close().catch(() => transport.onerror?.(new Error('MCP stdio cleanup failed')));
  };
  const fail = (limited = false) => {
    if (stopping) return;
    stopping = true; buffer = Buffer.alloc(0); length = 0;
    child?.stdout?.destroy();
    if (limited) onLimit();
    transport.onerror?.(new Error(limited ? 'MCP stdio message too large' : 'MCP stdio transport failed'));
  };
  const receive = (chunk: Buffer) => {
    let offset = 0;
    while (!stopping && offset < chunk.length) {
      const newline = chunk.indexOf(10, offset), end = newline === -1 ? chunk.length : newline;
      const required = length + end - offset;
      if (required > maxBytes) { fail(true); return; }
      // Geometric growth avoids quadratic concatenation and unbounded arrays of
      // tiny fragments from a server that writes a message one byte at a time.
      if (required > buffer.length) {
        const grown = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(4096, buffer.length * 2, required)));
        buffer.copy(grown, 0, 0, length); buffer = grown;
      }
      chunk.copy(buffer, length, offset, end); length = required;
      if (newline === -1) return;
      try {
        const message = deserializeMessage(buffer.toString('utf8', 0, length).replace(/\r$/, ''));
        length = 0;
        if (buffer.length > 65536) buffer = Buffer.alloc(0);
        transport.onmessage?.(message);
      } catch { fail(); return; }
      offset = newline + 1;
    }
  };
  const groupAlive = () => {
    groupProbeDenied = false;
    if (!child?.pid) return false;
    if (!grouped) return !ended;
    try { process.kill(-child.pid, 0); return true; }
    catch (error) {
      const code = errnoCode(error);
      if (code === 'ESRCH') return false;
      // Darwin can report EPERM while a group contains only exiting/zombie
      // members. This is not proof of exit: keep polling within the existing
      // deadline, and still fail if probing or actual termination stays denied.
      if (code === 'EPERM') { groupProbeDenied = true; return true; }
      throw new Error(`MCP stdio group status unavailable (${code})`);
    }
  };
  const kill = (signal: NodeJS.Signals) => {
    if (!child?.pid) return;
    try { if (grouped) process.kill(-child.pid, signal); else child.kill(signal); }
    catch (error) {
      const code = errnoCode(error);
      if (code !== 'ESRCH') throw new Error(`MCP stdio termination failed (${code})`);
    }
  };
  const waitForStop = async (ms: number) => {
    const deadline = performance.now() + ms;
    while (!ended || groupAlive()) {
      if (performance.now() >= deadline) return;
      await new Promise<void>(resolve => { setTimeout(resolve, 20).unref(); });
    }
  };
  const transport: Transport = {
    async start() {
      if (started || stopping) throw new Error('MCP stdio transport already started or closed');
      started = true;
      await new Promise<void>((resolve, reject) => {
        child = spawn(server.command, server.args ?? [], { shell: false, windowsHide: true, detached: grouped,
          cwd: server.cwd, env: { ...getDefaultEnvironment(), ...server.env }, stdio: ['pipe', 'pipe', 'ignore'] });
        child.once('spawn', resolve);
        child.on('error', () => { reject(new Error('MCP stdio launch failed')); fail(); });
        child.once('close', finish);
        child.stdin!.on('error', () => fail());
        child.stdout!.on('error', () => fail());
        child.stdout!.on('data', receive);
      });
    },
    send(message) {
      return new Promise<void>((resolve, reject) => {
        if (stopping || !child?.stdin) { reject(new Error('MCP stdio transport closed')); return; }
        child.stdin.write(serializeMessage(message), error => error ? reject(new Error('MCP stdio write failed')) : resolve());
      });
    },
    close() {
      return closePromise ??= (async () => {
        stopping = true; buffer = Buffer.alloc(0); length = 0;
        if (!child) { finish(); return; }
        child.stdout?.destroy();
        try { child.stdin?.end(); } catch { /* Escalate below if necessary. */ }
        await waitForStop(2000);
        if (!ended || groupAlive()) { kill('SIGTERM'); await waitForStop(2000); }
        if (!ended || groupAlive()) { kill('SIGKILL'); await waitForStop(2000); }
        if (!ended || groupAlive()) throw new Error(groupProbeDenied
          ? 'MCP stdio group status unavailable (EPERM)' : 'MCP stdio processes did not exit');
      })();
    },
  };
  return transport;
}
