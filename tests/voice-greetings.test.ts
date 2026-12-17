import { afterEach, expect, it, vi } from 'vitest';
import { CallGreetings } from '../desktop/main/voice/call-greetings';
import { greetingKey } from '../desktop/main/voice/opening-memory';

const memory = {
  user_address: '', role: '', speaking_style: '', preferences: [], agreements: [],
  greetings: { language: 'zh', lines: ['呀，你来啦。', '嗯哼，我在。'] },
};
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('reserves nothing on selection and skips recent spoken variants without mutating the profile', () => {
  vi.spyOn(Math, 'random').mockReturnValue(0);
  const calls = new CallGreetings();
  const first = calls.choose('a', memory);
  expect(first).toEqual({ text: '呀，你来啦。', speechSource: 'being-greeting' });
  expect(calls.choose('a', memory)).toEqual(first);
  calls.played('呀！你来啦～');
  const second = calls.choose('a', memory);
  expect(second.text).toBe('嗯哼，我在。');
  calls.played(second.text);
  expect(calls.choose('a', memory).speechSource).toBe('client-greeting');
  expect(memory.greetings.lines).toEqual(['呀，你来啦。', '嗯哼，我在。']);
  expect(new CallGreetings().choose('a', memory)).toEqual(first);
});

it('avoids the last four actual greetings even on consecutive cold starts and duplicate receipts', () => {
  const calls = new CallGreetings();
  const recent: string[] = [];
  for (let i = 0; i < 16; i++) {
    const next = calls.choose('a');
    expect(next.speechSource).toBe('client-greeting');
    expect(next.text).toBeTruthy();
    expect(recent.slice(-4)).not.toContain(greetingKey(next.text));
    calls.played(next.text);
    calls.played(next.text);
    recent.push(greetingKey(next.text));
    calls.finished('a', 'call');
  }
});

it.each([
  ['text', 300_000, ['喂，咱们接着聊？', '来，换语音聊吧。']],
  ['call', 120_000, ['喂，又接上啦。', '嗯，还在呢。']],
] as const)('only refers to recent %s activity in the same scene', (kind, duration, choices) => {
  vi.useFakeTimers();
  const calls = new CallGreetings();
  calls.finished('a', kind);
  expect(calls.choose('b', memory).speechSource).toBe('being-greeting');
  const contextual = calls.choose('a', memory);
  expect(choices).toContain(contextual.text);
  expect(contextual.speechSource).toBe('client-greeting');
  calls.played(contextual.text);
  expect(calls.choose('a', memory).text).not.toBe(contextual.text);
  vi.advanceTimersByTime(duration);
  expect(calls.choose('a', memory).speechSource).toBe('being-greeting');
});

it('varies the address only from a short confirmed field and discards drafts in a previous language', () => {
  vi.spyOn(Math, 'random').mockReturnValue(0.99);
  const calls = new CallGreetings();
  const named = { ...memory, user_address: '阿远' };
  expect(calls.choose('a', named)).toEqual({ text: '喂，阿远，怎么啦？', speechSource: 'client-greeting' });
  expect(calls.choose('a', { ...memory, user_address: '请叫我：阿远' }).speechSource).toBe('being-greeting');
  const other = { ...memory, greetings: { language: 'en', lines: ['Hello!'] } };
  expect(calls.choose('a', other).speechSource).toBe('client-greeting');
});
