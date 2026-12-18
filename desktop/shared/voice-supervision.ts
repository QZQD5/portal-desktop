import { t } from './locales/voice';
import { voiceFailureReply } from './voice-failure';
import { sensitiveVoiceText } from './voice-utilities';

/** Evidence for one turn. A local tool invocation alone proves no external effect. */
export interface VoiceReceipt {
  status: string;
  id?: string;
  spoken?: string;
  ahead?: number;
}

// This input is the local task tool's filtered reply, never an upstream HTTP body.
export function statusReceipt(
  result: Record<string, unknown>,
  id?: string,
  overview = false,
): VoiceReceipt {
  const rows = Array.isArray(result.tasks) ? result.tasks : [];
  if (overview) {
    const parts = rows.map((row, index) => {
      const label = t('voiceNumberedTask', { number: row.task_number ?? index + 1 });
      const progress =
        row.status === 'completed'
          ? t('voiceProgressDone')
          : row.status === 'failed'
            ? t('voiceProgressFailed')
            : row.status === 'queued' && row.queue_position
              ? t('voiceQueuePosition', { position: row.queue_position })
              : row.status === 'running' || row.status === 'delegated'
                ? t(row.progress ? 'voiceProgressWorking' : 'voiceProgressWaiting')
                : receiptSpeech({ status: row.status });
      return label + progress;
    });
    if (result.textWork) parts.push(t('voiceTextWorking'));
    return { status: 'overview', spoken: parts.join(' ') || t('voiceAllClear') };
  }
  const matches = id ? rows.filter((row) => row?.id === id) : rows;
  if (matches.length !== 1 || (!id && result.textWork)) {
    if (!rows.length && result.textWork) return { status: 'running' };
    return { status: 'unknown', spoken: matches.length ? t('followSelect') : t('followNotFound') };
  }
  const row = matches[0];
  const receipt: VoiceReceipt = { status: row.status, id: row.id };
  if (row.status === 'completed' && row.result_is_final === true) {
    const answer = row.spoken_result ?? row.result;
    if (typeof answer === 'string' && answer.trim() && !sensitiveVoiceText.test(answer)) {
      receipt.spoken =
        voiceFailureReply(answer)?.text ?? (answer.length <= 320 ? answer : t('completed'));
    } else receipt.spoken = t('completed');
  } else if (row.status === 'completed') return { status: 'unconfirmed', id: row.id };
  else if (row.status === 'queued' && row.queue_position)
    receipt.spoken = t('voiceQueuePosition', { position: row.queue_position });
  else if (typeof row.error === 'string' && row.error) receipt.spoken = row.error;
  return receipt;
}

export function receiptSpeech(receipt: VoiceReceipt) {
  if (receipt.spoken) return receipt.spoken;
  switch (receipt.status) {
    case 'queued':
      return receipt.ahead
        ? receipt.ahead === 1
          ? t('voiceQueueNext')
          : t('voiceQueueAhead', { count: receipt.ahead })
        : t('followQueued');
    case 'submitting':
      return t('voicePendingSubmit');
    case 'accepted':
      return t('voiceAccepted');
    case 'scheduled':
      return t('followScheduled');
    case 'cancelled':
      return t('followCancelled');
    case 'updated':
      return t('followUpdated');
    case 'running':
    case 'delegated':
      return t('followRunning');
    case 'failed':
      return t('failure');
    default:
      return t('voiceUnknownResult');
  }
}

// Check claims of fact, not a promise to start work or a question. The latter
// still participate in missed-dispatch recovery.
export function unsupportedClaim(text: string, status?: string) {
  if (!text || status === 'completed' || status === 'ok') return false;
  if (
    (status === 'queued' || status === 'rejected') &&
    /正在(?:帮你)?(?:查|处理|办|做)|已经开始|查着呢/.test(text)
  )
    return true;
  for (const sentence of text.split(/(?<=[。！？!?\n，,])/)) {
    if (
      /[?？]|还没|无法|没能|不能|没有|未能|暂未|尚未|并未|失败|不确定|如果|假如|\b(?:not|couldn't|haven't|didn't|if)\b/i.test(
        sentence,
      )
    )
      continue;
    if (
      /(?:已(?:经)?|刚刚?)[^。，！？]{0,18}(?:发(?:送|出|给|了)|删(?:除)?|改(?:好|成|了)|办(?:好|完)|做(?:好|完)|处理|完成|搞定|下单|付款|订好|预订|买好|保存|查到|查完|执行|发布|通知|转发|回复)/.test(
        sentence,
      ) ||
      /(?:发(?:出去了|过去了|送成功|好了|完了|给.{1,12}了)|删除成功|[办做改写订查]好了|搞定了|完成了|处理好了|查到了|已发了|下单了|保存了)|\b(?:I(?:'ve| have| already)? (?:sent|deleted|finished|completed|booked|paid|ordered)|it'?s done)\b/i.test(
        sentence,
      ) ||
      (status !== 'cancelled' && /已(?:经)?.{0,8}取消|取消了/.test(sentence)) ||
      (status !== 'scheduled' && /安排好了|已(?:经)?.{0,8}安排/.test(sentence))
    )
      return true;
    if (
      !['accepted', 'running', 'delegated'].includes(status ?? '') &&
      /(?:已(?:经)?|刚刚?).{0,12}(?:提交|受理|交给|派给|转交|派发)|提交成功|开始处理了|\b(?:submitted|accepted)\b/i.test(
        sentence,
      )
    )
      return true;
  }
  return false;
}

// Use only a short category as a spoken lead-in. Never read a raw task
// objective, a recipient name, or the contents of a private message.
export function taskTopic(text: string) {
  if (/天气|气温|天气预报|下雨|\bweather\b/i.test(text)) return 'weather';
  if (/日程|待办|会议|\bschedule\b/i.test(text)) return 'schedule';
  if (/私信|邮件|消息|\b(?:dms|inbox|emails?)\b/i.test(text)) return 'inbox';
  if (/新闻|\bnews\b/i.test(text)) return 'news';
}

export function topicLeadIn(topic: ReturnType<typeof taskTopic>) {
  if (topic === 'weather') return t('earlierWeather');
  if (topic === 'schedule') return t('earlierSchedule');
  if (topic === 'inbox') return t('earlierLookup');
  if (topic === 'news') return t('earlierNews');
  return t('earlierAnswer');
}
