import { expect, it, vi } from 'vitest';
import { exportOpeningMemory } from '../desktop/main/voice/opening-memory';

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
