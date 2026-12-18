import { expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { VoiceGateway, type GatewayOptions } from '../desktop/main/voice/gateway';
import { VoicePreviewNetwork } from '../desktop/main/voice/preview-network';
import { parseConnection } from '../desktop/main/chat/connection';
import { NativeHistory } from '../desktop/main/chat/native-history';
import { ChatSessions } from '../desktop/main/chat/scene';
import { encodeVoiceSample } from '../desktop/renderer/voice/voice-sample';
import { DEFAULT_CALL_VOICE, DEFAULT_VOICE_PREFERENCES, voiceSessionRequest, VOICE_PRESETS, VOICE_PREVIEW_TEXT, type VoiceEvent } from '../desktop/shared/voice';

const scene = { scene_id: 'fixture-scene', scene_meta: { client: 'desktop', scene_label: 'Fixture' } };
async function options(env: NodeJS.ProcessEnv): Promise<GatewayOptions> {
  const directory = await mkdtemp(path.join(tmpdir(), 'portal-voice-connection-'));
  return { directory, resources: directory, packaged: false, env, ringbackMs: 0,
    binding: () => ({ connection: parseConnection('https://being.example/fixture/?token=private-being'), scene }),
    emit: () => {},
  };
}

const sophonKey = 'secret-sophon-fixture';

it('answers an unknown name through the paired Being once, suppresses speculative replies and drops old lookups', async () => {
  const posts: string[] = [], spoken: string[] = [], openings: object[] = [], updates: string[] = [];
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') { response.writeHead(204).end(); return; }
    let body = '';
    for await (const chunk of request) body += chunk;
    posts.push(JSON.parse(body).message);
    response.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(
      'event: content_block_delta\ndata: ' + JSON.stringify({delta:{text:'我叫 Alice，咱俩上回聊的是摄影。'}}) +
      '\n\nevent: message_stop\ndata: {}\n\n');
  });
  const provider = new WebSocketServer({ server });
  provider.on('connection', peer => peer.on('message', raw => {
    const message = JSON.parse(raw.toString());
    if (message.type === 'session.create') {
      openings.push(JSON.parse(message.session.instructions.match(/<runtime_context>(\{[^\n]*\})<\/runtime_context>/)[1]));
      peer.send('{"type":"session.created"}');
    }
    if (message.type === 'conversation.item.create') updates.push(raw.toString());
    if (message.type === 'speech_text_buffer.commit') spoken.push(message.text);
  }));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const host = '127.0.0.1:' + (server.address() as { port: number }).port;
  let connection = parseConnection('http://' + host + '/alice/?token=first');
  const pending: { signal: AbortSignal; resolve(name: string): void }[] = [];
  const events: VoiceEvent[] = [];
  const gateway = new VoiceGateway({
    ...await options({ PORTAL_DESKTOP_VOICE_PROVIDER_URL: 'ws://' + host, DOUBAO_API_KEY: 'fixture' }),
    binding: () => ({ connection, scene, beingName: 'Being' }),
    resolveBeingName: (_, signal) => new Promise(resolve => pending.push({signal, resolve})),
    emit: e => events.push(e),
  });
  try {
    await gateway.start();
    expect(openings[0]).not.toHaveProperty('being_name');
    const [peer] = provider.clients;
    peer.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u', text: '你是谁？' }));
    peer.send(JSON.stringify({ type: 'response.output_text.done', response_id: 'guess', text: '我是Being。' }));
    peer.send(JSON.stringify({ type: 'response.output_audio.done', response_id: 'guess' }));
    await vi.waitFor(() => expect(spoken).toEqual(['我叫 Alice，咱俩上回聊的是摄影。']), { timeout: 4_000 });
    expect(events.some(e => e.content === '我是Being。')).toBe(false);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatch(/^你是谁？/);
    expect(posts[0]).not.toContain('首段以“摘要：”开头');
    gateway.disconnect();
    expect(pending[0].signal.aborted).toBe(true);
    connection = parseConnection('http://' + host + '/other/?token=second');
    await gateway.syncBinding();
    await gateway.start();
    updates.length = 0;
    pending[0].resolve('Alice');
    pending[1].resolve('小溪');
    await vi.waitFor(() => expect(updates.join('')).toContain('小溪'));
    expect(updates.join('')).not.toContain('Alice');
    expect(openings[1]).not.toHaveProperty('being_name');
  } finally {
    await gateway.shutdown();
    for (const peer of provider.clients) peer.terminate();
    provider.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

function secretStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: vi.fn((value: string) => Buffer.from(value).reverse()),
    decryptString: vi.fn((value: Buffer) => Buffer.from(value).reverse().toString()),
  };
}

it('saves only a verified Sophon key for this Being and keeps Live and Doubao credentials separate', async () => {
  let health = 'not ready';
  const probes: object[] = [];
  const server = createServer((request, response) => {
    if (request.url !== '/sophon/v1/health') return response.writeHead(204).end();
    probes.push({ method: request.method, auth: request.headers.authorization, key: request.headers['x-api-key'],
      ticket: request.headers['x-voice-access'], endpoint: request.headers['x-portal-being-endpoint'] });
    if (request.headers.authorization !== 'Bearer ' + sophonKey) response.writeHead(401).end('invalid key');
    else response.writeHead(200).end(health);
  });
  const sessions: { path?: string; auth?: string; key?: string; type: string; payload: string }[] = [];
  const provider = new WebSocketServer({ server });
  provider.on('connection', (peer, request) => {
    peer.once('message', raw => {
      const payload = raw.toString();
      const { type } = JSON.parse(payload);
      sessions.push({ path: request.url, auth: request.headers.authorization, key: request.headers['x-api-key'] as string, type, payload });
      peer.send(JSON.stringify({ type: type === 'session.update' ? 'session.updated' : 'session.created' }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const host = '127.0.0.1:' + (server.address() as { port: number }).port;
  const connection = parseConnection(`http://${host}/fixture/?token=secret-being-token`);
  let current = connection;
  const storage = secretStorage();
  const opts = {
    ...await options({
      PORTAL_DESKTOP_SOPHON_URL: 'ws://' + host + '/v1/realtime',
      PORTAL_DESKTOP_VOICE_PROVIDER_URL: 'ws://' + host + '/doubao', DOUBAO_API_KEY: 'secret-doubao-key',
    }),
    secretStorage: storage,
    binding: () => ({ connection: current, scene, beingName: '小溪' }),
  };
  let gateway = new VoiceGateway(opts);
  const preview = new VoicePreviewNetwork(() => 'beings://desktop/', () => current.endpoint,
    (request, apiKey) => gateway.previewSpeaker(request, apiKey));
  let ticket = '';
  const probe = (apiKey?: string) => {
    ticket = preview.access(current.endpoint, apiKey);
    return preview.handle(new Request('beings://desktop/sophon/v1/health', {
      headers: { 'X-Portal-Being-Endpoint': current.endpoint, 'X-Voice-Access': ticket },
    }));
  };
  const select = (access?: string) => gateway.speakerPreferences(current.endpoint, { provider: 'sophon' }, access);
  try {
    expect(() => select()).toThrow('尚未验证');
    expect((await probe()).status).toBe(401);
    expect(probes).toHaveLength(0);
    expect(await (await probe(sophonKey)).text()).toBe('not ready');
    expect(() => select(ticket)).toThrow('尚未验证');
    expect(probes).toEqual([{ method: 'GET', auth: 'Bearer ' + sophonKey, key: undefined, ticket: undefined, endpoint: undefined }]);
    health = 'ok\n';
    expect((await probe(sophonKey)).status).toBe(200);
    expect(() => select('wrong-ticket')).toThrow('尚未验证');
    expect(gateway.speakerPreferences(connection.endpoint)).toEqual(DEFAULT_VOICE_PREFERENCES);
    const configured = { ...DEFAULT_VOICE_PREFERENCES, provider: 'sophon', sophonKeyConfigured: true };
    expect(select(ticket)).toEqual(configured);
    expect(() => select(ticket)).toThrow('尚未验证');
    expect(storage.encryptString).toHaveBeenCalledWith(sophonKey);
    const failure = await probe('rejected-replacement');
    expect(failure.status).toBe(401);
    expect(await failure.text()).toBe('invalid key');
    expect(() => gateway.speakerPreferences(connection.endpoint, { provider: 'sophon', speed: 20 }, ticket)).toThrow('尚未验证');
    expect(gateway.speakerPreferences(connection.endpoint)).toEqual(configured);
    current = { ...connection, homeAccountId: 'linked-account' };
    expect.soft((await probe()).status).toBe(401);
    expect.soft(gateway.speakerPreferences(current.endpoint)).toEqual(DEFAULT_VOICE_PREFERENCES);
    current = connection;
    expect(gateway.speakerPreferences(current.endpoint)).toEqual(configured);
    await gateway.shutdown();
    const history = new NativeHistory(opts.directory, connection.endpoint, [scene]);
    const records = JSON.stringify(history.db.prepare('SELECT * FROM state').all());
    history.db.close();
    expect(records).not.toContain(sophonKey);
    expect(records).toContain(Buffer.from(sophonKey).reverse().toString('base64'));
    gateway = new VoiceGateway(opts);
    current = parseConnection(`http://${host}/other/?token=another-being-token`);
    expect(gateway.speakerPreferences(current.endpoint)).toEqual(DEFAULT_VOICE_PREFERENCES);
    expect((await probe()).status).toBe(401);
    const legacy = new NativeHistory(opts.directory, current.endpoint, [scene]);
    legacy.set('voice-speaker', { ...DEFAULT_VOICE_PREFERENCES, provider: 'sophon' });
    legacy.db.close();
    await expect(gateway.start()).rejects.toThrow('API Key');
    expect(sessions).toHaveLength(0);
    current = connection;
    await gateway.syncBinding();
    expect(gateway.speakerPreferences(connection.endpoint)).toEqual(configured);
    expect((await probe()).status).toBe(200);
    await gateway.start();
    expect(storage.decryptString).toHaveBeenCalled();
    expect(sessions[0]).toMatchObject({ path: '/sophon/v1/realtime', auth: 'Bearer ' + sophonKey, key: undefined, type: 'session.update' });
    expect(JSON.parse(sessions[0].payload).session.instructions).toContain('"being_name":"小溪"');
    expect(sessions[0].payload).not.toMatch(/secret-being-token|secret-doubao-key|secret-sophon-fixture|jupiter_bigtts/);
    expect(() => gateway.speakerPreferences(connection.endpoint, { provider: 'doubao' })).toThrow('请先结束');
    gateway.disconnect();
    await gateway.start('dictation');
    expect(sessions[1]).toMatchObject({ path: '/doubao', auth: undefined, key: 'secret-doubao-key', type: 'session.create' });
    expect(sessions[1].payload).not.toContain(sophonKey);
    gateway.disconnect();
    expect(gateway.speakerPreferences(connection.endpoint, { provider: 'doubao' })).toEqual({ ...DEFAULT_VOICE_PREFERENCES, sophonKeyConfigured: true });
    await gateway.start();
    expect(sessions[2]).toMatchObject({ path: '/doubao', auth: undefined, key: 'secret-doubao-key', type: 'session.create' });
    expect(sessions[2].payload).not.toContain(sophonKey);
  } finally {
    await gateway.shutdown();
    for (const peer of provider.clients) peer.terminate();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('only posts fixed Sophon previews and preserves both the upstream HTTP error and WAV bytes', async () => {
  const error = '{"reason":"试听限流"}\n';
  const wav = Buffer.from(await encodeVoiceSample([new Float32Array([0, 0.5, -0.5])]).arrayBuffer());
  const requests: object[] = [];
  const server = createServer(async (request, response) => {
    let body = '';
    request.setEncoding('utf8');
    for await (const chunk of request) body += chunk;
    requests.push({
      path: request.url, method: request.method, contentType: request.headers['content-type'], body,
      auth: request.headers.authorization, key: request.headers['x-api-key'],
      ticket: request.headers['x-voice-access'], endpoint: request.headers['x-portal-being-endpoint'],
    });
    if (requests.length === 1) response.writeHead(429, { 'content-type': 'application/problem+json; charset=utf-8' }).end(error);
    else response.writeHead(200, { 'content-type': 'audio/wav' }).end(wav);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const host = '127.0.0.1:' + (server.address() as { port: number }).port;
  const connection = parseConnection(`http://${host}/fixture/?token=secret-being-token`);
  const gateway = new VoiceGateway({
    ...await options({ PORTAL_DESKTOP_SOPHON_URL: 'ws://' + host + '/v1/realtime', DOUBAO_API_KEY: 'private' }),
    secretStorage: secretStorage(),
    binding: () => ({ connection, scene }),
  });
  const body = { input: VOICE_PREVIEW_TEXT, voice: 'chelsie_zh', response_format: 'wav' };
  const preview = (data: object, apiKey?: string) => gateway.previewSpeaker(new Request('beings://desktop/sophon/v1/audio/speech', {
    method: 'POST', body: JSON.stringify(data),
    headers: { 'Content-Type': 'application/json', 'X-Portal-Being-Endpoint': connection.endpoint, 'X-Voice-Access': 'ticket' },
  }), apiKey);
  try {
    expect((await preview(body)).status).toBe(401);
    expect((await preview({ ...body, input: '伪造文本' }, sophonKey)).status).toBe(400);
    expect((await preview({ ...body, voice: 'other' }, sophonKey)).status).toBe(400);
    expect((await preview({ ...body, speed: 1 }, sophonKey)).status).toBe(400);
    expect(requests).toHaveLength(0);
    const failure = await preview(body, sophonKey);
    expect(failure.status).toBe(429);
    expect(failure.headers.get('content-type')).toBe('application/problem+json; charset=utf-8');
    expect(await failure.text()).toBe(error);
    const success = await preview(body, sophonKey);
    expect(success.status).toBe(200);
    expect(success.headers.get('content-type')).toBe('audio/wav');
    expect(Buffer.from(await success.arrayBuffer())).toEqual(wav);
    expect(gateway.speakerPreferences(connection.endpoint)).toEqual(DEFAULT_VOICE_PREFERENCES);
    const expected = { path: '/sophon/v1/audio/speech', method: 'POST', contentType: 'application/json', body: JSON.stringify(body),
      auth: 'Bearer ' + sophonKey, key: undefined, ticket: undefined, endpoint: undefined };
    expect(requests).toEqual([expected, expected]);
  } finally {
    await gateway.shutdown();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('uses the selected Sophon voice for both Live and queued task speech and applies playback adjustments locally', async () => {
  const server = createServer((request, response) => {
    if (request.url === '/sophon/v1/health' && request.headers.authorization === 'Bearer ' + sophonKey) response.end('ok\n');
    else response.writeHead(204).end();
  });
  const provider = new WebSocketServer({ server });
  const connections: object[] = [], outputs: object[] = [], speech: object[] = [], events: VoiceEvent[] = [];
  const pcm = Buffer.from([0xff, 0x7f, 0, 0x80]);
  provider.on('connection', (peer, request) => {
    connections.push({ path: request.url, auth: request.headers.authorization, key: request.headers['x-api-key'] });
    peer.on('message', raw => {
      const event = JSON.parse(raw.toString());
      if (request.url === '/sophon/v1/realtime' && event.type === 'session.update') {
        outputs.push(event.session.audio.output);
        peer.send('{"type":"session.updated"}');
      } else if (request.url === '/sophon/v1/audio/speech/stream') {
        speech.push(event);
        if (event.type === 'input.done') {
          peer.send(pcm);
          peer.send('{"type":"session.done"}');
        }
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const host = '127.0.0.1:' + (server.address() as { port: number }).port;
  const connection = parseConnection(`http://${host}/fixture/?token=secret-being-token`);
  const opts = await options({ PORTAL_DESKTOP_SOPHON_URL: 'ws://' + host + '/v1/realtime' });
  opts.secretStorage = secretStorage();
  const store = new NativeHistory(opts.directory, connection.endpoint, [scene]);
  const scope = createHash('sha256').update(connection.token).digest('hex');
  store.set('native-voice-tasks:' + scope + ':' + scene.scene_id, [{
    id: 'inventory', turnId: 'turn', scene, objective: '核对库存', message: '核对库存', createdAt: Date.now(),
    status: 'completed', notificationStatus: 'queued', result: '库存核对完成', activity: [],
  }]);
  store.db.close();
  const gateway = new VoiceGateway({ ...opts, binding: () => ({ connection, scene }), emit: event => events.push(event) });
  try {
    const probe = await gateway.previewSpeaker(new Request('beings://desktop/sophon/v1/health', {
      headers: { 'X-Portal-Being-Endpoint': connection.endpoint, 'X-Voice-Access': 'probe-ticket' },
    }), sophonKey);
    expect(probe.status).toBe(200);
    const preset = 'v_icl_uranus_zh_male_chunhoudiyin_tob';
    gateway.speakerPreferences(connection.endpoint, {
      provider: 'sophon', sophon: { selectedId: preset, speed: -15, loudness: 25 },
    }, 'probe-ticket');
    await gateway.start();
    await vi.waitFor(() => expect(events.some(event => event.type === 'response.done')).toBe(true));
    expect(connections).toEqual([
      { path: '/sophon/v1/realtime', auth: 'Bearer ' + sophonKey, key: undefined },
      { path: '/sophon/v1/audio/speech/stream', auth: 'Bearer ' + sophonKey, key: undefined },
    ]);
    expect(outputs[0]).toEqual({ format: { type: 'audio/pcm', rate: 24000 }, voice: preset });
    expect(speech).toEqual([
      { type: 'session.config', voice: preset, response_format: 'pcm', split_granularity: 'none' },
      { type: 'input.text', text: '库存核对完成' },
      { type: 'input.done' },
    ]);
    expect(events.find(event => event.type === 'audio.delta')).toMatchObject({
      origin: 'announcement', taskIds: ['inventory'], sampleRate: 24000, audio: pcm.toString('base64'), speed: -15, loudness: 25,
    });
  } finally {
    await gateway.shutdown();
    for (const peer of provider.clients) peer.terminate();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('keeps the opening profile on the same Sophon call, syncs the typed exchange and speaks only its summary', async () => {
  const question = '选第二个，周五交。';
  const summary = '青石方案周五交付。';
  const answer = '摘要：' + summary + '\n\n' + '核对交付范围与验收标准。'.repeat(40) + '最终清单。';
  const posts: string[] = [], paths: string[] = [], speech: string[] = [];
  const updates: object[] = [], events: VoiceEvent[] = [];
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') { response.writeHead(204).end(); return; }
    let body = '';
    request.setEncoding('utf8');
    for await (const chunk of request) body += chunk;
    posts.push(JSON.parse(body).message);
    response.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(
      'event: content_block_delta\ndata: ' + JSON.stringify({ delta: { text: answer } }) +
      '\n\nevent: message_stop\ndata: {}\n\n');
  });
  const provider = new WebSocketServer({ server });
  provider.on('connection', (peer, request) => {
    paths.push(request.url!);
    peer.on('message', raw => {
      const event = JSON.parse(raw.toString());
      if (event.type === 'session.update') {
        const context = event.session.instructions.match(/<runtime_context>(\{[^\n]*\})<\/runtime_context>/);
        updates.push(JSON.parse(context[1]));
        peer.send('{"type":"session.updated"}');
      } else if (event.type === 'session.config') {
        expect(event.voice).toBe('v_zh_female_peiqi_uranus_bigtts');
      } else if (event.type === 'input.text') speech.push(event.text);
      else if (event.type === 'input.done') {
        peer.send(Buffer.from([0, 0]));
        peer.send('{"type":"session.done"}');
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const host = '127.0.0.1:' + (server.address() as { port: number }).port;
  const connection = parseConnection(`http://${host}/fixture/?token=secret-being-token`);
  const opts = await options({ PORTAL_DESKTOP_SOPHON_URL: 'ws://' + host + '/v1/realtime' });
  const storage = secretStorage();
  const store = new NativeHistory(opts.directory, connection.endpoint, [scene]);
  const scope = createHash('sha256').update(connection.token).digest('hex') + ':';
  const memory = { role: '阅读搭档', user_address: '阿远', relationship: '同事', speaking_style: '简洁',
    preferences: ['开场偏好'], agreements: ['旧约定'] };
  const greetings = { language: 'zh', lines: ['嗨，今天过得怎么样？', '哈喽，接到你的电话真开心。'] };
  store.set('voice-speaker', { ...DEFAULT_VOICE_PREFERENCES, provider: 'sophon' });
  store.set(scope + 'sophon-api-key', storage.encryptString(sophonKey).toString('base64'));
  store.set(scope + 'voice-opening-memory', storage.encryptString(JSON.stringify({
    at: Date.now(), memory: { ...memory, greetings },
  })).toString('base64'));
  store.db.close();
  const gateway = new VoiceGateway({ ...opts, secretStorage: storage,
    binding: () => ({ connection, scene, beingName: '清河' }), emit: event => events.push(event) });
  try {
    await gateway.start();
    expect(updates).toMatchObject([{ being_name: '清河', being_memory: memory }]);
    expect(JSON.stringify(updates)).not.toContain('greetings');
    const opening = gateway.voiceContext(connection.endpoint, scene.scene_id)!.suffix;
    expect(opening).toContain('当前正在语音通话');
    expect(opening).toContain('"user_address":"阿远"');
    expect(opening).toContain('"relationship":"同事"');
    expect(opening).not.toMatch(/开场偏好|旧约定|今天过得怎么样|接到你的电话真开心/);
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    gateway.send({ type: 'input_audio_buffer.append', audio: 'AAA=',
      localActivity: { started: false, speaking: false, barge: false, quietFrames: 4 } });
    random.mockRestore();
    await vi.waitFor(() => expect(events.some(event => event.type === 'response.done')).toBe(true));
    const hello = events.find(event => event.type === 'response.done')!;
    expect(speech).toEqual([greetings.lines[0]]);
    expect(posts).toEqual([]);
    gateway.send({ type: 'playback.ended', responseId: hello.responseId, playedMs: 920 });
    const said = { role: 'assistant', source: 'client', spokenText: greetings.lines[0],
      speechSource: 'being-greeting', playbackStatus: 'ended', playedMs: 920 };
    const afterGreeting = gateway.voiceContext(connection.endpoint, scene.scene_id)!.suffix;
    expect(JSON.parse(afterGreeting.split('\n').at(-2)!).callSpeech).toMatchObject([said]);
    await vi.waitFor(() => expect(updates[1]).toMatchObject({ callSpeech: [said] }));
    const response = await gateway.fetchChat(connection.endpoint + '/api/chat/stream', {
      method: 'POST', body: JSON.stringify({ message: question, ...scene }),
    });
    expect(await response.text()).toContain(JSON.stringify(answer));
    await vi.waitFor(() => expect(events.some(event => event.type === 'response.done' && event.origin === 'text')).toBe(true));
    const reply = events.find(event => event.type === 'response.done' && event.origin === 'text')!;
    gateway.send({ type: 'playback.started', responseId: reply.responseId });
    const playing = gateway.voiceContext(connection.endpoint, scene.scene_id)!;
    expect(playing.suffix).toContain('"playbackStatus":"started"');
    expect(playing.seqs).toEqual([]);
    gateway.send({ type: 'playback.ended', responseId: reply.responseId });
    const played = gateway.voiceContext(connection.endpoint, scene.scene_id)!;
    expect(JSON.parse(played.suffix.split('\n').at(-2)!).opening_profile).toMatchObject({
      user_address: memory.user_address, speaking_style: memory.speaking_style,
    });
    expect(JSON.parse(played.suffix.split('\n').at(-2)!).messages).toMatchObject([{
      source: 'text-being', content: answer, spokenText: summary, speechSource: 'being-summary',
      replyId: 'text:' + played.seqs[0], playbackStatus: 'ended',
    }]);
    await vi.waitFor(() => expect(updates).toHaveLength(4));
    expect(updates[2]).toMatchObject({ being_name: '清河', being_memory: memory, recent_messages: [
      { role: 'user', content: question }, { role: 'assistant', content: answer.slice(0, 400) },
    ] });
    expect(updates[3]).toMatchObject({ callSpeech: [said, { spokenText: summary,
      source: 'text-being', speechSource: 'being-summary', playbackStatus: 'ended' }] });
    expect(paths).toEqual(['/sophon/v1/realtime', '/sophon/v1/audio/speech/stream', '/sophon/v1/audio/speech/stream']);
    expect(posts).toEqual([question]);
    expect(speech).toEqual([greetings.lines[0], summary]);
    expect(JSON.stringify(updates)).not.toContain(greetings.lines[1]);
    expect(events.filter(event => event.type === 'voice.ready')).toHaveLength(1);
    expect(events.filter(event => event.type === 'transcript.final')).toMatchObject([
      { origin: 'announcement', content: greetings.lines[0] }, { origin: 'text', content: summary },
    ]);
    expect(await (await gateway.request('/api/history')).json()).toMatchObject({ messages: [
      { role: 'user', content: question }, { role: 'assistant', content: answer },
    ] });
  } finally {
    await gateway.shutdown();
    for (const peer of provider.clients) peer.terminate();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('isolates a speaker preview from dictation and rejects mismatched accounts and unsupported session bodies before dialing', async () => {
  const provider = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(provider, 'listening');
  const opts = await options({ PORTAL_DESKTOP_VOICE_PROVIDER_URL: 'ws://127.0.0.1:' + (provider.address() as { port: number }).port, DOUBAO_API_KEY: 'fixture' });
  const gateway = new VoiceGateway(opts);
  const body = voiceSessionRequest({ selectedId: VOICE_PRESETS[2].id, speed: 15, loudness: -25 });
  const endpoint = opts.binding()!.connection.endpoint;
  const request = (data: object = body, owner = endpoint) => new Request('beings://desktop/v1/realtime/fixture', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Portal-Being-Endpoint': owner }, body: JSON.stringify(data),
  });
  const spoken: string[] = [];
  provider.on('connection', peer => peer.on('message', raw => {
    const event = JSON.parse(raw.toString());
    if (event.type === 'session.create') peer.send('{"type":"session.created"}');
    if (event.type === 'speech_text_buffer.commit') spoken.push(event.text);
  }));
  try {
    expect((await gateway.previewSpeaker(request(body, 'https://being.example/other'))).status).toBe(403);
    expect((await gateway.previewSpeaker(request({ ...body, customInstruction: 'read this' }))).status).toBe(400);
    expect(provider.clients.size).toBe(0);
    const preview = gateway.previewSpeaker(request());
    await vi.waitFor(() => expect(spoken).toEqual([VOICE_PREVIEW_TEXT]));
    const [peer] = provider.clients;
    const closed = once(peer, 'close', { signal: AbortSignal.timeout(3000) });
    await gateway.start('dictation');
    expect((await preview).status).toBe(499);
    await closed;
    expect((await gateway.previewSpeaker(request())).status).toBe(409);
    expect(provider.clients.size).toBe(1);
    expect(gateway.speakerPreferences(endpoint)).toEqual(DEFAULT_VOICE_PREFERENCES);
  } finally {
    await gateway.shutdown();
    for (const peer of provider.clients) peer.terminate();
    await new Promise<void>(resolve => provider.close(() => resolve()));
  }
});

it('preserves the preview provider’s failed HTTP handshake, including the raw body and content type', async () => {
  const body = '{"reason":"test rate limit"}';
  const server = createServer();
  server.on('upgrade', (_request, socket) => {
    socket.end('HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/problem+json\r\nContent-Length: ' +
      Buffer.byteLength(body) + '\r\nConnection: close\r\n\r\n' + body);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const opts = await options({ PORTAL_DESKTOP_VOICE_PROVIDER_URL: 'ws://127.0.0.1:' + (server.address() as { port: number }).port, DOUBAO_API_KEY: 'fixture' });
  const gateway = new VoiceGateway(opts);
  try {
    const response = await gateway.previewSpeaker(new Request('beings://desktop/v1/realtime/fixture', {
      method: 'POST', headers: { 'X-Portal-Being-Endpoint': opts.binding()!.connection.endpoint },
      body: JSON.stringify(voiceSessionRequest(DEFAULT_VOICE_PREFERENCES)),
    }));
    expect(response.status).toBe(429);
    expect(response.headers.get('Content-Type')).toBe('application/problem+json');
    expect(await response.text()).toBe(body);
  } finally {
    await gateway.shutdown();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('keeps unused Being drafts private and speaks a relevant one after a real reply and a pause', async () => {
  const server = createServer((_request, response) => response.writeHead(204).end());
  const provider = new WebSocketServer({ server });
  const wire: {type: string; text?: string}[] = [];
  provider.on('connection', peer => peer.on('message', raw => {
    const event = JSON.parse(raw.toString());
    wire.push(event);
    if (event.type === 'session.create') peer.send('{"type":"session.created"}');
    if (event.type === 'speech_text_buffer.commit') {
      peer.send('{"type":"response.output_audio.delta","response_id":"thought","audio":"AAAAAA=="}');
      peer.send('{"type":"response.output_audio.done","response_id":"thought"}');
    }
  }));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const host = '127.0.0.1:' + (server.address() as { port: number }).port;
  const connection = parseConnection('http://' + host + '/fixture/?token=local-test');
  const opts = await options({ PORTAL_DESKTOP_VOICE_PROVIDER_URL: 'ws://' + host, DOUBAO_API_KEY: 'fixture' });
  const events: VoiceEvent[] = [];
  const storage = secretStorage();
  const history = new NativeHistory(opts.directory, connection.endpoint, [scene]);
  const idea = '这个点子最先从哪儿冒出来的？';
  const unused = '太棒了，哪一刻你觉得这事稳了？';
  const memory = {
    role: '写作搭档', user_address: '', speaking_style: '爱用短句', preferences: [], agreements: [],
    followUps: { language: 'zh', chat: [], idea: [idea], win: [unused] },
  };
  const key = createHash('sha256').update(connection.token).digest('hex') + ':voice-opening-memory';
  history.set(key, storage.encryptString(JSON.stringify({ at: Date.now(), memory })).toString('base64'));
  history.db.close();
  const gateway = new VoiceGateway({ ...opts, secretStorage: storage,
    binding: () => ({ connection, scene }), emit: event => events.push(event) });
  const clock = vi.spyOn(Date, 'now');
  try {
    await gateway.start();
    expect(JSON.stringify(wire)).toContain('爱用短句');
    const [peer] = provider.clients;
    peer.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u', text: '我有个新点子。' }));
    peer.send('{"type":"response.output_audio.delta","response_id":"answer","audio":"AAAAAA=="}');
    peer.send('{"type":"response.output_text.done","response_id":"answer","text":"我喜欢灵光一闪的感觉。"}');
    peer.send('{"type":"response.output_audio.done","response_id":"answer"}');
    await vi.waitFor(() => expect(events.some(e => e.type === 'audio.done' && e.responseId === 'answer')).toBe(true));
    gateway.send({type: 'playback.ended', responseId: 'answer', playedMs: 800});
    expect(JSON.stringify(wire)).not.toContain(idea);
    clock.mockReturnValue(Date.now() + 5000);
    gateway.send({ type: 'input_audio_buffer.append', audio: 'AAA=',
      localActivity: { started: false, speaking: false, barge: false, quietFrames: 164 } });
    await vi.waitFor(() => expect(events.some(e => e.type === 'audio.done' && e.responseId === 'thought')).toBe(true));
    gateway.send({type: 'playback.started', responseId: 'thought'});
    gateway.send({type: 'playback.ended', responseId: 'thought', playedMs: 950});
    await vi.waitFor(() => expect(wire.some(e => e.type === 'conversation.item.create' &&
      JSON.stringify(e).includes('being-follow-up'))).toBe(true));
    expect(wire.filter(e => e.type === 'speech_text_buffer.commit').map(e => e.text)).toEqual([idea]);
    expect(JSON.stringify(wire)).not.toContain(unused);
    expect(events.filter(e => e.type === 'transcript.final' && e.role === 'user')).toHaveLength(1);
  } finally {
    clock.mockRestore();
    await gateway.shutdown();
    for (const peer of provider.clients) peer.terminate();
    provider.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('opens with the paired Being’s saved memory across scenes and restarts, without exporting a chat bubble', async () => {
  const exports: string[] = [];
  const greetings = ['嗨，今天过得怎么样？', '哈喽，接到你的电话真开心。'];
  const speech: string[] = [], ended: string[] = [];
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') { response.writeHead(204).end(); return; }
    let body = '';
    for await (const chunk of request) body += chunk;
    const { scene_id, message } = JSON.parse(body);
    const id = scene_id.slice('voice-opening-'.length);
    if (!scene_id.startsWith('voice-opening-') || !message.includes(id)) { response.writeHead(400).end(); return; }
    exports.push(scene_id);
    const profile = { export_id: id, role: '阅读搭档', user_address: '阿远', speaking_style: '', preferences: [], agreements: [], greetings,
      self_name: '阿河', perspective: '我读小说时最在意人物的选择。' };
    response.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(
      'event: content_block_delta\ndata: ' + JSON.stringify({ delta: { text: JSON.stringify(profile) } }) +
      '\n\nevent: message_stop\ndata: {}\n\n');
  });
  const provider = new WebSocketServer({ server });
  const openings: { scene: { scene_id: string }; being_memory?: { user_address: string } }[] = [];
  provider.on('connection', peer => peer.on('message', raw => {
    const event = JSON.parse(raw.toString());
    if (event.type === 'speech_text_buffer.commit') {
      const response_id = 'hello-' + speech.push(event.text);
      peer.send(JSON.stringify({ type: 'response.output_audio.delta', response_id, audio: 'AAAAAA==' }));
      peer.send(JSON.stringify({ type: 'response.output_audio.done', response_id }));
    }
    if (event.type !== 'session.create') return;
    const context = event.session.instructions.match(/<runtime_context>(\{[^\n]*\})<\/runtime_context>/);
    openings.push(JSON.parse(context[1]));
    peer.send('{"type":"session.created"}');
  }));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const host = '127.0.0.1:' + (server.address() as { port: number }).port;
  const opts = await options({ PORTAL_DESKTOP_VOICE_PROVIDER_URL: 'ws://' + host, DOUBAO_API_KEY: 'fixture' });
  const endpoint = 'http://' + host + '/fixture/?token=';
  let paired = parseConnection(endpoint + 'first-fixture'), selected = scene;
  let beingName: string | undefined = '清河';
  opts.binding = () => ({ connection: paired, scene: selected, beingName });
  opts.emit = event => { if (event.type === 'response.done') ended.push(String(event.responseId)); };
  const encrypt = vi.fn((value: string) => Buffer.from(value).reverse());
  const decrypt = vi.fn((value: Buffer) => Buffer.from(value).reverse().toString());
  opts.secretStorage = { isEncryptionAvailable: () => true, encryptString: encrypt, decryptString: decrypt };
  let gateway = new VoiceGateway(opts);
  const listen = async () => {
    const before = speech.length;
    gateway.send({ type: 'input_audio_buffer.append', audio: 'AAA=',
      localActivity: { started: false, speaking: false, barge: false, quietFrames: 4 } });
    await vi.waitFor(() => expect(ended).toHaveLength(before + 1));
    gateway.send({ type: 'playback.ended', responseId: ended[before], playedMs: 670 });
    return speech[before];
  };
  try {
    await gateway.ensure();
    await vi.waitFor(() => expect(encrypt).toHaveBeenCalledOnce(), { timeout: 9_000 });
    await gateway.start();
    expect(openings[0]).toMatchObject({ scene, being_name: '清河', being_memory: { user_address: '阿远' } });
    const candidates = [...greetings, '嗨，阿远！接到你的电话真开心。', '哈喽，阿远！最近过得怎么样呀？',
      '早上好，阿远！昨晚睡得好吗？', '下午好，阿远！今天过得还顺利吗？', '晚上好，阿远！今天过得怎么样呀？'];
    const first = await listen();
    expect(candidates).toContain(first);
    expect(await (await gateway.request('/api/history')).json()).toMatchObject({ messages: [] });

    gateway.disconnect();
    selected = { ...scene, scene_id: 'another-scene' };
    beingName = undefined;
    await gateway.start();
    expect(openings[1]).toMatchObject({ scene: selected, being_name: '阿河',
      being_memory: { user_address: '阿远', perspective: '我读小说时最在意人物的选择。' } });
    expect(openings[1].being_memory).not.toHaveProperty('self_name');
    expect(candidates.filter(line => line !== first)).toContain(await listen());
    await gateway.shutdown();

    gateway = new VoiceGateway(opts);
    await gateway.start();
    expect(decrypt).toHaveBeenCalledOnce();
    expect(openings[2]).toHaveProperty('being_name', '阿河');
    expect(openings[2].being_memory?.user_address).toBe('阿远');
    expect(candidates).toContain(await listen());
    gateway.disconnect();
    paired = parseConnection(endpoint + 'second-fixture');
    await gateway.syncBinding();
    await gateway.start();
    expect(openings[3]).not.toHaveProperty('being_name');
    expect(openings[3]).not.toHaveProperty('self_introduction');
    expect(openings[3].being_memory).toBeUndefined();
    expect([...candidates, '嗨！真高兴你又打过来。', '哈喽，又接到你电话啦！']).not.toContain(await listen());
    expect(JSON.stringify(openings)).not.toMatch(/greetings|今天过得怎么样|接到你的电话真开心/);
    expect(exports).toHaveLength(1);
  } finally {
    await gateway.shutdown();
    for (const peer of provider.clients) peer.terminate();
    provider.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 15_000);

it('keeps a single result when a typed follow-up is accepted into a running voice task stream', async () => {
  const result = '青石，周四交付三项。';
  const endpointPath = '/fixture/api/chat/stream';
  let submitted = 0;
  const server = createServer((request, response) => {
    if (request.method === 'POST' && request.url?.startsWith(endpointPath)) {
      submitted++;
      response.writeHead(202).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      stream_id: 'shared', scene_id: scene.scene_id, finished: submitted > 0,
      events: submitted ? [
        { seq: 1, event: 'content_block_delta', data: { delta: { text: result } } },
        { seq: 2, event: 'message_stop', data: {} },
      ] : [],
    }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const connection = parseConnection(`http://127.0.0.1:${(server.address() as { port: number }).port}/fixture/?token=fixture-token`);
  const opts = await options({});
  const store = new NativeHistory(opts.directory, connection.endpoint, [scene]);
  const scope = createHash('sha256').update(connection.token).digest('hex');
  store.set('native-voice-tasks:' + scope + ':' + scene.scene_id, [{
    id: 'checklist', turnId: 'turn', scene, objective: '整理青石清单', message: '整理青石清单', createdAt: Date.now(),
    status: 'running', submitted: true, streamId: 'shared', result: '', activity: [],
  }]);
  store.db.close();
  const gateway = new VoiceGateway({ ...opts, binding: () => ({ connection, scene }) });
  try {
    await gateway.ensure();
    const context = gateway.voiceContext(connection.endpoint, scene.scene_id);
    expect(context?.suffix).toContain('整理青石清单');
    const response = await gateway.fetchChat(connection.endpoint + '/api/chat/stream', {
      method: 'POST', body: JSON.stringify({ ...scene, message: '只列三项' + context!.suffix }),
      voiceContext: context,
    });
    expect(response.status).toBe(202);
    const read = async () => (await (await gateway.request('/api/history')).json()).messages;
    await vi.waitFor(async () => expect(await read()).toContainEqual(expect.objectContaining({ source: 'agent-result' })), { timeout: 2500 });
    await vi.waitFor(async () => {
      const active = await gateway.fetchChat(connection.endpoint + '/api/stream/active');
      expect((await active.json()).finished).toBe(true);
    });
    expect((await read()).map((row: { content: string }) => row.content)).toEqual(['只列三项', result]);
    expect(submitted).toBe(1);
  } finally {
    await gateway.shutdown();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('sends a scene’s tracked task at dial time and its subsequent Being result to the same call', async () => {
  let finishTask!: () => void;
  const held = new Promise<void>(resolve => { finishTask = resolve; });
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') { response.writeHead(204).end(); return; }
    await held;
    response.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(
      'event: content_block_delta\ndata: {"delta":{"text":"核对完成"}}\n\nevent: message_stop\ndata: {}\n\n');
  });
  const provider = new WebSocketServer({ server });
  const openings: string[] = [], updates: string[] = [];
  provider.on('connection', peer => peer.on('message', raw => {
    const event = JSON.parse(raw.toString());
    if (event.type === 'session.create') {
      openings.push(event.session.instructions);
      peer.send('{"type":"session.created"}');
    } else if (event.type === 'conversation.item.create') {
      updates.push(JSON.stringify(event.items));
    }
  }));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const host = '127.0.0.1:' + (server.address() as { port: number }).port;
  const opts = await options({ PORTAL_DESKTOP_VOICE_PROVIDER_URL: 'ws://' + host, DOUBAO_API_KEY: 'fixture' });
  const connection = parseConnection('http://' + host + '/fixture/?token=fixture-token');
  let selected = scene;
  opts.binding = () => ({ connection, scene: selected });
  const store = new NativeHistory(opts.directory, connection.endpoint, [scene]);
  const scope = createHash('sha256').update(connection.token).digest('hex');
  store.set('native-voice-tasks:' + scope + ':' + scene.scene_id, [{
    id: 'job-in-original-scene', turnId: 'turn', scene, objective: '核对库存',
    message: '核对库存', createdAt: Date.now(), status: 'queued', result: '', activity: [],
  }]);
  store.db.close();
  const gateway = new VoiceGateway(opts);
  try {
    await gateway.start();
    expect(openings[0]).toContain('job-in-original-scene');
    expect(openings[0]).toContain('核对库存');
    finishTask();
    await vi.waitFor(() => expect(updates.some(text => text.includes('job-in-original-scene') && text.includes('completed'))).toBe(true));
    await vi.waitFor(() => expect(updates.filter(text => text.includes('核对完成'))).toHaveLength(1));
    gateway.disconnect();
    selected = { ...scene, scene_id: 'other-scene' };
    await gateway.start();
    expect(openings[1]).not.toContain('job-in-original-scene');
  } finally {
    finishTask();
    await gateway.shutdown();
    for (const peer of provider.clients) peer.terminate();
    provider.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('measures one locally recovered request across the provider, a retry and actual playback', async () => {
  const taskIds: string[] = [];
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') return response.writeHead(204).end();
    let body = '';
    for await (const part of request) body += part;
    const taskId = /<!-- gateway-task: ([\w-]+) -->/.exec(body)?.[1];
    if (!taskId) return response.writeHead(202).end();
    if (taskIds.push(taskId) === 1) return response.writeHead(503).end('LLM connection error');
    response.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(
      'event: content_block_delta\ndata: {"delta":{"text":"明天晴。"}}\n\nevent: message_stop\ndata: {}\n\n');
  });
  const provider = new WebSocketServer({ server });
  const speech: string[] = [];
  provider.on('connection', peer => peer.on('message', raw => {
    const event = JSON.parse(raw.toString());
    if (event.type === 'session.create') peer.send('{"type":"session.created"}');
    if (event.type !== 'speech_text_buffer.commit') return;
    speech.push(event.text);
    peer.send('{"type":"response.output_audio.delta","response_id":"result","audio":"AAAAAA=="}');
    peer.send('{"type":"response.output_audio.done","response_id":"result"}');
  }));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const host = '127.0.0.1:' + (server.address() as { port: number }).port;
  const opts = await options({ PORTAL_DESKTOP_VOICE_PROVIDER_URL: 'ws://' + host, DOUBAO_API_KEY: 'fixture' });
  const logQuality = vi.fn();
  let resultReady = false;
  const gateway = new VoiceGateway({
    ...opts, logQuality, binding: () => ({ connection: parseConnection('http://' + host + '/fixture/?token=fixture'), scene }),
    emit(event) { if (event.type === 'response.done' && event.responseId === 'result') resultReady = true; },
  });
  try {
    await gateway.start();
    for (const speaking of [true, false]) gateway.send({
      type: 'input_audio_buffer.append', audio: 'AAA=',
      localActivity: { speaking, started: speaking, barge: false, quietFrames: speaking ? 0 : 4 },
    });
    const [peer] = provider.clients;
    peer.send('{"type":"conversation.item.input_audio_transcription.completed","item_id":"u","text":"帮我查一下明天天气"}');
    peer.send('{"type":"response.output_text.done","response_id":"reply","text":"我去查一下。"}');
    peer.send('{"type":"response.output_audio.done","response_id":"reply"}');
    await vi.waitFor(() => expect(resultReady).toBe(true), { timeout: 3500 });
    expect(speech).toEqual(['明天晴。']);
    expect(taskIds).toHaveLength(2);
    expect(taskIds[0]).toEqual(taskIds[1]);
    gateway.send({ type: 'playback.started', responseId: 'result' });
    gateway.send({ type: 'response.cancel' });
    gateway.send({ type: 'playback.cancelled', responseId: 'result', playedMs: 70 });
    gateway.disconnect();
    expect(logQuality).toHaveBeenCalledOnce();
    expect(logQuality.mock.calls[0][0]).toMatchObject({
      turns: 1, firstSpeechMs: { count: 1 }, taskCompletionMs: { count: 1 },
      dispatch: { reviewed: 1, fallbackAttempts: 1, fallbackQueued: 1 },
      tasks: { queued: 1, retries: 1, recovered: 1, recoveryPercent: 100, completed: 1 },
      interruptions: { requested: 1, confirmed: 1, confirmedPercent: 100 },
    });
    expect(JSON.stringify(logQuality.mock.calls)).not.toContain(taskIds[0]);
  } finally {
    await gateway.shutdown();
    for (const peer of provider.clients) peer.terminate();
    provider.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('isolates chat history and Doubao context across Home accounts sharing a Being endpoint', async () => {
  const server = createServer((_request, response) => response.writeHead(204).end());
  const provider = new WebSocketServer({ server });
  const contexts: string[] = [];
  provider.on('connection', peer => {
    let context = '';
    peer.on('message', raw => {
      const event = JSON.parse(raw.toString());
      if (event.type === 'session.create') peer.send('{"type":"session.created"}');
      if (event.type === 'conversation.item.create') context += JSON.stringify(event.items);
      // Doubao receives restored history before the initial microphone state.
      if (event.type === 'input_audio_unmute.commit') contexts.push(context);
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const host = '127.0.0.1:' + (server.address() as { port: number }).port;
  const opts = await options({ PORTAL_DESKTOP_VOICE_PROVIDER_URL: 'ws://' + host, DOUBAO_API_KEY: 'fixture' });
  let homeAccountId = 'account-a';
  const logTiming = vi.fn();
  const logQuality = vi.fn();
  const gateway = new VoiceGateway({ ...opts, logTiming, logQuality, binding: () => ({
    connection: { ...parseConnection(`http://${host}/fixture/?token=token-${homeAccountId}`), homeAccountId }, scene,
  }) });
  const history = async () => (await (await gateway.request('/api/history')).json()).messages;
  const exchange = [{ content: '青石计划哪天交付？' }, { content: '青石计划周五交付。' }];
  try {
    await gateway.start();
    const [peer] = provider.clients;
    peer.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u', text: exchange[0].content }));
    peer.send('{"type":"response.output_audio.delta","response_id":"r","audio":"AAAAAA=="}');
    peer.send(JSON.stringify({ type: 'response.output_text.done', response_id: 'r', text: exchange[1].content }));
    peer.send('{"type":"response.done","response_id":"r"}');
    await vi.waitFor(async () => expect(await history()).toMatchObject(exchange));
    gateway.send({ type: 'playback.started', responseId: 'r' });
    expect(logTiming.mock.calls.map(([sample]) => sample.phase)).toEqual([
      'transcript.final', 'audio.first', 'playback.started',
    ]);
    for (const [sample] of logTiming.mock.calls) {
      expect(Object.keys(sample).sort()).toEqual(['elapsedMs', 'phase', 'provider', 'turn']);
      expect(sample.turn).toBe(1);
      expect(sample.elapsedMs).toBeGreaterThanOrEqual(0);
    }
    homeAccountId = 'account-b';
    await gateway.syncBinding();
    expect(logQuality).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      provider: 'doubao', turns: 1, reconnects: 0, transcriptToSpeechMs: expect.objectContaining({count: 1}),
      interruptions: { requested: 0, confirmed: 0, confirmedPercent: null },
    }));
    expect(JSON.stringify(logQuality.mock.calls)).not.toMatch(/青石|account-a|token-|fixture/);
    await gateway.start();
    await vi.waitFor(() => expect(contexts).toHaveLength(2));
    expect.soft(await history()).toEqual([]);
    for (const { content } of exchange) expect.soft(contexts[1]).not.toContain(content);

    homeAccountId = 'account-a';
    await gateway.syncBinding();
    expect(logQuality).toHaveBeenCalledTimes(2);
    expect(logQuality.mock.calls[1][0]).toMatchObject({
      turns: 0, transcriptToSpeechMs: { count: 0 },
      interruptions: { requested: 0, confirmed: 0, confirmedPercent: null },
    });
    await gateway.start();
    await vi.waitFor(() => expect(contexts).toHaveLength(3));
    expect(await history()).toMatchObject([exchange[0], { ...exchange[1], playbackStatus: 'cancelled' },
      { role: 'system', type: 'marker', voiceCall: { sessionId: expect.any(String), durationMs: expect.any(Number) } }]);
    for (const { content } of exchange) expect(contexts[2]).toContain(content);
  } finally {
    await gateway.shutdown();
    for (const peer of provider.clients) peer.terminate();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it.each(['hangup', 'switch Being'])('hands the entire finished call to its original Being and scene once (%s)', async end => {
  const posts: { url: URL; body: { scene_id: string; message: string } }[] = [];
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') { response.writeHead(204).end(); return; }
    let body = '';
    for await (const chunk of request) body += chunk;
    posts.push({ url: new URL(request.url!, 'http://localhost'), body: JSON.parse(body) });
    response.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(
      'event: content_block_delta\ndata: {"delta":{"text":"回顾处理回执"}}\n\nevent: message_stop\ndata: {}\n\n');
  });
  const provider = new WebSocketServer({ server });
  provider.on('connection', peer => peer.on('message', raw => {
    if (JSON.parse(raw.toString()).type === 'session.create') peer.send('{"type":"session.created"}');
  }));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const host = '127.0.0.1:' + (server.address() as { port: number }).port;
  const connection = parseConnection(`http://${host}/original/?token=original-fixture`);
  let paired = connection;
  let selected = scene;
  const events: VoiceEvent[] = [];
  const gateway = new VoiceGateway({
    ...await options({ PORTAL_DESKTOP_VOICE_PROVIDER_URL: 'ws://' + host, DOUBAO_API_KEY: 'fixture' }),
    binding: () => ({ connection: paired, scene: selected }), emit: event => events.push(event),
  });
  try {
    await gateway.start();
    const [peer] = provider.clients;
    // More than the 16 messages ordinarily restored as context when a new call starts.
    const texts: string[] = [];
    for (let i = 1; i <= 10; i++) {
      const question = `今天的第 ${i} 个问题。`, answer = `这次的第 ${i} 个回答。`;
      texts.push(question, answer);
      peer.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u' + i, text: question }));
      peer.send(JSON.stringify({ type: 'response.output_text.done', response_id: 'r' + i, text: answer }));
      peer.send(JSON.stringify({ type: 'response.done', response_id: 'r' + i }));
    }
    await vi.waitFor(() => expect(events.filter(e => e.type === 'response.done')).toHaveLength(10));
    expect(posts).toHaveLength(0);
    if (end === 'switch Being') {
      // The new binding is already visible when a UI account switch ends the old call.
      paired = parseConnection(`http://${host}/other/?token=other-fixture`);
      await gateway.syncBinding();
      expect(posts).toHaveLength(0);
      paired = connection;
      await gateway.ensure();
    } else gateway.disconnect();
    selected = { ...scene, scene_id: 'other-scene' };
    await gateway.syncBinding();
    gateway.disconnect();
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0].url.pathname).toBe('/original/api/chat/stream');
    expect(posts[0].url.searchParams.get('token')).toBe('original-fixture');
    expect(posts[0].body.scene_id).toBe(scene.scene_id);
    let cursor = -1;
    for (const text of texts) {
      const offset = posts[0].body.message.indexOf(text);
      expect(offset).toBeGreaterThan(cursor);
      cursor = offset;
    }
    expect(events.some(e => JSON.stringify(e).includes('回顾处理回执'))).toBe(false);
  } finally {
    await gateway.shutdown();
    for (const peer of provider.clients) peer.terminate();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it.each([401, 429, 503])('handles HTTP %i from the realtime handshake', async status => {
  let attempts = 0;
  const server = createServer();
  const upstream = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => {
    attempts++;
    if (attempts === 1 || status !== 503) {
      socket.end(`HTTP/1.1 ${status} Test\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    upstream.handleUpgrade(request, socket, head, peer => peer.on('message', raw => {
      if (JSON.parse(raw.toString()).type === 'session.create') peer.send('{"type":"session.created"}');
    }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const opts = await options({
    PORTAL_DESKTOP_VOICE_PROVIDER_URL: `ws://127.0.0.1:${(server.address() as { port: number }).port}/`, DOUBAO_API_KEY: 'fixture',
  });
  const logConnection = vi.fn();
  const gateway = new VoiceGateway({ ...opts, logConnection });
  try {
    if (status === 503) {
      await gateway.start('dictation');
      expect(attempts).toBe(2);
    } else {
      await expect(gateway.start('dictation')).rejects.toThrow(`HTTP ${status}`);
      expect(attempts).toBe(1);
    }
    expect(logConnection).toHaveBeenCalledWith('gateway-error', expect.any(Number), status);
    expect(logConnection).toHaveBeenCalledWith(status === 503 ? 'session-ready' : 'session-failed', expect.any(Number));
  } finally {
    await gateway.shutdown();
    for (const peer of upstream.clients) peer.terminate();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('migrates old voice settings and sends the selected preset, speed and loudness across calls and reconnects', async () => {
  const outputs: { voice: string; speed: number; loudness: number }[] = [];
  const defaultOutput = { format: { type: 'pcm', rate: 24000 }, voice: 'zh_female_vv_uranus_bigtts', speed: 0, loudness: 0 };
  const server = createServer((_request, response) => response.writeHead(204).end());
  const provider = new WebSocketServer({ server });
  provider.on('connection', peer => peer.on('message', raw => {
    const message = JSON.parse(raw.toString());
    if (message.type === 'session.create') {
      outputs.push(message.session.audio.output);
      peer.send('{"type":"session.created"}');
    }
  }));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = '127.0.0.1:' + (server.address() as { port: number }).port;
  const opts = await options({ PORTAL_DESKTOP_VOICE_PROVIDER_URL: 'ws://' + address, DOUBAO_API_KEY: 'fixture' });
  const first = parseConnection('http://' + address + '/first/?token=fixture');
  const second = parseConnection('http://' + address + '/second/?token=fixture');
  const logQuality = vi.fn();
  opts.logQuality = logQuality;
  let ready = 0;
  opts.emit = event => { if (event.type === 'voice.ready') ready++; };
  let connection = first;
  opts.binding = () => ({ connection, scene });
  const custom = 'S_my_test_voice';
  const firstHistory = new NativeHistory(opts.directory, first.endpoint, [scene]);
  const secondHistory = new NativeHistory(opts.directory, second.endpoint, [scene]);
  const preset = 'zh_male_shenyeboke_uranus_bigtts';
  const otherPreset = VOICE_PRESETS[1].id;
  firstHistory.set('voice-speaker', { selectedId: custom, customId: custom });
  secondHistory.set('voice-speaker', { selectedId: otherPreset, customId: custom });
  let voice = new VoiceGateway(opts);
  try {
    // Start without opening settings, as a returning user would.
    await voice.start();
    expect(outputs).toEqual([defaultOutput]);
    expect(firstHistory.get('voice-speaker')).toEqual(DEFAULT_VOICE_PREFERENCES);
    expect(() => voice.speakerPreferences(first.endpoint, custom)).toThrow('预设音色');
    const [original] = provider.clients;
    for (const { id } of VOICE_PRESETS) {
      expect(voice.speakerPreferences(first.endpoint, id)).toEqual({ ...DEFAULT_VOICE_PREFERENCES, selectedId: id });
    }
    expect(voice.speakerPreferences(first.endpoint, DEFAULT_CALL_VOICE)).toEqual(DEFAULT_VOICE_PREFERENCES);
    voice.speakerPreferences(first.endpoint, { speed: -50, loudness: 100 });
    voice.speakerPreferences(first.endpoint, { loudness: 30 });
    const tuned = { selectedId: preset, speed: -50, loudness: 30 };
    expect(voice.speakerPreferences(first.endpoint, preset)).toEqual(tuned);
    expect(() => voice.speakerPreferences(first.endpoint, { speed: 101, loudness: 40 })).toThrow('语速');
    expect(() => voice.speakerPreferences(first.endpoint, { selectedId: otherPreset, speed: 10, loudness: -51 })).toThrow('音量');
    expect(() => voice.speakerPreferences(first.endpoint, { speed: 0.5 })).toThrow('语速');
    expect(firstHistory.get('voice-speaker')).toEqual(tuned);
    original.terminate();
    await vi.waitFor(() => expect(ready).toBe(2), { timeout: 5_000 });
    expect(outputs).toEqual([defaultOutput, defaultOutput]);
    expect(logQuality).not.toHaveBeenCalled();
    await voice.shutdown();
    expect(logQuality).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reconnects: 1, turns: 0 }));
    connection = second;
    voice = new VoiceGateway(opts);
    await voice.start();
    expect(outputs.at(-1)).toEqual({ ...defaultOutput, voice: otherPreset });
    expect(secondHistory.get('voice-speaker')).toEqual({ ...DEFAULT_VOICE_PREFERENCES, selectedId: otherPreset });
    const version = secondHistory.db.prepare('PRAGMA data_version');
    const afterMigration = version.get();
    expect(voice.speakerPreferences(second.endpoint)).toEqual({ ...DEFAULT_VOICE_PREFERENCES, selectedId: otherPreset });
    expect(version.get()).toEqual(afterMigration);
    expect(() => voice.speakerPreferences(first.endpoint, custom)).toThrow('Being 连接已更改');
    await voice.shutdown();
    connection = first;
    voice = new VoiceGateway(opts);
    await voice.start();
    expect(outputs.at(-1)).toEqual({ ...defaultOutput, voice: preset, speed: -50, loudness: 30 });
  } finally {
    await voice.shutdown();
    firstHistory.db.close();
    secondHistory.db.close();
    for (const peer of provider.clients) peer.terminate();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('rebinds a restarted manual Gateway before retrying an unaccepted text request', async () => {
  let configured = false, bindings = 0, accepted = 0;
  const server = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/api/dev/status') {
      response.end(JSON.stringify({ kind: 'audio-agent-gateway-dev', protocol_version: '7.0.0', local_history_version: 1, configured }));
    } else if (request.url === '/api/dev/configure') {
      for await (const _ of request) { /* Drain fixture configuration. */ }
      configured = true; bindings++; response.end('{"ok":true}');
    } else if (!configured) response.writeHead(503).end('{"error":"Waiting for Desktop configuration"}');
    else { accepted++; response.end('{"ok":true}'); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const gateway = new VoiceGateway(await options({ PORTAL_DESKTOP_GATEWAY_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}` }));
  try {
    await gateway.ensure();
    configured = false; // Manual restart while no voice socket is open.
    const response = await gateway.request('/api/heart/chat/stream', { method: 'POST', body: '{}' });
    expect(response.ok).toBe(true);
    expect(bindings).toBe(2);
    expect(accepted).toBe(1);
  } finally {
    await gateway.shutdown();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('binds and reconnects to a local manual Gateway without a token or owning its lifetime', async () => {
  const requests: string[] = [], configs: unknown[] = [];
  let available = true;
  const server = createServer(async (request, response) => {
    requests.push(request.url!);
    expect(request.headers.authorization).toBeUndefined();
    if (!available) { response.writeHead(503).end(); return; }
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/api/dev/status') response.end(JSON.stringify({ kind: 'audio-agent-gateway-dev', protocol_version: '7.0.0', local_history_version: 1 }));
    else if (request.url === '/api/dev/configure') {
      let body = ''; for await (const chunk of request) body += chunk;
      configs.push(JSON.parse(body)); response.end('{"ok":true}');
    } else if (request.url === '/api/scene') response.end('{"ok":true}');
    else response.writeHead(404).end();
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws, request) => {
    expect(request.headers.authorization).toBeUndefined();
    ws.once('message', raw => {
      expect(JSON.parse(raw.toString()).type).toBe('session.hello');
      ws.send('{"type":"voice.ready"}');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const env = { PORTAL_DESKTOP_GATEWAY_URL: url };
  const opts = await options(env);
  const connection = parseConnection('https://being.example/fixture/?token=private-being');
  const sessions = new ChatSessions(opts.directory, scene);
  const active = await sessions.create(connection.endpoint, 'Active scene');
  const other = await sessions.create(connection.endpoint, 'Other scene', false);
  opts.binding = () => ({ connection, scene: sessions.current(connection.endpoint) });
  const voice = new VoiceGateway(opts);
  try {
    await expect(voice.start('dictation')).rejects.toThrow('不支持语音输入');
    expect(requests).toHaveLength(0);
    await voice.start();
    expect(configs).toEqual([{ being_endpoint: 'https://being.example/fixture', being_token: 'private-being',
      being_scene: active }]);
    const original = [...wss.clients][0];
    for (const update of [
      () => sessions.rename(connection.endpoint, other.scene_id, 'Other renamed'),
      () => sessions.remove(connection.endpoint, other.scene_id),
      () => sessions.rename(connection.endpoint, active.scene_id, 'Current renamed'),
      () => sessions.select(connection.endpoint, active.scene_id),
    ]) {
      await update();
      await voice.syncBinding();
      expect(voice.send({ type: 'input.mute' })).toBe(true);
      expect([...wss.clients]).toEqual([original]);
    }
    await sessions.create(connection.endpoint, 'New active scene');
    await voice.syncBinding();
    expect(voice.send({ type: 'input.mute' })).toBe(false);
    await vi.waitFor(() => expect(original.readyState).toBe(3));
    sessions.select(connection.endpoint, active.scene_id);
    await voice.shutdown();
    expect(server.listening).toBe(true);
    await voice.start();
    await voice.shutdown();
    expect(configs).toHaveLength(2);

    available = false;
    await expect(voice.start()).rejects.toThrow('无法连接开发 Gateway');
    expect(configs).toHaveLength(2); // No credentials sent after a failed status check.
    const count = requests.length;
    const packaged = new VoiceGateway({ ...opts, packaged: true });
    await expect(packaged.start()).rejects.toThrow('当前 Loom 凭据不能用于语音代理');
    expect(requests).toHaveLength(count); // Packaged clients ignore the development endpoint.
  } finally {
    await voice.shutdown();
    for (const client of wss.clients) client.terminate();
    await new Promise<void>(resolve => wss.close(() => resolve()));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('cancels a pending connection when the Being credentials change before Gateway configuration', async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let requests = 0;
  const server = createServer(async (_request, response) => {
    requests++;
    await pending;
    response.setHeader('Content-Type', 'application/json');
    response.end('{"kind":"audio-agent-gateway-dev","protocol_version":"7.0.0","local_history_version":1}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const opts = await options({ PORTAL_DESKTOP_GATEWAY_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
  const binding = opts.binding()!;
  opts.binding = () => binding;
  const voice = new VoiceGateway(opts);
  try {
    const failed = expect(voice.start()).rejects.toThrow('语音连接已结束');
    await vi.waitFor(() => expect(requests).toBe(1));
    binding.connection = parseConnection('https://being.example/fixture/?token=new-being-token');
    await voice.syncBinding();
    release(); await failed;
    expect(requests).toBe(1);
  } finally {
    release(); await voice.shutdown();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it.each(['https://127.0.0.1:3102', 'http://example.org:3102', 'http://127.0.0.1:3102/path',
  'http://user:password@127.0.0.1:3102', 'http://127.0.0.1:3102?token=bad'])('rejects unsafe development address %s', async url => {
  const voice = new VoiceGateway(await options({ PORTAL_DESKTOP_GATEWAY_URL: url }));
  await expect(voice.start()).rejects.toThrow('开发 Gateway 地址');
});
