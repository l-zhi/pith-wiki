import { isBridgeMessage } from '../shared/protocol.js';

/** Ask the existing host to drain. The deadline bounds quit when an adapter ignores abort. */
export function shutdownEngine(
  child: {
    on(event: 'message', listener: (message: unknown) => void): unknown;
    on(event: 'exit', listener: () => void): unknown;
    removeListener(event: 'message', listener: (message: unknown) => void): unknown;
    removeListener(event: 'exit', listener: () => void): unknown;
    postMessage(message: unknown): void;
    kill(): boolean;
  },
  timeoutMs = 15_000,
): Promise<'acknowledged' | 'exited' | 'forced'> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (outcome: 'acknowledged' | 'exited' | 'forced') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener('message', onMessage);
      child.removeListener('exit', onExit);
      try { if (outcome !== 'exited') child.kill(); } catch { outcome = 'forced'; }
      resolve(outcome);
    };
    const onMessage = (message: unknown) => {
      if (!isBridgeMessage(message) || message.t !== 'res' || message.id !== -1 || message.clientId !== 'main-shutdown') return;
      finish(message.ok ? 'acknowledged' : 'forced');
    };
    const onExit = () => finish('exited');
    const timer = setTimeout(() => finish('forced'), timeoutMs);
    child.on('message', onMessage);
    child.on('exit', onExit);
    try { child.postMessage({ t: 'req', id: -1, clientId: 'main-shutdown', req: { kind: 'app.shutdown' } }); }
    catch { finish('forced'); }
  });
}
