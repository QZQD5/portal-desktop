import { afterEach, expect, it } from 'vitest';
import { getLocale, initializeLocale } from '../desktop/shared/i18n';
import { t } from '../desktop/shared/locales/voice';
import { voiceFailure, voiceFailureReply } from '../desktop/shared/voice-failure';

const locale = getLocale();
afterEach(() => initializeLocale(locale));

it.each([
  ['LLM API error 429 Too Many Requests: Rate exceeded.', 'busy'],
  ['LLM 连接错误：connect ECONNREFUSED 10.0.0.4:4000', 'connection'],
  ['LLM connection error: invalid API key (HTTP 401)', 'permission'],
  ['**摘要：** `LLM connection error: socket closed`\n\n' + '原始堆栈'.repeat(40), 'connection'],
  ['摘要：HTTP 503 Service Unavailable', 'connection'],
  ['抱歉，LLM 请求失败（HTTP 502）。', 'connection'],
  ['APIConnectionError: unreachable', 'connection'],
  ['TypeError: fetch failed', 'connection'],
  ['HTTP/1.1 403 Forbidden', 'permission'],
  ['错误码：429', 'busy'],
  ['⚠️ LLM 连接失败，HTTP503', 'connection'],
  ['摘要：请求失败：HTTP 502', 'connection'],
  ['Error: 429', 'busy'],
  ['502 Bad Gateway', 'connection'],
  ['{"error":{"message":"upstream unavailable","code":503}}', 'connection'],
  ['{"code":401,"message":"invalid credentials"}', 'permission'],
  ['Error: connect ECONNREFUSED 127.0.0.1:8080', 'connection'],
  ['LLM API error 400: request id deadbeef', 'failed'],
] as const)('recognizes a diagnostic returned as an answer: %s', (input, kind) => {
  const result = voiceFailureReply(input);
  expect(result?.kind).toBe(kind);
  expect(result?.text).not.toMatch(/LLM|API|HTTP|ECONN|原始堆栈|deadbeef|\d\d\d|重试|重连/);
});

it.each([
  '429',
  '429 元的订单已经取消。',
  '库存还剩 503 件。',
  '订单失败，余额不足，请换一张卡。',
  '摘要：今天最高温 29℃。\n\n来源：天气服务',
  'HTTP 429 表示你的请求太频繁。',
  'HTTP 503 是服务器暂时不可用。',
  'LLM connection error means the client could not reach the provider.',
  '摘要：你问的 LLM API error 429 是限流提示。',
  '错误码 403 怎么处理？',
  '代码示例\n```txt\nHTTP 503 Service Unavailable\n```',
  '我把邮件主题改成了 LLM 连接错误。',
  '模型训练失败，可能是显存不足。',
])('keeps a normal or explanatory answer: %s', input => {
  expect(voiceFailureReply(input)).toBeUndefined();
});

it.each([
  [202, 'accepted', false],
  [401, 'permission', false],
  [403, 'permission', false],
  [422, 'failed', false],
  [429, 'busy', true],
  [500, 'connection', true],
  [501, 'connection', false],
  [503, 'connection', true],
  [504, 'connection', true],
] as const)('classifies a response status and its saved task diagnostic: %s', (status, kind, retryable) => {
  const result = voiceFailure(new Error('private details'), status);
  expect(result).toMatchObject({ kind, retryable });
  expect(result.text).not.toContain('private details');
  if (status !== 202) expect(voiceFailure(t('noStream', { status }))).toEqual(result);
});

it('never changes ambiguous acceptance or a lost response into a retryable failure', () => {
  expect(voiceFailure(t('received'))).toEqual({ kind: 'accepted', text: t('voiceAccepted'), retryable: false });
  expect(voiceFailure(t('maybeSent'))).toEqual({ kind: 'unknown', text: t('dispatchUnavailable'), retryable: false });
  for (const message of [t('missingResult'), t('partialReplay'), t('streamEnded'), t('newStream')]) {
    expect(voiceFailure(message)).toEqual({ kind: 'unknown', text: t('voiceUnknownResult'), retryable: false });
  }
  expect(voiceFailure(t('voiceQueueTimeout'))).toMatchObject({ text: t('voiceQueueTimeout'), retryable: false });
  expect(voiceFailure(t('voiceNotSent')).text).toBe(t('voiceNotSent'));
});

it('preserves trusted validation, not arbitrary exceptions or added diagnostic details', () => {
  for (const text of [t('needReminder'), t('unconfirmed'), t('itemRequired'), t('badArguments'), t('unsafeMemory')]) {
    expect(voiceFailure(new Error(text))).toEqual({ kind: 'validation', text, retryable: false });
  }
  for (const error of [null, new SyntaxError('invalid JSON at token 0'), '摘要：private trace', t('itemRequired') + 'private']) {
    expect(voiceFailure(error)).toEqual({ kind: 'failed', text: t('failure'), retryable: false });
  }
});

it('speaks stored receipts and provider diagnostics in the current language', () => {
  initializeLocale('zh');
  const received = t('received'), uncertain = t('maybeSent'), rejected = t('noStream', { status: 503 });
  initializeLocale('en');
  expect(voiceFailure(received).text).toBe(t('voiceAccepted'));
  expect(voiceFailure(uncertain).text).toBe(t('dispatchUnavailable'));
  expect(voiceFailure(rejected).text).toBe(t('voiceConnectionFailure'));
  expect(voiceFailureReply('摘要：LLM 连接错误')?.text).toBe(t('voiceConnectionFailure'));
});
