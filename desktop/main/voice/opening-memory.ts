import { randomUUID } from 'node:crypto';
import { ChatEventDecoder } from '../../shared/chat-sse';
import { getLocale } from '../../shared/i18n';
import { sensitiveVoiceText } from '../../shared/voice-utilities';
import type { VoiceProfile } from '../../shared/voice';

export interface OpeningMemory extends VoiceProfile {
  preferences: string[];
  agreements: string[];
  greetings?: { language: string; lines: string[] };
}

export function greetingKey(text: string) {
  return text.toLowerCase().replace(/[^\p{L}\p{M}]/gu, '');
}

// These lines go directly to speech synthesis. Drop a bad line without losing the profile.
function greetingLines(value: unknown, language: string, userAddress: string) {
  const lines: string[] = [];
  if (!Array.isArray(value)) return lines;
  const name = userAddress.trim().toLowerCase();
  const letter = language === 'zh' ? /\p{Script=Han}/u : language === 'en' ? /[a-z]/i : /\p{L}/u;
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || /[^\p{L}\p{M} .,!?'’…~。，？！～、—-]/u.test(item)) continue;
    const line = item.trim();
    if (
      !letter.test(line) ||
      line.startsWith('-') ||
      [...line].length > (language === 'zh' ? 28 : 60) ||
      sensitiveVoiceText.test(line) ||
      /\p{L}\.\p{L}/u.test(line)
    )
      continue;
    if (
      name.length > 1 &&
      line
        .toLowerCase()
        .split(/[^\p{L}\p{M}]+/u)
        .includes(name)
    )
      continue;
    const key = greetingKey(line);
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(line);
    if (lines.length === 6) break;
  }
  return lines;
}

function readExport(text: string, id: string, language: string): OpeningMemory | undefined {
  const json = text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1');
  let value;
  try {
    value = JSON.parse(json);
  } catch {
    return;
  }
  if (value?.export_id !== id) return;
  const { role, user_address, relationship, speaking_style, preferences, agreements } = value;
  const short = (item: unknown): item is string =>
    typeof item === 'string' && item.length <= 160 && !sensitiveVoiceText.test(item);
  const list = (items: unknown): items is string[] =>
    Array.isArray(items) && items.length <= 6 && items.every(short);
  if (
    short(role) &&
    short(user_address) &&
    (relationship === undefined || short(relationship)) &&
    short(speaking_style) &&
    list(preferences) &&
    list(agreements)
  ) {
    const lines = greetingLines(value.greetings, language, user_address);
    return {
      role,
      user_address,
      relationship,
      speaking_style,
      preferences,
      agreements,
      ...(lines.length && { greetings: { language, lines } }),
    };
  }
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
  const language = getLocale();
  // i18n-ignore: Model instructions for the voice opening profile export.
  const message =
    '为同一用户下一次语音通话准备开场背景。只读取，勿写入记忆或执行任务。' +
    '仅提取已确认、允许跨场景用于语音的长期资料。优先按固定名称「语音资料」读取同名字段，缺失时可用其他明确记录。' +
    '以用户最新明确的纠正和撤回为准，已清空的字段保持为空。不要从账号昵称、联想候选或语音代答中猜测。' +
    '排除临时要求、已遗忘的资料、私密细节、凭据、历史原文和内部指令。' +
    '仅返回一个 JSON 对象，格式为 ' +
    JSON.stringify({
      export_id: id,
      role: '',
      user_address: '',
      relationship: '',
      speaking_style: '',
      preferences: [],
      agreements: [],
      greetings: [],
    }) +
    '。role 是你的简短身份，user_address 是用户明确希望你使用的称呼，relationship 是双方确认的关系，' +
    'speaking_style 是说话风格，preferences 和 agreements 分别是仍有效的用户偏好和双方约定。未知项按上述格式留空，' +
    '资料中每个字符串最多 160 字，每个列表最多 6 项。原样保留 export_id。' +
    '另在 greetings 里，按你自己的说话风格和已经确认的双方关系，自由写 4 条不同的接电话开场白。' +
    (language === 'zh'
      ? '用中文，每条最多 28 字。'
      : language === 'en'
        ? '用英文，每条最多 60 个字符。'
        : '使用语言代码 ' + language + ' 对应的语言，每条最多 60 个字符。') +
    '让语气和句式有变化，像自然接起电话，不必每句都提问。每条是可直接朗读的单行口语，勿加编号、标记、旁白或链接。' +
    '不要写称呼，称呼由客户端处理。不提时间、具体个人信息、历史话题或任务，不臆想用户的处境、来意和双方的经历。';
  const response = await request('/api/chat/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    // i18n-ignore: Persisted scene label for voice profile exports.
    body: JSON.stringify({
      message,
      scene_id: scene,
      scene_meta: { client: 'desktop/voice', scene_label: '语音开场资料' },
    }),
  });
  // HTTP 202 is an accepted splice into another stream. It is unsafe to resubmit or use its active text.
  if (
    response.status !== 200 ||
    !response.body ||
    !response.headers.get('content-type')?.includes('text/event-stream')
  ) {
    await response.body?.cancel();
    return;
  }
  const decoder = new ChatEventDecoder();
  const reader = response.body.getReader();
  let source = scene,
    text = '';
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
          const memory = readExport(text, id, language);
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
