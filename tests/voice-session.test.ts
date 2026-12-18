import { afterEach, expect, it, vi } from 'vitest';
import { VoiceSession } from '../desktop/renderer/voice/session';
import { CallTones } from '../desktop/renderer/voice/call-tones';
import { createSophonAudio } from '../desktop/renderer/voice/sophon-audio';
import type { VoiceEvent } from '../desktop/shared/voice';

vi.mock('../desktop/renderer/voice/microphone-capture.js', () => ({
  createMicrophoneCaptureLifecycle: () => ({ start() {}, stop() {} }),
}));
vi.mock('../desktop/renderer/voice/playback-lifecycle.js', () => ({
  createPlaybackOutputFollow: () => ({ start() {}, stop() {} }),
}));
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function setup(sampleRate = 24000, tones?: CallTones, mode?: 'dictation') {
  vi.useFakeTimers();
  const sources: any[] = [], rings: any[] = [];
  const context = { currentTime: 0, state: 'running', sampleRate, destination: {}, resume: vi.fn(), close: vi.fn().mockResolvedValue(undefined),
    createGain: vi.fn(() => ({
      gain: { setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), cancelAndHoldAtTime: vi.fn() },
      connect: vi.fn(), disconnect: vi.fn(),
    })),
    createOscillator: vi.fn(() => ({
      frequency: { value: 0 }, connect: vi.fn(), start: vi.fn(), stop: vi.fn(), disconnect: vi.fn(),
    })),
    createBuffer: (_channels: number, length: number, rate: number) => ({ duration: length / rate, sampleRate: rate,
      samples: new Float32Array(length), copyToChannel(samples: Float32Array) { this.samples.set(samples); } }),
    createBufferSource: () => {
      const source = { loop: false, buffer: undefined, connect() {}, disconnect() {},
        start: vi.fn(() => { (source.loop ? rings : sources).push(source); }), stop: vi.fn(), onended: () => {} };
      return source;
    },
  };
  vi.stubGlobal('AudioContext', function () { return context; });
  vi.stubGlobal('navigator', { mediaDevices: {} });
  let receive!: (event: VoiceEvent) => void;
  const api = { start: vi.fn().mockResolvedValue(undefined), stop: vi.fn().mockResolvedValue(undefined),
    send: vi.fn().mockResolvedValue(true), onEvent: (callback: typeof receive) => { receive = callback; return () => {}; } };
  const event = vi.fn(), session = new VoiceSession(api, event, '', mode, tones);
  const audio = Buffer.alloc(24000 * 2).toString('base64');
  const chunk = (id = 'result', data = audio) => receive({ type: 'audio.delta', responseId: id, sampleRate: 24000, audio: data });
  return { session, api, event, context, sources, rings, receive: (event: VoiceEvent) => receive(event), chunk };
}

async function fixture(sampleRate = 24000) {
  const f = setup(sampleRate);
  await f.session.start();
  return f;
}

it('plays quiet local ringback until connected and hangs up once without holding the gateway', async () => {
  const f = setup(48000, new CallTones());
  let ready!: () => void;
  f.api.start.mockImplementation(() => new Promise<void>(resolve => { ready = resolve; }));
  const start = f.session.start();
  expect(f.rings).toHaveLength(1);
  const [ring] = f.rings;
  const { samples, sampleRate } = ring.buffer;
  const peak = (from: number, to: number) =>
    Math.max(...samples.slice(from * sampleRate, to * sampleRate).map(Math.abs));
  // Each chime climbs from low to high and leaves space at the loop boundary.
  for (const [group, root] of [130.81, 164.81, 196, 261.63].entries()) {
    for (const octave of [0, 1, 2]) {
      const start = Math.round((0.075 + group * 0.495 + octave * 0.155) * sampleRate);
      const hz = root * 2 ** octave;
      const window = samples.slice(start, start + sampleRate * 0.12);
      const component = (fn: (phase:number)=>number) => window.reduce(
        (sum:number, s:number, i:number) => sum + s * fn(2 * Math.PI * hz * i / sampleRate), 0,
      ) / window.length;
      expect(Math.hypot(component(Math.cos), component(Math.sin))).toBeGreaterThan(0.015);
    }
  }
  expect(peak(0, 2.5)).toBeLessThan(0.18);
  expect(peak(0, 0.05)).toBe(0);
  expect(peak(2.45, 2.5)).toBeLessThan(0.005);
  expect(ring.buffer.duration).toBeCloseTo(2.5);
  const gain = f.context.createGain.mock.results[0].value.gain;
  f.context.currentTime = 6;
  await vi.advanceTimersByTimeAsync(6000);
  expect(ring.stop).not.toHaveBeenCalled();
  expect(f.event).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'desktop.microphone' }));
  f.receive({ type: 'desktop.voice', state: 'ready' });
  ready();
  await start;
  expect(gain.cancelAndHoldAtTime).toHaveBeenCalledWith(6);
  expect(ring.stop).toHaveBeenCalledWith(6.015);
  ring.onended();
  f.receive({ type: 'desktop.voice', state: 'connecting' });
  f.receive({ type: 'desktop.voice', state: 'ready' });
  await vi.advanceTimersByTimeAsync(5000);
  expect(f.rings).toHaveLength(1);
  await f.session.stop(true);
  await f.session.stop(true);
  expect(f.api.stop).toHaveBeenCalledTimes(1);
  expect(f.context.createOscillator).toHaveBeenCalledTimes(2);
  expect(f.context.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(400);
  expect(f.context.close).toHaveBeenCalledTimes(1);
  expect(f.api.send).not.toHaveBeenCalled();
  expect(f.event).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'desktop.playback' }));
  expect(vi.getTimerCount()).toBe(0);
});

it('fades immediately on pickup without holding the mic or overlapping the first reply', async () => {
  const f = setup(48000, new CallTones());
  const startup = f.session.start();
  f.context.currentTime = 5;
  await startup;
  const [ring] = f.rings;
  expect(ring.stop.mock.calls[0][0]).toBeCloseTo(5.015);
  f.chunk('hello');
  expect(ring.stop).toHaveBeenCalledTimes(1);
  expect(ring.stop.mock.calls.at(-1)[0]).toBeLessThan(f.sources[0].start.mock.calls[0][0]);
  ring.onended();
  await f.session.stop();
});

it('cancels ringback immediately on cancelled dialing and never sounds on dictation or ordinary web calls', async () => {
  const tones = new CallTones();
  const f = setup(48000, tones);
  const pending = f.session.start();
  await f.session.stop(true);
  await pending;
  expect(f.rings[0].stop).toHaveBeenCalledWith(0.015);
  expect(f.context.close).toHaveBeenCalledTimes(1);
  for (const silentSetup of [() => setup(48000, tones, 'dictation'), () => setup()]) {
    const silent = silentSetup();
    await silent.session.start();
    await silent.session.stop(true);
    expect(silent.rings).toHaveLength(0);
    expect(silent.context.createOscillator).not.toHaveBeenCalled();
    expect(silent.context.close).toHaveBeenCalledTimes(1);
  }
  expect(vi.getTimerCount()).toBe(0);
});

it('clips the old hangup sound when redialing or changing scope', async () => {
  const tones = new CallTones();
  const first = setup(48000, tones);
  await first.session.start();
  await first.session.stop(true);
  const second = setup(48000, tones);
  await second.session.start();
  expect(first.context.close).toHaveBeenCalledTimes(1);
  await second.session.stop(true);
  tones.cancel();
  expect(second.context.close).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('reports speaking only for playing audio, through adjacent replies and interruptions', async () => {
  const f = setup(24000, new CallTones());
  await f.session.start();
  const speaking = () => f.event.mock.calls.filter(([e]) => e.type === 'desktop.playback').map(([e]) => e.speaking);
  f.chunk('one'); f.chunk('two');
  f.receive({ type: 'audio.done', responseId: 'one' });
  f.receive({ type: 'audio.done', responseId: 'two' });
  await vi.advanceTimersByTimeAsync(160);
  expect(speaking()).toEqual([]);
  f.context.currentTime = .5;
  await vi.advanceTimersByTimeAsync(160);
  expect(speaking()).toEqual([true]);
  f.context.currentTime = 1.2;
  f.sources[0].onended();
  await vi.advanceTimersByTimeAsync(160);
  expect(speaking()).toEqual([true]);
  f.context.currentTime = 2.2;
  f.sources[1].onended();
  expect(speaking()).toEqual([true, false]);
  f.chunk('three');
  f.context.currentTime = 2.8;
  await vi.advanceTimersByTimeAsync(160);
  f.session.interrupt();
  expect(speaking()).toEqual([true, false, true, false]);
  expect(f.api.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'desktop.playback' }));
  await f.session.stop();
});

it.each([-50, 15, 100])('plays Sophon at speed %+i with the same pitch and gain across PCM boundaries', async speed => {
  const f = await fixture(48000);
  const pcm = Int16Array.from({ length: 24000 }, (_, i) => Math.round(8192 * Math.sin(i * Math.PI / 60)));
  const expected = createSophonAudio(speed, 50)(Float32Array.from(pcm, value => value / 32768), true);
  expect(expected.length).toBe(Math.round(24000 / (1 + speed / 100)));
  // A 200 Hz tone stays near 200 Hz even when speaking twice as fast.
  const crossings = expected.filter((value, i) => value > 0 && expected[i - 1] <= 0).length;
  expect(Math.abs(crossings * 24000 / expected.length - 200)).toBeLessThan(8);
  expect(Math.max(...expected)).toBeCloseTo(0.375, 3);
  for (let i = 0; i < pcm.length; i += 480) {
    const audio = Buffer.from(pcm.buffer, i * 2, 960).toString('base64');
    f.receive({ type: 'audio.delta', responseId: 'r', audio, speed, loudness: 50 });
  }
  expect(f.sources.length).toBeGreaterThan(0);
  f.receive({ type: 'audio.done', responseId: 'r' });
  const samples = f.sources.flatMap(source => [...source.buffer.samples]);
  expect(samples.length).toBe(2 * expected.length);
  expect(expected.every((value, i) => value === samples[2 * i])).toBe(true);
  await f.session.stop();
});

it('plays a fast burst of two minutes of speech completely and acknowledges it once', async () => {
  const f = await fixture();
  for (let i = 0; i < 120; i++) f.chunk();
  f.receive({ type: 'audio.done', responseId: 'result' });
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.sources).toHaveLength(120);
  expect(f.api.send).not.toHaveBeenCalled();
  f.context.currentTime = f.sources[0].start.mock.calls[0][0] + 0.1;
  await vi.advanceTimersByTimeAsync(80);
  expect(f.api.send.mock.calls.map(([e]) => e.type)).toEqual(['playback.started']);
  for (const source of f.sources) { f.context.currentTime++; source.onended(); }
  expect(f.api.send.mock.calls.map(([e]) => e.type)).toEqual(['playback.started', 'playback.ended']);
  expect(f.api.send).toHaveBeenLastCalledWith({ type: 'playback.ended', responseId: 'result', playedMs: 120000 });
  expect(f.sources.every(source => !source.stop.mock.calls.length)).toBe(true);
  await f.session.stop();
});

it.each([24000, 44100, 48000])('starts desktop calls after 160 ms of PCM and keeps a jittered stream contiguous at %i Hz', async rate => {
  const f = setup(rate, new CallTones());
  await f.session.start();
  const packet = Buffer.alloc(960 * 2, 0x25).toString('base64');
  const intervals = [40, 40, 40, 40, 40, 100, 10, 10];
  for (let i = 0; i < 32; i++) {
    if (i) {
      const ms = intervals[i % intervals.length];
      f.context.currentTime += ms / 1000;
      await vi.advanceTimersByTimeAsync(ms);
    }
    f.chunk('adaptive', packet);
    if (i < 3) expect(f.sources).toHaveLength(0);
    if (i === 3) {
      expect(f.sources).toHaveLength(1);
      expect(f.sources[0].start.mock.calls[0][0]).toBeCloseTo(0.14, 8);
      expect(f.api.send).not.toHaveBeenCalled();
    }
  }
  f.receive({ type: 'audio.done', responseId: 'adaptive' });
  let end = 0.14;
  for (const source of f.sources) {
    expect(source.start.mock.calls[0][0]).toBeCloseTo(end, 8);
    end += source.buffer.duration;
    source.onended();
  }
  expect(end).toBeCloseTo(0.14 + 1.28, 8);
  expect(f.api.send.mock.calls.map(([e]) => e.type)).toEqual(['playback.started', 'playback.ended']);
  expect(f.api.send).toHaveBeenLastCalledWith({ type: 'playback.ended', responseId: 'adaptive', playedMs: 1280 });
  await f.session.stop();
});

it.each(['web', 'dictation'] as const)('does not use desktop adaptive playback in %s', async kind => {
  const f = kind === 'web' ? setup() : setup(24000, new CallTones(), 'dictation');
  await f.session.start();
  f.chunk('reply', Buffer.alloc(24000 * 2 * 0.16).toString('base64'));
  expect(f.sources).toHaveLength(0);
  f.receive({ type: 'audio.done', responseId: 'reply' });
  expect(f.sources).toHaveLength(kind === 'web' ? 1 : 0);
  await f.session.stop();
});

it('keeps speech continuous when 40 ms packets arrive with network jitter', async () => {
  const f = await fixture();
  const audio = Buffer.alloc(960 * 2, 0x25).toString('base64');
  for (let i = 0; i < 30; i++) {
    f.context.currentTime = i * 0.04 + (i % 5 === 2 ? 0.07 : i % 5 === 3 ? 0.04 : 0);
    f.chunk('jitter', audio);
  }
  f.receive({ type: 'audio.done', responseId: 'jitter' });
  for (let i = 1; i < f.sources.length; i++) {
    const previous = f.sources[i - 1];
    expect(f.sources[i].start.mock.calls[0][0]).toBeCloseTo(previous.start.mock.calls[0][0] + previous.buffer.duration, 9);
  }
  expect(f.sources.reduce((sum, source) => sum + source.buffer.duration, 0)).toBeCloseTo(1.2, 9);
  await f.session.stop();
});

it('prebuffers each response, flushes short speech, and clears audio that has not reached the speaker', async () => {
  const f = await fixture();
  const audio = Buffer.alloc(960 * 2, 0x25).toString('base64');
  f.chunk('cancelled', audio);
  expect(f.sources).toHaveLength(0);
  f.session.interrupt();
  expect(f.api.send.mock.calls).toEqual([
    [{ type: 'response.cancel', reason: 'manual_stop' }],
    [{ type: 'playback.cancelled', responseId: 'cancelled', reason: 'manual_stop', playedMs: 0 }],
  ]);
  f.chunk('cancelled', audio);
  f.receive({ type: 'audio.done', responseId: 'cancelled' });
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.sources).toHaveLength(0);
  f.receive({ type: 'response.started', origin: 'model', responseId: 'short' });
  f.chunk('short', audio);
  expect(f.sources).toHaveLength(0);
  f.receive({ type: 'audio.done', responseId: 'short' });
  expect(f.sources).toHaveLength(1);
  const presentation = f.event.mock.calls.filter(([event]) => event.type === 'desktop.presentation').at(-1)![0].presentation;
  expect(presentation.messages[0].streaming).toBe(true);
  expect(f.api.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'playback.ended' }));
  f.sources[0].onended();
  expect(f.api.send).toHaveBeenCalledWith({ type: 'playback.ended', responseId: 'short', playedMs: 40 });
  f.chunk('next', audio);
  expect(f.sources).toHaveLength(1);
  await f.session.stop();
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.sources).toHaveLength(1);
});

it.each([44100, 48000])('resamples the entire response continuously to the %i Hz speaker clock', async rate => {
  const f = await fixture(rate);
  const pcm = Buffer.alloc(24003 * 2);
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(Math.sin(i * 0.017) * 16000), i * 2);
  for (let offset = 0; offset < pcm.length; offset += 1920) f.chunk('resampled', pcm.subarray(offset, offset + 1920).toString('base64'));
  f.receive({ type: 'audio.done', responseId: 'resampled' });
  expect(f.sources.every(source => source.buffer.sampleRate === rate)).toBe(true);
  const actual = f.sources.flatMap(source => Array.from(source.buffer.samples as Float32Array));
  expect(actual).toHaveLength(Math.round(pcm.length / 2 * rate / 24000));
  for (let i = 0; i < actual.length; i++) {
    const position = i * 24000 / rate, before = Math.floor(position), fraction = position - before;
    const after = Math.min(pcm.length / 2 - 1, before + 1);
    const expected = (pcm.readInt16LE(before * 2) * (1 - fraction) + pcm.readInt16LE(after * 2) * fraction) / 32768;
    if (Math.abs(actual[i] - expected) > 1e-6) throw new Error(`Discontinuity at sample ${i}: ${actual[i]} vs ${expected}`);
  }
  await f.session.stop();
});

it('interrupts queued long speech, ignores late chunks, and can play a new response', async () => {
  const f = await fixture();
  for (let i = 0; i < 90; i++) f.chunk();
  f.context.currentTime = f.sources[2].start.mock.calls[0][0] + 0.3336;
  f.session.interrupt();
  expect(f.api.send).toHaveBeenCalledWith({ type: 'playback.cancelled', responseId: 'result', reason: 'manual_stop', playedMs: 2334 });
  expect(f.sources.every(source => source.stop.mock.calls.length === 1)).toBe(true);
  f.chunk(); f.receive({ type: 'audio.done', responseId: 'result' });
  expect(f.sources).toHaveLength(90);
  for (const source of f.sources) source.onended();
  f.chunk('next'); f.receive({ type: 'audio.done', responseId: 'next' });
  f.sources.at(-1).onended();
  expect(f.api.send).toHaveBeenCalledWith({ type: 'playback.ended', responseId: 'next', playedMs: 1000 });
  await f.session.stop();
});

it('excludes buffering gaps and queued audio from interrupted playback progress', async () => {
  const f = await fixture();
  f.chunk();
  f.context.currentTime = 1.5;
  f.sources[0].onended();
  f.context.currentTime = 4;
  f.chunk();
  f.chunk('queued');
  f.context.currentTime = f.sources[1].start.mock.calls[0][0] + 0.25;
  f.receive({ type: 'playback.clear', reason: 'speech_interruption' });
  expect(f.api.send.mock.calls.slice(-2)).toEqual([
    [{ type: 'playback.cancelled', responseId: 'result', reason: 'speech_interruption', playedMs: 1250 }],
    [{ type: 'playback.cancelled', responseId: 'queued', reason: 'speech_interruption', playedMs: 0 }],
  ]);
  await f.session.stop();
});

it('bounds buffered PCM, reports an overflow once, and releases memory for subsequent speech', async () => {
  const f = await fixture();
  for (let i = 0; i < 750; i++) f.chunk();
  expect(f.api.send.mock.calls).toEqual([[{ type: 'playback.cancelled', responseId: 'result', reason: 'playback_overflow', playedMs: 0 }]]);
  expect(f.event).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringContaining('完整结果') }));
  for (const source of f.sources) source.onended();
  f.chunk('next'); f.receive({ type: 'audio.done', responseId: 'next' });
  f.sources.at(-1).onended();
  expect(f.api.send).toHaveBeenCalledWith({ type: 'playback.ended', responseId: 'next', playedMs: 1000 });
  await f.session.stop();
});

it('forwards live text to the chat projection and releases the next bubble only on speaker completion', async () => {
  const f = await fixture();
  const presentation = () => f.event.mock.calls.map(([event]) => event).filter(event => event.type === 'desktop.presentation').at(-1).presentation;
  f.receive({ type: 'response.started', origin: 'model', responseId: 'config' });
  f.receive({ type: 'transcript.delta', role: 'assistant', responseId: 'config', content: '电脑配置的第一段' });
  expect(presentation().messages[0].text).toBe('电脑配');
  f.chunk('config');
  f.receive({ type: 'task.output.delta', taskId: 'memory', content: '内存实时读数' });
  f.receive({ type: 'audio.done', responseId: 'config' });
  expect(presentation().messages[1].visible).toBe(false);
  f.context.currentTime = 0.5;
  await vi.advanceTimersByTimeAsync(500);
  expect(presentation().messages[0].text.length).toBeGreaterThan(3);
  expect(presentation().messages[1].visible).toBe(false);
  f.context.currentTime = 1.1; f.sources[0].onended();
  expect(presentation().messages[1].visible).toBe(true);
  f.receive({ type: 'playback.clear', reason: 'user_interruption' });
  expect(presentation().messages[1].streaming).toBe(false);
  expect(f.api.send.mock.calls.some(([event]) => ['response.cancel', 'input_audio_mute.commit'].includes(event.type))).toBe(false);
  await f.session.stop();
});
