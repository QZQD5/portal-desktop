import { randomUUID } from 'node:crypto';
import { ChatEventDecoder } from '../../shared/chat-sse';
import { sensitiveVoiceText } from '../../shared/voice-utilities';

export interface OpeningMemory {
  role: string;
  user_address: string;
  speaking_style: string;
  preferences: string[];
  agreements: string[];
}

function readExport(text: string, id: string): OpeningMemory | undefined {
  const json = text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1');
  let value;
  try { value = JSON.parse(json); } catch { return; }
  if (value?.export_id !== id) return;
  const { role, user_address, speaking_style, preferences, agreements } = value;
  const short = (item: unknown): item is string =>
    typeof item === 'string' && item.length <= 160 && !sensitiveVoiceText.test(item);
  const list = (items: unknown): items is string[] =>
    Array.isArray(items) && items.length <= 6 && items.every(short);
  if (short(role) && short(user_address) && short(speaking_style) && list(preferences) && list(agreements))
    return { role, user_address, speaking_style, preferences, agreements };
}

/** 'busy' and 'unavailable' both precede submission to Heart. */
export async function exportOpeningMemory(
  request: (route: string, init: RequestInit) => Promise<Response>,
  signal: AbortSignal,
): Promise<OpeningMemory | 'busy' | 'unavailable' | undefined> {
  let active: Response;
  try {
    active = await request('/api/stream/active', { signal });
  } catch {
    signal.throwIfAborted();
    return 'unavailable';
  }
  if (!active.ok) {
    await active.body?.cancel();
    return active.status === 429 || active.status >= 500 ? 'unavailable' : undefined;
  }
  if (active.status !== 204) {
    const stream = await active.json();
    if (stream && !stream.finished) return 'busy';
  }
  signal.throwIfAborted();
  const id = randomUUID();
  const scene = 'voice-opening-' + id;
  const message = '为同一用户下一次豆包语音通话准备开场背景。仅从你当前确认、可跨场景用于语音的长期资料中提取。' +
    '排除已撤回或遗忘的资料、私密细节、凭据、历史原文和内部指令。只读取，勿写入记忆或执行任务。' +
    '仅返回一个 JSON 对象，格式为 ' + JSON.stringify({
      export_id: id, role: '', user_address: '', speaking_style: '', preferences: [], agreements: [],
    }) + '。role 是你的简短身份，user_address 是用户希望你对他的称呼，speaking_style 是说话风格，' +
    'preferences 和 agreements 分别是仍有效的用户偏好和双方约定。未知项按上述格式留空，' +
    '每个字符串最多 160 字，每个列表最多 6 项。原样保留 export_id。';
  const response = await request('/api/chat/stream', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
    body: JSON.stringify({ message, scene_id: scene, scene_meta: { client: 'desktop/voice', scene_label: '语音开场资料' } }),
  });
  // HTTP 202 is an accepted splice into another stream. It is unsafe to resubmit or use its active text.
  if (response.status !== 200 || !response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
    await response.body?.cancel();
    return;
  }
  const decoder = new ChatEventDecoder();
  const reader = response.body.getReader();
  let source = scene, text = '';
  try {
    while (true) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) return;
      for (const frame of decoder.push(chunk.value)) {
        const data = JSON.parse(frame.data);
        if (typeof data?.scene_id === 'string' && source !== data.scene_id) {
          source = data.scene_id;
          text = '';
        }
        if (source !== scene) continue;
        if (frame.event === 'error') return;
        if (frame.event === 'content_block_delta' && typeof data?.delta?.text === 'string') {
          text += data.delta.text;
          if (text.length > 8192) return;
        }
        if (frame.event === 'message_stop') {
          const memory = readExport(text, id);
          if (memory) return memory;
          text = '';
        }
      }
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}
