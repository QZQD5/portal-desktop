import { afterEach, expect, it, vi } from 'vitest';
import { createHistory, GatewayHistory } from '../desktop/renderer/chat/services/gateway-history';
import { HistoryCache } from '../desktop/renderer/chat/history/history-cache';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('keeps Home history local and sends the actual Loom endpoint when an account-specific cache scope is used', async () => {
  vi.stubGlobal('location', new URL('beings://chat'));
  vi.stubGlobal('indexedDB', undefined);
  const endpoint = 'https://fixture.test/being';
  const request = vi.fn(async (_url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get('X-Portal-Being-Endpoint')).toBe(endpoint);
    return Response.json({ messages: [], lastSeq: 0 });
  });
  vi.stubGlobal('fetch', request);
  const home = createHistory('home:account:being');
  const loom = createHistory(endpoint, 'loom:account:' + encodeURIComponent(endpoint));
  try {
    expect(await home.read(10)).toBeNull();
    expect(request).not.toHaveBeenCalled();
    expect(await loom.read(10)).toEqual({ messages: [], lastSeq: 0 });
    expect(request).toHaveBeenCalledOnce();
  } finally { home.close(); loom.close(); }
});

it('does not automatically upload an unowned IndexedDB archive to a linked Home account', async () => {
  const endpoint = 'https://fixture.test/shared';
  const databases = vi.fn(async () => [{ name: 'loom-history-' + encodeURIComponent(endpoint) }]);
  vi.stubGlobal('indexedDB', { databases });
  const request = vi.fn(async () => Response.json({ messages: [], lastSeq: 0, complete: true }));
  const history = new GatewayHistory(endpoint, request, 'loom:alice:' + encodeURIComponent(endpoint));
  await history.read(10);
  expect(databases).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledOnce();
  history.close();
});

it('imports legacy history before reads and never writes a second renderer history database', async () => {
  const endpoint = 'https://fixture.test/migration';
  vi.stubGlobal('indexedDB', { databases: async () => [{ name: 'loom-history-' + encodeURIComponent(endpoint) }] });
  vi.spyOn(HistoryCache.prototype, 'read').mockResolvedValue({ messages: [
    { seq: 99, role: 'user', content: '保留旧记录', scene_id: 'room' },
  ], lastSeq: 99 });
  const write = vi.spyOn(HistoryCache.prototype, 'write');
  const requests: string[] = [];
  const request = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push(url.pathname);
    expect(new Headers(init?.headers).get('X-Portal-Being-Endpoint')).toBe(endpoint);
    if (url.pathname.endsWith('/import')) {
      const body = JSON.parse(String(init?.body));
      expect(body.source).toBe('heart-indexeddb');
      if (body.complete) expect(body.messages[0].seq).toBe(99);
      else expect(body.messages).toEqual([]);
      return Response.json({ ok: true, complete: body.complete });
    }
    return Response.json({ messages: [{ seq: 1, role: 'user', content: '保留旧记录', scene_id: 'room' }], lastSeq: 1 });
  });
  const history = new GatewayHistory(endpoint, request);
  expect((await history.read(100)).messages[0].seq).toBe(1);
  await history.write([{ seq: 1, role: 'user', content: '新消息' }], 1);
  expect(write).not.toHaveBeenCalled();
  expect(requests).toEqual(['/api/local-history/import', '/api/local-history/import', '/api/local-history']);
});

it('rejects malformed or non-advancing history instead of looping indefinitely', async () => {
  vi.stubGlobal('indexedDB', undefined);
  const malformed = new GatewayHistory('https://fixture.test/malformed', async () => Response.json({ wrong: true }));
  await expect(malformed.read()).rejects.toThrow('响应格式');
  const messages = Array.from({ length: 500 }, (_, i) => ({ seq: i + 1, role: 'user', content: String(i) }));
  const repeating = new GatewayHistory('https://fixture.test/repeating', async () => Response.json({ messages, lastSeq: 500 }));
  await expect(repeating.read()).rejects.toThrow('游标未前进');
});
