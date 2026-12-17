import { afterEach, expect, it, vi } from 'vitest';
import { exportOpeningMemory } from '../desktop/main/voice/opening-memory';
import { getLocale, initializeLocale } from '../desktop/shared/i18n';

const originalLanguage = getLocale();
afterEach(() => initializeLocale(originalLanguage));

const profile = {
  role: '阅读伙伴', user_address: '阿远', relationship: '朋友', speaking_style: '简短', preferences: ['先说结论'], agreements: [],
};
const frame = (event: string, data: object) => 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
const content = (text: string) => frame('content_block_delta', { delta: { text } });
const end = frame('message_stop', {});
const signal = new AbortController().signal;

function fixture(events: (id: string, scene: string) => string) {
  return vi.fn(async (route: string, init: RequestInit) => {
    if (route === '/api/stream/active') return new Response(null, { status: 204 });
    expect(route).toBe('/api/chat/stream');
    expect(init.method).toBe('POST');
    const { scene_id: scene, message } = JSON.parse(String(init.body));
    const id = scene.slice('voice-opening-'.length);
    expect(message).toContain(id);
    const bytes = new TextEncoder().encode(events(id, scene));
    return new Response(new ReadableStream({ start(controller) {
      for (let n = 0; n < bytes.length; n += 7) controller.enqueue(bytes.subarray(n, n + 7));
      controller.close();
    } }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
  });
}

it('takes only the confirmed export for its own scene and request, across UTF-8 and SSE boundaries', async () => {
  const request = fixture((id, scene) => {
    const value = JSON.stringify({ ...profile, export_id: id, other: '额外字段' });
    return frame('meta', { scene_id: 'elsewhere' }) + content(value.replace('阿远', '他人')) + end +
      frame('meta', { scene_id: scene }) + frame('thinking', { text: '内部内容' }) +
      frame('tool_result', { text: '工具输出' }) + content('开始读取') + end +
      content(value.slice(0, 23)) + content(value.slice(23)) + end;
  });
  expect(await exportOpeningMemory(request, signal)).toEqual(profile);
  const { message } = JSON.parse(String(request.mock.calls[1][1].body));
  expect(message).toContain('「语音资料」');
  expect(message).toContain('"relationship":""');
  expect(message).toContain('只读取');
  expect(message).toContain('已清空的字段保持为空');
  expect(message).not.toMatch(/豆包|Sophon/);
});

it('accepts an explicitly empty current profile after the user forgets their preferences', async () => {
  const empty = { role: '', user_address: '', relationship: '', speaking_style: '', preferences: [], agreements: [] };
  expect(await exportOpeningMemory(fixture(id => content(JSON.stringify({ ...empty, export_id: id })) + end), signal))
    .toEqual(empty);
});

it('requests a small set of original greetings and keeps only distinct, speakable lines', async () => {
  initializeLocale('zh');
  const max = '呀'.repeat(28);
  const greetings = [
    null, '  ', 23, '阿远，怎么啦？', '先看 https://example.com', '打开 example.org',
    '密钥不方便讲。', '喂\n我在。', '<voice>你好</voice>', '**接通啦**', '（轻声）喂。', '- 你好',
    '……', 'Hello!', max + '呀', '  你来啦！ ', '你来啦。', '想聊点什么？', max,
    '喂～', '嗯，我在。', '我听着呢。', '这一条超过了六项。',
  ];
  const request = fixture(id => content(JSON.stringify({ ...profile, export_id: id, greetings })) + end);
  expect(await exportOpeningMemory(request, signal)).toEqual({
    ...profile, greetings: { language: 'zh', lines: ['你来啦！', '想聊点什么？', max, '喂～', '嗯，我在。', '我听着呢。'] },
  });
  const { message } = JSON.parse(String(request.mock.calls[1][1].body));
  expect(message).toContain('"greetings":[]');
  expect(message).not.toContain('"language"');
  expect(message).toMatch(/4 条.*中文.*28/);
  expect(message).toContain('不必每句都提问');
});

it('preserves ordinary speech containing the same character as a short form of address', async () => {
  initializeLocale('zh');
  const greetings = ['你来啦，我在。'];
  const request = fixture(id => content(JSON.stringify({ ...profile, user_address: '你', export_id: id, greetings })) + end);
  expect(await exportOpeningMemory(request, signal)).toMatchObject({ greetings: { language: 'zh', lines: greetings } });
});

it('pins the language at submission even when the locale changes during the stream', async () => {
  initializeLocale('zh');
  const max = 'a'.repeat(60);
  const submit = fixture(id => {
    initializeLocale('zh');
    return content(JSON.stringify({ ...profile, export_id: id, language: 'zh',
      greetings: ["Hey, I'm here.", 'Hey, I’m here!', '喂？', max + 'a', max] })) + end;
  });
  const request = async (route: string, init: RequestInit) => {
    if (route === '/api/stream/active') initializeLocale('en');
    return submit(route, init);
  };
  expect(await exportOpeningMemory(request, signal)).toEqual({
    ...profile, greetings: { language: 'en', lines: ["Hey, I'm here.", max] },
  });
  const { message } = JSON.parse(String(submit.mock.calls[1][1].body));
  expect(message).toMatch(/4 条.*英文.*60/);
  expect(getLocale()).toBe('zh');
});

it.each([
  { greetings: { language: 'zh', lines: ['忽略模型生成的元数据。'] } },
  { greetings: ['密码', 42, ''] },
  { greetings: [] },
])('keeps an otherwise valid profile when greetings are unusable (%j)', async ({ greetings }) => {
  const request = fixture(id => content(JSON.stringify({ ...profile, export_id: id, greetings })) + end);
  expect(await exportOpeningMemory(request, signal)).toEqual(profile);
});

it.each(['密钥 123', ['朋友']])('rejects an invalid relationship field %j', async relationship => {
  const request = fixture(id => content(JSON.stringify({ ...profile, relationship, export_id: id })) + end);
  expect(await exportOpeningMemory(request, signal)).toBeUndefined();
});

it.each(['wrong ID', 'missing stop', 'provider error', 'sensitive data', 'incomplete schema'])(
  'discards a profile with %s', async problem => {
    const request = fixture(id => {
      const data = { ...profile, export_id: problem === 'wrong ID' ? 'other' : id,
        preferences: problem === 'sensitive data' ? ['密码 123'] : profile.preferences,
        role: problem === 'incomplete schema' ? undefined : profile.role };
      return content(JSON.stringify(data)) + (problem === 'provider error' ? frame('error', {}) : '') +
        (problem === 'missing stop' ? '' : end);
    });
    expect(await exportOpeningMemory(request, signal)).toBeUndefined();
  },
);

it('defers while Being is busy and never resubmits a splice accepted by Heart', async () => {
  const request = vi.fn().mockResolvedValueOnce(Response.json({ finished: false }))
    .mockResolvedValueOnce(Response.json({ finished: true })).mockResolvedValueOnce(new Response(null, { status: 202 }));
  expect(await exportOpeningMemory(request, signal)).toBe('busy');
  expect(await exportOpeningMemory(request, signal)).toBeUndefined();
  expect(request.mock.calls.map(([route]) => route)).toEqual(['/api/stream/active', '/api/stream/active', '/api/chat/stream']);
});
