import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_VOICE_PREFERENCES, type VoiceEvent } from '../desktop/shared/voice';
import { RealtimeVoice, type RealtimeVoiceOptions, type VoiceWireHandlers } from '../desktop/shared/voice-realtime';
import { voiceInstructions } from '../scripts/voice-instructions';

afterEach(() => vi.useRealTimers());

const pcm = btoa('\x01\x00\xff\x7f\x00\x80');
const asr = 'conversation.item.input_audio_transcription.completed';

async function call(options: Partial<RealtimeVoiceOptions> = {}) {
  const events: VoiceEvent[] = [], wire: VoiceEvent[] = [];
  let socket: VoiceWireHandlers;
  const onCallMemory = vi.fn<NonNullable<RealtimeVoiceOptions['onCallMemory']>>();
  const runTool = vi.fn(async () => ({ status: 'accepted' }));
  const voice = new RealtimeVoice({
    outputPreferences: { ...DEFAULT_VOICE_PREFERENCES, provider: 'sophon' },
    tools: [{ name: 'spawn_thinking' }], runTool, onCallMemory,
    connect(handlers) {
      socket = handlers;
      return { bufferedAmount: 0, send: raw => wire.push(JSON.parse(raw)), close: vi.fn() };
    },
    emit: event => events.push(event), ...options,
  });
  const receive = (type: string, fields: object = {}) => socket.message(JSON.stringify({ type, ...fields }));
  const start = voice.start();
  socket!.open();
  receive('session.created');
  await Promise.resolve();
  expect(events.some(e => e.type === 'voice.ready')).toBe(false);
  receive('session.updated');
  await start;
  const done = (id: string, status = 'completed', output: object[] = []) =>
    receive('response.done', { response: { id, status, output, usage: { total_tokens: 10 } } });
  return { events, wire, receive, done, voice, runTool, onCallMemory };
}

it('lets the caller interrupt an optional Sophon follow-up on the first local onset', async () => {
  vi.useFakeTimers();
  const text = '你最满意的是哪一步？';
  const synthesize = vi.fn(async (_: string, signal: AbortSignal) =>
    new Promise<void>(resolve => signal.addEventListener('abort', () => resolve())));
  const c = await call({ desktopCall: true, followUp: () => text, synthesize });
  c.receive(asr, { item_id: 'u', transcript: '我终于做完了！' });
  c.receive('response.created', { response: { id: 'r' } });
  c.receive('response.output_audio.delta', { response_id: 'r', delta: pcm });
  c.receive('response.output_audio_transcript.done', { response_id: 'r', transcript: '太好了！' });
  c.done('r');
  c.voice.send({ type: 'playback.ended', responseId: 'r', playedMs: 600 });
  await vi.advanceTimersByTimeAsync(5000);
  c.voice.send({ type: 'input_audio_buffer.append', audio: pcm,
    localActivity: { started: false, speaking: false, barge: false, quietFrames: 180 } });
  expect(synthesize).toHaveBeenCalledExactlyOnceWith(text, expect.any(AbortSignal), expect.any(Function));
  c.voice.send({ type: 'input_audio_buffer.append', audio: pcm,
    localActivity: { started: true, speaking: true, barge: false, quietFrames: 0 } });
  expect(synthesize.mock.calls[0][1].aborted).toBe(true);
  expect(c.events.some(e => e.type === 'error')).toBe(false);
  expect(c.runTool).not.toHaveBeenCalled();
  c.voice.stop();
});

it('loads Sophon history during the first ring and waits for pickup before speaking', async () => {
  vi.useFakeTimers();
  const history = vi.fn(() => [{ role: 'user' as const, content: '上次聊的行程' }]);
  const events: VoiceEvent[] = [];
  const synthesize = vi.fn(async () => {});
  const ringing = call({
    desktopCall: true, pickupAt: performance.now() + 5000, history, synthesize,
    greeting: () => ({ text: '嗨，下午好！', speechSource: 'client-greeting' }),
    emit: event => events.push(event),
  });
  await vi.advanceTimersByTimeAsync(4999);
  expect(history).toHaveBeenCalledOnce();
  expect(events).toEqual([{ type: 'desktop.voice', state: 'connecting' }]);
  expect(synthesize).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  const c = await ringing;
  expect(JSON.stringify(c.wire[0])).toContain('上次聊的行程');
  expect(events.at(-1)?.type).toBe('voice.ready');
  c.voice.send({ type: 'input_audio_buffer.append', audio: pcm,
    localActivity: { started: false, speaking: false, barge: false, quietFrames: 4 } });
  expect(synthesize).toHaveBeenCalledOnce();
  c.voice.stop();
});

it('keeps Live usable after a failed automatic greeting without interrupting the caller', async () => {
  const c = await call({ greeting: () => ({ text: '喂？我在呢。', speechSource: 'being-greeting' }),
    synthesize: async () => { throw new Error('TTS failed'); } });
  c.voice.send({ type: 'input_audio_buffer.append', audio: 'AAA=',
    localActivity: { started: false, speaking: false, barge: false, quietFrames: 4 } });
  await Promise.resolve();
  expect(c.events.some(event => event.type === 'error')).toBe(false);
  expect(c.events.some(event => event.type === 'playback.cancelled' && event.reason === 'synthesis_failed')).toBe(true);
  c.receive(asr, { item_id: 'u', transcript: '你好' });
  c.receive('response.created', { response: { id: 'r' } });
  c.receive('response.output_audio.delta', { response_id: 'r', delta: pcm });
  c.receive('response.output_audio_transcript.done', { response_id: 'r', transcript: '在呢。' });
  c.done('r');
  expect(c.events.filter(event => event.type === 'transcript.final').map(event => event.content)).toEqual(['你好', '在呢。']);
  c.voice.stop();
});

function runtimeContext(event: VoiceEvent) {
  const { instructions } = event.session as { instructions: string };
  return JSON.parse(instructions.split('<runtime_context>').at(-1)!.split('</runtime_context>')[0]);
}

it.each(['小满', undefined])('uses only a verified name without scripting the introduction (%s)', async name => {
  const c = await call({
    desktopCall: true,
    instructions: voiceInstructions,
    profile: () => ({ being_name: name, being_memory: { user_address: '小溪', role: '设计搭档' } }),
    history: () => [{ role: 'assistant', content: '我是旧名字。' }],
  });
  const context = runtimeContext(c.wire[0]);
  expect(context.being_name).toBe(name);
  expect(context.being_memory.user_address).toBe('小溪');
  expect(context).not.toHaveProperty('self_introduction');
  expect(JSON.stringify(c.wire[0])).not.toMatch(/我是(?:小满|Being)[。，]/);
  c.voice.stop();
});

it('silently replaces a late Sophon profile and drops withdrawn facts without starting another call', async () => {
  let profile: ReturnType<NonNullable<RealtimeVoiceOptions['profile']>> = {};
  const c = await call({ desktopCall: true, instructions: voiceInstructions, profile: () => profile });
  expect(runtimeContext(c.wire[0])).not.toHaveProperty('being_name');
  profile = { being_name: '小满', being_memory: { perspective: '喜欢研究园林里的光线', speaking_style: '直率' } };
  c.voice.refreshProfile();
  c.receive('session.updated');
  expect(runtimeContext(c.wire[1])).toMatchObject(profile);
  c.voice.refreshProfile();
  expect(c.wire).toHaveLength(2);
  profile = {};
  c.voice.refreshProfile();
  c.receive('session.updated');
  expect(runtimeContext(c.wire[2])).not.toHaveProperty('being_memory');
  expect(runtimeContext(c.wire[2])).not.toHaveProperty('being_name');
  expect(JSON.stringify(c.wire[2])).not.toMatch(/小满|园林里的光线/);
  expect(c.wire.map(e => e.type)).toEqual(['session.update', 'session.update', 'session.update']);
  expect(c.events.filter(e => e.type === 'voice.ready')).toHaveLength(1);
  expect(c.runTool).not.toHaveBeenCalled();
  c.voice.stop();
});

it('opens Live with PCM16, ASR and bounded context, then applies mute locally and refreshes tasks silently', async () => {
  let status: 'running' | 'completed' = 'running';
  const c = await call({
    history: () => [{ role: 'user', content: '之前的问题' }, { role: 'assistant', content: '回答'.repeat(5000) }],
    taskContext: () => [{ id: 'job', objective: '测试', status, progress: '已读取' }],
  });
  expect(c.wire).toHaveLength(1);
  expect(c.wire[0]).toMatchObject({ type: 'session.update', session: {
    instructions: expect.stringContaining('之前的问题'),
    tools: [{ name: 'spawn_thinking', type: 'function' }],
    audio: {
      input: { format: { type: 'audio/pcm', rate: 16000 }, transcription: { model: 'Qwen3-ASR-0.6B-hf' } },
      output: { format: { type: 'audio/pcm', rate: 24000 }, voice: 'v_zh_female_peiqi_uranus_bigtts' },
    },
  } });
  expect(JSON.stringify(c.wire[0])).not.toContain('回答'.repeat(201));
  c.voice.send({ type: 'input.mute' });
  c.voice.send({ type: 'input_audio_buffer.append', audio: pcm });
  c.voice.send({ type: 'input.unmute' });
  c.voice.send({ type: 'input_audio_buffer.append', audio: pcm });
  status = 'completed';
  c.voice.refreshTaskContext();
  c.receive('session.updated');
  c.voice.stop();
  expect(c.wire.map(e => e.type)).toEqual(['session.update', 'input_audio_buffer.append', 'session.update']);
  expect(JSON.stringify(c.wire[2])).toContain('completed');
  expect(c.events.filter(e => e.type === 'voice.ready')).toHaveLength(1);
});

it('updates Live with bounded typed context independently of speech, keeping the original voice and task state', async () => {
  const c = await call({
    history: () => Array.from({ length: 8 }, (_, i) => ({ role: 'user', content: '历史' + i, seq: i + 1 })),
    taskContext: () => [{ id: 'task', objective: '测试', status: 'running', progress: '正在核对' }],
  });
  c.voice.syncTextTurn('已恢复', '已恢复', 8);
  c.voice.syncTextTurn('选第二个，周五交', '青石'.repeat(500), 10);
  c.voice.syncTextTurn('', '已有结果', 11);
  c.receive('session.updated');
  expect(c.wire.map(e => e.type)).toEqual(['session.update', 'session.update', 'session.update']);
  const initial = c.wire[0].session as { audio: unknown };
  const updated = c.wire[2].session as { audio: unknown };
  expect(updated.audio).toEqual(initial.audio);
  const context = runtimeContext(c.wire[2]);
  expect(context.recent_messages).toHaveLength(8);
  expect(context.recent_messages.slice(-4)).toEqual([
    { role: 'user', content: '历史7' },
    { role: 'user', content: '选第二个，周五交' },
    { role: 'assistant', content: '青石'.repeat(200) },
    { role: 'assistant', content: '已有结果' },
  ]);
  expect(context.being_tasks[0].progress).toBe('正在核对');
  c.receive('response.created', { response: { id: 'unsolicited' } });
  expect(c.events.some(e => e.type === 'response.started')).toBe(false);
  c.receive('input_audio_buffer.speech_started', { item_id: 'follow-up' });
  c.receive(asr, { item_id: 'follow-up', transcript: '提前一天呢？' });
  c.receive('response.created', { response: { id: 'reply' } });
  c.receive('response.output_audio_transcript.done', { response_id: 'reply', transcript: '青石，周四交。' });
  c.done('reply');
  c.voice.stop();
  expect(c.onCallMemory.mock.calls[0][1].map(row => row.content)).toEqual(['提前一天呢？', '青石，周四交。']);
});

it('defers Live background updates while a spoken turn is pending and sends them before explicit TTS', async () => {
  const c = await call({
    synthesize: async (_text, _signal, audio) => { audio(pcm); },
  });
  c.receive('input_audio_buffer.speech_started', { item_id: 'u' });
  c.voice.syncTextTurn('代号呢', '青石', 3);
  c.voice.speak('青石', [], 'text');
  c.receive(asr, { item_id: 'u', transcript: '先说重点' });
  c.receive('response.created', { response: { id: 'r' } });
  c.receive('response.output_audio.delta', { response_id: 'r', delta: pcm });
  c.done('r');
  expect(c.wire).toHaveLength(1);
  c.voice.send({ type: 'playback.ended', responseId: 'r' });
  expect(c.wire[1]).toMatchObject({ type: 'session.update', session: { instructions: expect.stringContaining('青石') } });
  expect(c.events.filter(e => e.type === 'audio.delta').map(e => e.origin)).toEqual(['model', 'text']);
  c.voice.send({ type: 'response.cancel' });
  c.voice.stop();
});

it('keeps late ASR before the reply in call memory without cutting playback or duplicating speech', async () => {
  vi.useFakeTimers();
  const c = await call();
  for (const id of ['1', '2']) {
    c.receive('input_audio_buffer.speech_started', { item_id: id });
    await vi.advanceTimersByTimeAsync(12_000);
    c.receive('input_audio_buffer.speech_stopped', { item_id: id });
    c.receive('response.created', { response: { id } });
    c.receive('response.output_audio_transcript.delta', { response_id: id, delta: '回答' + id });
    c.receive('response.output_audio.delta', { response_id: id, delta: pcm });
    c.receive('response.output_audio.done', { response_id: id });
    c.receive('response.output_audio_transcript.done', { response_id: id, transcript: '回答' + id });
    c.done(id);
    c.receive(asr, { item_id: id, transcript: '问题' + id });
    c.voice.send({ type: 'playback.ended', responseId: id, playedMs: 520 });
  }
  c.voice.stop();
  expect(c.events.filter(e => e.type === 'audio.delta').map(e => e.audio)).toEqual([pcm, pcm]);
  expect(c.events.some(e => e.type === 'playback.clear')).toBe(false);
  expect(c.events.filter(e => e.type === 'transcript.final')).toHaveLength(4);
  expect(c.onCallMemory).toHaveBeenCalledTimes(1);
  expect(c.onCallMemory.mock.calls[0][1]).toEqual([
    { role: 'user', source: 'voice-user', content: '问题1' },
    { role: 'assistant', source: 'voice-assistant', provider: 'sophon', content: '回答1', replyId: 'voice:1', playbackStatus: 'ended', playbackStarted: true, playedMs: 520 },
    { role: 'user', source: 'voice-user', content: '问题2' },
    { role: 'assistant', source: 'voice-assistant', provider: 'sophon', content: '回答2', replyId: 'voice:2', playbackStatus: 'ended', playbackStarted: true, playedMs: 520 },
  ]);
});

it('records a synthesis failure without attributing a user interruption or inventing playback', async () => {
  const c = await call({ synthesize: async () => { throw Error('不可用'); } });
  c.voice.speak('更正为周四。', ['confirm']);
  await vi.waitFor(() => expect(c.events).toContainEqual(expect.objectContaining({
    type: 'playback.cancelled', reason: 'synthesis_failed', taskIds: ['confirm'],
  })));
  c.voice.stop();
  expect(c.onCallMemory.mock.calls[0][1]).toEqual([{
    role: 'assistant', source: 'agent-result', content: '更正为周四。', spokenText: '更正为周四。',
    replyId: 'task-result:confirm', playbackStatus: 'cancelled', playbackReason: 'synthesis_failed', playbackStarted: false,
  }]);
});

it('waits for both Live response completion and the user transcript before dispatching a task once', async () => {
  const synthesize = vi.fn(async (_text: string) => {});
  const c = await call({ synthesize });
  const tool = { type: 'function_call', call_id: 'job1', name: 'spawn_thinking', arguments: '{"objective":"查资料"}' };
  c.receive('input_audio_buffer.speech_started', { item_id: 'u' });
  c.receive('response.created', { response: { id: 'r' } });
  c.receive('response.function_call_arguments.done', { ...tool, type: 'response.function_call_arguments.done', response_id: 'r' });
  c.done('r', 'completed', [tool]);
  expect(c.runTool).not.toHaveBeenCalled();
  c.receive(asr, { item_id: 'u', transcript: '帮我查资料' });
  c.done('r', 'completed', [tool]);
  await vi.waitFor(() => expect(c.wire.at(-1)?.type).toBe('response.create'));
  expect(c.runTool).toHaveBeenCalledTimes(1);
  expect(c.runTool).toHaveBeenCalledWith(expect.objectContaining({ transcript: '帮我查资料' }));
  expect(c.wire[1]).toMatchObject({ type: 'conversation.item.create', item: {
    type: 'function_call_output', call_id: 'job1', output: '{"status":"accepted"}',
  } });
  c.voice.syncTextTurn('选第二个', '青石', 3);
  c.voice.speak('青石', [], 'text');
  expect(c.wire.at(-1)?.type).toBe('response.create');
  expect(synthesize).not.toHaveBeenCalled();
  c.receive('response.created', { response: { id: 'continuation' } });
  c.receive('response.output_audio.delta', { response_id: 'continuation', delta: pcm });
  c.done('continuation');
  expect(c.events.find(e => e.type === 'audio.delta')?.responseId).toBe('continuation');
  c.voice.send({ type: 'playback.ended', responseId: 'continuation' });
  expect(c.wire.at(-1)).toMatchObject({ type: 'session.update', session: { instructions: expect.stringContaining('青石') } });
  expect(synthesize.mock.calls.map(([text]) => text)).toEqual(['青石']);
  c.voice.stop();
});

it('keeps desktop TTS for a listening cue but cancels it for an actual correction', async () => {
  let signal!: AbortSignal;
  const c = await call({ desktopCall: true, synthesize: (_, abort, audio) => {
    signal = abort;
    audio(pcm);
    return new Promise<void>(resolve => abort.addEventListener('abort', () => resolve()));
  } });
  c.voice.speak('明天早上九点开会。', ['meeting']);
  const reply = c.events.find(e => e.type === 'audio.delta')!;
  c.voice.send({ type: 'playback.started', responseId: reply.responseId });
  c.receive('input_audio_buffer.speech_started', { item_id: 'yes' });
  c.receive('input_audio_buffer.speech_stopped', { item_id: 'yes' });
  c.receive(asr, { item_id: 'yes', transcript: '嗯嗯，你继续。' });
  expect(signal.aborted).toBe(false);
  c.receive('input_audio_buffer.speech_started', { item_id: 'correction' });
  c.receive(asr, { item_id: 'correction', transcript: '等一下，我是说后天。' });
  expect(signal.aborted).toBe(true);
  expect(c.events.filter(e => e.type === 'playback.cancelled')).toMatchObject([{ reason: 'speech_interruption' }]);
  c.voice.send({ type: 'playback.cancelled', responseId: reply.responseId, playedMs: 328 });
  expect(c.voice.callSpeech).toMatchObject([{ playbackStatus: 'cancelled', playedMs: 328 }]);
  c.receive('response.created', { response: { id: 'correction-reply' } });
  c.receive('response.output_audio.delta', { response_id: 'correction-reply', delta: pcm });
  c.done('correction-reply');
  c.voice.send({ type: 'playback.ended', responseId: 'correction-reply', playedMs: 710 });
  const last = c.wire.at(-1)?.session as { instructions: string };
  expect(last.instructions).toContain('"playedMs":328');
  c.voice.stop();
});

it('does not finalize cancelled Live transcripts or resume interrupted notification speech', async () => {
  let signal: AbortSignal | undefined;
  const c = await call({ synthesize: (_, abort, audio) => {
    signal = abort;
    audio(pcm);
    return new Promise<void>(resolve => abort.addEventListener('abort', () => resolve()));
  } });
  c.voice.speak('已完成', ['task']);
  c.receive('input_audio_buffer.speech_started', { item_id: 'u' });
  expect(signal!.aborted).toBe(true);
  c.receive(asr, { item_id: 'u', transcript: '你好' });
  c.receive('response.created', { response: { id: 'r' } });
  c.receive('response.output_audio.delta', { response_id: 'r', delta: pcm });
  c.receive('response.output_audio.done', { response_id: 'r' });
  c.receive('response.output_audio_transcript.done', { response_id: 'r', transcript: '半句' });
  c.voice.send({ type: 'playback.started', responseId: 'r' });
  c.done('r', 'cancelled');
  await Promise.resolve();
  c.voice.stop();
  expect(c.events.filter(e => e.type === 'playback.cancelled')).toHaveLength(2);
  expect(c.events.filter(e => e.type === 'transcript.final').map(e => e.content)).toEqual(['你好']);
  expect(c.onCallMemory.mock.calls[0][1].at(-1)).toMatchObject({
    content: '', source: 'voice-assistant', provider: 'sophon', playbackStarted: true,
    playbackStatus: 'cancelled', playbackReason: 'provider_cancelled',
  });
  expect(c.wire.map(e => e.type)).toEqual(['session.update']);
});
