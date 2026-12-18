import { afterEach, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { VoiceSession } from '../desktop/renderer/voice/session';
import { useVoice } from '../desktop/renderer/voice/use-voice';
import type { VoiceAction, VoiceEvent } from '../desktop/shared/voice';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function microphone(send: (event: VoiceEvent) => Promise<boolean>) {
  vi.useFakeTimers();
  const port = new EventTarget();
  vi.stubGlobal('AudioWorkletNode', class { port = port; connect() {} disconnect() {} });
  vi.stubGlobal('AudioContext', class {
    currentTime = 0; sampleRate = 16000; destination = {};
    audioWorklet = { addModule: async () => {} };
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    async resume() {} async close() {}
  });
  const track = Object.assign(new EventTarget(), { stop() {} });
  const media = { getTracks: () => [track], getAudioTracks: () => [track] };
  vi.stubGlobal('navigator', { mediaDevices: Object.assign(new EventTarget(), { getUserMedia: async () => media }) });
  let listener: ((event: VoiceEvent) => void) | undefined;
  const api = { send, start: vi.fn(async () => { listener?.({ type: 'desktop.voice', state: 'ready' }); }),
    stop: vi.fn(async () => { listener?.({ type: 'desktop.voice', state: 'stopped' }); }),
    onEvent: (callback: (event: VoiceEvent) => void) => { listener = callback; return () => { listener = undefined; }; } };
  const frame = (value: number) => port.dispatchEvent(new MessageEvent('message', {
    data: { type: 'samples', samples: new Float32Array(128).fill(value).buffer },
  }));
  return { api, frame, receive: (event: VoiceEvent) => listener?.(event) };
}

async function capture(send: (event: VoiceEvent) => Promise<boolean>) {
  const mic = microphone(send), onEvent = vi.fn();
  const session = new VoiceSession(mic.api, onEvent);
  await session.start();
  await vi.advanceTimersByTimeAsync(0);
  return { ...mic, session, onEvent };
}

function pendingStartup() {
  const mic = microphone(vi.fn(async () => true));
  const warmup = vi.fn(), terminate = vi.fn();
  let localReady!: () => void;
  vi.stubGlobal('Worker', class {
    onmessage!: (event: { data: object }) => void;
    postMessage = warmup;
    terminate = terminate;
    constructor() { localReady = () => this.onmessage({ data: {} }); }
  });
  let connected!: () => void, reject!: (error: Error) => void;
  const start = vi.fn(async () => {
    await new Promise<void>((resolve, fail) => { connected = resolve; reject = fail; });
    mic.receive({ type: 'desktop.voice', state: 'ready' });
  });
  const api = { ...mic.api, localActivity: true, start };
  const getMicrophone = vi.spyOn(navigator.mediaDevices, 'getUserMedia');
  const onEvent = vi.fn(), session = new VoiceSession(api, onEvent);
  return { session, api, warmup, terminate, getMicrophone, onEvent,
    finishWarmup: () => localReady(), connect: () => connected(), fail: () => reject(new Error('握手失败')) };
}

it.each(['provider', 'detector'])('starts connection and warmup together when %s becomes ready first', async first => {
  const f = pendingStartup();
  const starting = f.session.start();
  expect(f.api.start).toHaveBeenCalledOnce();
  expect(f.warmup).toHaveBeenCalledWith({ audio: '', reset: true });
  const [early, late] = first === 'provider' ? [f.connect, f.finishWarmup] : [f.finishWarmup, f.connect];
  early();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.getMicrophone).not.toHaveBeenCalled();
  expect(f.onEvent).not.toHaveBeenCalledWith({ type: 'desktop.voice', state: 'ready' });
  late();
  await starting;
  expect(f.getMicrophone).toHaveBeenCalledOnce();
  expect(f.onEvent).toHaveBeenCalledWith({ type: 'desktop.voice', state: 'ready' });
  await f.session.stop();
});

it('closes the warming detector on connection failure and releases both resources on cancellation', async () => {
  const f = pendingStartup();
  const first = f.session.start();
  f.fail();
  await expect(first).rejects.toThrow('握手失败');
  expect(f.terminate).toHaveBeenCalledTimes(1);
  expect(f.api.stop).toHaveBeenCalledTimes(1);
  const second = f.session.start();
  f.connect();
  await vi.advanceTimersByTimeAsync(0);
  await f.session.stop();
  await second;
  const third = f.session.start();
  f.finishWarmup();
  await f.session.stop();
  f.connect();
  await third;
  expect(f.terminate).toHaveBeenCalledTimes(3);
  expect(f.api.stop).toHaveBeenCalledTimes(3);
  expect(f.getMicrophone).not.toHaveBeenCalled();
  expect(f.onEvent).not.toHaveBeenCalledWith({ type: 'desktop.voice', state: 'ready' });
});

it.each([[0, false], [60, false], [120, false], [120, true], [1500, false]] as const)(
  'preserves microphone PCM with a %i ms IPC delay (every packet: %s)', async (delay, everyPacket) => {
  const delivered: Buffer[] = [];
  const mic = await capture(async event => {
    if (event.type === 'input_audio_buffer.append') {
      if (delay && (!delivered.length || everyPacket)) await new Promise(resolve => setTimeout(resolve, delay));
      delivered.push(Buffer.from(String(event.audio), 'base64'));
    }
    return true;
  });
  const frameCount = delay >= 1000 ? 225 : 50;
  const expected = Buffer.alloc(frameCount * 128 * 2);
  for (let i = 0; i < frameCount; i++) {
    const amplitude = (i + 1) / 256;
    mic.frame(amplitude);
    for (let j = 0; j < 128; j++) expected.writeInt16LE(Math.trunc(amplitude * 0x7fff), (i * 128 + j) * 2);
    await vi.advanceTimersByTimeAsync(8);
  }
  // The final backlog can need one reply to release it and another to acknowledge it.
  await vi.advanceTimersByTimeAsync(2 * delay + 40);
  await mic.session.stop();
  const pcm = Buffer.concat(delivered);
  expect(pcm.byteLength / 2).toBe(expected.byteLength / 2);
  expect(pcm.equals(expected)).toBe(true);
});

it('keeps up with microphone capture when local detection and IPC overlap under load', async () => {
  const delivered: Buffer[] = [];
  let inFlight = 0, maxInFlight = 0;
  const mic = microphone(async event => {
    if (event.type !== 'input_audio_buffer.append') return true;
    maxInFlight = Math.max(maxInFlight, ++inFlight);
    await new Promise(resolve => setTimeout(resolve, 120));
    inFlight--;
    delivered.push(Buffer.from(String(event.audio), 'base64'));
    return true;
  });
  vi.stubGlobal('Worker', class {
    onmessage!: (event: { data: object }) => void;
    postMessage({ audio }: {audio: string}) {
      const done = () => this.onmessage({ data: { started: false, speaking: false, barge: false, quietFrames: 0 } });
      if (audio) setTimeout(done, 80);
      else done();
    }
    terminate() {}
  });
  const onEvent = vi.fn();
  const session = new VoiceSession({ ...mic.api, localActivity: true }, onEvent);
  await session.start();
  await vi.advanceTimersByTimeAsync(0);
  try {
    // Neither stage by itself falls behind a 160 ms backlog packet. Serial
    // processing, however, used to fill the entire five-second buffer here.
    const expected = Buffer.alloc(30 * 16000 * 2);
    for (let frame = 0; frame < 30 * 125; frame++) {
      const value = (frame % 127 + 1) / 128;
      mic.frame(value);
      for (let i = 0; i < 128; i++) expected.writeInt16LE(Math.trunc(value * 0x7fff), (frame * 128 + i) * 2);
      await vi.advanceTimersByTimeAsync(8);
    }
    await vi.advanceTimersByTimeAsync(800);
    expect(onEvent).not.toHaveBeenCalledWith({ type: 'desktop.microphone', state: 'backpressure' });
    expect(maxInFlight).toBe(1);
    expect(Buffer.concat(delivered).equals(expected)).toBe(true);
  } finally { await session.stop(); }
});

it('retries a declined packet together with later PCM, preserving each sample once', async () => {
  const accepted: number[] = [];
  let attempts = 0;
  const mic = await capture(async event => {
    if (event.type !== 'input_audio_buffer.append') return true;
    if (++attempts === 1) return false;
    const pcm = Buffer.from(String(event.audio), 'base64');
    for (let offset = 0; offset < pcm.length; offset += 2) accepted.push(pcm.readInt16LE(offset));
    return true;
  });
  for (let i = 0; i < 10; i++) { mic.frame(i < 5 ? 0.25 : 0.5); await vi.advanceTimersByTimeAsync(8); }
  await vi.advanceTimersByTimeAsync(40);
  expect(accepted).toEqual([...Array(640).fill(8191), ...Array(640).fill(16383)]);
  await mic.session.stop();
});

it('delivers the last microphone samples before finishing dictation and discards subsequent input', async () => {
  const audio: Buffer[] = [];
  const mic = microphone(async event => {
    await new Promise(resolve => setTimeout(resolve, 60));
    audio.push(Buffer.from(String(event.audio), 'base64'));
    return true;
  });
  const api = { ...mic.api, finishDictation: vi.fn(async () => '记在草稿里') };
  const session = new VoiceSession(api, () => {}, 'scene', 'dictation');
  await session.start();
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 6; i++) mic.frame(0.25);
  const done = session.finishDictation();
  mic.frame(0.5);
  expect(api.finishDictation).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(140);
  await expect(done).resolves.toBe('记在草稿里');
  expect(audio.map(packet => packet.length / 2)).toEqual([640, 640]);
  expect(audio[1].readInt16LE(127 * 2)).toBe(8191);
  expect(audio[1].subarray(128 * 2).every(value => value === 0)).toBe(true);
  await session.stop();
});

it('fails a finishing dictation within ten seconds when the last audio cannot be sent', async () => {
  const mic = microphone(async () => false);
  const api = { ...mic.api, finishDictation: vi.fn(async () => '残缺的草稿') };
  const session = new VoiceSession(api, () => {}, 'scene', 'dictation');
  try {
    await session.start();
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 6; i++) mic.frame(0.25);
    const rejected = vi.fn();
    const finishing = session.finishDictation().catch(rejected);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(rejected).toHaveBeenCalledWith(expect.any(Error));
    expect(api.finishDictation).not.toHaveBeenCalled();
    await finishing;
  } finally { await session.stop(); }
});

it('discards a late dictation result after cancelling the recording', async () => {
  const mic = microphone(async () => true);
  let resolve!: (value: string) => void;
  const api = { ...mic.api, finishDictation: vi.fn(() => new Promise<string>(done => { resolve = done; })) };
  const dictated = vi.fn();
  let command!: (action: VoiceAction) => void;
  function VoiceControls() { command = useVoice(api, 'fixture', true, 'scene', dictated).command; return null; }
  renderToStaticMarkup(createElement(VoiceControls));
  command('dictate');
  await vi.advanceTimersByTimeAsync(0);
  command('finish-dictation');
  command('finish-dictation');
  await vi.advanceTimersByTimeAsync(0);
  expect(api.finishDictation).toHaveBeenCalledTimes(1);
  command('stop');
  resolve('这句已取消');
  await vi.advanceTimersByTimeAsync(0);
  expect(dictated).not.toHaveBeenCalled();
  expect(api.stop).toHaveBeenCalledTimes(1);
});

it.each(['mute', 'disconnect', 'redial'])('discards queued audio across %s including a pending refusal', async boundary => {
  let decline!: (value: boolean) => void;
  const attempts: number[] = [];
  const mic = await capture(async event => {
    if (event.type !== 'input_audio_buffer.append') return true;
    attempts.push(Buffer.from(String(event.audio), 'base64').readInt16LE());
    if (attempts.length === 1) return new Promise<boolean>(resolve => { decline = resolve; });
    return true;
  });
  for (let i = 0; i < 10; i++) mic.frame(0.25);
  if (boundary === 'mute') { mic.session.mute(true); mic.session.mute(false); }
  else if (boundary === 'disconnect') mic.receive({ type: 'desktop.voice', state: 'stopped' });
  else {
    await mic.session.stop();
    await mic.session.start();
    await vi.advanceTimersByTimeAsync(0);
  }
  for (let i = 0; i < 5; i++) mic.frame(0.5);
  decline(false);
  await vi.advanceTimersByTimeAsync(120);
  expect(attempts).toEqual(boundary === 'disconnect' ? [8191] : [8191, 16383]);
  await mic.session.stop();
});

it('pauses live input at capacity, drains the accepted PCM and resumes on the same call', async () => {
  let blocked = true;
  const accepted: Buffer[] = [];
  const mic = await capture(async event => {
    if (event.type !== 'input_audio_buffer.append') return true;
    if (blocked) return false;
    accepted.push(Buffer.from(String(event.audio), 'base64'));
    return true;
  });
  const states = () => mic.onEvent.mock.calls.map(([event]) => event)
    .filter(event => event.type === 'desktop.microphone').map(event => event.state);
  try {
    for (let i = 0; i < 750 && !states().includes('backpressure'); i++) {
      mic.frame(0.25);
      await vi.advanceTimersByTimeAsync(8);
    }
    expect(states().at(-1)).toBe('backpressure');
    for (let i = 0; i < 25; i++) { mic.frame(0.75); await vi.advanceTimersByTimeAsync(8); }
    expect(mic.api.stop).not.toHaveBeenCalled();
    expect(accepted).toHaveLength(0);
    blocked = false;
    await vi.advanceTimersByTimeAsync(400);
    expect(states().at(-1)).toBe('ready');
    for (let i = 0; i < 5; i++) { mic.frame(0.5); await vi.advanceTimersByTimeAsync(8); }
    const backlogSamples = 16000 * 5;
    const expected = Buffer.alloc((backlogSamples + 640) * 2);
    for (let i = 0; i < expected.length / 2; i++) expected.writeInt16LE(i < backlogSamples ? 8191 : 16383, i * 2);
    expect(Buffer.concat(accepted).equals(expected)).toBe(true);
    expect(mic.api.start).toHaveBeenCalledOnce();
    expect(mic.api.stop).not.toHaveBeenCalled();
  } finally { await mic.session.stop(); }
});

it('does not return a dictation draft that lost input to a full buffer', async () => {
  let blocked = true;
  const mic = microphone(async () => !blocked);
  const api = { ...mic.api, finishDictation: vi.fn(async () => '残缺的草稿') };
  const session = new VoiceSession(api, () => {}, 'scene', 'dictation');
  try {
    await session.start();
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 750; i++) { mic.frame(0.25); await vi.advanceTimersByTimeAsync(8); }
    blocked = false;
    await vi.advanceTimersByTimeAsync(400);
    await expect(session.finishDictation()).rejects.toThrow();
    expect(api.finishDictation).not.toHaveBeenCalled();
  } finally { await session.stop(); }
});

it('can mute during a backpressure pause and resume with only fresh microphone input', async () => {
  let blocked = true;
  const accepted: Buffer[] = [];
  const mic = await capture(async event => {
    if (event.type !== 'input_audio_buffer.append') return true;
    if (blocked) return false;
    accepted.push(Buffer.from(String(event.audio), 'base64'));
    return true;
  });
  try {
    for (let i = 0; i < 750; i++) { mic.frame(0.25); await vi.advanceTimersByTimeAsync(8); }
    expect(mic.onEvent).toHaveBeenCalledWith({ type: 'desktop.microphone', state: 'backpressure' });
    mic.session.mute(true);
    blocked = false;
    await vi.advanceTimersByTimeAsync(400);
    mic.session.mute(false);
    for (let i = 0; i < 5; i++) { mic.frame(0.5); await vi.advanceTimersByTimeAsync(8); }
    const expected = Buffer.alloc(640 * 2);
    for (let i = 0; i < expected.length; i += 2) expected.writeInt16LE(16383, i);
    expect(Buffer.concat(accepted).equals(expected)).toBe(true);
    expect(mic.onEvent.mock.calls.map(([event]) => event).filter(event => event.type === 'desktop.microphone').at(-1)?.state).toBe('ready');
    expect(mic.api.stop).not.toHaveBeenCalled();
  } finally { await mic.session.stop(); }
});

it('reports an IPC failure without repeating a packet whose acceptance is unknown', async () => {
  const send = vi.fn(async () => { throw new Error('IPC unavailable'); });
  const mic = await capture(send);
  for (let i = 0; i < 15; i++) { mic.frame(0.5); await vi.advanceTimersByTimeAsync(8); }
  expect(send).toHaveBeenCalledTimes(1);
  expect(mic.onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'desktop.voice', state: 'error', message: expect.stringContaining('发送失败') }));
  expect(mic.api.stop).toHaveBeenCalledTimes(1);
});

it('allows the voice control to start a new call immediately after microphone delivery fails', async () => {
  const send = vi.fn(async () => true).mockRejectedValueOnce(new Error('IPC unavailable'));
  const mic = microphone(send);
  let command!: (action: VoiceAction) => void;
  function VoiceControls() {
    command = useVoice(mic.api, 'fixture', true).command;
    return null;
  }
  renderToStaticMarkup(createElement(VoiceControls));
  for (let call = 0; call < 2; call++) {
    command('start');
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 5; i++) mic.frame(0.25);
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(mic.api.start).toHaveBeenCalledTimes(2);
  expect(mic.api.stop).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(2);
  command('stop');
  expect(mic.api.stop).toHaveBeenCalledTimes(2);
});
