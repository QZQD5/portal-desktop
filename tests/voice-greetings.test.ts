import { afterEach, expect, it, vi } from 'vitest';
import { CallGreetings } from '../desktop/main/voice/call-greetings';
import { greetingKey } from '../desktop/main/voice/opening-memory';

const memory = {
  user_address: '', role: '', speaking_style: '', preferences: [], agreements: [],
  greetings: { language: 'zh', lines: ['嗨，今天过得怎么样？', '哈喽，接到你的电话真开心。'] },
};
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const chatProfile = {
  ...memory,
  followUps: {
    language: 'zh',
    chat: ['要是雨声有颜色，你觉得会是什么色？'],
    win: ['最后是哪一步让你觉得，这下成了？'],
    idea: ['这个点子是从哪儿冒出来的呀？'],
  },
};

it('shares an authored perspective only when the caller picks up its topic and leaves space', () => {
  const calls = new CallGreetings();
  const text = '摄影最打动我的地方是能留住偶然。';
  const profile = { ...memory, followUps: { ...chatProfile.followUps, thoughts: [{ topic: '摄影', text }] } };
  expect(calls.followUp('我今天去了趟公园。', '适合摄影。', profile)).toBeUndefined();
  expect(calls.followUp('最近迷上摄影了。', '喜欢拍什么？', profile)).toBeUndefined();
  expect(calls.followUp('最近不想聊摄影。', '好。', profile)).toBeUndefined();
  expect(calls.followUp('我特别喜欢摄影。', '听着很有意思。', profile)).toBe(text);
  expect(calls.followUp('最近迷上摄影了。', '听着很有意思。', profile)).toBe(text);
  calls.playedFollowUp(text);
  expect(calls.followUp('又翻了本摄影集。', '真不错。', profile)).toBeUndefined();
});

it.each([
  ['有点无聊，陪我聊聊天吧。', 'chat'],
  ['我今天终于把游戏做出来了！', 'win'],
  ['刚才我突然有个新点子。', 'idea'],
] as const)('selects a fresh, Being-authored thought for %s', (text, topic) => {
  const calls = new CallGreetings();
  const line = chatProfile.followUps[topic][0];
  expect(calls.followUp(text, '好呀。', chatProfile)).toBe(line);
  expect(calls.followUp(text, line, chatProfile)).toBeUndefined();
  calls.playedFollowUp(line);
  expect(calls.followUp(text, '好呀。', chatProfile)).toBeUndefined();
  expect(calls.followUp(text, '好呀。', memory)).toBeUndefined();
});

it.each([
  ['我有个新点子，先让我想想。', '好。'],
  ['我现在还没有新点子。', '可以慢慢来。'],
  ['我想问你有没有新想法。', '我还没想好。'],
  ['我今天终于做完了。', '你觉得怎么样呀。'],
  ['我终于做完了，先让我缓缓。', '好。'],
  ['我终于搞定了，别再问了。', '嗯。'],
  ['我终于搞定了，不过又失败了。', '这确实不容易。'],
  ['有点无聊。', '那我们聊聊旅行，最近最想去哪里？'],
  ['陪我聊聊天。', '我想聊个小话题。下雨天窝在窗边读一本书，听着雨声就很舒服。'],
  ['给我查一下机票。', '没问题。'],
  ['我有个新点子。', '好呀，那回头聊，拜拜。'],
  ['密码终于搞定了。', '还好。'],
])('leaves space instead of changing the subject for %s', (user, reply) => {
  expect(new CallGreetings().followUp(user, reply, chatProfile)).toBeUndefined();
});

it('reserves nothing on selection and skips recent spoken variants without mutating the profile', () => {
  vi.spyOn(Math, 'random').mockReturnValue(0);
  const calls = new CallGreetings();
  const first = calls.choose('a', memory);
  expect(first).toEqual({ text: '嗨，今天过得怎么样？', speechSource: 'being-greeting' });
  expect(calls.choose('a', memory)).toEqual(first);
  calls.played('嗨！今天过得怎么样～');
  const second = calls.choose('a', memory);
  expect(second.text).toBe('哈喽，接到你的电话真开心。');
  calls.played(second.text);
  expect(calls.choose('a', memory).speechSource).toBe('client-greeting');
  expect(memory.greetings.lines).toEqual(['嗨，今天过得怎么样？', '哈喽，接到你的电话真开心。']);
  expect(new CallGreetings().choose('a', memory)).toEqual(first);
});

it('avoids the last four actual greetings even on consecutive cold starts and duplicate receipts', () => {
  const calls = new CallGreetings();
  const recent: string[] = [];
  for (let i = 0; i < 16; i++) {
    const next = calls.choose('a');
    expect(next.speechSource).toBe('client-greeting');
    expect(next.text).toMatch(/^(嗨|哈喽|喂，你好|早上好|下午好|晚上好)/);
    expect(recent.slice(-4)).not.toContain(greetingKey(next.text));
    calls.played(next.text);
    calls.played(next.text);
    recent.push(greetingKey(next.text));
    calls.finished('a', 'call');
  }
});

it.each([
  ['text', 300_000, ['嗨！刚才聊的，咱们接着说？', '哈喽！换成打电话聊也挺好。']],
  ['call', 120_000, ['嗨！真高兴你又打过来。', '哈喽，又接到你电话啦！']],
  ['disconnected', 120_000, ['嗨！咱们又接上啦。', '哈喽！刚才断了，这回接上啦。']],
] as const)('only refers to recent %s activity in the same scene', (kind, duration, choices) => {
  vi.useFakeTimers();
  const calls = new CallGreetings();
  calls.finished('a', kind);
  expect(calls.choose('b', memory).speechSource).toBe('being-greeting');
  const contextual = calls.choose('a');
  expect(choices).toContain(contextual.text);
  expect(contextual.speechSource).toBe('client-greeting');
  calls.played(contextual.text);
  expect(calls.choose('a').text).not.toBe(contextual.text);
  vi.advanceTimersByTime(duration);
  expect(calls.choose('a', memory).speechSource).toBe('being-greeting');
});

it('offers to continue an unanswered question without keeping or repeating its words', () => {
  vi.spyOn(Math, 'random').mockReturnValue(0);
  const calls = new CallGreetings();
  const latest = { role: 'assistant' as const, content: '私密方案选哪一个？' };
  calls.finished('a', 'text', latest);
  expect(calls.choose('a').text).toBe('哈喽！刚才的问题，接着聊吗？');
  calls.finished('a', 'call', { ...latest, playbackStatus: 'ended', spokenText: '私密方案汇总完了。' });
  expect(calls.choose('a').text).toBe('哈喽，又接到你电话啦！');
  calls.finished('a', 'call', { ...latest, playbackStatus: 'ended' });
  expect(calls.choose('a').text).toBe('哈喽！刚才的问题，接着聊吗？');
  calls.finished('a', 'call', { ...latest, role: 'user' });
  expect(calls.choose('a').text).toBe('哈喽！刚才的问题，接着聊吗？');
  expect(JSON.stringify(calls)).not.toContain('私密方案');
});

it('only offers to continue interrupted speech if it actually began and the caller did not stop it', () => {
  vi.spyOn(Math, 'random').mockReturnValue(0);
  const calls = new CallGreetings();
  const partial = { role: 'assistant' as const, content: '私密资料', playbackStatus: 'cancelled' as const,
    playbackStarted: true, playbackReason: 'call_ended' };
  calls.finished('a', 'call', partial);
  expect(calls.choose('a').text).toBe('嗨！刚才那段，要我接着说吗？');
  calls.finished('a', 'disconnected', { ...partial, playbackReason: 'disconnected' });
  expect(calls.choose('a').text).toBe('嗨！又接上啦，咱们继续聊？');
  for (const patch of [{ playbackStarted: false }, { playbackReason: 'manual_stop' },
    { playbackReason: 'speech_interruption' }, { source: 'client' as const }]) {
    calls.finished('a', 'call', { ...partial, ...patch });
    expect(calls.choose('a').text).toBe('哈喽，又接到你电话啦！');
  }
  expect(JSON.stringify(calls)).not.toContain('私密资料');
});

it('keeps the Being’s voice when switching to audio or returning to the same conversation', () => {
  vi.spyOn(Math, 'random').mockReturnValue(0);
  const calls = new CallGreetings();
  const resume = '嘿，又接上啦，咱们继续聊？';
  const draft = { ...memory, greetings: { ...memory.greetings, resume: [resume] } };
  expect(calls.choose('a', draft).text).not.toBe(resume);
  calls.finished('a', 'text', { role: 'assistant', content: '刚刚回复过你。' });
  expect(calls.choose('b', draft).text).not.toBe(resume);
  expect(calls.choose('a', draft)).toEqual({ text: resume, speechSource: 'being-greeting' });
  calls.played(resume);
  expect(calls.choose('a', draft).text).not.toBe(resume);
  calls.finished('a', 'call');
  expect(calls.choose('a', draft)).toEqual({ text: memory.greetings.lines[1], speechSource: 'being-greeting' });
});

it('varies the address only from a short confirmed field and discards drafts in a previous language', () => {
  vi.spyOn(Math, 'random').mockReturnValue(0.99);
  const calls = new CallGreetings();
  const named = { ...memory, user_address: '阿远' };
  expect(calls.choose('a', named)).toMatchObject({ text: expect.stringContaining('，阿远！'), speechSource: 'client-greeting' });
  expect(calls.choose('a', { ...memory, user_address: '请叫我：阿远' }).speechSource).toBe('being-greeting');
  const other = { ...memory, greetings: { language: 'en', lines: ['Hello!'] } };
  expect(calls.choose('a', other).speechSource).toBe('client-greeting');
});

it('filters old acknowledgement-only drafts and greets by confirmed name even before the next refresh', () => {
  const old = { ...memory, user_address: '阿远', greetings: { language: 'zh',
    lines: ['嗯，在呢。', '嗯，你说。', '喂？', '喂？我在呢。', '嗯哼，我在。', '怎么啦？'] } };
  const calls = new CallGreetings();
  for (let i = 0; i < 10; i++) {
    const next = calls.choose('a', old);
    expect(next.speechSource).toBe('client-greeting');
    expect(next.text).toContain('阿远');
    calls.played(next.text);
  }
});

it.each([[8, '早上好'], [15, '下午好'], [20, '晚上好']] as const)('can greet at local hour %s', (hour, salutation) => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 0, 1, hour));
  vi.spyOn(Math, 'random').mockReturnValue(0.99);
  const result = new CallGreetings().choose('a', { ...memory, user_address: '阿远' });
  expect(result.text.startsWith(salutation + '，阿远！')).toBe(true);
});
