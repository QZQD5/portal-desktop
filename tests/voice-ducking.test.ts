import { afterEach, expect, it, vi } from 'vitest';
import { VoiceSession } from '../desktop/renderer/voice/session';
import { CallTones } from '../desktop/renderer/voice/call-tones';
import type { VoiceActivity } from '../desktop/renderer/voice/activity';
import type { VoiceEvent } from '../desktop/shared/voice';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const onset = { started: true, speaking: true, barge: false, quietFrames: 0 };
const quiet = { started: false, speaking: false, barge: false, quietFrames: 10 };
const started = { type: 'desktop.speech-started' };

async function call(kind: 'desktop' | 'dictation' | 'web' = 'desktop') {
  vi.useFakeTimers();
  const devices = Object.assign(new EventTarget(), { getUserMedia: async () => ({
    getTracks: () => [], getAudioTracks: () => [new EventTarget()],
  }) });
  vi.stubGlobal('navigator', { mediaDevices: devices });
  const nodes: any[] = [];
  const context = {
    sampleRate: 16000, state: 'running', currentTime: 0, destination: {}, resume: vi.fn(), close: async () => {},
    audioWorklet: { addModule: async () => {} },
    createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
    createGain: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn(),
      gain: { cancelAndHoldAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() } })),
    createBuffer: (_: number, length: number, rate: number) => ({ duration: length / rate, copyToChannel() {} }),
    createBufferSource() {
      const node = { start: vi.fn(), stop: vi.fn(), connect: vi.fn(), disconnect: vi.fn() };
      nodes.push(node);
      return node;
    },
  };
  vi.stubGlobal('AudioContext', function () { return context; });
  const ports: EventTarget[] = [];
  vi.stubGlobal('AudioWorkletNode', class {
    port = new EventTarget();
    constructor() { ports.push(this.port); }
    connect() {}
    disconnect() {}
  });
  let report!: (result: VoiceActivity) => void;
  const analyzed: {audio:string; reset:boolean}[] = [];
  vi.stubGlobal('Worker', class {
    onmessage!: (event: { data: VoiceActivity }) => void;
    constructor() { report = data => this.onmessage({ data }); }
    postMessage(packet: {audio:string; reset:boolean}) {
      if (packet.audio) analyzed.push(packet);
      else report(quiet);
    }
    terminate() {}
  });
  let receive!: (event: VoiceEvent) => void;
  const send = vi.fn(async (_event: VoiceEvent) => true);
  const event = vi.fn();
  const session = new VoiceSession({
    localActivity: true, start: async () => {}, stop: async () => {}, send,
    onEvent: listener => { receive = listener; return () => {}; },
  }, event, '', kind === 'dictation' ? 'dictation' : undefined, kind === 'web' ? undefined : new CallTones());
  await session.start();
  await vi.advanceTimersByTimeAsync(0);
  const frame = (value = 0) => ports.at(-1)!.dispatchEvent(new MessageEvent('message', {
    data: { type: 'samples', samples: new Float32Array(640).fill(value).buffer },
  }));
  const activity = async (value: VoiceActivity) => { frame(); report(value); await vi.advanceTimersByTimeAsync(0); };
  const play = (id: string) => receive({
    type: 'audio.delta', responseId: id, sampleRate: 16000, audio: Buffer.alloc(32000).toString('base64'),
  });
  return { context, nodes, devices, session, frame, report, send, activity, play, receive, event, analyzed };
}

it('detects speech while an earlier send is refused without replaying Silero or reordering PCM', async () => {
  const f = await call();
  try {
    f.send.mockResolvedValueOnce(false);
    await f.activity(quiet);
    f.frame(0.25);
    f.report(onset);
    await vi.advanceTimersByTimeAsync(0);
    f.frame(0.5);
    expect(f.analyzed.map(packet => packet.reset)).toEqual([true, false]);
    expect(f.event).toHaveBeenCalledWith(started);
    expect(f.send).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(40);
    expect(f.analyzed.map(packet => packet.reset)).toEqual([true, false, false]);
    f.report(quiet);
    await vi.advanceTimersByTimeAsync(0);
    const output = f.send.mock.calls.map(([packet]) => packet);
    expect(output.map(packet => packet.audio)).toEqual([0, 0, 1, 2].map(i => f.analyzed[i].audio));
    expect(output.map(packet => packet.localActivity)).toEqual([quiet, quiet, onset, quiet]);
  } finally { await f.session.stop(); }
});

it('drops a staged onset and its audio on mute before the in-flight acknowledgement arrives', async () => {
  const f = await call();
  try {
    let decline!: (sent:boolean) => void;
    f.send.mockImplementationOnce(() => new Promise<boolean>(resolve => {decline = resolve;}));
    await f.activity(quiet);
    f.frame(0.5);
    expect(f.analyzed.map(packet => packet.reset)).toEqual([true, false]);
    f.session.mute(true);
    f.session.mute(false);
    f.frame(0.25);
    f.report(onset);
    decline(false);
    await vi.advanceTimersByTimeAsync(0);
    f.report(quiet);
    await vi.advanceTimersByTimeAsync(50);
    expect(f.event).not.toHaveBeenCalledWith(started);
    expect(f.analyzed.map(packet => packet.reset)).toEqual([true, false, true]);
    const audio = f.send.mock.calls.map(([packet]) => packet.audio).filter(Boolean);
    expect(audio).toEqual([f.analyzed[0].audio, f.analyzed[2].audio]);
  } finally { await f.session.stop(); }
});

it('ducks only desktop replies during a short acknowledgement, without cancelling or replaying audio', async () => {
  const f = await call();
  const [ring, reply] = f.context.createGain.mock.results.map(r => r.value);
  f.play('one');
  f.receive({ type: 'audio.done', responseId: 'one' });
  expect(f.nodes[0].connect).toHaveBeenCalledWith(ring);
  const audio = f.nodes[1];
  expect(audio.connect).toHaveBeenCalledWith(reply);
  expect(reply.connect).toHaveBeenCalledWith(f.context.destination);
  f.context.currentTime = 0.1;
  await f.activity(onset);
  expect(f.event).toHaveBeenCalledWith(started);
  expect(reply.gain.cancelAndHoldAtTime).toHaveBeenCalledWith(0.1);
  expect(reply.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0.4, 0.14);
  await f.activity({ ...onset, started: false });
  f.context.currentTime = 0.5;
  await f.activity(quiet);
  expect(reply.gain.linearRampToValueAtTime.mock.calls).toEqual([[0.4, 0.14], [1, 0.62]]);
  expect(audio.stop).not.toHaveBeenCalled();
  expect(audio.start).toHaveBeenCalledOnce();
  f.context.currentTime = 1.1;
  audio.onended();
  expect(f.send.mock.calls.map(([e]) => e.type).filter(type => type.startsWith('playback.')))
    .toEqual(['playback.started', 'playback.ended']);
  expect(f.send).toHaveBeenCalledWith(expect.objectContaining({
    type: 'playback.ended', responseId: 'one', speechDuringPlayback: true,
  }));
  await f.session.stop();
  expect(reply.disconnect).toHaveBeenCalledOnce();
});

it.each(['queued', 'playing', 'suspended', 'after'] as const)(
  'reports an onset only inside a running output segment on interruption (%s)', async phase => {
    const f = await call();
    f.play('one');
    const audio = f.nodes[1];
    const from = audio.start.mock.calls[0][0];
    f.context.currentTime = phase === 'queued' ? 0 : from + (phase === 'after' ? audio.buffer.duration + 1 : 0.1);
    if (phase === 'suspended') f.context.state = 'suspended';
    await f.activity(onset);
    f.session.clear('speech_interruption');
    const receipt = f.send.mock.calls.find(([e]) => e.type === 'playback.cancelled')![0];
    expect(receipt.speechDuringPlayback).toBe(phase === 'playing' ? true : undefined);
    await f.session.stop();
  },
);

it('reports speech before sending the input even without active audio and ignores old detector results', async () => {
  const f = await call();
  const reply = f.context.createGain.mock.results[1].value;
  const levels = () => reply.gain.linearRampToValueAtTime.mock.calls.map(([value]: number[]) => value);
  await f.activity(onset);
  expect(f.event.mock.invocationCallOrder[f.event.mock.calls.findIndex(([e]) => e.type === started.type)])
    .toBeLessThan(f.send.mock.invocationCallOrder[0]);
  expect(reply.gain.linearRampToValueAtTime).not.toHaveBeenCalled();
  f.event.mockClear();
  f.play('one');
  f.frame();
  f.session.mute(true);
  f.session.mute(false);
  f.report(onset);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.event).not.toHaveBeenCalledWith(started);
  expect(reply.gain.linearRampToValueAtTime).not.toHaveBeenCalled();
  await f.activity(onset);
  f.event.mockClear();
  f.frame();
  f.devices.dispatchEvent(new Event('devicechange'));
  await vi.advanceTimersByTimeAsync(300);
  f.report(onset);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.event).not.toHaveBeenCalledWith(started);
  expect(levels()).toEqual([0.4, 1]);
  await f.activity(onset);
  expect(f.event).toHaveBeenCalledWith(started);
  f.receive({ type: 'playback.clear', reason: 'speech_interruption' });
  expect(levels()).toEqual([0.4, 1, 0.4, 1]);
  await f.session.stop();
});

it('restores volume on mute and cannot touch the next call after hanging up mid-analysis', async () => {
  const first = await call();
  first.play('one');
  await first.activity(onset);
  first.session.mute(true);
  const gain = first.context.createGain.mock.results[1].value.gain;
  expect(gain.linearRampToValueAtTime).toHaveBeenLastCalledWith(1, 0.12);
  first.session.mute(false);
  first.event.mockClear();
  first.frame();
  await first.session.stop();
  const next = await call();
  next.play('two');
  first.report(onset);
  await vi.advanceTimersByTimeAsync(0);
  expect(first.event).not.toHaveBeenCalledWith(started);
  expect(next.event).not.toHaveBeenCalledWith(started);
  expect(next.context.createGain.mock.results[1].value.gain.linearRampToValueAtTime).not.toHaveBeenCalled();
  await next.session.stop();
});

it.each(['dictation', 'web'] as const)('leaves %s capture and output alone', async kind => {
  const f = await call(kind);
  await f.activity(onset);
  expect(f.event).not.toHaveBeenCalledWith(started);
  expect(f.context.createGain).not.toHaveBeenCalled();
  await f.session.stop();
});
