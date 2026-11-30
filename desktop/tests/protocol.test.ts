import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isBridgeMessage,
  makeBridgeClient,
  makeBridgeServer,
  makeTransportPair,
  type EngineEvent,
  type EngineRequest,
  type BridgeMessage,
} from '../src/shared/protocol.js';

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('EngineBridge protocol', () => {
  it('request/response 按 correlation id 配对（并发交错）', async () => {
    const [clientSide, serverSide] = makeTransportPair();
    const client = makeBridgeClient(clientSide);
    makeBridgeServer(serverSide, async (req: EngineRequest) => {
      if (req.kind === 'session.list') return ['L'];
      if (req.kind === 'queue.digest') {
        await tick(); // 故意让后到的请求先回
        return ['Q'];
      }
      return null;
    });

    const [q, l] = await Promise.all([
      client.request({ kind: 'queue.digest' }),
      client.request({ kind: 'session.list' }),
    ]);
    expect(q).toEqual(['Q']);
    expect(l).toEqual(['L']);
  });

  it('handler 抛错 → 请求方收到 rejected promise（错误文本透传）', async () => {
    const [clientSide, serverSide] = makeTransportPair();
    const client = makeBridgeClient(clientSide);
    makeBridgeServer(serverSide, () => {
      throw new Error('boom');
    });
    await expect(client.request({ kind: 'session.list' })).rejects.toThrow('boom');
  });

  it('事件广播给全部订阅者，退订后不再收', async () => {
    const [clientSide, serverSide] = makeTransportPair();
    const client = makeBridgeClient(clientSide);
    const server = makeBridgeServer(serverSide, () => null);

    const got: EngineEvent[] = [];
    const got2: EngineEvent[] = [];
    const off = client.onEvent((e) => got.push(e));
    client.onEvent((e) => got2.push(e));

    server.emit({ kind: 'engine.ready' });
    await tick();
    off();
    server.emit({ kind: 'engine.notice', level: 'info', text: 'x' });
    await tick();

    expect(got.map((e) => e.kind)).toEqual(['engine.ready']);
    expect(got2.map((e) => e.kind)).toEqual(['engine.ready', 'engine.notice']);
  });

  it('isBridgeMessage 拒绝畸形消息；server 忽略非 req', () => {
    expect(isBridgeMessage(null)).toBe(false);
    expect(isBridgeMessage({})).toBe(false);
    expect(isBridgeMessage({ t: 'req' })).toBe(false);
    expect(isBridgeMessage({ t: 'req', id: 1, req: { kind: 'session.list' } })).toBe(true);
    expect(isBridgeMessage({ t: 'res', id: 1, ok: true })).toBe(true);
    expect(isBridgeMessage({ t: 'evt', evt: { kind: 'engine.ready' } })).toBe(true);
  });

  it('迟到/未知 id 的响应被静默丢弃（不抛不串）', async () => {
    const [clientSide, serverSide] = makeTransportPair();
    makeBridgeClient(clientSide);
    // 直接从 server 侧塞一个没人等的响应
    serverSide.post({ t: 'res', id: 999, ok: true, data: 1 });
    await tick(); // 不抛即通过
  });
});


describe('bridge interruption', () => {
  afterEach(() => vi.useRealTimers());

  it('rejects pending work on disconnect, refuses offline writes, and does not replay after ready', async () => {
    const [clientSide, serverSide] = makeTransportPair();
    const posted = vi.spyOn(clientSide, 'post');
    const client = makeBridgeClient(clientSide);
    const pending = client.request({ kind: 'schedule.runNow', id: 'daily' });
    const rejected = expect(pending).rejects.toThrow('crashed');
    serverSide.post({ t: 'evt', evt: { kind: 'engine.disconnected', reason: 'crashed' } });
    await rejected;
    await expect(client.request({ kind: 'schedule.runNow', id: 'daily' })).rejects.toThrow('disconnected');
    serverSide.post({ t: 'evt', evt: { kind: 'engine.ready' } });
    await tick();
    expect(posted).toHaveBeenCalledTimes(1);
    makeBridgeServer(serverSide, () => ['restored']);
    await expect(client.request({ kind: 'session.list' })).resolves.toEqual(['restored']);
  });

  it('bounds a missing response and drops its late result', async () => {
    vi.useFakeTimers();
    const sent: BridgeMessage[] = [];
    let receive!: (message: BridgeMessage) => void;
    const client = makeBridgeClient({ post: message => sent.push(message), onMessage: cb => { receive = cb; } }, { timeoutMs: 50 });
    const first = client.request({ kind: 'queue.digest' });
    const rejected = expect(first).rejects.toThrow('result is unknown');
    await vi.advanceTimersByTimeAsync(50);
    await rejected;
    const request = sent[0];
    if (request.t !== 'req') throw new Error('expected request');
    receive({ t: 'res', id: request.id, clientId: request.clientId, ok: true, data: 'late' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not confuse a response for a previous renderer with a reused numeric id', async () => {
    const [clientSide, serverSide] = makeTransportPair();
    const requests: BridgeMessage[] = [];
    serverSide.onMessage(message => requests.push(message));
    const oldClient = makeBridgeClient(clientSide);
    const newClient = makeBridgeClient(clientSide);
    const oldResult = oldClient.request({ kind: 'session.list' });
    let newFinished = false;
    const newResult = newClient.request({ kind: 'session.list' }).then(result => { newFinished = true; return result; });
    await tick();
    const [oldRequest, newRequest] = requests;
    if (oldRequest.t !== 'req' || newRequest.t !== 'req') throw new Error('expected requests');
    expect(oldRequest.id).toBe(newRequest.id);
    serverSide.post({ t: 'res', id: oldRequest.id, clientId: oldRequest.clientId, ok: true, data: 'old' });
    await expect(oldResult).resolves.toBe('old');
    expect(newFinished).toBe(false);
    serverSide.post({ t: 'res', id: newRequest.id, clientId: newRequest.clientId, ok: true, data: 'new' });
    await expect(newResult).resolves.toBe('new');
  });

  it('clears pending state when posting fails synchronously', async () => {
    vi.useFakeTimers();
    const client = makeBridgeClient({ post: () => { throw new Error('port closed'); }, onMessage: () => {} });
    await expect(client.request({ kind: 'session.list' })).rejects.toThrow('port closed');
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('extends only an explicitly long request while keeping normal request deadlines', async () => {
  vi.useFakeTimers();
  try {
    const sent: BridgeMessage[] = [];
    let receive!: (message: BridgeMessage) => void;
    const client = makeBridgeClient({ post: message => sent.push(message), onMessage: cb => { receive = cb; } }, { timeoutMs: 50 });
    const short = client.request({ kind: 'queue.digest' });
    const shortRejected = expect(short).rejects.toThrow('timed out');
    let settled = false;
    const long = client.request({ kind: 'maintenance.verify', directory: '/backup' }, { timeoutMs: 500 }).then(value => { settled = true; return value; });
    await vi.advanceTimersByTimeAsync(50); await shortRejected;
    expect(settled).toBe(false);
    const request = sent[1];
    if (request.t !== 'req') throw new Error('expected request');
    receive({ t: 'res', id: request.id, clientId: request.clientId, ok: true, data: { roots: 1 } });
    await expect(long).resolves.toEqual({ roots: 1 });
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});
