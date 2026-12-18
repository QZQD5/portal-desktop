import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseConnection } from '../desktop/main/chat/connection';
import { NativeChatGateway } from '../desktop/main/chat/native-gateway';
import { ChatProxy } from '../desktop/main/chat/proxy';
import { DEFAULT_SOPHON_VOICE, DEFAULT_VOICE_PREFERENCES, VOICE_PRESETS } from '../desktop/shared/voice';

const connection = parseConnection('https://example.org/willow/?token=fixture-token');
const scene = { scene_id: 'scene-1', scene_meta: { client: 'desktop', scene_label: 'First' } };
const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const frames =
  frame('meta', { stream_id: 'being-stream' }) +
  frame('content_block_delta', { delta: { text: '答案' } }) +
  frame('meta', { persisted: { kind: 'self', seq: 999 } }) +
  frame('message_stop', {});
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean();
});

function fixture(
  fetcher: typeof fetch,
  options: Partial<ConstructorParameters<typeof NativeChatGateway>[0]> = {},
) {
  const directory = mkdtempSync(path.join(tmpdir(), 'native-chat-'));
  const gateway = new NativeChatGateway({
    directory,
    binding: () => ({ scene, connection }),
    fetcher,
    ...options,
  });
  const proxy = new ChatProxy(
    () => connection,
    (url, init) => gateway.fetchChat(url, init),
    () => scene,
  );
  proxy.localHistory = (route, init) => gateway.localHistory(route, init);
  proxy.voiceContext = (endpoint, sceneId) => gateway.voiceContext(endpoint, sceneId);
  cleanups.push(
    () => rmSync(directory, { recursive: true, force: true }),
    () => gateway.dispose(),
  );
  const get = (route: string) => proxy.handle(new Request('beings://chat/api/' + route));
  const post = (route: string, body: unknown) =>
    proxy.handle(
      new Request('beings://chat/api/' + route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );
  const send = (id: string) => post('chat/stream', { message: '问题', client_request_id: id });
  return { gateway, proxy, directory, get, post, send };
}

it('persists the call provider per Being and preserves Doubao voice settings when switching', () => {
  let current = connection;
  const { gateway } = fixture(vi.fn(), { binding: () => ({ scene, connection: current }) });
  const tuned = { selectedId: VOICE_PRESETS[0].id, speed: -20, loudness: 30 };
  gateway.speakerPreferences(current.endpoint, tuned);
  expect(gateway.speakerPreferences(current.endpoint, { provider: 'sophon' })).toEqual({ ...tuned, provider: 'sophon' });
  gateway.dispose();
  current = parseConnection('https://example.org/other/?token=fixture-token');
  expect(gateway.speakerPreferences(current.endpoint)).toEqual(DEFAULT_VOICE_PREFERENCES);
  current = connection;
  expect(() => gateway.speakerPreferences(current.endpoint, { provider: 'unknown' as never, speed: 10 })).toThrow('通话模型');
  expect(gateway.speakerPreferences(current.endpoint)).toEqual({ ...tuned, provider: 'sophon' });
  expect(gateway.speakerPreferences(current.endpoint, { provider: 'doubao' })).toEqual(tuned);
  gateway.dispose();
  expect(gateway.speakerPreferences(current.endpoint)).toEqual(tuned);
});

it('stores and validates Sophon tone independently of the Doubao preset and adjustments', () => {
  const { gateway } = fixture(vi.fn());
  const { endpoint } = connection;
  const doubao = { selectedId: VOICE_PRESETS[0].id, speed: -20, loudness: 30 };
  const sophon = { selectedId: 'chelsie_zh', speed: 100, loudness: -50 };
  gateway.speakerPreferences(endpoint, doubao);
  gateway.speakerPreferences(endpoint, { provider: 'sophon', sophon });
  gateway.dispose();
  expect(gateway.speakerPreferences(endpoint)).toEqual({ ...doubao, provider: 'sophon', sophon });
  expect(() => gateway.speakerPreferences(endpoint, { provider: 'doubao', sophon: doubao })).toThrow('预设音色');
  expect(() => gateway.speakerPreferences(endpoint, { speed: 10, sophon: { ...sophon, speed: 1.5 } })).toThrow('语速');
  expect(() => gateway.speakerPreferences(endpoint, { sophon: { ...sophon, loudness: -51 } })).toThrow('音量');
  expect(() => gateway.speakerPreferences(endpoint, { sophon: null as never })).toThrow('音色设置无效');
  expect(gateway.speakerPreferences(endpoint)).toEqual({ ...doubao, provider: 'sophon', sophon });
  expect(gateway.speakerPreferences(endpoint, { provider: 'doubao' })).toEqual({ ...doubao, sophon });
  expect(gateway.speakerPreferences(endpoint, { sophon: DEFAULT_SOPHON_VOICE })).toEqual({ ...doubao, sophon: DEFAULT_SOPHON_VOICE });
});

it('repairs stale Sophon settings on read without changing the Doubao voice', () => {
  const { gateway } = fixture(vi.fn());
  const { endpoint } = connection;
  const storage = gateway.voiceStateStore(endpoint)!;
  const doubao = { selectedId: VOICE_PRESETS[1].id, speed: 5, loudness: -10 };
  storage.set('voice-speaker', { ...doubao, sophon: { selectedId: 'retired', speed: 101, loudness: 15 } });
  const repaired = { ...doubao, sophon: { ...DEFAULT_SOPHON_VOICE, loudness: 15 } };
  expect(gateway.speakerPreferences(endpoint)).toEqual(repaired);
  expect(storage.get('voice-speaker')).toEqual(repaired);
});

it('keeps linked history, tasks and speaker settings separate even with the same token', async () => {
  let current = { ...connection, homeAccountId: 'alice' };
  const { gateway, get } = fixture(vi.fn(), { binding: () => ({ scene, connection: current }) });
  const { endpoint } = connection;
  gateway.speakerPreferences(endpoint, { provider: 'sophon' });
  gateway.saveVoiceTasks(endpoint, 'shared-key', [{ id: 'alice-task' }]);
  gateway.recordVoice('a', { ...scene, role: 'user', content: 'Alice' }, endpoint);
  current = { ...connection, homeAccountId: 'bob' };
  gateway.ensure();
  expect.soft(gateway.readVoiceTasks(endpoint, 'shared-key')).toBeUndefined();
  expect.soft(gateway.speakerPreferences(endpoint)).toEqual(DEFAULT_VOICE_PREFERENCES);
  expect.soft((await (await get('history')).json()).messages).toEqual([]);
  current = { ...connection, homeAccountId: 'alice', token: 'rotated' };
  expect((await (await get('history')).json()).messages).toMatchObject([{ content: 'Alice' }]);
});

it('leaves unowned old voice records with the direct pairing when a Home account signs in', async () => {
  let current: typeof connection = { ...connection, homeAccountId: 'alice' };
  const { directory, get, post } = fixture(vi.fn(), { binding: () => ({ scene, connection: current }) });
  const id = createHash('sha256').update(connection.endpoint + '\n' + scene.scene_id).digest('hex');
  const folder = path.join(directory, 'voice', id);
  mkdirSync(folder, { recursive: true });
  const db = new DatabaseSync(path.join(folder, 'gateway.sqlite3'));
  db.exec('CREATE TABLE messages(id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
  db.prepare('INSERT INTO messages VALUES(1,?)').run(JSON.stringify({
    sessionId: 'old-call', id: 'v', role: 'user', content: '旧配对语音',
  }));
  db.close();
  expect.soft((await (await get('local-history')).json()).messages).toEqual([]);
  const stale = await post('local-history/import', { source: 'heart-indexeddb', messages: [] });
  expect.soft(stale.status).toBe(409);
  current = connection;
  expect((await (await get('local-history')).json()).messages).toMatchObject([{ content: '旧配对语音' }]);
});

it('keeps Home relay credentials in the Heart header and uses the new credential after rotation', async () => {
  let binding = { ...connection, token: '', relaySecret: 'first-secret', authMode: 'relay_header' as const, homeAccountId: 'account' };
  const credentials: (string | null)[] = [];
  const { send } = fixture(async (url, init) => {
    expect(new URL(String(url)).searchParams.has('token')).toBe(false);
    credentials.push(new Headers(init?.headers).get('X-Relay-Secret'));
    return new Response(frames, { headers: { 'content-type': 'text/event-stream' } });
  }, { binding: () => ({ scene, connection: binding }) });
  await (await send('first')).text();
  binding = { ...binding, relaySecret: 'next-secret' };
  await (await send('second')).text();
  expect(credentials).toEqual(['first-secret', 'next-secret']);
});

it('passes the visible prepared JSON to Heart and deduplicates its local receipt without sending the receipt upstream', async () => {
  const body = JSON.stringify({ message: '语音提问', ...scene });
  const upstream = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    expect(init?.body).toBe(body);
    expect(new Headers(init?.headers).has('X-Portal-Request-Id')).toBe(false);
    return new Response(frames, { headers: { 'content-type': 'text/event-stream' } });
  });
  const { proxy, gateway } = fixture(upstream);
  const submit = () => {
    expect(proxy.prepareScene(connection.endpoint, scene.scene_id, 'recognized-turn')).toEqual({ scene, includePortalNotice: false });
    return proxy.handle(new Request('beings://chat/api/chat/stream', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Portal-Request-Id': 'recognized-turn' }, body,
    }));
  };
  expect(await (await submit()).text()).toContain('答案');
  gateway.dispose();
  expect((await submit()).status).toBe(202);
  expect(upstream).toHaveBeenCalledTimes(1);
});

it('sends recent speech once in the visible request, keeps the original text in history and pairs the spoken reply', async () => {
  const onReply = vi.fn();
  const posts: string[] = [];
  const { proxy, gateway, get } = fixture(async (_, init) => {
    posts.push(String(init?.body));
    if (posts.length === 1) return new Response('busy', { status: 429 });
    return new Response(frames, { headers: { 'content-type': 'text/event-stream' } });
  }, { onReply });
  const { endpoint } = connection;
  const user = { scene_id: scene.scene_id, source: 'voice-user', role: 'user', content: '给方案起两个代号' };
  gateway.recordVoice('voice:1', user, endpoint);
  const assistant = { ...user, role: 'assistant', source: 'voice-assistant', content: '松风和青石' };
  gateway.recordVoice('voice:2', { ...assistant, voicePending: true }, endpoint);
  gateway.recordVoice('voice:2', { ...assistant, voicePending: false, playbackStatus: 'cancelled' }, endpoint);
  gateway.recordVoice('draft', { ...user, unconfirmed: true, content: '未定稿' }, endpoint);
  gateway.recordVoice('private', { ...user, content: '验证码 1234' }, endpoint);
  gateway.recordVoice('another', { ...user, scene_id: 'another', content: '其他场景' }, endpoint);
  gateway.dispose();

  const original = '选第二个，周五交';
  const prepare = async () => (await proxy.prepareChatScene(endpoint, scene.scene_id, 'choose', original))!.message!;
  const send = (message: string) => proxy.handle(new Request('beings://chat/api/chat/stream', {
    method: 'POST', headers: { 'X-Portal-Request-Id': 'choose' }, body: JSON.stringify({ message, ...scene }),
  }));
  const message = await prepare();
  expect(message).toContain(original + '\n\n[客户端语音会话背景]');
  expect(message).toContain(user.content);
  expect(message).toContain('松风和青石');
  expect(message).toContain('未确认听完');
  expect(message).not.toMatch(/未定稿|1234|其他场景/);
  expect((await send(original)).status).toBe(409);
  const rejected = await send(await prepare());
  expect(rejected.status).toBe(429);
  expect(await rejected.text()).toBe('busy');
  expect(await prepare()).toBe(message);
  gateway.recordVoice('later', { ...user, content: '再加一份' }, endpoint);
  expect(await (await send(message)).text()).toContain('答案');
  expect(posts).toEqual(Array(2).fill(JSON.stringify({ message, ...scene })));
  expect(onReply).toHaveBeenCalledExactlyOnceWith(scene.scene_id, '答案', expect.any(Number), original);
  const { messages } = await (await get('history')).json();
  expect(messages.filter((m: { source: string }) => m.source === 'text-user')).toMatchObject([{ content: original }]);
  expect(JSON.stringify(messages)).not.toContain('客户端语音会话背景');
  const next = await prepare();
  expect(next).toContain('再加一份');
  expect(next).not.toContain('松风和青石');
  expect((await send(next)).status).toBe(202); // Local duplicate, no new upstream receipt.
  expect(gateway.voiceContext(endpoint, scene.scene_id)?.suffix).toContain('再加一份');
});

it('keeps late ASR ahead of its own reply in both directions and only confirms the delegated snapshot', () => {
  const { gateway } = fixture(async () => new Response(null, { status: 204 }));
  const { endpoint } = connection;
  const sceneId = scene.scene_id;
  for (const turnId of ['1', '2']) {
    const reply = { turnId, scene_id: sceneId, source: 'voice-assistant', role: 'assistant', content: '回答' + turnId };
    gateway.recordVoice('a' + turnId, { ...reply, voicePending: true }, endpoint);
    gateway.recordVoice('u' + turnId, { turnId, scene_id: sceneId, source: 'voice-user', role: 'user', content: '问题' + turnId }, endpoint);
    gateway.recordVoice('a' + turnId, { ...reply, voicePending: false, playbackStatus: 'ended' }, endpoint);
  }
  const restored = gateway.recentVoiceContext(endpoint, sceneId);
  expect(restored.map(row => row.content)).toEqual(['问题1', '回答1', '问题2', '回答2']);
  expect(gateway.voiceContext(endpoint, sceneId)?.suffix).toMatch(/问题1.*回答1.*问题2.*回答2/);
  gateway.confirmVoiceContext(sceneId, { seqs: restored.slice(0, 2).map(row => row.seq) });
  const remaining = gateway.voiceContext(endpoint, sceneId)?.suffix;
  expect(remaining).not.toMatch(/问题1|回答1/);
  expect(remaining).toMatch(/问题2.*回答2/);
});

it('keeps diagnostic text in the archive but excludes it from the next realtime voice context', async () => {
  const { gateway, get } = fixture(vi.fn());
  const content = 'LLM connection error: ECONNRESET request_id=abcd';
  gateway.recordVoice('task-result:error', { scene_id: scene.scene_id, role: 'assistant',
    source: 'agent-result', content, spokenText: content }, connection.endpoint);
  const [reply] = gateway.recentVoiceContext(connection.endpoint, scene.scene_id);
  expect(reply.content).toContain('连接');
  expect(JSON.stringify(reply)).not.toMatch(/LLM|ECONNRESET|abcd/);
  expect((await (await get('local-history')).json()).messages).toMatchObject([{content}]);
});

it('retains a correction across redial and delivers the final interruption after a pending snapshot was accepted', () => {
  const { gateway } = fixture(async () => new Response(null, { status: 204 }));
  const { endpoint } = connection;
  const sceneId = scene.scene_id;
  const id = 'task-result:date';
  gateway.recordVoice(id, { scene_id: sceneId, role: 'assistant', source: 'agent-result',
    voiceKey: 'agent:date', voicePending: true, content: '核实后是周四。周五不对。' }, endpoint);
  expect(gateway.recentVoiceContext(endpoint, sceneId)).toMatchObject([{ source: 'agent-result', voicePending: true }]);
  const row = { role: 'assistant' as const, content: '更正为周四。', spokenText: '更正为周四。', replyId: id, playbackStarted: true };
  gateway.recordPlayback(endpoint, sceneId, 'call', { ...row, playbackStatus: 'started' });
  const first = gateway.voiceContext(endpoint, sceneId)!;
  expect(first.suffix).toContain('"playbackStatus":"started"');
  gateway.recordPlayback(endpoint, sceneId, 'call', { ...row, playbackStatus: 'cancelled', playbackReason: 'user_interruption' });
  gateway.confirmVoiceContext(sceneId, first);
  const final = gateway.voiceContext(endpoint, sceneId)!;
  expect(JSON.parse(final.suffix.split('\n').at(-2)!).messages).toMatchObject([{
    replyId: id, content: '核实后是周四。周五不对。', spokenText: row.spokenText,
    playbackStatus: 'cancelled', playbackReason: 'user_interruption',
  }]);
  gateway.recordPlayback(endpoint, sceneId, 'call', { ...row, playbackStatus: 'cancelled',
    playbackReason: 'user_interruption', playedMs: 388, speechDuringPlayback: true });
  gateway.confirmVoiceContext(sceneId, final);
  const measured = gateway.voiceContext(endpoint, sceneId)!;
  expect(JSON.parse(measured.suffix.split('\n').at(-2)!).messages).toMatchObject([{ replyId: id, playedMs: 388, speechDuringPlayback: true }]);
  gateway.confirmVoiceContext(sceneId, measured);
  expect(gateway.voiceContext(endpoint, sceneId)).toBeUndefined();
});

it('persists one local call marker and reads only that call’s confirmed speech in conversation order', async () => {
  const upstream = vi.fn();
  const { gateway, get } = fixture(upstream);
  const { endpoint } = connection;
  const record = (id: string, row: object) => gateway.recordVoice('voice:call:' + id, {
    scene_id: scene.scene_id, sessionId: 'call', role: 'assistant', content: id, turnId: 'turn',
    source: 'voice-assistant', voiceKey: 'voice:' + id, ...row,
  }, endpoint);
  record('answer', { playbackStatus: 'cancelled' });
  record('question', { role: 'user', source: 'voice-user', voiceKey: 'user:turn' });
  record('draft', { unconfirmed: true });
  record('typed', { source: 'text-being' });
  record('work', { source: 'agent-result' });
  record('other-scene', { scene_id: 'other' });
  record('other-call', { sessionId: 'next' });
  const before = gateway.recentVoiceContext(endpoint, scene.scene_id);
  const context = gateway.voiceContext(endpoint, scene.scene_id);
  const start = Date.now() - 62000;
  gateway.recordCall(endpoint, scene, 'call', start);
  gateway.recordCall(endpoint, scene, 'call', start);
  expect(gateway.recentVoiceContext(endpoint, scene.scene_id)).toEqual(before);
  expect(gateway.voiceContext(endpoint, scene.scene_id)).toEqual(context);
  gateway.dispose();
  const { messages } = await (await get('local-history?scene=scene-1&limit=1')).json();
  expect(messages).toMatchObject([{ role: 'system', type: 'marker', content: '', voiceCall: { sessionId: 'call' } }]);
  expect(messages[0].voiceCall.durationMs).toBeGreaterThanOrEqual(62000);
  expect((await (await get('local-history?scene=scene-1')).json()).messages.filter((row: { voiceCall?: unknown }) => row.voiceCall)).toHaveLength(1);
  expect((await (await get('local-history?scene=scene-1&voice_call=call')).json()).messages).toEqual([
    { seq: 2, role: 'user', content: 'question', interrupted: false },
    { seq: 1, role: 'assistant', content: 'answer', interrupted: true },
  ]);
  expect(await (await get('local-history?scene=other&voice_call=next')).json()).toEqual({ messages: [] });
  expect(upstream).not.toHaveBeenCalled();
});

it('keeps only playback facts for a cut-off draft until the matching handoff is accepted', () => {
  const { gateway } = fixture(vi.fn());
  gateway.ensure();
  const { endpoint } = connection;
  const sceneId = scene.scene_id;
  const row = { role: 'assistant', source: 'voice-assistant', provider: 'doubao', replyId: 'voice:early',
    content: '临时转写', spokenText: '未确认的口播稿', playbackStarted: true, playbackStatus: 'cancelled',
    playbackReason: 'text_interruption' } as const;
  gateway.recordPlayback(endpoint, sceneId, 'call', row);
  expect(gateway.recentVoiceContext(endpoint, sceneId)).toEqual([]);
  expect(gateway.voiceContext(endpoint, 'other')).toBeUndefined();
  const first = gateway.voiceContext(endpoint, sceneId)!;
  const expected = { source: 'voice-assistant', provider: 'doubao', replyId: row.replyId,
    playbackStarted: true, playbackStatus: 'cancelled', playbackReason: 'text_interruption' };
  expect(JSON.parse(first.suffix.split('\n').at(-2)!)).toEqual({ messages: [], playbackEvents: [expected] });
  gateway.recordPlayback(endpoint, sceneId, 'call', { ...row, playedMs: 253, speechDuringPlayback: true });
  gateway.confirmVoiceContext(sceneId, first);
  const final = gateway.voiceContext(endpoint, sceneId)!;
  expect(final.playbackEvents).toEqual([{ ...expected, playedMs: 253, speechDuringPlayback: true }]);
  gateway.confirmVoiceContext(sceneId, final);
  expect(gateway.voiceContext(endpoint, sceneId)).toBeUndefined();
});

it('scopes bounded handoff to the credential and hides client-only text when restoring a call', async () => {
  let binding = connection;
  const { gateway, post } = fixture(async () =>
    new Response(frames, { headers: { 'content-type': 'text/event-stream' } }),
    { binding: () => ({ scene, connection: binding }) });
  await (await post('chat/stream', { message: '周五交\n\n[客户端斜杠功能上下文]\n内部说明\n[/客户端斜杠功能上下文]' })).text();
  expect(gateway.recentVoiceContext(connection.endpoint, scene.scene_id).map(row => row.content)).toEqual(['周五交', '答案']);
  for (let i = 1; i <= 10; i++) gateway.recordVoice('u' + i,
    { scene_id: scene.scene_id, source: 'voice-user', role: 'user', content: '第' + i + '个' }, connection.endpoint);
  const pending = () => gateway.voiceContext(connection.endpoint, scene.scene_id)?.suffix;
  expect(pending()).not.toContain('第2个');
  expect(pending()).toContain('第3个');
  binding = { ...connection, token: 'other' };
  expect(pending()).toBeUndefined();
  binding = connection;
  expect(pending()).toContain('第10个');
});

it('delivers reply receipts with local seqs, replays local events, and never reposts an accepted id', async () => {
  const upstream = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    expect(JSON.parse(String(init?.body))).toEqual({ ...scene, message: '问题' });
    return new Response(frames, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
  });
  const { get, send, gateway } = fixture(upstream);
  const response = await send('abc');
  const text = await response.text();
  const { messages } = await (await get('history')).json();
  expect(messages.map((r: { content: string }) => r.content)).toEqual(['问题', '答案']);
  const { events, ...active } = await (await get('stream/active?after=1')).json();
  expect(active).toMatchObject({ finished: true, scene_id: scene.scene_id, next_seq: 4 });
  expect(text).toContain(active.stream_id);
  expect(events.map((e: { data: { persisted: { seq: number } } }) => e.data.persisted.seq)).toEqual([
    messages[1].seq,
    messages[1].seq,
  ]);
  gateway.dispose();
  expect((await send('abc')).status).toBe(202);
  expect(upstream).toHaveBeenCalledTimes(1);
});

it('reopens a Python-format SQLite archive, migrates indexed rows once, and preserves a scene cursor', async () => {
  const { gateway, directory, get, post } = fixture(async () => new Response(null, { status: 204 }));
  const scope = createHash('sha256').update(connection.endpoint).digest('hex');
  const folder = path.join(directory, 'gateway', scope);
  mkdirSync(folder, { recursive: true });
  const db = new DatabaseSync(path.join(folder, 'history.sqlite3'));
  db.exec(
    'CREATE TABLE history(seq INTEGER PRIMARY KEY AUTOINCREMENT, identity TEXT UNIQUE NOT NULL, scene TEXT NOT NULL, body TEXT NOT NULL)',
  );
  db.prepare('INSERT INTO history VALUES(41,?,?,?)').run(
    'voice:old:row',
    scene.scene_id,
    JSON.stringify({
      scene_id: scene.scene_id,
      scene_label: 'First',
      role: 'assistant',
      content: '旧语音',
      at: '2024-01-01',
      voiceKey: 'row',
    }),
  );
  db.close();
  const legacy = {
    messages: [{ role: 'user', scene_id: scene.scene_id, scene_label: 'First', content: '旧文字', seq: 99 }],
    complete: true,
  };
  expect((await (await post('local-history/import', legacy)).json()).complete).toBe(true);
  await post('local-history/import', legacy);
  gateway.recordVoice(
    'voice:new:row',
    { scene_id: scene.scene_id, scene_label: 'First', role: 'user', content: '新语音' },
    connection.endpoint,
  );
  const page = await (await get('local-history?after=41')).json();
  expect(page.messages.map((r: { content: string }) => r.content)).toEqual(['旧文字', '新语音']);
  expect((await (await get('local-history?before=42')).json()).messages[0]).toMatchObject({
    seq: 41,
    voiceKey: 'row',
  });
  expect((await (await get('local-history/scenes')).json()).scenes[0]).toMatchObject({
    sceneId: scene.scene_id,
    messageCount: 3,
  });
});

it('recovers a disconnected native stream from its durable upstream cursor without sending twice', async () => {
  let sends = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    expect(url.searchParams.get('token')).toBe(connection.token);
    if (init?.method === 'POST') {
      sends++;
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                frame('meta', { stream_id: 'up' }) + frame('content_block_delta', { delta: { text: '先' } }),
              ),
            );
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }
    expect(url.searchParams.get('after')).toBe('1');
    return Response.json({
      stream_id: 'up',
      finished: true,
      events: [
        { event: 'content_block_delta', seq: 2, data: { delta: { text: '后' } } },
        { event: 'message_stop', seq: 3, data: {} },
      ],
    });
  };
  const { gateway, send, get } = fixture(fetcher);
  const reader = (await send('one')).body!.getReader();
  let text = '';
  while (!text.includes('先')) text += new TextDecoder().decode((await reader.read()).value);
  await reader.cancel();
  gateway.dispose();
  gateway.ensure();
  await expect.poll(async () => (await (await get('history')).json()).messages.at(-1).content).toBe('先后');
  expect(sends).toBe(1);
});

it('forwards upstream admission errors unchanged and allows an explicit retry only for a rejected send', async () => {
  const fetcher = vi.fn(
    async () => new Response('原始错误', { status: 429, headers: { 'content-type': 'text/plain' } }),
  );
  const { send, gateway } = fixture(fetcher);
  for (let i = 0; i < 2; i++) {
    const response = await send('retry');
    expect(response.status).toBe(429);
    expect(response.headers.get('content-type')).toBe('text/plain');
    expect(await response.text()).toBe('原始错误');
    expect(gateway.recentVoiceContext(connection.endpoint, scene.scene_id)).toEqual([]);
  }
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('keeps recent confirmed voice context and pending tasks scoped to the original Being and scene', () => {
  const { gateway } = fixture(async () => new Response(null, { status: 204 }));
  for (let i = 0; i < 21; i++)
    gateway.recordVoice(
      'voice:' + i,
      { scene_id: scene.scene_id, role: 'assistant', content: String(i) },
      connection.endpoint,
    );
  gateway.recordVoice(
    'partial',
    { scene_id: scene.scene_id, role: 'assistant', content: 'partial', voicePending: true },
    connection.endpoint,
  );
  gateway.recordVoice(
    'other',
    { scene_id: 'scene-2', role: 'assistant', content: 'other' },
    connection.endpoint,
  );
  gateway.saveVoiceTasks(connection.endpoint, scene.scene_id, [{ id: 'old' }]);
  gateway.saveVoiceTasks('https://other.example.test', scene.scene_id, []);
  gateway.dispose();
  expect(gateway.recentVoiceContext(connection.endpoint, scene.scene_id).map((row) => row.content)).toEqual(
    Array.from({ length: 16 }, (_, i) => String(i + 5)),
  );
  expect(gateway.readVoiceTasks(connection.endpoint, scene.scene_id)).toEqual([{ id: 'old' }]);
  expect(gateway.readVoiceTasks(connection.endpoint, 'scene-2')).toBeUndefined();
});

it('requires the child control tool receipt even when the parent stream has already finished', async () => {
  let verified = false;
  const onSend = vi.fn();
  const { send, get, post } = fixture(
    async (_input, init) => {
      const control = JSON.parse(String(init?.body)).message.includes('portal_subagent_control');
      const body = control
        ? verified
          ? frame('tool_use', {
              id: 'cancel',
              name: 'act',
              input: { body: 'portal_subagent_control --task sub_child' },
            }) +
            frame('tool_result', {
              id: 'cancel',
              content: [{ type: 'text', text: '{"task_id":"sub_child","status":"cancelled"}' }],
            })
          : frame('content_block_delta', { delta: { text: '已经取消' } })
        : frame('meta', { stream_id: 'up' }) +
          frame('tool_use', { id: 'spawn', name: 'portal_subagent_spawn' }) +
          frame('tool_result', { id: 'spawn', result: { task_id: 'sub_child', status: 'queued' } }) +
          frame('message_stop', {});
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    },
    { onSend },
  );
  await (await send('id')).text();
  const active = await (await get('stream/active')).json();
  expect(active).toMatchObject({ finished: true, awaiting_subagents: true });
  expect((await post('stop', { stream_id: active.stream_id })).status).toBe(409);
  verified = true;
  expect((await post('stop', { stream_id: active.stream_id })).status).toBe(200);
  expect(await (await get('stream/active')).json()).toMatchObject({ finished: true, stopped: true });
  await send('id');
  expect(onSend).toHaveBeenCalledTimes(1);
});

it('joins a 202 stream using the original scene and never resubmits a duplicate', async () => {
  let sends = 0;
  const { send, get } = fixture(async (_input, init) => {
    if (init?.method === 'POST') {
      sends++;
      return new Response('已进入队列', { status: 202, headers: { 'content-type': 'text/plain' } });
    }
    return Response.json({
      stream_id: 'active',
      scene_id: scene.scene_id,
      finished: true,
      events: [
        { seq: 1, event: 'content_block_delta', data: { delta: { text: '已完成' } } },
        { seq: 2, event: 'message_stop', data: {} },
      ],
    });
  });
  const admitted = await send('once');
  expect(await admitted.text()).toBe('已进入队列');
  await expect.poll(async () => (await (await get('history')).json()).messages.at(-1).content).toBe('已完成');
  expect((await send('once')).status).toBe(202);
  expect(sends).toBe(1);
});

it('correlates a background callback while a human stream owns the replay window', async () => {
  const id = 'task_' + 'a'.repeat(32);
  const onChildResult = vi.fn(() => true);
  const { send, get } = fixture(
    async (_input, init) => {
      if (init?.method === 'POST')
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(frame('meta', { stream_id: 'human' })));
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      return Response.json({
        origin: 'callback',
        stream_id: 'cb',
        scene_id: scene.scene_id,
        finished: true,
        events: [
          { seq: 1, event: 'content_block_delta', data: { delta: { text: '<!-- gateway-' } } },
          { seq: 2, event: 'content_block_delta', data: { delta: { text: 'task: ' + id + ' -->\n结果' } } },
          { seq: 3, event: 'message_stop', data: {} },
        ],
      });
    },
    { onChildResult },
  );
  const body = (await send('human')).body!;
  const active = await (await get('stream/active')).json();
  await vi.waitFor(() => expect(onChildResult).toHaveBeenCalledWith(scene.scene_id, [id], 'cb', '结果', {}), {
    timeout: 5000,
    interval: 60,
  });
  expect((await (await get('stream/active')).json()).stream_id).toBe(active.stream_id);
  expect((await (await get('history')).json()).messages).toHaveLength(1);
  await body.cancel();
});

it('sends a spoken correction only to the matching live text stream and keeps its original reader', async () => {
  const corrections: unknown[] = [];
  let active = 'other';
  let finish!: () => void;
  const { gateway, send, get } = fixture(async (input, init) => {
    if (String(input).includes('/api/stream/active'))
      return Response.json({ stream_id: active, scene_id: scene.scene_id, finished: false });
    const body = JSON.parse(String(init?.body));
    if (body.message === '问题') return new Response(new ReadableStream({
      start(controller) {
        const encode = new TextEncoder();
        controller.enqueue(encode.encode(frame('meta', { stream_id: 'up' })));
        finish = () => {
          controller.enqueue(encode.encode(frame('content_block_delta', { delta: { text: '三项清单' } }) + frame('message_stop', {})));
          controller.close();
        };
      },
    }), { headers: { 'content-type': 'text/event-stream' } });
    corrections.push(body);
    return new Response(null, { status: 202 });
  });
  const reader = (await send('checklist')).body!.getReader();
  await reader.read();
  const original = gateway.activeText(scene.scene_id)!;
  expect(original.objective).toBe('问题');
  const correct = () => gateway.updateText(scene.scene_id, original.stream_id, original.order, '只列三项');
  expect((await correct()).status).toBe(409);
  active = 'up';
  expect((await correct()).status).toBe(202);
  expect((await correct()).status).toBe(409);
  expect(corrections).toEqual([{ ...scene, message: '用户修正当前工作的要求：\n只列三项' }]);
  finish();
  await expect.poll(() => gateway.activeText(scene.scene_id)).toBeUndefined();
  expect((await (await get('history')).json()).messages.map((row: { content: string }) => row.content)).toEqual(['问题', '三项清单']);
  await reader.cancel();
});

it('checks the original stream, scene and request order when stopping typed work from voice', async () => {
  let stopCalls = 0;
  const { gateway, send } = fixture(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/api/stop')) {
      stopCalls++;
      expect(JSON.parse(String(init?.body))).toEqual({ stream_id: 'up' });
      return Response.json({ ok: true, stream_id: 'up' });
    }
    if (JSON.parse(String(init?.body)).message === '问题')
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(frame('meta', { stream_id: 'up' })));
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    throw new Error('unexpected request');
  });
  const response = await send('x'),
    reader = response.body!.getReader();
  await reader.read();
  const work = gateway.activeText(scene.scene_id)!;
  expect(gateway.activeText('other')).toBeUndefined();
  expect((await gateway.stopText('other', work.stream_id, work.order)).status).toBe(409);
  expect((await gateway.stopText(scene.scene_id, work.stream_id, work.order - 1)).status).toBe(409);
  expect((await gateway.stopText(scene.scene_id, work.stream_id, work.order)).status).toBe(200);
  expect(gateway.activeText(scene.scene_id)).toBeUndefined();
  expect(stopCalls).toBe(1);
  await reader.cancel();
});

it('rejects an IndexedDB import whose Being changed during the body read', async () => {
  let current = connection,
    release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const request = new Request('beings://chat/api/local-history/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Portal-Being-Endpoint': current.endpoint },
    body: '{"messages":[]}',
  });
  const original = request.text.bind(request);
  vi.spyOn(request, 'text').mockImplementation(async () => {
    await blocked;
    return original();
  });
  const proxy = new ChatProxy(
    () => current,
    fetch,
    () => scene,
  );
  proxy.localHistory = vi.fn(async () => Response.json({ ok: true }));
  const pending = proxy.handle(request);
  current = parseConnection('https://example.org/other/?token=second');
  release();
  expect((await pending).status).toBe(409);
  expect(proxy.localHistory).not.toHaveBeenCalled();
});

it('migrates Python notes, alarms and receipt-backed work once for the existing pairing', () => {
  const second = { ...scene, scene_id: 'two' };
  const { gateway, directory } = fixture(async () => new Response(null, { status: 204 }), {
    scenes: () => [scene, second],
  });
  const scope = createHash('sha256').update(connection.endpoint).digest('hex');
  const account = createHash('sha256').update(connection.token).digest('hex') + ':';
  const folder = path.join(directory, 'gateway', scope);
  mkdirSync(folder, { recursive: true });
  const db = new DatabaseSync(path.join(folder, 'gateway.sqlite3'));
  db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const put = db.prepare('INSERT INTO kv VALUES(?,?)');
  put.run('notes_v2', JSON.stringify({ 购物: { items: ['茶'], updated_at: 123 } }));
  const base = { objective: '旧任务', scene: second, createdAt: 100, activity: [] };
  put.run(
    'tasks',
    JSON.stringify({
      alarm: {
        ...base,
        id: 'alarm',
        status: 'scheduled',
        schedule: {
          type: 'reminder',
          executeAt: 9999999999999,
          recurrence: 'daily',
          seriesId: 'series',
          timeZone: 'Asia/Shanghai',
        },
      },
      unsafe: { ...base, id: 'unsafe', status: 'running', being: { submitted: true } },
      queued: { ...base, id: 'queued', status: 'queued' },
      recover: {
        ...base,
        id: 'recover',
        status: 'recovering',
        being: { submitted: true, endpoint: connection.endpoint, scene_id: 'two', stream_id: 'upstream' },
      },
      finished: { ...base, id: 'finished', status: 'completed', result: '旧结果' },
    }),
  );
  db.close();
  const notesKey = JSON.stringify([account + scene.scene_id, 'notes_v2']);
  expect(gateway.readVoiceTasks(connection.endpoint, notesKey)).toEqual({
    购物: { items: ['茶'], updated_at: 123 },
  });
  expect(
    gateway.readVoiceTasks(connection.endpoint, JSON.stringify([account + 'two', 'notes_v2'])),
  ).toBeUndefined();
  const tasks = gateway.readVoiceTasks(connection.endpoint, account + 'two') as {
    id: string;
    status: string;
    error?: string;
  }[];
  expect(tasks).toHaveLength(5);
  expect(tasks.find((t) => t.id === 'alarm')).toMatchObject({
    status: 'scheduled',
    schedule: { seriesId: 'series', executeAt: 9999999999999 },
  });
  expect(tasks.find((t) => t.id === 'recover')).toMatchObject({
    status: 'running',
    submitted: true,
    streamId: 'upstream',
  });
  expect(tasks.find((t) => t.id === 'finished')).toMatchObject({ status: 'completed', result: '旧结果' });
  for (const id of ['unsafe', 'queued'])
    expect(tasks.find((t) => t.id === id)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('核对'),
    });
  gateway.saveVoiceTasks(connection.endpoint, notesKey, {});
  gateway.dispose();
  gateway.ensure();
  expect(gateway.readVoiceTasks(connection.endpoint, notesKey)).toEqual({});
  expect(gateway.readVoiceTasks(connection.endpoint, account + 'two')).toHaveLength(5);
});

it('keeps unscoped old notes out of a new pairing introduced after startup', () => {
  let bound: { connection: typeof connection; scene: typeof scene } | null = null;
  const { gateway, directory } = fixture(async () => new Response(null, { status: 204 }), {
    binding: () => bound,
  });
  const folder = path.join(
    directory,
    'gateway',
    createHash('sha256').update(connection.endpoint).digest('hex'),
  );
  mkdirSync(folder, { recursive: true });
  const db = new DatabaseSync(path.join(folder, 'gateway.sqlite3'));
  db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.prepare('INSERT INTO kv VALUES(?,?)').run('notes', '{"old":["private"]}');
  db.close();
  bound = { connection, scene };
  const account = createHash('sha256').update(connection.token).digest('hex') + ':' + scene.scene_id;
  expect(gateway.readVoiceTasks(connection.endpoint, JSON.stringify([account, 'notes_v2']))).toBeUndefined();
});
