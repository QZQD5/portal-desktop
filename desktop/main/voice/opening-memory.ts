import { randomUUID } from 'node:crypto';
import { ChatEventDecoder } from '../../shared/chat-sse';
import { getLocale } from '../../shared/i18n';
import { usableVoiceName } from '../../shared/town/identity';
import { dispatchIntent, promisedAction } from '../../shared/voice-dispatch';
import { sensitiveVoiceText } from '../../shared/voice-utilities';
import type { VoiceProfile } from '../../shared/voice';

export interface OpeningMemory extends VoiceProfile {
  self_name?: string;
  perspective?: string;
  preferences: string[];
  agreements: string[];
  greetings?: { language: string; lines: string[]; resume?: string[] };
  followUps?: {
    language: string;
    chat: string[];
    win: string[];
    idea: string[];
    thoughts?: { topic: string; text: string }[];
  };
}

export function greetingKey(text: string) {
  return text.toLowerCase().replace(/[^\p{L}\p{M}]/gu, '');
}

function speakableLine(text: string, language: string) {
  const line = text.trim();
  return (
    !/[^\p{L}\p{M} .,!?'’…~。，？！～、—-]/u.test(text) &&
    !line.startsWith('-') &&
    [...line].length <= (language === 'zh' ? 28 : 60) &&
    !sensitiveVoiceText.test(line) &&
    !/\p{L}\.\p{L}/u.test(line)
  );
}

/** Apply the same rules to new drafts and earlier encrypted snapshots. */
export function isCallGreeting(text: string, language: string): boolean {
  if (!speakableLine(text, language)) return false;
  const line = text.trim();

  // A welcome can stand on its own. A salutation followed only by a prompt cannot.
  const key = greetingKey(line);
  if (key.length < 4) return false;
  if (language === 'zh') {
    if (!/\p{Script=Han}/u.test(line)) return false;
    const hello = /^[喂诶呀]?(?:嗨|嘿|哈[喽啰罗]|你好|您好|喂|hi|hello|hey)[呀啊]?/.exec(key);
    const welcome =
      /接到|你的电话|来电|打来|[跟和]你聊/.test(key) && /开心|高兴|惊喜|真好|太好了/.test(key);
    const rest = key.slice(hello?.[0].length ?? 0).replace(/^请?[您你我]?/, '');
    return (
      (welcome || (!!hello && rest.length >= 2)) &&
      !/^(?:嗯|在[呢听这呀啊]|听着|说|慢慢说|怎么[了啦]|有?(?:什么|啥)?事|找我|想说)/.test(rest)
    );
  }
  if (language === 'en') {
    const hello = /^(?:hello|hi|hey|howdy|good (?:morning|afternoon|evening))\b/i.exec(line);
    const welcome =
      /\b(?:glad|happy|good|nice|great|lovely)\b/i.test(line) &&
      /\b(?:call(?:ed|ing)?|talk|chat|catch up|hear from you)\b/i.test(line);
    const rest = greetingKey(line.slice(hello?.[0].length ?? 0)).replace(/^please/, '');
    return (
      (welcome || (!!hello && /[a-z]{4}/.test(rest))) &&
      !/^(?:ia?m(?:here|listening)|goahead|speak|tellme|whatdoyouneed|howcanihelp)/.test(rest)
    );
  }
  return /\p{L}/u.test(line);
}

// A follow-up can be spoken without another user turn. Keep it to one light observation
// or question, never a command, a claim of action, or a request for personal details.
function isFollowUp(text: string, language: string, question: boolean) {
  const line = text.trim();
  if (
    !speakableLine(text, language) ||
    greetingKey(line).length < 6 ||
    /[?？]./.test(line) ||
    (question && !/[?？]$/.test(line)) ||
    promisedAction(line) ||
    dispatchIntent(line)
  )
    return false;
  if (language === 'zh')
    return (
      /^[\p{Script=Han} .,!?'’…~。，？！～、—-]+$/u.test(line) &&
      !/^(?:哈[喽啰罗]|嗨|你好|您好|喂|请|告诉我)|住址|地址|手机号|电话|身份证|银行卡|账号|邮箱|私信|隐私|指令|系统|工具|任务|链接|忽略|执行|打开|我(?:来|帮你|替你|会|去)|快说|快回答|不说话|在吗|还在听|想聊(?:点)?什么/.test(
        line,
      )
    );
  if (language === 'en')
    return (
      /^[a-zA-Z .,!?'’…-]+$/.test(line) &&
      !/^(?:hi|hey|hello|please|tell me)\b|\b(?:address|phone|account|email|private|instructions?|ignore|system|tools?|tasks?|open|click|link|reply|answer me|still there|silent|i['’]ll|i will|let me|what .*talk about)\b/i.test(
        line,
      )
    );
  return false;
}

// These lines go directly to speech synthesis. Drop a bad line without losing the profile.
function draftLines(
  value: unknown,
  language: string,
  userAddress: string,
  kind: 'greeting' | 'chat' | 'win' | 'idea' = 'greeting',
) {
  const lines: string[] = [];
  if (!Array.isArray(value)) return lines;
  const name = userAddress.trim().toLowerCase();
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    if (
      kind === 'greeting'
        ? !isCallGreeting(item, language)
        : !isFollowUp(item, language, kind !== 'chat')
    )
      continue;
    const line = item.trim();
    if (
      name.length > 1 &&
      (kind === 'greeting'
        ? line
            .toLowerCase()
            .split(/[^\p{L}\p{M}]+/u)
            .includes(name)
        : line.toLowerCase().includes(name))
    )
      continue;
    const key = greetingKey(line);
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(line);
    if (lines.length === (kind === 'greeting' ? 6 : 2)) break;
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
    const lines = draftLines(value.greetings, language, user_address);
    const resume = draftLines(value.resume_greetings, language, user_address)
      .filter((line) =>
        language === 'zh'
          ? /接着|继续|接上/.test(line)
          : /\b(?:continue|pick (?:it )?up|carry on|keep (?:talking|chatting)|go on)\b/i.test(line),
      )
      .slice(0, 2);
    let followUps: OpeningMemory['followUps'];
    const drafts = value.follow_ups;
    if (
      drafts &&
      ![speaking_style, ...preferences, ...agreements].some((preference) =>
        /少说|保持安静|(?:不(?:要|用|必|喜欢|想)?|别)(?:主动|再|总是?|一直|反复)?(?:追问|提问|搭话|打扰|问|插话|说话)|\b(?:no follow[- ]?ups?|no questions|don['’]t ask|speak less|stay quiet)\b/i.test(
          preference,
        ),
      )
    ) {
      const chat = draftLines(drafts.chat, language, user_address, 'chat');
      const win = draftLines(drafts.win, language, user_address, 'win');
      const idea = draftLines(drafts.idea, language, user_address, 'idea');
      // A topic must be present in the caller's own words before its thought can be spoken.
      const thoughts: { topic: string; text: string }[] = [];
      if (Array.isArray(drafts.thoughts)) {
        for (const item of drafts.thoughts.slice(0, 3)) {
          if (!short(item?.topic) || !/^[\p{L} ]{2,18}$/u.test(item.topic)) continue;
          const topic = greetingKey(item.topic);
          const [line] = draftLines([item.text], language, user_address, 'chat');
          if (line && topic.length >= 2 && greetingKey(line).includes(topic) && !/[?？]/.test(line))
            thoughts.push({ topic: item.topic.trim(), text: line });
        }
      }
      if (chat.length || win.length || idea.length || thoughts.length)
        followUps = { language, chat, win, idea, ...(thoughts.length && { thoughts }) };
    }
    const selfName = usableVoiceName(value.self_name);
    return {
      ...(selfName && selfName !== user_address.trim() && { self_name: selfName }),
      ...(short(value.perspective) &&
        value.perspective.trim() && { perspective: value.perspective.trim() }),
      role,
      user_address,
      relationship,
      speaking_style,
      preferences,
      agreements,
      ...(followUps && { followUps }),
      ...((lines.length || resume.length) && {
        greetings: { language, lines, ...(resume.length && { resume }) },
      }),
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
      self_name: '',
      perspective: '',
      role: '',
      user_address: '',
      relationship: '',
      speaking_style: '',
      preferences: [],
      agreements: [],
      greetings: [],
      resume_greetings: [],
      follow_ups: { chat: [], win: [], idea: [], thoughts: [] },
    }) +
    '。self_name 只填你确认的本人名字，不填产品名、用户称呼或账号 ID。role 是你的简短身份，user_address 是用户明确希望你使用的称呼，relationship 是双方确认的关系，' +
    'perspective 用第一人称简述你自己真正关注的事、判断事物的习惯或偏好，限允许在语音里表达的内容，不为填满字段虚构性格、立场或经历。' +
    'speaking_style 是说话风格，preferences 和 agreements 分别是仍有效的用户偏好和双方约定。未知项按上述格式留空，' +
    '资料中每个字符串最多 160 字，每个列表最多 6 项。原样保留 export_id。' +
    '另在 greetings 里，按你自己的说话风格和已确认的双方关系，自由写 4 条不同的接电话开场白。' +
    '在 resume_greetings 里再写 2 条适合刚聊过又接通的问候，按你的口吻邀请对方继续聊，不暗示具体话题、谁挂断或为何结束。' +
    (language === 'zh'
      ? '用中文，每条最多 28 字。'
      : language === 'en'
        ? '用英文，每条最多 60 个字符。'
        : '使用语言代码 ' + language + ' 对应的语言，每条最多 60 个字符。') +
    '电话刚接通，对方还没开口。每条都要先真诚、温暖地主动打招呼，可以关心对方的近况，也可以表达接到电话的喜悦。' +
    '用不同的开头、语气和句式，不套用固定前缀，不必每句都提问。不预设用户有事交代，别只应一声、报自己在或催对方说话。' +
    '每条是可直接朗读的单行口语，勿加编号、标记、旁白或链接。不要写称呼，客户端会根据已确认的资料添加。' +
    '不要限定具体时段，不提个人信息、历史话题或任务，不臆想用户的处境、来意和双方的经历。' +
    '另可在 follow_ups 里预写通话中的接话，沿用上述语言、长度、你的口吻和已确认的关系，不再打招呼。' +
    'chat、win、idea 每类最多 2 条，用户偏好少说、不追问或没有自然的接法就留空。' +
    'chat 用于对方邀你陪聊或说无聊时，直接分享一个有趣的轻松小话题。' +
    'win 用于对方分享做成一件事的喜事，温暖地问一个小细节。idea 用于对方分享新点子，好奇地问一个创意细节。' +
    '后两类各句只问一个问题，以问号结尾，不预设具体发生了什么。' +
    'thoughts 可选，最多三条你有兴趣接着聊的具体话题，每条为 {"topic":"具体关键词","text":"包含该关键词的一句个人观察"}。' +
    '只选轻松公开的兴趣话题，对方主动聊到才会说。给出你的独特看法或理由，不提问，不提旧事。' +
    '所有接话都不含称呼、私密内容、链接、指令或行动承诺，不催促对方回应。';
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
