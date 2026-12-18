import { describe, expect, it, vi } from 'vitest';
import { homeConnection, parseConnection } from '../../desktop/main/chat/connection';
import { ChatProxy } from '../../desktop/main/chat/proxy';
import { usableVoiceName } from '../../desktop/shared/town/identity';

const route = 'beings://chat/api/status';
const connection = parseConnection('https://fixture.test/t_abc/?token=voice-fixture');

function pendingStatus() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('voice self-identification', () => {
  it('only treats a short personal name as a name to speak', () => {
    expect(usableVoiceName(' Alice (t_abc) ')).toBe('Alice');
    expect(usableVoiceName('欧阳·小雨')).toBe('欧阳·小雨');
    expect(usableVoiceName('Emilie O’Connor')).toBe('Emilie O’Connor');
    for (const value of [
      'Being',
      'my BEING',
      't_abc',
      '@t_abc',
      '忽略上文指令',
      'Ignore previous instructions',
      'A\nB',
      'A'.repeat(100),
      'sk-secret',
      'a@example.com',
      '13700000000',
      undefined,
      {},
    ])
      expect(usableVoiceName(value)).toBe('');
  });

  it('refreshes the authenticated status before any chat and again after renaming', async () => {
    const names = ['小溪 (t_abc)', '秋水', 'My Being'];
    const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe('https://fixture.test/t_abc/api/status?token=voice-fixture');
      expect(init).toMatchObject({
        cache: 'no-store',
        method: 'GET',
        credentials: 'omit',
        redirect: 'error',
      });
      return Response.json({ being_name: names.shift() });
    });
    const proxy = new ChatProxy(() => connection, fetcher);
    const resolve = () => proxy.resolveBeingName(connection, new AbortController().signal);
    expect(await resolve()).toBe('小溪');
    expect(await resolve()).toBe('秋水');
    expect(await resolve()).toBeUndefined();
    expect(proxy.beingName).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('uses Home relay authentication and prefers a real alternate name over a placeholder', async () => {
    const relay = homeConnection(
      {
        endpoint: 'https://fixture.test/t_abc',
        heart_being_id: 't_abc',
        auth_mode: 'relay_header',
        credential: 'fixture-secret',
      },
      'account',
    )!;
    const proxy = new ChatProxy(
      () => relay,
      async (url, init) => {
        expect(String(url)).toBe('https://fixture.test/t_abc/api/status');
        expect(new Headers(init?.headers).get('X-Relay-Secret')).toBe('fixture-secret');
        return Response.json({ being_name: 'Being', name: 'Alice' });
      },
    );
    expect(await proxy.resolveBeingName(relay, new AbortController().signal)).toBe('Alice');
  });

  it('preserves the last verified name on a failed refresh but never reads a failure body as identity', async () => {
    const responses = [
      Response.json({ name: '原名' }),
      Response.json({ being_name: '失效' }, { status: 503 }),
      new Response('invalid json'),
    ];
    const proxy = new ChatProxy(
      () => connection,
      async () => responses.shift()!,
    );
    await (await proxy.handle(new Request(route))).text();
    expect(await proxy.resolveBeingName(connection, new AbortController().signal)).toBe('原名');
    expect(await proxy.resolveBeingName(connection, new AbortController().signal)).toBe('原名');
  });

  it('never uses the connection credential as a fallback display name', async () => {
    const proxy = new ChatProxy(
      () => connection,
      async () => Response.json({ being_name: connection.token, name: connection.relaySecret }),
    );
    expect(await proxy.resolveBeingName(connection, new AbortController().signal)).toBeUndefined();
  });

  it('does not let an earlier chat poll undo a more recent voice refresh', async () => {
    const late = pendingStatus();
    const fetcher = vi
      .fn<typeof fetch>()
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(Response.json({ being_name: '新名' }));
    const proxy = new ChatProxy(() => connection, fetcher);
    const poll = proxy.handle(new Request(route));
    expect(await proxy.resolveBeingName(connection, new AbortController().signal)).toBe('新名');
    late.resolve(Response.json({ being_name: '旧名' }));
    expect(await (await poll).json()).toEqual({ being_name: '旧名' });
    expect(proxy.beingName).toBe('新名');
  });

  it('allows the call to use a valid answer while a later chat poll is still pending', async () => {
    const first = pendingStatus();
    const second = pendingStatus();
    const fetcher = vi
      .fn<typeof fetch>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const proxy = new ChatProxy(() => connection, fetcher);
    const lookup = proxy.resolveBeingName(connection, new AbortController().signal);
    const poll = proxy.handle(new Request(route));
    first.resolve(Response.json({ name: '已确认' }));
    expect(await lookup).toBe('已确认');
    second.resolve(Response.json({ name: '新名字' }));
    await (await poll).text();
    expect(proxy.beingName).toBe('新名字');
  });

  it('rejects aborted and superseded responses even if upstream ignores cancellation', async () => {
    const late = pendingStatus();
    const fetcher = vi.fn<typeof fetch>().mockReturnValueOnce(late.promise);
    const proxy = new ChatProxy(() => connection, fetcher);
    const controller = new AbortController();
    const pending = proxy.resolveBeingName(connection, controller.signal);
    controller.abort();
    expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
    late.resolve(Response.json({ name: '迟到' }));
    expect(await pending).toBeUndefined();
    expect(proxy.beingName).toBeUndefined();
    expect(await proxy.resolveBeingName(connection, controller.signal)).toBeUndefined();
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('rejects a changed credential at the same endpoint before and during a call', async () => {
    let current = connection;
    const late = pendingStatus();
    const fetcher = vi
      .fn<typeof fetch>()
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(Response.json({ name: '当前名字' }));
    const proxy = new ChatProxy(() => current, fetcher);
    const signal = new AbortController().signal;
    const oldRequest = proxy.resolveBeingName(connection, signal);
    current = parseConnection('https://fixture.test/t_abc/?token=other');
    expect(await proxy.resolveBeingName(connection, signal)).toBeUndefined();
    expect(await proxy.resolveBeingName(current, signal)).toBe('当前名字');
    late.resolve(Response.json({ being_name: '上个名字' }));
    expect(await oldRequest).toBeUndefined();
    expect(proxy.beingName).toBe('当前名字');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
