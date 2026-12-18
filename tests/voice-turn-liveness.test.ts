import { afterEach, expect, it, vi } from 'vitest';
import type { VoiceEvent } from '../desktop/shared/voice';
import {
  RealtimeVoice,
  voiceToolCatalog,
  type RealtimeVoiceOptions,
  type VoiceWireHandlers,
} from '../desktop/shared/voice-realtime';

const asr = 'conversation.item.input_audio_transcription.';
const question = '你还听得见我说话吗？';
const packet = { type: 'response.output_audio.delta', audio: 'AAAAAA==' };

async function desktopCall(options: Partial<RealtimeVoiceOptions> = {}) {
  vi.useFakeTimers();
  const events: VoiceEvent[] = [],
    wire: VoiceEvent[] = [],
    sockets: { bufferedAmount: number; send(raw: string): void; close(): void }[] = [],
    peers: VoiceWireHandlers[] = [];
  const runTool = vi.fn(async (): Promise<unknown> => ({ status: 'queued' }));
  const voice = new RealtimeVoice({
    desktopCall: true,
    tools: voiceToolCatalog,
    runTool,
    connect(handlers) {
      peers.push(handlers);
      const socket = {
        bufferedAmount: 0,
        send: (raw: string) => wire.push(JSON.parse(raw)),
        close: vi.fn(),
      };
      sockets.push(socket);
      return socket;
    },
    emit: (event) => events.push(event),
    ...options,
  });
  const receive = (event: VoiceEvent) => peers.at(-1)!.message(JSON.stringify(event));
  const start = voice.start();
  peers[0].open();
  receive({ type: 'session.created' });
  await start;
  const spoken = () =>
    wire.filter((e) => e.type === 'speech_text_buffer.commit').map((e) => String(e.text));
  const heard = () => events.filter((e) => e.type === 'audio.delta').map((e) => e.responseId);
  const say = (item_id: string, text: string) =>
    receive({ type: asr + 'completed', item_id, text });
  const reply = (response_id: string) => {
    receive({ ...packet, response_id });
    receive({ type: 'response.output_audio.done', response_id });
    voice.send({ type: 'playback.started', responseId: response_id });
    voice.send({ type: 'playback.ended', responseId: response_id, playedMs: 480 });
  };
  const mic = (audio: string) => voice.send({ type: 'input_audio_buffer.append', audio });
  const sent = () => wire.filter((e) => e.type === 'input_audio_buffer.append').map((e) => e.audio);
  return {
    events,
    wire,
    peers,
    sockets,
    voice,
    runTool,
    receive,
    spoken,
    heard,
    say,
    reply,
    mic,
    sent,
  };
}

afterEach(() => vi.useRealTimers());

it('reconnects a stuck send buffer and lets the renderer retry its first unaccepted packet exactly once', async () => {
  const c = await desktopCall();
  try {
    expect(c.mic('AQI=')).toBe(true);
    c.sockets[0].bufferedAmount = 70_000;
    for (let i = 0; i < 75; i++) {
      expect(c.mic('AwQ=')).toBe(false);
      expect(c.sockets[0].close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(40);
    }
    // The same capture buffer stays with the renderer until send returns true.
    let accepted = c.mic('AwQ=');
    await vi.advanceTimersByTimeAsync(40);
    if (!accepted) accepted = c.mic('AwQ=');
    expect(c.sockets[0].close).toHaveBeenCalledOnce();
    expect(c.sent()).toEqual(['AQI=']);
    await vi.advanceTimersByTimeAsync(500);
    expect(c.peers).toHaveLength(2);
    c.peers[1].open();
    c.receive({ type: 'session.created' });
    await vi.advanceTimersByTimeAsync(0);
    if (!accepted) expect(c.mic('AwQ=')).toBe(true);
    expect(c.mic('BQY=')).toBe(true);
    await vi.advanceTimersByTimeAsync(4000);
    expect(c.peers).toHaveLength(2);
    expect(c.sent()).toEqual(['AQI=', 'AwQ=', 'BQY=']);
  } finally {
    c.voice.stop();
  }
});

it('does not reconnect while the send buffer is still draining, even above its high-water mark', async () => {
  const c = await desktopCall();
  try {
    for (const bytes of [80_000, 72_000, 67_000]) {
      c.sockets[0].bufferedAmount = bytes;
      expect(c.mic('AQI=')).toBe(false);
      await vi.advanceTimersByTimeAsync(2100);
    }
    c.sockets[0].bufferedAmount = 0;
    expect(c.mic('AQI=')).toBe(true);
    await vi.advanceTimersByTimeAsync(4200);
    expect(c.sent()).toEqual(['AQI=']);
    expect(c.peers).toHaveLength(1);
    expect(c.sockets[0].close).not.toHaveBeenCalled();
  } finally {
    c.voice.stop();
  }
});

it.each(['mute', 'hangup'])('forgets the blocked capture deadline on %s', async (mode) => {
  const c = await desktopCall();
  try {
    c.sockets[0].bufferedAmount = 70_000;
    expect(c.mic('AQI=')).toBe(false);
    await vi.advanceTimersByTimeAsync(2400);
    if (mode === 'mute') c.voice.send({ type: 'input.mute' });
    else c.voice.stop();
    await vi.advanceTimersByTimeAsync(4000);
    expect(c.peers).toHaveLength(1);
    expect(c.sent()).toEqual([]);
    if (mode === 'mute') {
      c.voice.send({ type: 'input.unmute' });
      expect(c.mic('AwQ=')).toBe(false);
      await vi.advanceTimersByTimeAsync(1200);
      c.sockets[0].bufferedAmount = 0;
      expect(c.mic('AwQ=')).toBe(true);
      expect(c.sent()).toEqual(['AwQ=']);
      expect(c.sockets[0].close).not.toHaveBeenCalled();
    }
  } finally {
    c.voice.stop();
  }
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['audio', 'text'])(
  'keeps a fresh identified %s reply that starts before final ASR without a created event',
  async (first) => {
    const c = await desktopCall();
    try {
      c.say('a', '你好。');
      c.reply('prior');
      c.receive({ type: asr + 'started', item_id: 'b' });
      c.receive({ type: asr + 'delta', item_id: 'b', delta: '你听得见' });
      c.receive({ ...packet, response_id: 'prior' });
      c.receive(
        first === 'audio'
          ? { ...packet, response_id: 'fresh' }
          : { type: 'response.output_text.delta', response_id: 'fresh', delta: '听得见' },
      );
      c.say('b', question);
      if (first === 'text') c.receive({ ...packet, response_id: 'fresh' });
      c.receive({ type: 'response.output_audio.done', response_id: 'fresh' });
      c.voice.send({ type: 'playback.ended', responseId: 'fresh', playedMs: 420 });
      await vi.advanceTimersByTimeAsync(8500);
      expect(c.heard()).toEqual(['prior', 'fresh']);
      expect(c.spoken()).toEqual([]);
      expect(c.peers).toHaveLength(1);
    } finally {
      c.voice.stop();
    }
  },
);

it('does not arm the microphone watchdog for a late partial belonging to a superseded item', async () => {
  const c = await desktopCall();
  try {
    c.receive({ type: asr + 'started', item_id: 'a' });
    c.receive({ type: asr + 'started', item_id: 'b' });
    c.say('b', question);
    c.reply('answer');
    c.receive({ type: asr + 'delta', item_id: 'a', delta: '前一句' });
    c.say('a', '前一句。');
    await vi.advanceTimersByTimeAsync(8500);
    expect(c.wire.some((e) => e.type === 'input_audio_buffer.commit')).toBe(false);
    expect(c.peers).toHaveLength(1);
    expect(c.spoken()).toEqual([]);
  } finally {
    c.voice.stop();
  }
});

it.each(['created', 'audio', 'text-after-done'])(
  'lets a fresh reply take over playback before final ASR and ignores the old reply (%s)',
  async (first) => {
    const c = await desktopCall();
    try {
      c.say('a', '刚才说到哪了？');
      c.receive({ ...packet, response_id: 'prior' });
      c.voice.send({ type: 'playback.started', responseId: 'prior' });
      if (first === 'text-after-done')
        c.receive({ type: 'response.output_audio.done', response_id: 'prior' });
      c.receive({ type: asr + 'started', item_id: 'b' });
      c.receive({ type: 'response.created', response_id: 'prior' });
      expect(c.events.some((e) => e.type === 'playback.cancelled')).toBe(false);
      if (first === 'created') c.receive({ type: 'response.created', response_id: 'fresh' });
      if (first === 'audio') c.receive({ ...packet, response_id: 'fresh' });
      if (first === 'text-after-done')
        c.receive({ type: 'response.output_text.delta', response_id: 'fresh', delta: '听得到' });
      c.receive({ type: 'response.created', response_id: 'prior' });
      c.receive({ ...packet, response_id: 'prior' });
      c.say('b', question);
      c.receive({ type: 'response.output_audio.done', response_id: 'prior' });
      c.reply('fresh');
      await vi.advanceTimersByTimeAsync(8500);
      expect(c.peers).toHaveLength(1);
      expect(c.heard()).toEqual(
        first === 'audio' ? ['prior', 'fresh', 'fresh'] : ['prior', 'fresh'],
      );
      expect(c.events.filter((e) => e.type === 'playback.cancelled')).toEqual([
        expect.objectContaining({ responseId: 'prior', reason: 'speech_interruption' }),
      ]);
      expect(c.wire.some((e) => e.type === 'response.cancel')).toBe(false);
      expect(c.spoken()).toEqual([]);
    } finally {
      c.voice.stop();
    }
  },
);

it('keeps the original reply playing through a short cue and a repeated response ID', async () => {
  const c = await desktopCall();
  try {
    c.say('a', '接着说。');
    c.receive({ ...packet, response_id: 'prior' });
    c.voice.send({ type: 'playback.started', responseId: 'prior' });
    c.receive({ type: asr + 'started', item_id: 'cue' });
    c.receive({ type: 'response.created', response_id: 'prior' });
    c.receive({ type: asr + 'delta', item_id: 'cue', delta: '嗯' });
    c.say('cue', '嗯嗯。');
    c.receive({ ...packet, response_id: 'prior' });
    c.receive({ type: 'response.output_audio.done', response_id: 'prior' });
    c.voice.send({ type: 'playback.ended', responseId: 'prior', playedMs: 640 });
    await vi.advanceTimersByTimeAsync(8500);
    expect(c.peers).toHaveLength(1);
    expect(c.heard()).toEqual(['prior', 'prior']);
    expect(c.events.some((e) => e.type === 'playback.cancelled')).toBe(false);
    expect(c.runTool).not.toHaveBeenCalled();
    expect(c.spoken()).toEqual([]);
  } finally {
    c.voice.stop();
  }
});

it('queues a second read after withholding the unsupported claim even without a task snapshot', async () => {
  const c = await desktopCall({ captureTargets: () => ['earlier'] });
  c.runTool.mockResolvedValue({ status: 'queued', task_id: 'new', ahead_count: 1 });
  try {
    c.say('b', '帮我查一下私信。');
    c.receive({ ...packet, response_id: 'claim' });
    c.receive({ type: 'response.output_text.done', response_id: 'claim', text: '我已经查到了。' });
    c.receive({ type: 'response.output_audio.done', response_id: 'claim' });
    await vi.advanceTimersByTimeAsync(8000);
    expect(c.runTool).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: 'spawn_thinking', transcript: '帮我查一下私信。' }),
    );
    expect(c.heard()).toEqual([]);
    expect(c.spoken()).toHaveLength(1);
    expect(c.spoken()[0]).not.toMatch(/已经查到|HTTP|LLM/);
  } finally {
    c.voice.stop();
  }
});

it.each(['silent', 'empty-start', 'ordinary-question', 'provider-cancelled'])(
  'yields a single safe spoken prompt for an unanswered direct question (%s)',
  async (mode) => {
    const c = await desktopCall();
    try {
      c.say('q', mode === 'ordinary-question' ? '你最近过得怎么样？' : question);
      if (mode === 'empty-start' || mode === 'provider-cancelled')
        c.receive({ type: 'response.created', response_id: 'incomplete' });
      if (mode === 'provider-cancelled')
        c.receive({ type: 'response.canceled', response_id: 'incomplete' });
      await vi.advanceTimersByTimeAsync(8000);
      expect(c.spoken()).toHaveLength(1);
      expect(c.spoken()[0]).not.toMatch(/HTTP|LLM|错误码/);
      expect(c.runTool).not.toHaveBeenCalled();
      expect(c.peers).toHaveLength(1);
      c.reply('prompt');
      await vi.advanceTimersByTimeAsync(12_000);
      expect(c.spoken()).toHaveLength(1);
    } finally {
      c.voice.stop();
    }
  },
);

it.each(['stalled', 'tool', 'manual-stop'])(
  'keeps a live text draft but does not silently abandon a stalled task (%s)',
  async (mode) => {
    const c = await desktopCall();
    try {
      c.say('a', '帮我查一下北京的天气');
      const delta = { type: 'response.output_text.delta', response_id: 'draft' };
      c.receive({ ...delta, delta: '好的' });
      await vi.advanceTimersByTimeAsync(5800);
      c.receive({ ...delta, delta: '，我来查' });
      await vi.advanceTimersByTimeAsync(400);
      expect(c.spoken()).toEqual([]);
      expect(c.runTool).not.toHaveBeenCalled();
      if (mode === 'manual-stop') c.voice.send({ type: 'response.cancel' });
      if (mode === 'tool')
        c.receive({
          type: 'response.function_call_arguments.done',
          response_id: 'draft',
          call_id: 'lookup',
          name: 'spawn_thinking',
          arguments: { objective: '查一下北京的天气' },
        });
      await vi.advanceTimersByTimeAsync(8000);
      expect(c.spoken()).toHaveLength(mode === 'stalled' ? 1 : 0);
      expect(c.runTool).toHaveBeenCalledTimes(mode === 'tool' ? 1 : 0);
      expect(c.peers).toHaveLength(1);
    } finally {
      c.voice.stop();
    }
  },
);

it('rejects a write guessed before the first words rather than binding it to an unrelated final transcript', async () => {
  const c = await desktopCall();
  try {
    c.receive({ type: asr + 'started', item_id: 'a' });
    c.receive({
      type: 'response.function_call_arguments.done',
      response_id: 'early',
      call_id: 'reminder',
      name: 'schedule_reminder',
      arguments: { execute_at: '2099-12-31T09:00:00+08:00', reminder: '发邮件' },
    });
    c.say('a', '你好');
    await vi.advanceTimersByTimeAsync(1);
    expect(c.runTool).not.toHaveBeenCalled();
    expect(JSON.stringify(c.wire.at(-1))).toContain('transcript_changed');
  } finally {
    c.voice.stop();
  }
});

it.each(['new-turn', 'stop', 'short-cue', 'reply'])(
  'does not add a stale prompt after %s',
  async (kind) => {
    const c = await desktopCall();
    try {
      if (kind === 'short-cue') {
        c.say('a', '最近怎么样？');
        c.receive({ ...packet, response_id: 'answer' });
        c.voice.send({ type: 'playback.started', responseId: 'answer' });
        c.say('cue', '嗯嗯。');
        c.receive({ type: 'response.output_audio.done', response_id: 'answer' });
        c.voice.send({ type: 'playback.ended', responseId: 'answer', playedMs: 750 });
      } else {
        c.say('q', question);
        await vi.advanceTimersByTimeAsync(500);
        if (kind === 'new-turn') {
          c.say('new', '我先想想。');
          c.reply('new-reply');
        } else if (kind === 'stop') c.voice.send({ type: 'response.cancel' });
        else c.reply('reply');
      }
      await vi.advanceTimersByTimeAsync(9000);
      expect(c.spoken()).toEqual([]);
      expect(c.runTool).not.toHaveBeenCalled();
      expect(c.peers).toHaveLength(1);
    } finally {
      c.voice.stop();
    }
  },
);
