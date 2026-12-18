import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { isVoiceState, type VoiceAction, type VoiceEvent } from '../desktop/shared/voice';
import { CallFarewell } from '../desktop/renderer/voice/call-farewell';
import { useVoice } from '../desktop/renderer/voice/use-voice';

const sessions = vi.hoisted(() => [] as {
  send: (event: VoiceEvent) => void; stop: ReturnType<typeof vi.fn>; interrupt: ReturnType<typeof vi.fn>;
}[]);
vi.mock('../desktop/renderer/voice/session', () => ({
  VoiceSession: class {
    constructor(_api: unknown, send: (event: VoiceEvent) => void) { sessions.push({ send, stop: this.stop, interrupt: this.interrupt }); }
    start = vi.fn().mockResolvedValue(undefined);
    stop = vi.fn().mockResolvedValue(undefined);
    interrupt = vi.fn();
    mute() {}
  },
}));

beforeEach(() => { vi.useFakeTimers(); sessions.length = 0; });
afterEach(() => { vi.useRealTimers(); });

const ready = { type: 'desktop.voice', state: 'ready' };
const mic = { type: 'desktop.microphone', state: 'ready' };
const turn = { turnId: 'user-1', origin: 'model', responseId: 'response-1' };
const user = { type: 'transcript.final', role: 'user', content: '嗯，拜拜。', turnId: turn.turnId };
const started = { type: 'response.started', ...turn };
const replied = { type: 'transcript.final', role: 'assistant', content: '好呀，回头见！', ...turn };
const played = { type: 'playback.ended', playedMs: 750, ...turn };

function fixture() {
  const show = vi.fn(), hangUp = vi.fn();
  const farewell = new CallFarewell(show, hangUp);
  const send = (...events: VoiceEvent[]) => events.forEach(event => farewell.receive(event));
  send(ready, mic);
  return { farewell, send, show, hangUp };
}

it.each(['嗯，拜拜。', '那我先挂了，拜拜！', '请结束本次通话', '好的，先这样吧，再见。', '我先挂了', 'Bye bye!', 'Please hang up.'])(
  'waits for both sign-offs and actual playback, then gives the caller time to resume (%s)', content => {
    const f = fixture();
    f.send({ ...user, content }, started, replied, { ...turn, type: 'response.done' });
    vi.advanceTimersByTime(6000);
    expect(f.show).not.toHaveBeenCalled();
    f.send(played);
    vi.advanceTimersByTime(2000);
    f.send(played);
    vi.advanceTimersByTime(999);
    expect(f.show).toHaveBeenCalledExactlyOnceWith(true);
    expect(f.hangUp).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(f.hangUp).toHaveBeenCalledOnce();
    expect(f.farewell.ending).toBe(false);
  });

it('accepts a matching ASR final after the assistant has started', () => {
  const f = fixture();
  f.send(started, replied, user, played);
  expect(f.farewell.ending).toBe(true);
});

it.each(['先这样吧', '我去吃饭了', '晚安', '他说了拜拜', '不要说再见', '帮我回复他，拜拜', '“再见”', '先别挂了', '拜拜？',
  '挂了', '拜拜，等一下', '谢谢', 'Tell me how to say goodbye.', "Don't hang up."])('ignores ambiguous, negated and quoted phrases (%s)', content => {
  const f = fixture();
  f.send({ ...user, content }, started, replied, played);
  expect(f.farewell.ending).toBe(false);
});

it.each([
  [user, started, { ...replied, content: '要说再见吗？' }, played],
  [user, started, { ...replied, content: '好，我在。' }, played],
  [{ ...user, type: 'transcript.delta' }, started, replied, played],
  [user, started, { ...replied, type: 'transcript.delta' }, played],
  [user, started, replied, { ...played, playedMs: 0 }],
  [user, started, replied, { ...played, origin: 'text' }],
  [user, started, replied, { ...played, responseId: 'other' }],
  [user, started, { ...replied, origin: 'announcement' }, played],
  [user, { ...started, origin: 'announcement' }, replied, played],
  [{ ...user, turnId: 'previous' }, started, replied, played],
  [user, started, replied, { type: 'playback.cancelled' }, played],
  [user, started, replied, { type: 'desktop.speech-started' }, played],
  [user, started, { type: 'tool.call', name: 'respond_permission' }, replied, played],
])('requires an uninterrupted reply to the same user turn (%#)', (...events) => {
  const f = fixture();
  f.send(...events);
  expect(f.show).not.toHaveBeenCalled();
});

it.each([
  { type: 'desktop.speech-started' }, { type: 'desktop.text-started' },
  { type: 'desktop.voice', state: 'connecting' }, { type: 'desktop.microphone', state: 'unavailable' },
  { type: 'error' }, { type: 'tool.call' }, { type: 'task.accepted' }, { type: 'playback.clear' },
  { ...user, type: 'transcript.delta', content: '等等', turnId: 'new' },
  { ...started, responseId: 'next' },
])('cancels pending hangup on $type', event => {
  const f = fixture();
  f.send(user, started, replied, played);
  vi.advanceTimersByTime(2800);
  f.send(event, ready, mic, played);
  vi.advanceTimersByTime(4000);
  expect(f.show.mock.calls).toEqual([[true], [false]]);
  expect(f.hangUp).not.toHaveBeenCalled();
});

function hook(desktop = true) {
  let command!: (action: VoiceAction) => void;
  function Call() {
    command = useVoice({} as Parameters<typeof useVoice>[0], 'fixture', true, 'scene', undefined, desktop).command;
    return null;
  }
  renderToStaticMarkup(createElement(Call));
  return command;
}

it('uses the normal desktop hangup path and never stops a redial or a web session', () => {
  const command = hook();
  const goodbye = [ready, mic, user, started, replied, played];
  command('start');
  goodbye.forEach(sessions[0].send);
  command('interrupt');
  vi.advanceTimersByTime(3500);
  expect(sessions[0].stop).not.toHaveBeenCalled();
  expect(sessions[0].interrupt).not.toHaveBeenCalled();
  goodbye.forEach(sessions[0].send);
  command('stop');
  command('start');
  vi.advanceTimersByTime(3500);
  expect(sessions[0].stop).toHaveBeenCalledExactlyOnceWith(true);
  expect(sessions[1].stop).not.toHaveBeenCalled();
  goodbye.forEach(sessions[1].send);
  vi.advanceTimersByTime(3500);
  expect(sessions[1].stop).toHaveBeenCalledExactlyOnceWith(true);
  hook(false)('start');
  goodbye.forEach(sessions[2].send);
  vi.advanceTimersByTime(3500);
  expect(sessions[2].stop).not.toHaveBeenCalled();
});

it('blocks automatic hangup while muted and when the user clicks mute', () => {
  const f = fixture();
  f.farewell.mute(true);
  f.send(user, started, replied, played);
  expect(f.farewell.ending).toBe(false);
  f.farewell.mute(false);
  f.send(user, started, replied, played);
  expect(f.farewell.ending).toBe(true);
  f.farewell.mute(true);
  vi.advanceTimersByTime(3500);
  expect(f.hangUp).not.toHaveBeenCalled();
});

it('validates ending as an optional boolean in the desktop call status', () => {
  const state = { state: 'ready', muted: false, inputLevel: 0, error: '', transcript: '', task: '' };
  expect(isVoiceState({ ...state, call: { speaking: false, ending: true } })).toBe(true);
  expect(isVoiceState({ ...state, call: { speaking: false, ending: 'yes' } })).toBe(false);
});
