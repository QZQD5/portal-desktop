import { afterEach, expect, it, vi } from 'vitest';
import { RealtimeVoice, voiceToolCatalog, type VoiceWireHandlers, type RealtimeVoiceOptions } from '../desktop/shared/voice-realtime';
import type { VoiceCallTranscriptRow, VoiceEvent, VoiceHistoryMessage } from '../desktop/shared/voice';

function opening(seedHistory = false, dictation = false, taskContext?: RealtimeVoiceOptions['taskContext'], greeting?: RealtimeVoiceOptions['greeting'], desktopCall = false, pickupAt?: number, followUp?: RealtimeVoiceOptions['followUp']) {
  const connections: VoiceWireHandlers[] = [];
  const wire: VoiceEvent[] = [],
    events: VoiceEvent[] = [];
  const runTool = vi.fn(async () => ({ status: 'accepted' }));
  const onCallMemory = vi.fn<(id: string, rows: readonly VoiceCallTranscriptRow[]) => void>();
  const history: VoiceHistoryMessage[] = seedHistory ? [
    { role: 'assistant', content: 'orphan' },
    { role: 'user', content: 'question' },
    { role: 'assistant', content: 'answer' },
    { role: 'user', content: 'unanswered' },
  ] : [];
  const socket = {
    bufferedAmount: 0,
    send(text: string) {
      wire.push(JSON.parse(text));
    },
    close: vi.fn(),
  };
  const voice = new RealtimeVoice({
    dictation,
    desktopCall,
    pickupAt,
    followUp,
    greeting,
    taskContext,
    connect(handlers) {
      connections.push(handlers);
      return socket;
    },
    emit: event => events.push(event),
    tools: voiceToolCatalog,
    runTool,
    onCallMemory,
    history: () => history,
  });
  const receive = (event: VoiceEvent) => connections.at(-1)!.message(JSON.stringify(event));
  const joined = voice.start();
  return { voice, wire, events, receive, connections, runTool, socket, joined, onCallMemory, history };
}

async function call(seedHistory = false, dictation = false, greeting?: RealtimeVoiceOptions['greeting'], desktopCall = false) {
  const c = opening(seedHistory, dictation, undefined, greeting, desktopCall);
  c.connections[0].open();
  c.receive({ type: 'session.created' });
  await c.joined;
  return c;
}

afterEach(() => vi.useRealTimers());

const asr = 'conversation.item.input_audio_transcription.';

it.each(['你是谁？', '你到底是谁，你叫什么名字？', '你自己怎么看这件事？', '你还记得我们第一次见面吗？', '你想聊点什么？', '你有什么想跟我说的？'])(
  'hands %s directly to the Being once, without playing a competing reply', async text => {
    const c = await call(false, false, undefined, true);
    try {
      c.receive({ type: asr + 'completed', item_id: 'me', text });
      c.receive({ type: 'response.output_text.done', response_id: 'guess', text: '我是Being。' });
      c.receive({ type: 'response.output_audio.delta', response_id: 'guess', audio: 'AAAAAA==' });
      c.receive({ type: 'response.function_call_arguments.done', response_id: 'guess',
        name: 'spawn_thinking', call_id: 'duplicate', arguments: { objective: '猜猜我是谁' } });
      c.receive({ type: 'response.output_audio.done', response_id: 'guess' });
      expect(c.runTool).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        name: 'spawn_thinking', args: { objective: text }, transcript: text,
      }));
      expect(c.events.some(e => e.type === 'audio.delta' || e.content === '我是Being。')).toBe(false);
      c.receive({ type: asr + 'completed', item_id: 'next', text: '今天天气挺好。' });
      c.receive({ type: 'response.output_text.done', response_id: 'normal', text: '适合出门。' });
      expect(c.events.some(e => e.content === '适合出门。')).toBe(true);
    } finally { c.voice.stop(); }
  },
);

it('withholds a premature self-introduction and waits for final ASR before asking the Being', async () => {
  const c = await call(false, false, undefined, true);
  try {
    c.receive({ type: asr + 'delta', item_id: 'first', delta: '你是谁' });
    c.receive({ type: 'response.output_audio.delta', response_id: 'early', audio: 'AAAAAA==' });
    c.receive({ type: 'response.output_text.done', response_id: 'early', text: '我是Being。' });
    c.receive({ type: 'response.output_audio.done', response_id: 'early' });
    expect(c.events.some(e => e.type === 'audio.delta' || e.content === '我是Being。')).toBe(false);
    expect(c.runTool).not.toHaveBeenCalled();
    c.receive({ type: asr + 'completed', item_id: 'first', text: '你是谁？' });
    expect(c.runTool).toHaveBeenCalledTimes(1);
  } finally { c.voice.stop(); }
});

it('uses late identity metadata on Doubao without speaking a fake turn or looking up a known name', async () => {
  const wire: VoiceEvent[] = [], events: VoiceEvent[] = [];
  let socket!: VoiceWireHandlers, name: string | undefined;
  const runTool = vi.fn(async () => ({ status: 'accepted' }));
  const voice = new RealtimeVoice({
    desktopCall: true, profile: () => ({ being_name: name }), tools: voiceToolCatalog, runTool,
    emit: e => events.push(e), connect(handlers) {
      socket = handlers;
      return { bufferedAmount: 0, send: text => wire.push(JSON.parse(text)), close() {} };
    },
  });
  try {
    const joined = voice.start();
    socket.open();
    socket.message('{"type":"session.created"}');
    await joined;
    expect(JSON.stringify(wire)).not.toContain('我是Being。');
    name = 'Alice';
    voice.refreshProfile();
    voice.refreshProfile();
    const updates = wire.filter(e => e.type === 'conversation.item.create');
    expect(updates).toHaveLength(1);
    expect(JSON.stringify(updates[0])).toContain('voice_profile');
    expect(JSON.stringify(updates[0])).toContain('Alice');
    expect(events.some(e => e.type === 'transcript.final')).toBe(false);
    for (const [index, text] of ['你叫什么名字？', '你是谁？', '他问我你是谁。', '你觉得这个颜色如何？'].entries()) {
      socket.message(JSON.stringify({ type: asr + 'completed', item_id: 'me' + index, text }));
    }
    expect(runTool).not.toHaveBeenCalled();
  } finally { voice.stop(); }
});

const greeting = '喂？我在呢。';
const localGreeting = () => ({ text: greeting, speechSource: 'client-greeting' } as const);
const quiet = { type: 'input_audio_buffer.append', audio: 'AAA=',
  localActivity: { started: false, speaking: false, barge: false, quietFrames: 4 } };
const onset = { ...quiet, localActivity: { started: true, speaking: true, barge: false, quietFrames: 0 } };

const longPause = { ...quiet, localActivity: { ...quiet.localActivity, quietFrames: 160 } };
const extra = '这个点子是从哪儿冒出来的呀？';
async function smallTalk() {
  vi.useFakeTimers();
  const jobs: ReturnType<NonNullable<RealtimeVoiceOptions['taskContext']>> = [];
  const followUp = vi.fn(() => extra);
  const c = opening(false, false, () => jobs, undefined, true, undefined, followUp);
  c.connections[0].open();
  c.receive({ type: 'session.created' });
  await c.joined;
  const answer = (id: string, content = '我喜欢这种灵光一闪的瞬间。') => {
    c.receive({ type: 'response.output_text.done', response_id: id, text: content });
    c.receive({ type: 'response.output_audio.delta', response_id: id, audio: 'AAAAAA==' });
    c.receive({ type: 'response.output_audio.done', response_id: id });
    c.voice.send({ type: 'playback.started', responseId: id });
  };
  const begin = (id = 'a', reply?: string, user = '我刚有个新点子。') => {
    c.receive({ type: asr + 'completed', item_id: 'u-' + id, text: user });
    answer(id, reply);
  };
  const end = (id = 'a') => c.voice.send({ type: 'playback.ended', responseId: id, playedMs: 920 });
  const speech = () => c.wire.filter(e => e.type === 'speech_text_buffer.commit').map(e => e.text);
  return { ...c, followUp, jobs, begin, answer, end, speech };
}

it('waits for actual playout and live silence before one optional thought, then yields to the caller', async () => {
  const c = await smallTalk();
  c.begin();
  await vi.advanceTimersByTimeAsync(6000);
  c.voice.send(longPause);
  expect(c.speech()).toEqual([]);
  c.end();
  await vi.advanceTimersByTimeAsync(4499);
  c.voice.send(longPause);
  expect(c.speech()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  c.voice.send(quiet);
  expect(c.speech()).toEqual([]);
  c.voice.send(longPause);
  expect(c.speech()).toEqual([extra]);
  expect(c.followUp).toHaveBeenCalledExactlyOnceWith('我刚有个新点子。', '我喜欢这种灵光一闪的瞬间。');
  expect(JSON.stringify(c.voice.callSpeech)).not.toContain(extra);
  c.receive({ type: 'response.output_audio.delta', response_id: 'extra', audio: 'AAAAAA==' });
  c.voice.send({ type: 'playback.started', responseId: 'extra' });
  c.voice.send(onset);
  expect(c.voice.callSpeech?.at(-1)).toMatchObject({
    spokenText: extra, speechSource: 'being-follow-up', playbackStatus: 'cancelled', playbackReason: 'speech_interruption',
  });
  expect(c.runTool).not.toHaveBeenCalled();
  c.voice.stop();
});

it('never lets a follow-up start a monologue or follow each answer with a new question', async () => {
  const c = await smallTalk();
  c.begin();
  c.end();
  await vi.advanceTimersByTimeAsync(5000);
  c.voice.send(longPause);
  c.answer('extra', extra);
  c.end('extra');
  await vi.advanceTimersByTimeAsync(6000);
  c.voice.send(longPause);
  c.begin('b');
  c.end('b');
  await vi.advanceTimersByTimeAsync(5000);
  c.voice.send(longPause);
  expect(c.speech()).toEqual([extra]);
  expect(c.events.filter(e => e.type === 'transcript.final' && e.role === 'user')).toHaveLength(2);
  expect(c.runTool).not.toHaveBeenCalled();
  c.voice.stop();
});

it.each(['spoken', 'muted', 'typed', 'cancelled', 'asked', 'busy', 'late', 'opted out', 'reconnected'])(
  'drops an optional thought if the caller or connection has moved on (%s)', async kind => {
    const c = await smallTalk();
    if (kind === 'opted out') {
      c.begin('stop', '好。', '不用主动追问了。');
      c.end('stop');
    }
    c.begin('a', kind === 'asked' ? '想到什么了？' : undefined);
    if (kind === 'cancelled') c.voice.send({ type: 'playback.cancelled', responseId: 'a' });
    else c.end();
    if (kind === 'spoken') c.voice.send(onset);
    if (kind === 'muted') {
      c.voice.send({ type: 'input.mute' });
      c.voice.send({ type: 'input.unmute' });
    }
    if (kind === 'typed') c.voice.recordTypedInput('改用文字');
    if (kind === 'busy') c.jobs.push({ id: 'j', status: 'running', objective: '查天气', progress: '' });
    if (kind === 'reconnected') {
      c.connections[0].close(1006);
      await vi.advanceTimersByTimeAsync(500);
      c.connections[1].open();
      c.receive({ type: 'session.created' });
    }
    await vi.advanceTimersByTimeAsync(kind === 'late' ? 14000 : 5000);
    c.voice.send(longPause);
    c.jobs.length = 0;
    c.voice.send(longPause);
    expect(c.speech()).toEqual([]);
    expect(c.followUp).not.toHaveBeenCalled();
    c.voice.stop();
  },
);

function dial() {
  vi.useFakeTimers();
  const c = opening(true, false, undefined, localGreeting, true, performance.now() + 5000);
  c.connections[0].open();
  return c;
}

it('warms history during ringback, holds speech and opens the microphone once at five seconds', async () => {
  const c = dial();
  await vi.advanceTimersByTimeAsync(800);
  c.receive({ type: 'session.created' });
  c.receive({ type: 'session.updated' });
  await vi.advanceTimersByTimeAsync(100);
  expect(c.wire.map(e => e.type)).toEqual(['session.create', 'conversation.item.create']);
  expect(JSON.stringify(c.wire[1])).toContain('question');
  c.receive({ type: asr + 'completed', text: '听到铃声', item_id: 'premature' });
  c.receive({ type: 'response.output_audio.delta', audio: 'AAAAAA==', response_id: 'premature' });
  c.voice.syncTextTurn('during ringing', 'new answer', 12);
  await vi.advanceTimersByTimeAsync(4099);
  expect(c.events).toEqual([{ type: 'desktop.voice', state: 'connecting' }]);
  expect(c.voice.send(quiet)).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await c.joined;
  expect(c.events.filter(e => e.type === 'voice.ready')).toHaveLength(1);
  expect(c.wire.filter(e => e.type === 'input_audio_unmute.commit')).toHaveLength(1);
  expect(JSON.stringify(c.wire)).toContain('new answer');
  expect(c.voice.send(quiet)).toBe(true);
  expect(c.wire.filter(e => e.type === 'speech_text_buffer.commit')).toHaveLength(1);
  c.receive({ type: 'response.output_audio.delta', audio: 'AAAAAA==', response_id: 'premature' });
  c.receive({ type: 'response.output_audio.delta', audio: 'AAAAAA==', response_id: 'hello' });
  expect(c.events.filter(e => e.type === 'audio.delta').map(e => e.responseId)).toEqual(['hello']);
  c.voice.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it('cancels a warmed connection before pickup without a call, greeting or review', async () => {
  const c = dial();
  c.receive({ type: 'session.created' });
  await vi.advanceTimersByTimeAsync(3300);
  c.voice.recordTypedInput('sent through chat during dialing');
  const ended = expect(c.joined).rejects.toThrow();
  c.voice.stop();
  await ended;
  expect(vi.getTimerCount()).toBe(0);
  expect(c.socket.close).toHaveBeenCalledOnce();
  expect(c.onCallMemory).not.toHaveBeenCalled();
  expect(c.events.some(e => e.type === 'voice.ready')).toBe(false);
  expect(c.wire.some(e => e.type === 'speech_text_buffer.commit')).toBe(false);
});

it('keeps the original pickup time through a dropped handshake and skips ringback on reconnect', async () => {
  const c = dial();
  c.receive({ type: 'session.created' });
  await vi.advanceTimersByTimeAsync(1800);
  c.connections[0].close(1006);
  await vi.advanceTimersByTimeAsync(500);
  c.connections[1].open();
  c.receive({ type: 'session.created' });
  await vi.advanceTimersByTimeAsync(2699);
  expect(c.events.some(e => e.type === 'voice.ready')).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await c.joined;
  c.connections[1].close(1006);
  await vi.advanceTimersByTimeAsync(500);
  c.connections[2].open();
  c.receive({ type: 'session.created' });
  await vi.advanceTimersByTimeAsync(0);
  expect(c.events.filter(e => e.type === 'voice.ready')).toHaveLength(2);
  c.voice.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it('answers immediately on a slow handshake without adding five more seconds', async () => {
  const c = dial();
  await vi.advanceTimersByTimeAsync(6600);
  expect(c.events.some(e => e.type === 'voice.ready')).toBe(false);
  c.receive({ type: 'session.created' });
  await vi.advanceTimersByTimeAsync(0);
  expect(c.events.filter(e => e.type === 'voice.ready')).toHaveLength(1);
  await c.joined;
  c.voice.stop();
});

it('hands the played opening to the live model and the original task, never an unsounded line or a later call', async () => {
  const question = '嗨，今天过得怎么样呀？';
  const c = await call(false, false, () => ({ text: question, speechSource: 'being-greeting' }), true);
  const updates = () => c.wire.filter(e => e.type === 'conversation.item.create');
  c.voice.send(quiet);
  expect(c.voice.callSpeech).toBeUndefined();
  c.receive({ type: 'response.output_audio.delta', response_id: 'welcome', audio: 'AAAAAA==' });
  c.receive({ type: 'response.output_audio.done', response_id: 'welcome' });
  expect(updates()).toHaveLength(0);
  c.voice.send({ type: 'playback.ended', responseId: 'welcome', playedMs: 930 });
  expect(updates()).toHaveLength(1);
  expect(JSON.stringify(updates()[0])).toContain(question);
  c.receive({ type: 'response.created', response_id: 'unsolicited' });
  expect(c.events.some(e => e.responseId === 'unsolicited')).toBe(false);
  c.receive({ type: asr + 'completed', item_id: 'day', text: '还行吧。' });
  const id = String(c.events.find(e => e.type === 'transcript.final' && e.role === 'user')?.turnId);
  c.receive({ type: 'response.output_text.done', response_id: 'r2', text: '累不累？' });
  c.receive({ type: 'response.output_audio.delta', response_id: 'r2', audio: 'AAAAAA==' });
  c.receive({ type: 'response.output_audio.done', response_id: 'r2' });
  c.voice.send({ type: 'playback.ended', responseId: 'r2', playedMs: 700 });
  expect(c.voice.callSpeech).toHaveLength(2);
  expect(c.voice.speechBefore(id)).toMatchObject([{ content: question, speechSource: 'being-greeting', playedMs: 930 }]);
  expect(c.voice.speechBefore('earlier-call')).toBeUndefined();
  c.voice.stop();
  expect(c.voice.callSpeech).toBeUndefined();
});

it('tells the live model about a cut-off greeting before the caller finishes answering it', async () => {
  const c = await call(false, false, localGreeting, true);
  c.voice.send(quiet);
  c.receive({ type: 'response.output_audio.delta', response_id: 'hello', audio: 'AAAAAA==' });
  c.voice.send({ type: 'playback.started', responseId: 'hello' });
  c.voice.send(onset);
  const updates = c.wire.filter(e => e.type === 'conversation.item.create');
  expect(updates).toHaveLength(1);
  expect(JSON.stringify(updates[0])).toContain('speech_interruption');
  expect(JSON.stringify(updates[0])).toContain(greeting);
  const receipt = { type: 'playback.cancelled', responseId: 'hello', playedMs: 230, speechDuringPlayback: true };
  expect(c.voice.send({ ...receipt, speechDuringPlayback: 'true' })).toBe(false);
  expect(c.voice.send({ ...receipt, playedMs: 0 })).toBe(false);
  expect(c.voice.send(receipt)).toBe(true);
  expect(c.voice.callSpeech).toMatchObject([{ playbackStatus: 'cancelled', speechDuringPlayback: true, playedMs: 230 }]);
  c.receive({ type: asr + 'completed', item_id: 'reply', text: '还好。' });
  c.receive({ type: 'response.output_text.done', response_id: 'follow', text: '今天忙吗？' });
  expect(c.events.some(e => e.content === '今天忙吗？')).toBe(true);
  c.voice.stop();
});

it('waits for a conversational gap after a different turn and lets an immediate question go first', async () => {
  vi.useFakeTimers();
  const c = await call(false, false, undefined, true);
  const speech = () => c.wire.filter(e => e.type === 'speech_text_buffer.commit').map(e => e.text);
  c.receive({ type: asr + 'completed', item_id: 'now', text: '今天加班。' });
  c.receive({ type: 'response.output_text.done', response_id: 'response', text: '辛苦了。' });
  c.receive({ type: 'response.done', response_id: 'response' });
  c.voice.speak('明天要下雨。', ['weather'], 'announcement', { taskTurn: 'past', speechSource: 'being-summary' });
  await vi.advanceTimersByTimeAsync(900);
  expect(speech()).toEqual([]);
  c.voice.speak('选周三还是周五？', ['question']);
  expect(speech()).toEqual(['选周三还是周五？']);
  c.receive({ type: 'response.output_audio.delta', response_id: 'ask', audio: 'AAAAAA==' });
  c.receive({ type: 'response.output_audio.done', response_id: 'ask' });
  c.voice.send({ type: 'playback.ended', responseId: 'ask', playedMs: 600 });
  await vi.advanceTimersByTimeAsync(1200);
  expect(speech()).toHaveLength(1);
  c.voice.send(onset);
  await vi.advanceTimersByTimeAsync(800);
  expect(speech()).toHaveLength(1);
  c.receive({ type: asr + 'completed', item_id: 'follow-up', text: '周三吧。' });
  c.receive({ type: 'response.output_text.done', response_id: 'r3', text: '好。' });
  c.receive({ type: 'response.done', response_id: 'r3' });
  await vi.advanceTimersByTimeAsync(1800);
  expect(speech()).toEqual(['选周三还是周五？', '对了，明天要下雨。']);
  c.receive({ type: 'response.output_audio.delta', response_id: 'weather', audio: 'AAAAAA==' });
  c.receive({ type: 'response.output_audio.done', response_id: 'weather' });
  c.voice.send({ type: 'playback.ended', responseId: 'weather', playedMs: 1200 });
  expect(c.voice.callSpeech?.at(-1)).toMatchObject({ spokenText: speech()[1], clientLeadIn: '对了，',
    speechSource: 'being-summary', replyId: 'task-result:weather' });
  c.voice.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it('allows a short acknowledgement mid-answer but yields to a correction, without replaying on hangup', async () => {
  vi.useFakeTimers();
  const c = await call(false, false, undefined, true);
  c.voice.speak('第一条，明天出发。', ['plans']);
  c.receive({ type: 'response.output_audio.delta', response_id: 'plans', audio: 'AAAAAA==' });
  c.voice.send({ type: 'playback.started', responseId: 'plans' });
  c.receive({ type: asr + 'delta', item_id: 'a', delta: '嗯嗯，你继' });
  c.receive({ type: asr + 'completed', item_id: 'a', text: '嗯嗯，你继续。' });
  expect(c.events.filter(e => e.type === 'playback.cancelled')).toHaveLength(0);
  c.receive({ type: asr + 'completed', item_id: 'b', text: '等下，我说的是后天。' });
  expect(c.events.filter(e => e.type === 'playback.cancelled')).toMatchObject([{ reason: 'speech_interruption' }]);
  expect(c.voice.callSpeech?.at(-1)).toMatchObject({ playbackStatus: 'cancelled' });
  c.voice.speak('之前的结果', ['late'], 'announcement', { taskTurn: 'old' });
  c.voice.stop();
  await vi.advanceTimersByTimeAsync(3000);
  expect(c.wire.filter(e => e.type === 'speech_text_buffer.commit')).toHaveLength(1);
});

it.each(['being-greeting', 'client-greeting'] as const)('plays %s once on a quiet microphone and yields to the caller, without a fake turn', async speechSource => {
  const select = vi.fn(() => ({ text: greeting, speechSource }));
  const c = await call(true, false, select);
  const speech = () => c.wire.filter(e => e.type === 'speech_text_buffer.commit');
  expect(speech()).toEqual([]);
  c.voice.send({ ...quiet, localActivity: { ...quiet.localActivity, quietFrames: 1 } });
  expect(select).not.toHaveBeenCalled();
  expect(speech()).toEqual([]);
  c.voice.send(quiet);
  c.voice.send(quiet);
  expect(speech()).toMatchObject([{ text: greeting }]);
  c.receive({ type: 'response.output_audio.started', response_id: 'hello' });
  c.receive({ type: 'response.output_audio.delta', response_id: 'hello', audio: 'AAAAAA==' });
  c.voice.send({ type: 'playback.started', responseId: 'hello' });
  c.voice.send(onset);
  expect(c.wire.slice(-2).map(e => e.type)).toEqual(['response.cancel', 'input_audio_buffer.append']);
  c.voice.send({ type: 'playback.cancelled', responseId: 'hello', playedMs: 135 });
  c.receive({ type: 'response.output_audio.done', response_id: 'hello' });
  c.receive({ type: asr + 'completed', item_id: 'u', text: '先听我说。' });
  c.receive({ type: 'response.output_text.done', response_id: 'r', text: '好。' });
  c.receive({ type: 'response.done', response_id: 'r' });
  c.voice.send(quiet);
  c.voice.stop();
  expect(speech()).toHaveLength(1);
  expect(select).toHaveBeenCalledOnce();
  expect(c.onCallMemory.mock.calls[0][1]).toMatchObject([
    { role: 'assistant', source: 'client', speechSource, content: greeting, spokenText: greeting,
      playbackStatus: 'cancelled', playbackReason: 'speech_interruption', playedMs: 135 },
    { role: 'user', content: '先听我说。' },
    { role: 'assistant', content: '好。' },
  ]);
});

it.each(['dictation', 'speech', 'typing', 'queued result', 'reconnect'])('skips the opening on %s', async scenario => {
  vi.useFakeTimers();
  const select = vi.fn(localGreeting);
  const c = await call(false, scenario === 'dictation', select);
  if (scenario === 'speech') c.voice.send(onset);
  if (scenario === 'typing') c.voice.send({ type: 'response.cancel', reason: 'text_interruption' });
  if (scenario === 'queued result') {
    c.voice.speak('库存核对完了。', ['job']);
    c.receive({ type: 'response.output_audio.delta', response_id: 'job', audio: 'AAAAAA==' });
    c.receive({ type: 'response.output_audio.done', response_id: 'job' });
    c.voice.send({ type: 'playback.ended', responseId: 'job' });
  }
  if (scenario === 'reconnect') {
    c.connections[0].close(1006);
    await vi.advanceTimersByTimeAsync(500);
    c.connections[1].open();
    c.receive({ type: 'session.created' });
    await vi.advanceTimersByTimeAsync(0);
  }
  c.voice.send(quiet);
  c.voice.stop();
  expect(select).not.toHaveBeenCalled();
  expect(c.wire.some(e => e.type === 'speech_text_buffer.commit' && e.text === greeting)).toBe(false);
});

it.each(['being-greeting', 'client-greeting'] as const)('does not send a memory review for a lone %s', async speechSource => {
  const c = await call(false, false, () => ({ text: greeting, speechSource }));
  c.voice.send(quiet);
  c.receive({ type: 'response.output_audio.delta', response_id: 'hello', audio: 'AAAAAA==' });
  c.receive({ type: 'response.output_audio.done', response_id: 'hello' });
  c.voice.send({ type: 'playback.ended', responseId: 'hello', playedMs: 790 });
  expect(c.events.find(e => e.type === 'transcript.final')).toMatchObject({
    origin: 'announcement', content: greeting, taskIds: [],
  });
  c.voice.stop();
  expect(c.onCallMemory).not.toHaveBeenCalled();
});

it('keeps listening if a greeting request times out and never plays it over the first reply', async () => {
  vi.useFakeTimers();
  const c = await call(false, false, localGreeting);
  c.voice.send(quiet);
  await vi.advanceTimersByTimeAsync(16000);
  expect(c.connections).toHaveLength(1);
  expect(c.wire.at(-1)).toMatchObject({ type: 'response.cancel' });
  c.receive({ type: asr + 'completed', item_id: 'first', text: '你在吗？' });
  c.receive({ type: 'response.output_text.done', response_id: 'reply', text: '在。' });
  c.receive({ type: 'response.done', response_id: 'reply' });
  expect(c.events.filter(e => e.type === 'transcript.final').map(e => e.content)).toEqual(['你在吗？', '在。']);
  c.voice.stop();
});

it('skips the greeting if the caller starts typing before the handshake completes', async () => {
  const c = opening(false, false, undefined, localGreeting);
  c.voice.send({ type: 'response.cancel', reason: 'text_interruption' });
  c.connections[0].open();
  c.receive({ type: 'session.created' });
  await c.joined;
  c.voice.send(quiet);
  c.voice.stop();
  expect(c.wire.some(e => e.type === 'speech_text_buffer.commit')).toBe(false);
});

it('seeds the task snapshot on each socket and silently reconciles changes during the handshake', async () => {
  vi.useFakeTimers();
  let progress = '正在核对第 20 页';
  const c = opening(false, false, () => [{ id: 'task-1', objective: '核对报告', status: 'running', progress }]);
  c.connections[0].open();
  expect(c.wire[0]).toMatchObject({ session: { instructions: expect.stringContaining(progress) } });
  progress = '已核对第 21 页';
  c.voice.refreshTaskContext();
  c.receive({ type: 'session.created' });
  await c.joined;
  c.voice.refreshTaskContext();
  expect(c.wire.filter(e => e.type === 'conversation.item.create')).toEqual([expect.objectContaining({ items: [
    expect.objectContaining({ role: 'user', content: [{ type: 'input_text', text: expect.stringContaining(progress) }] }),
    expect.objectContaining({ role: 'assistant', content: [{ type: 'output_text', text: '收到。' }] }),
  ] })]);
  expect(c.wire.map(e => e.type)).toEqual(['session.create', 'input_audio_unmute.commit', 'conversation.item.create']);
  c.receive({ type: 'conversation.item.added' });
  c.receive({ type: 'response.output_text.done', response_id: 'unsolicited', text: '收到。' });
  expect(c.events.some(e => e.type.startsWith('transcript.') || e.type === 'response.started')).toBe(false);

  c.connections[0].close(1006);
  progress = '已核对第 22 页';
  c.voice.refreshTaskContext();
  await vi.advanceTimersByTimeAsync(500);
  c.connections[1].open();
  c.receive({ type: 'session.created' });
  await vi.advanceTimersByTimeAsync(0);
  expect(c.wire.filter(e => e.type === 'session.create').at(-1)).toMatchObject({
    session: { instructions: expect.stringContaining(progress) },
  });
  expect(c.wire.filter(e => e.type === 'conversation.item.create')).toHaveLength(1);
  c.voice.stop();
  expect(c.onCallMemory).not.toHaveBeenCalled();
});

it('keeps only the latest task update while a reply is being spoken and excludes it from the call transcript', async () => {
  let progress = '第一页';
  const c = opening(false, false, () => [{ id: 'task-1', objective: '读报告', status: 'running', progress }]);
  c.connections[0].open();
  c.receive({ type: 'session.created' });
  await c.joined;
  c.receive({ type: asr + 'completed', item_id: 'q', text: '你好' });
  c.receive({ type: 'response.output_audio.delta', response_id: 'r', audio: 'AAAAAA==' });
  progress = '第二页';
  c.voice.refreshTaskContext();
  c.receive({ type: 'response.output_text.done', response_id: 'r', text: '你好呀' });
  c.receive({ type: 'response.output_audio.done', response_id: 'r' });
  progress = '第三页';
  c.voice.refreshTaskContext();
  expect(c.wire.some(e => e.type === 'conversation.item.create')).toBe(false);
  c.voice.send({ type: 'playback.ended', responseId: 'r' });
  expect(c.wire.filter(e => e.type === 'conversation.item.create')).toHaveLength(1);
  expect(JSON.stringify(c.wire.at(-1))).toContain('第三页');
  expect(c.wire.some(e => e.type === 'response.cancel')).toBe(false);
  c.voice.stop();
  expect(c.onCallMemory.mock.calls[0][1].map(row => row.content)).toEqual(['你好', '你好呀']);
});

it('does not read or sync Being tasks for dictation', async () => {
  const tasks = vi.fn(() => []);
  const c = opening(false, true, tasks);
  c.connections[0].open();
  c.receive({ type: 'session.created' });
  await c.joined;
  c.voice.refreshTaskContext();
  c.voice.syncTextTurn('文字提问', '文字回复', 1);
  expect(tasks).not.toHaveBeenCalled();
  expect(c.wire.map(e => e.type)).toEqual(['session.create', 'input_audio_unmute.commit']);
  c.voice.stop();
});

it.each(['speech_interruption', 'text_interruption', 'manual_stop'])(
  'keeps only playback facts for an interrupted draft (%s) and accepts the device progress once',
  async reason => {
    const c = await call();
    c.receive({ type: asr + 'completed', item_id: 'q', text: '你怎么看？' });
    c.receive({ type: 'response.output_text.delta', response_id: 'a', delta: '未确认的半句' });
    c.receive({ type: 'response.output_audio.delta', response_id: 'a', audio: 'AAAAAA==' });
    c.voice.send({ type: 'playback.started', responseId: 'a' });
    if (reason === 'speech_interruption') c.voice.send({
      type: 'input_audio_buffer.append', audio: 'AAA=',
      localActivity: { started: true, speaking: true, barge: true, quietFrames: 0 },
    });
    else c.voice.send({ type: 'response.cancel', reason });
    c.voice.send({ type: 'playback.cancelled', responseId: 'a', playedMs: 238, reason });
    c.voice.send({ type: 'playback.cancelled', responseId: 'a', playedMs: 0, reason });
    c.receive({ type: 'response.output_text.done', response_id: 'a', text: '迟到的草稿' });
    c.voice.stop();
    expect(c.events.filter(e => e.type === 'playback.cancelled')).toMatchObject([{ reason }]);
    expect(c.onCallMemory.mock.calls[0][1]).toMatchObject([
      { role: 'user', content: '你怎么看？' },
      { source: 'voice-assistant', provider: 'doubao', replyId: 'voice:a', content: '',
        playbackStarted: true, playbackStatus: 'cancelled', playbackReason: reason, playedMs: 238 },
    ]);
  },
);

it('keeps both device receipts when two interruptions race playback completion', async () => {
  const c = await call();
  for (const id of ['a', 'b']) {
    c.receive({ type: asr + 'completed', item_id: 'q' + id, text: '问题' + id });
    c.receive({ type: 'response.output_audio.delta', response_id: id, audio: 'AAAAAA==' });
    c.voice.send({ type: 'playback.started', responseId: id });
    c.voice.send({ type: 'response.cancel', reason: 'manual_stop' });
  }
  expect(c.voice.send({ type: 'playback.ended', responseId: 'a', playedMs: -1 })).toBe(false);
  c.voice.send({ type: 'playback.ended', responseId: 'a', playedMs: 420 });
  c.voice.send({ type: 'playback.cancelled', responseId: 'b', playedMs: 170 });
  c.voice.stop();
  expect(c.onCallMemory.mock.calls[0][1].filter(row => row.role === 'assistant')).toMatchObject([
    { replyId: 'voice:a', playbackStatus: 'cancelled', playbackReason: 'manual_stop', playedMs: 420 },
    { replyId: 'voice:b', playbackStatus: 'cancelled', playbackReason: 'manual_stop', playedMs: 170 },
  ]);
  expect(c.events.filter(e => e.type === 'playback.ended')).toHaveLength(0);
});

it('silently inserts one confirmed typed pair before playback and accepts a spoken follow-up after interruption', async () => {
  const c = await call();
  c.voice.syncTextTurn('选第二个，周五交', '青石，周五交。', 5);
  c.voice.syncTextTurn('选第二个，周五交', '青石，周五交。', 5);
  expect(c.wire.slice(2)).toEqual([expect.objectContaining({ type: 'conversation.item.create', items: [
    { id: expect.any(String), type: 'message', role: 'user', content: [{ type: 'input_text', text: '选第二个，周五交' }] },
    { id: expect.any(String), type: 'message', role: 'assistant', content: [{ type: 'input_text', text: '青石，周五交。' }] },
  ] })]);
  c.receive({ type: 'response.output_text.done', response_id: 'echo', text: '收到。' });
  expect(c.events.some(e => e.type === 'response.started')).toBe(false);
  c.voice.speak('青石，周五交。', [], 'text', { textSeq: 10 });
  c.receive({ type: 'response.output_audio.delta', response_id: 'tts', audio: 'AAAAAA==' });
  c.voice.send({ type: 'playback.started', responseId: 'tts' });
  c.voice.send({ type: 'response.cancel', reason: 'manual_stop' });
  c.receive({ type: asr + 'completed', item_id: 'new', text: '提前一天呢？' });
  c.receive({ type: 'response.output_text.done', response_id: 'reply', text: '青石，周四交。' });
  c.receive({ type: 'response.done', response_id: 'reply' });
  c.voice.stop();
  expect(c.wire.filter(e => e.type === 'speech_text_buffer.commit')).toHaveLength(1);
  expect(c.wire.filter(e => e.type === 'conversation.item.create')).toHaveLength(1);
  expect(c.onCallMemory.mock.calls[0][1]).toMatchObject([
    { source: 'text-being', replyId: 'text:10', spokenText: '青石，周五交。', playbackStarted: true,
      playbackStatus: 'cancelled', playbackReason: 'manual_stop' },
    { source: 'voice-user', content: '提前一天呢？' },
    { source: 'voice-assistant', content: '青石，周四交。' },
  ]);
});

it('keeps typed background separate from queued audio when interrupting an unrelated spoken answer', async () => {
  const c = await call();
  c.receive({ type: asr + 'completed', item_id: 'q', text: '刚才说了什么' });
  c.voice.syncTextTurn('选第二个', '青石', 3);
  c.voice.syncTextTurn('', '清单完成', 4);
  c.voice.speak('青石', [], 'text');
  c.receive({ type: 'response.output_audio.delta', response_id: 'speaking', audio: 'AAAAAA==' });
  c.receive({ type: 'response.output_audio.done', response_id: 'speaking' });
  expect(c.wire.map(e => e.type)).toEqual(['session.create', 'input_audio_unmute.commit']);
  c.voice.send({ type: 'response.cancel' });
  expect(c.wire.slice(2)).toMatchObject([{ type: 'conversation.item.create', items: [
    { role: 'user', content: [{ text: '选第二个' }] },
    { role: 'assistant', content: [{ text: '青石' }] },
    { role: 'user', content: [{ text: expect.stringContaining('仅作背景') }] },
    { role: 'assistant', content: [{ text: '清单完成' }] },
  ] }]);
  c.voice.stop();
});

it('does not inject a typed reply twice when it was archived during reconnect', async () => {
  vi.useFakeTimers();
  const c = await call();
  c.connections[0].close(1006);
  c.history.push({ role: 'user', content: 'question', seq: 2 }, { role: 'assistant', content: 'answer', seq: 3 });
  c.voice.syncTextTurn('question', 'answer', 3);
  await vi.advanceTimersByTimeAsync(500);
  c.connections[1].open();
  c.receive({ type: 'session.created' });
  await vi.advanceTimersByTimeAsync(0);
  expect(c.wire.filter(e => e.type === 'conversation.item.create')).toHaveLength(1);
  c.voice.stop();
});

it('submits final lines in speaking order, including fillers and spoken task results, once at hangup', async () => {
  const c = await call();
  c.receive({ type: asr + 'delta', item_id: 'a', delta: '请记住' });
  c.receive({ type: 'response.output_text.done', response_id: 'reply', text: '好呀。' });
  c.receive({ type: asr + 'completed', item_id: 'a', text: '请记住我要短回答。' });
  c.receive({ type: 'response.output_text.done', response_id: 'reply', text: '重复的完成事件' });
  c.receive({ type: 'response.done', response_id: 'reply' });
  c.receive({ type: asr + 'completed', item_id: 'b', text: '嗯。' });
  c.receive({ type: asr + 'completed', item_id: 'b', text: '重复' });
  c.voice.speak('任务完成了', ['task']);
  c.receive({ type: 'response.output_audio.delta', response_id: 'spoken', audio: 'AAAAAA==' });
  c.receive({ type: 'response.output_audio.done', response_id: 'spoken' });
  c.voice.speak('未播放的文字', [], 'text');
  c.receive({ type: asr + 'delta', item_id: 'unfinished', delta: '未定稿' });
  expect(c.onCallMemory).not.toHaveBeenCalled();
  c.voice.stop();
  c.voice.stop();
  expect(c.onCallMemory.mock.calls).toEqual([[expect.any(String), [
    { role: 'user', source: 'voice-user', content: '请记住我要短回答。' },
    { role: 'assistant', source: 'voice-assistant', provider: 'doubao', replyId: 'voice:reply', content: '好呀。',
      playbackStatus: 'cancelled', playbackReason: 'no_audio' },
    { role: 'user', source: 'voice-user', content: '嗯。' },
    { role: 'assistant', source: 'agent-result', replyId: 'task-result:task', content: '任务完成了', spokenText: '任务完成了',
      playbackStarted: false, playbackStatus: 'cancelled', playbackReason: 'speech_interruption' },
  ]]]);
});

it('keeps a later typed withdrawal in order at hangup and excludes sensitive turns', async () => {
  const c = await call();
  c.receive({ type: asr + 'completed', item_id: '1', text: '以后叫我小雨' });
  c.receive({ type: asr + 'completed', item_id: '2', text: '验证码 123456' });
  c.voice.recordTypedInput('不要再用这个称呼了');
  c.voice.stop();
  expect(c.onCallMemory.mock.calls[0][1]).toEqual([
    { role: 'user', content: '以后叫我小雨', source: 'voice-user' },
    { role: 'user', content: '不要再用这个称呼了', source: 'text-user' },
  ]);
});

it('restores a verified correction after a realtime acknowledgement on the same turn', async () => {
  const c = opening();
  c.history.push({ role: 'user', content: '确认一下交付日' },
    { role: 'assistant', content: '是周五吧', source: 'voice-assistant' },
    { role: 'assistant', content: '更正，周四交付', source: 'agent-result' });
  c.connections[0].open();
  c.receive({ type: 'session.created' });
  await c.joined;
  expect(c.wire[1].items).toMatchObject([
    { role: 'user' }, { role: 'assistant', content: [{ text: '【实时接话】是周五吧' }] },
    { role: 'user', content: [{ text: expect.stringContaining('仅作背景') }] },
    { role: 'assistant', content: [{ text: '更正，周四交付' }] },
  ]);
  c.voice.stop();
});

it('keeps the current call across reconnects, excludes restored history and separates a redial', async () => {
  vi.useFakeTimers();
  const c = await call(true);
  c.receive({ type: 'response.output_text.done', response_id: 'old', text: '恢复的旧回复' });
  c.receive({ type: asr + 'completed', item_id: 'a', text: '第一句' });
  c.connections[0].close(1006);
  expect(c.onCallMemory).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(500);
  c.connections[1].open();
  c.receive({ type: 'session.created' });
  await vi.advanceTimersByTimeAsync(0);
  c.receive({ type: asr + 'completed', item_id: 'b', text: '第二句' });
  c.connections[1].error('账号不可用', false);
  c.voice.stop();
  const redial = c.voice.start();
  c.connections[2].open();
  c.receive({ type: 'session.created' });
  await redial;
  c.receive({ type: asr + 'completed', item_id: 'c', text: '下一通' });
  c.voice.stop();
  const calls = c.onCallMemory.mock.calls;
  expect(calls.map(([, rows]) => rows.map(row => row.content))).toEqual([['第一句', '第二句'], ['下一通']]);
  expect(calls[0][0]).not.toBe(calls[1][0]);
});

it('does not submit empty calls or dictation drafts for memory', async () => {
  const empty = await call(true);
  empty.receive({ type: asr + 'failed', item_id: 'a', text: '识别失败' });
  empty.voice.stop();
  expect(empty.onCallMemory).not.toHaveBeenCalled();
  const draft = await call(false, true);
  draft.receive({ type: asr + 'completed', item_id: 'b', text: '听写草稿' });
  draft.voice.stop();
  expect(draft.onCallMemory).not.toHaveBeenCalled();
});

it.each([false, true])('recovers a transient first handshake without a second start (dictation: %s)', async dictation => {
  vi.useFakeTimers();
  const c = opening(false, dictation);
  const first = c.connections[0];
  if (dictation) first.error('连接被重置', true);
  else first.close(1006);
  expect(c.voice.start()).toBe(c.joined);
  await vi.advanceTimersByTimeAsync(500);
  expect(c.connections).toHaveLength(2);
  first.error('过期的连接', false);
  first.open();
  first.message('{"type":"session.created"}');
  expect(c.wire).toHaveLength(0);
  c.connections[1].open();
  c.receive({ type: 'session.created' });
  await c.joined;
  expect(c.events.filter(e => e.type === 'desktop.voice').map(e => e.state)).toEqual(['connecting', 'ready']);
  c.voice.stop();
});

it('only retries a transient first connection once', async () => {
  vi.useFakeTimers();
  const c = opening();
  const failure = expect(c.joined).rejects.toThrow('语音连接已断开');
  c.connections[0].close(1011);
  await vi.advanceTimersByTimeAsync(500);
  c.connections[1].close(1006);
  await failure;
  await vi.advanceTimersByTimeAsync(35_000);
  expect(c.connections).toHaveLength(2);
});

it('keeps the original 35 second deadline across a slow first handshake and retry', async () => {
  vi.useFakeTimers();
  const c = opening(false, true);
  const failure = expect(c.joined).rejects.toThrow('连接超时');
  await vi.advanceTimersByTimeAsync(30_000);
  c.connections[0].error('临时网络错误', true);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(c.connections).toHaveLength(2);
  expect(c.events.some(e => e.state === 'error')).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await failure;
});

it('cancels during the first reconnect delay', async () => {
  vi.useFakeTimers();
  const c = opening();
  c.connections[0].error('临时网络错误', true);
  const cancelled = expect(c.joined).rejects.toThrow('已结束');
  c.voice.stop();
  await cancelled;
  await vi.advanceTimersByTimeAsync(35_000);
  expect(c.connections).toHaveLength(1);
});

it('surfaces a rejected handshake and does not retry a rate-limited call', async () => {
  vi.useFakeTimers();
  const pending = opening();
  const failure = expect(pending.joined).rejects.toThrow('凭据失效');
  pending.connections[0].error('凭据失效', false);
  await failure;
  const connected = await call();
  connected.receive({ type: 'error', error: { code: 'rate_limit_exceeded', message: '请求过于频繁' } });
  await vi.advanceTimersByTimeAsync(35_000);
  expect(pending.connections).toHaveLength(1);
  expect(connected.connections).toHaveLength(1);
  expect(connected.events.at(-1)).toMatchObject({ state: 'error', message: '请求过于频繁' });
});

it('returns dictated words once, including fillers, without chat, speech or tools', async () => {
  const c = await call(true, true);
  try {
    expect(c.wire[0]).toMatchObject({ type: 'session.create', session: { tools: [] } });
    expect(c.wire.some(e => e.type === 'conversation.item.create')).toBe(false);
    c.voice.speak('通知');
    c.voice.send({ type: 'input_audio_buffer.append', audio: 'AAA=' });
    c.receive({ type: asr + 'delta', item_id: 'a', delta: '请记' });
    c.receive({ type: asr + 'text', item_id: 'a', text: '请记下', stash: '这件事。' });
    c.receive({ type: asr + 'completed', item_id: 'a' });
    c.receive({ type: asr + 'completed', item_id: 'a', text: '重复的完成事件' });
    c.receive({ type: 'response.output_text.done', text: '这是回答' });
    c.receive({ type: 'response.output_audio.delta', audio: 'invalid audio' });
    c.receive({ type: 'response.function_call_arguments.done', items: [
      { call_id: 'reject', name: 'spawn_thinking', arguments: '{"objective":"发起任务"}' },
    ] });
    c.receive({ type: 'response.done' });
    c.voice.send({ type: 'input_audio_buffer.append', audio: 'AAA=', localActivity: { started: true, speaking: true } });
    const result = c.voice.finishDictation();
    let finished = false;
    void result.then(() => { finished = true; });
    expect(c.voice.finishDictation()).toBe(result);
    expect(c.voice.send({ type: 'input_audio_buffer.append', audio: 'AAA=' })).toBe(false);
    c.receive({ type: 'input_audio_buffer.committed' });
    await Promise.resolve();
    expect(finished).toBe(false);
    c.receive({ type: asr + 'completed', item_id: 'b', text: '嗯' });
    await expect(result).resolves.toBe('请记下这件事。\n嗯');
    expect(c.wire.map(e => e.type)).toEqual(['session.create', 'input_audio_unmute.commit',
      'input_audio_buffer.append', 'input_audio_buffer.append', 'input_audio_buffer.commit']);
    expect(c.events.map(e => e.type)).toEqual(['desktop.voice', 'desktop.voice', 'voice.ready']);
    expect(c.runTool).not.toHaveBeenCalled();
  } finally { c.voice.stop(); }
});

it('waits for every dictated item and keeps the order in which speech started', async () => {
  const c = await call(false, true);
  try {
    c.receive({ type: 'input_audio_buffer.speech_started', item_id: 'first' });
    c.receive({ type: asr + 'started', item_id: 'second' });
    const result = c.voice.finishDictation();
    c.receive({ type: asr + 'completed', item_id: 'second', text: '第二句' });
    c.receive({ type: asr + 'completed', item_id: 'first', text: '第一句' });
    await expect(result).resolves.toBe('第一句\n第二句');
  } finally { c.voice.stop(); }
});

it('keeps waiting when an earlier item finishes after the next speech onset', async () => {
  const c = await call(false, true);
  try {
    c.receive({ type: asr + 'delta', item_id: 'first', delta: '第一句' });
    c.voice.send({ type: 'input_audio_buffer.append', audio: 'AAA=', localActivity: { started: true, speaking: true } });
    const result = c.voice.finishDictation();
    c.receive({ type: asr + 'delta', item_id: 'first', delta: '第一句' });
    c.receive({ type: asr + 'completed', item_id: 'first' });
    c.receive({ type: asr + 'completed', item_id: 'last', text: '最后一句' });
    await expect(result).resolves.toBe('第一句\n最后一句');
  } finally { c.voice.stop(); }
});

it('accepts continued text in the same item across a local speech pause', async () => {
  const c = await call(false, true);
  try {
    c.receive({ type: asr + 'delta', item_id: 'one', delta: '请记' });
    c.voice.send({ type: 'input_audio_buffer.append', audio: 'AAA=', localActivity: { started: true, speaking: true } });
    const result = c.voice.finishDictation();
    c.receive({ type: asr + 'delta', item_id: 'one', delta: '请记一下明天的会议' });
    c.receive({ type: asr + 'completed', item_id: 'one' });
    await expect(result).resolves.toBe('请记一下明天的会议');
  } finally { c.voice.stop(); }
});

it('handles a provider speech onset arriving ahead of Silero', async () => {
  const c = await call(false, true);
  try {
    c.receive({ type: asr + 'started', item_id: 'early' });
    c.voice.send({ type: 'input_audio_buffer.append', audio: 'AAA=', localActivity: { started: true, speaking: true } });
    const result = c.voice.finishDictation();
    c.receive({ type: asr + 'completed', item_id: 'early', text: '完整的一句。' });
    await expect(result).resolves.toBe('完整的一句。');
  } finally { c.voice.stop(); }
});

it('preserves confirmed dictation when local activity never produces another provider item', async () => {
  vi.useFakeTimers();
  const c = await call(false, true);
  try {
    c.receive({ type: asr + 'completed', item_id: 'confirmed', text: '保留这句话。' });
    c.voice.send({ type: 'input_audio_buffer.append', audio: 'AAA=', localActivity: { started: true, speaking: true } });
    const result = c.voice.finishDictation();
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(result).resolves.toBe('保留这句话。');
  } finally { c.voice.stop(); }
});

it('returns already finalized dictation after silence and reports an empty result', async () => {
  const c = await call(false, true);
  try {
    c.receive({ type: asr + 'completed', item_id: 'a', text: '已经说完。' });
    c.voice.send({ type: 'input_audio_buffer.append', audio: 'AAA=', localActivity: { started: false, speaking: false } });
    await expect(c.voice.finishDictation()).resolves.toBe('已经说完。');
  } finally { c.voice.stop(); }
  const empty = await call(false, true);
  try {
    const result = empty.voice.finishDictation();
    empty.receive({ type: asr + 'completed', item_id: 'empty', text: '' });
    await expect(result).rejects.toThrow('没有识别到文字');
  } finally { empty.voice.stop(); }
});

it('rejects dictation on timeout, a transcription error, or cancellation', async () => {
  vi.useFakeTimers();
  const c = await call(false, true);
  try {
    c.receive({ type: asr + 'delta', item_id: 'partial', delta: '未完成' });
    const timedOut = expect(c.voice.finishDictation()).rejects.toThrow('超时');
    await vi.advanceTimersByTimeAsync(8_000);
    await timedOut;
  } finally { c.voice.stop(); }
  const failed = await call(false, true);
  const failure = failed.voice.finishDictation();
  failed.receive({ type: asr + 'failed', item_id: 'failed' });
  await expect(failure).rejects.toThrow('语音转写失败');
  const cancelled = await call(false, true);
  const cancellation = cancelled.voice.finishDictation();
  cancelled.voice.stop();
  await expect(cancellation).rejects.toThrow('取消');
});

it('discards the disconnected dictation and ignores its late results on the next recording', async () => {
  vi.useFakeTimers();
  const c = await call(false, true);
  try {
    const stale = c.connections[0];
    c.receive({ type: asr + 'delta', item_id: 'old', delta: '旧内容' });
    const result = c.voice.finishDictation();
    stale.close(1006);
    await expect(result).rejects.toThrow('断开');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(c.connections).toHaveLength(1);
    const restarted = c.voice.start();
    c.connections[1].open();
    c.receive({ type: 'session.created' });
    await restarted;
    const next = c.voice.finishDictation();
    stale.message(JSON.stringify({ type: asr + 'completed', item_id: 'old', text: '旧内容' }));
    c.receive({ type: asr + 'completed', item_id: 'new', text: '新内容' });
    await expect(next).resolves.toBe('新内容');
  } finally { c.voice.stop(); }
});

it.each(['换个话题', '停下'])('interrupts the old audio on recognized speech and lets the model handle "%s"', async text => {
  const c = await call();
  try {
    c.voice.speak('正在朗读任务结果', ['task']);
    const audio = { type: 'response.output_audio.delta', audio: 'AAAAAA==' };
    c.receive({ ...audio, response_id: 'reading' });
    c.receive({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'new', delta: text });
    expect(c.events.filter(e => e.type === 'playback.cancelled')).toMatchObject([{ taskIds: ['task'] }]);
    c.receive({ ...audio, response_id: 'reading' });
    c.receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'new', text });
    c.receive({ ...audio, response_id: 'reading' });
    c.receive({ ...audio, response_id: 'new-answer' });
    expect(c.events.filter(e => e.type === 'audio.delta').map(e => e.responseId)).toEqual(['reading', 'new-answer']);
    expect(c.events).toContainEqual(expect.objectContaining({ type: 'transcript.final', role: 'user', content: text }));
    expect(c.wire.filter(e => e.type === 'response.cancel')).toHaveLength(0);
  } finally { c.voice.stop(); }
});

it('interrupts a submitted announcement even before the first provider packet arrives', async () => {
  const c = await call();
  try {
    c.voice.speak('之前的任务结果', ['task']);
    c.voice.send({ type: 'input_audio_buffer.append', audio: 'AAA=',
      localActivity: { started: true, speaking: true, barge: true, quietFrames: 0 } });
    expect(c.events.filter(e => e.type === 'playback.cancelled')).toMatchObject([{ taskIds: ['task'] }]);
    c.receive({ type: 'response.output_audio.started', response_id: 'cancelled-tts' });
    c.receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'next', text: '另外一件事' });
    c.receive({ type: 'response.output_audio.delta', response_id: 'cancelled-tts', audio: 'AAAAAA==' });
    c.receive({ type: 'response.output_audio.delta', response_id: 'next', audio: 'AAAAAA==' });
    expect(c.events.filter(e => e.type === 'audio.delta')).toMatchObject([{ origin: 'model', responseId: 'next' }]);
  } finally { c.voice.stop(); }
});

it('keeps the call available when the model leaves a turn silent', async () => {
  vi.useFakeTimers();
  const c = await call();
  try {
    c.receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'quiet', text: '我想一想' });
    await vi.advanceTimersByTimeAsync(65_000);
    expect(c.connections).toHaveLength(1);
    expect(c.events.some(e => e.type === 'error' || e.type === 'audio.delta')).toBe(false);
    c.receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'next', text: '继续聊吧' });
    c.receive({ type: 'response.output_audio.delta', response_id: 'next', audio: 'AAAAAA==' });
    expect(c.events.at(-1)).toMatchObject({ type: 'audio.delta', responseId: 'next' });
  } finally { c.voice.stop(); }
});

it('establishes a voice session with paired history and only sends provider protocol fields for audio', async () => {
  const c = await call(true);
  try {
    expect(c.wire[0]).toMatchObject({
      type: 'session.create',
      session: { model: '1.2.6.1', audio: { input: { format: { rate: 16000 } } } },
    });
    expect((c.wire[1].items as { role: string }[]).map(row => row.role)).toEqual(['user', 'assistant']);
    c.socket.bufferedAmount = 65537;
    expect(c.voice.send({ type: 'input_audio_buffer.append', audio: 'AAA=' })).toBe(false);
    c.socket.bufferedAmount = 0;
    c.voice.send({
      type: 'input_audio_buffer.append',
      audio: 'AAA=',
      localActivity: { started: true, speaking: true },
    });
    expect(c.wire.at(-1)).toEqual({
      type: 'input_audio_buffer.append',
      audio: 'AAA=',
      event_id: expect.any(String),
    });
    c.voice.send({ type: 'input.mute' });
    expect(c.wire.at(-1)?.type).toBe('input_audio_mute.commit');
    c.voice.send({ type: 'input_audio_buffer.append', audio: 'AAAA' });
    expect(c.wire.at(-1)?.type).toBe('input_audio_mute.commit');
    c.voice.send({ type: 'input.unmute' });
    expect(c.wire.at(-1)?.type).toBe('input_audio_unmute.commit');
  } finally {
    c.voice.stop();
  }
});

it('handles PCM conversion, held local speech, one interruption, late audio, and terminal usage without replay', async () => {
  const c = await call();
  try {
    const delta = { type: 'response.output_audio.delta', response_id: 'first', delta: 'AACAPwAAgL8=' };
    c.receive(delta);
    expect(c.events.at(-1)).toMatchObject({ type: 'audio.delta', responseId: 'first', audio: '/38AgA==' });
    const mic = {
      type: 'input_audio_buffer.append',
      audio: 'AAA=',
      localActivity: { started: true, speaking: true, barge: false, quietFrames: 0 },
    };
    c.voice.send(mic);
    expect(c.wire.filter(e => e.type === 'response.cancel')).toHaveLength(0);
    mic.localActivity.barge = true;
    c.voice.send(mic);
    c.voice.send(mic);
    expect(c.wire.filter(e => e.type === 'response.cancel')).toHaveLength(1);
    c.receive(delta);
    c.receive({ type: 'response.done', response: { usage: { total_tokens: 10 } } });
    expect(c.events.filter(e => e.type === 'audio.delta')).toHaveLength(1);
    c.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'a',
      text: '说完了',
    });
    c.receive({ ...delta, response_id: 'second' });
    c.receive({ type: 'response.output_audio.done', response_id: 'second' });
    c.receive({ ...delta, response_id: 'second' });
    expect(c.events.filter(e => e.type === 'audio.delta')).toHaveLength(2);
  } finally {
    c.voice.stop();
  }
});

it('requires a confirmed transcript before dispatching tasks, uses model arguments, deduplicates calls and batches results', async () => {
  const c = await call();
  try {
    const argumentsEvent = (id: string, ids: string[]) => ({
      type: 'response.function_call_arguments.done',
      response_id: id,
      items: ids.map(call_id => ({ call_id, name: 'spawn_thinking', arguments: '{"objective":"任务"}' })),
    });
    c.receive(argumentsEvent('r0', ['unconfirmed']));
    await vi.waitFor(() => expect(c.wire.at(-1)?.type).toBe('conversation.item.create'));
    expect(c.runTool).not.toHaveBeenCalled();
    c.receive({ type: 'response.output_audio.done', response_id: 'r0' });
    c.receive({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'a', delta: '先' });
    c.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'a',
      text: '现在帮我做',
    });
    const event = argumentsEvent('r1', ['once', 'twice', 'twice']);
    c.receive(event);
    c.receive(event);
    await vi.waitFor(() => expect(c.wire.at(-1)?.items).toHaveLength(2));
    expect(c.runTool).toHaveBeenCalledTimes(2);
    expect(c.runTool).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'once', args: { objective: '任务' }, transcript: '现在帮我做' }),
    );
    const audio = { type: 'response.output_audio.delta', response_id: 'r1', audio: 'AAAAAA==' };
    c.receive(audio);
    c.receive({ type: 'response.output_audio.done', response_id: 'r1' });
    c.receive({ ...audio, response_id: 'repeat-after-tool-reply' });
    expect(c.events.filter(event => event.type === 'audio.delta').map(event => event.responseId)).toEqual(['r1']);
  } finally {
    c.voice.stop();
  }
});

it('binds an announcement to its playback receipt and queues further speech until playback has drained', async () => {
  const c = await call();
  try {
    c.voice.speak('一', ['task1']);
    c.voice.speak('二', ['task2']);
    c.receive({ type: 'response.output_audio.delta', response_id: 'a', delta: 'AAAAAA==' });
    c.receive({ type: 'response.output_audio.done', response_id: 'a' });
    expect(c.wire.filter(e => e.type === 'speech_text_buffer.commit').map(e => e.text)).toEqual(['一']);
    expect(c.events.find(e => e.type === 'transcript.final')).toMatchObject({
      origin: 'announcement',
      taskIds: ['task1'],
      content: '一',
    });
    c.voice.send({ type: 'playback.ended', responseId: 'a' });
    expect(c.events.filter(e => e.type.startsWith('playback.'))).toMatchObject([
      { type: 'playback.requested', taskIds: ['task1'] },
      { type: 'playback.ended', taskIds: ['task1'] },
      { type: 'playback.requested', taskIds: ['task2'] },
    ]);
    expect(c.wire.at(-1)).toMatchObject({ type: 'speech_text_buffer.commit', text: '二' });
  } finally {
    c.voice.stop();
  }
});

it('recovers a call without replaying old wire events, preserves microphone order and releases reconnect timers on stop', async () => {
  vi.useFakeTimers();
  const c = await call();
  try {
    c.connections[0].close();
    const reconnect = c.voice.start();
    c.voice.send({ type: 'input_audio_buffer.append', audio: 'AAA=' });
    await vi.advanceTimersByTimeAsync(500);
    c.connections[1].open();
    c.receive({ type: 'session.created' });
    await vi.advanceTimersByTimeAsync(0);
    await reconnect;
    expect(c.wire.at(-1)).toMatchObject({ type: 'input_audio_buffer.append', audio: 'AAA=' });
    c.connections[0].message(
      JSON.stringify({ type: 'response.output_audio.delta', response_id: 'stale', audio: 'AAAAAA==' }),
    );
    expect(c.events.some(e => e.type === 'audio.delta')).toBe(false);
    c.connections[1].close();
    c.voice.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(c.connections).toHaveLength(2);
  } finally {
    c.voice.stop();
  }
});

it('labels typed speech and returns a single playback cancellation on interruption', async () => {
  const c = await call();
  try {
    c.voice.speak('文字消息', [], 'text');
    c.receive({ type: 'response.output_audio.delta', response_id: 'typed', delta: 'AAAAAA==' });
    expect(c.events.at(-1)).toMatchObject({ type: 'audio.delta', origin: 'text' });
    c.voice.send({ type: 'response.cancel' });
    c.voice.send({ type: 'playback.cancelled', responseId: 'typed' });
    expect(c.events.filter(e => e.type === 'playback.cancelled')).toMatchObject([
      { origin: 'text', responseId: 'typed' },
    ]);
  } finally {
    c.voice.stop();
  }
});

it('commits untranscribed speech after silence then reconnects if ASR is still missing', async () => {
  vi.useFakeTimers();
  const c = await call();
  try {
    c.voice.send({
      type: 'input_audio_buffer.append',
      audio: 'AAA=',
      localActivity: { started: true, speaking: true, barge: false, quietFrames: 0 },
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(c.wire.at(-1)?.type).toBe('input_audio_buffer.commit');
    await vi.advanceTimersByTimeAsync(2_500);
    expect(c.connections).toHaveLength(2);
    expect(c.events).toContainEqual(expect.objectContaining({ type: 'desktop.voice', state: 'connecting' }));
  } finally {
    c.voice.stop();
  }
});

it('does not start queued TTS on a renderer cancellation, even if the provider has finished sending audio', async () => {
  const c = await call();
  try {
    c.voice.speak('正在读', ['first']);
    c.voice.speak('还没读', ['queued']);
    c.receive({ type: 'response.output_audio.delta', response_id: 'r', audio: 'AAAAAA==' });
    c.receive({ type: 'response.output_audio.done', response_id: 'r' });
    c.voice.send({ type: 'playback.cancelled', responseId: 'r', reason: 'user_interruption' });
    c.voice.send({ type: 'response.cancel' });
    c.receive({ type: 'response.created' });
    c.receive({ type: 'response.output_audio.delta', audio: 'AAAAAA==' });
    c.receive({ type: 'response.output_audio.delta', response_id: 'late', audio: 'AAAAAA==' });
    expect(c.wire.filter(e => e.type === 'speech_text_buffer.commit').map(e => e.text)).toEqual(['正在读']);
    expect(c.events.filter(e => e.type === 'audio.delta')).toHaveLength(1);
    expect(c.events.filter(e => e.type === 'playback.cancelled').map(e => e.taskIds)).toEqual([['first'], ['queued']]);
    c.receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'fresh', text: '新问题' });
    c.receive({ type: 'response.output_audio.delta', response_id: 'late', audio: 'AAAAAA==' });
    c.receive({ type: 'response.output_audio.delta', response_id: 'fresh', audio: 'AAAAAA==' });
    expect(c.events.filter(e => e.type === 'audio.delta').map(e => e.responseId)).toEqual(['r', 'fresh']);
  } finally { c.voice.stop(); }
});

it('retires submitted and queued announcements on hangup before the provider supplies a response ID', async () => {
  const c = await call();
  const send = c.socket.send.bind(c.socket);
  let recordedBeforeSend = false;
  c.socket.send = text => {
    if (JSON.parse(text).type === 'speech_text_buffer.commit')
      recordedBeforeSend = c.events.at(-1)?.type === 'playback.requested';
    send(text);
  };
  c.voice.speak('已提交', ['sent']);
  c.voice.speak('排队', ['queued']);
  c.voice.stop();
  expect(recordedBeforeSend).toBe(true);
  expect(c.events.filter(e => e.type === 'playback.requested').map(e => e.taskIds)).toEqual([['sent']]);
  expect(c.events.filter(e => e.type === 'playback.cancelled')).toMatchObject([
    { reason: 'call_ended', taskIds: ['sent'] }, { reason: 'call_ended', taskIds: ['queued'] },
  ]);
});

it('does not voice restored history on first join or reconnect and leaves unsubmitted task notifications available', async () => {
  vi.useFakeTimers();
  const c = await call(true);
  try {
    const audio = { type: 'response.output_audio.delta', audio: 'AAAAAA==' };
    c.receive({ ...audio, response_id: 'history' });
    c.voice.speak('读到一半', ['submitted']);
    c.receive({ ...audio, response_id: 'old' });
    c.voice.speak('下一个任务', ['later']);
    c.connections[0].close(1006);
    expect(c.events.filter(e => e.type === 'playback.cancelled')).toMatchObject([
      { reason: 'disconnected', taskIds: ['submitted'] },
    ]);
    await vi.advanceTimersByTimeAsync(500);
    c.connections[1].open();
    c.receive({ type: 'session.created' });
    await vi.advanceTimersByTimeAsync(0);
    c.receive({ type: 'response.created' });
    c.receive(audio);
    c.receive({ ...audio, response_id: 'history-on-new-socket' });
    c.receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'noise', text: '嗯' });
    c.receive(audio);
    expect(c.events.filter(e => e.type === 'audio.delta').map(e => e.responseId)).toEqual(['old']);
    c.voice.speak('下一个任务', ['later']);
    c.receive({ ...audio, response_id: 'old' });
    c.receive({ ...audio, response_id: 'later' });
    expect(c.events.filter(e => e.type === 'audio.delta').map(e => e.responseId)).toEqual(['old', 'later']);
  } finally { c.voice.stop(); }
});

it('drops an unidentified audio tail after a new question is transcribed, then plays the new stream', async () => {
  const c = await call();
  try {
    c.receive({ type: 'response.output_audio.delta', response_id: 'first', audio: 'AACAPw==' });
    c.voice.send({ type: 'input_audio_buffer.append', audio: 'AAA=',
      localActivity: { started: true, speaking: true, barge: true, quietFrames: 0 } });
    c.receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'second', text: '明天几点出发？' });
    const from = c.events.length;
    // Seeduplex audio chunks can omit response_id. A tail chunk alone cannot announce another response.
    c.receive({ type: 'response.output_text.done', text: '上一段的结尾' });
    c.receive({ type: 'response.output_audio.delta', audio: 'AACAPw==' });
    c.receive({ type: 'response.output_audio.done' });
    c.receive({ type: 'response.output_audio.started' });
    c.receive({ type: 'response.output_audio.delta', audio: 'AACAvw==' });
    expect(c.events.slice(from).filter(e => e.type === 'audio.delta').map(e => e.audio)).toEqual(['AIA=']);
    expect(c.events.slice(from).filter(e => e.type === 'response.started')).toHaveLength(1);
    expect(c.events.slice(from).some(e => e.content === '上一段的结尾')).toBe(false);
  } finally { c.voice.stop(); }
});
