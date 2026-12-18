import { localeRuntime } from './i18n';
import { t, type messages } from './locales/voice';

export interface VoiceFailure {
  kind: 'connection' | 'busy' | 'permission' | 'accepted' | 'unknown' | 'validation' | 'failed';
  text: string;
  /** A transient fault only. A caller still needs proof of non-submission or an idempotent operation. */
  retryable: boolean;
}

// Only locally authored validation messages may pass through to speech verbatim.
const validation = [
  'disabledTool',
  'badArguments',
  'unconfirmed',
  'tooLong',
  'unknownListAction',
  'nameRequired',
  'itemRequired',
  'sensitiveNote',
  'needReminder',
  'invalidReminder',
  'unsafeMemory',
  'needObjective',
  'toolUnavailable',
  'oneScope',
  'whichTask',
  'voiceCheckProgress',
  'voiceScheduledChange',
  'nothingToCancel',
  'needChange',
  'selectTask',
  'switched',
] as const;

const connection =
  /\b(?:econnrefused|econnreset|etimedout|enotfound|eai_again|networkerror|apiconnectionerror|apitimeouterror|timeout|timed out|failed to fetch|fetch failed|unable to connect|cannot connect|connection[_ -](?:error|failed|refused|reset|lost)|network error|bad gateway|service unavailable)\b|连接(?:失败|错误|异常|中断|超时)|网络(?:错误|异常)|请求超时|服务暂时不可用/i;
const busy =
  /\b(?:too many requests|rate[_ -]?limit(?:ed|_exceeded)?|overloaded)\b|限流|请求过于频繁|服务繁忙/i;
const permission =
  /\b(?:unauthorized|forbidden|permission denied|authentication[_ ]error|invalid[_ ]api[_ ]key)\b|权限不足|鉴权失败|认证失败|无权访问/i;

/** Convert a known failure to a safe spoken/tool response. Diagnostic details stay with the caller. */
export function voiceFailure(error: unknown, status?: number): VoiceFailure {
  const message = (
    error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  ).trim();
  // Stored tasks can have been submitted before a language switch.
  const matches = (key: keyof typeof messages) =>
    Object.values(localeRuntime.translations('shared.voice', key)).includes(message);
  if (status === 202 || matches('received') || matches('voiceAccepted'))
    return { kind: 'accepted', text: t('voiceAccepted'), retryable: false };
  if (matches('voiceNotSent'))
    return { kind: 'connection', text: t('voiceNotSent'), retryable: true };
  if (matches('voiceQueueTimeout'))
    return { kind: 'busy', text: t('voiceQueueTimeout'), retryable: false };
  if (matches('maybeSent') || matches('dispatchUnavailable'))
    return { kind: 'unknown', text: t('dispatchUnavailable'), retryable: false };
  if (matches('stopPending') || matches('childStopPending') || matches('textStop'))
    return { kind: 'unknown', text: t('voiceStopUnknown'), retryable: false };
  if (matches('changePending'))
    return { kind: 'unknown', text: t('voiceChangeUnknown'), retryable: false };
  if (
    matches('noStreamId') ||
    matches('streamChanged') ||
    matches('missingResult') ||
    matches('partialReplay') ||
    matches('streamEnded') ||
    matches('newStream') ||
    matches('voiceUnknownResult')
  )
    return { kind: 'unknown', text: t('voiceUnknownResult'), retryable: false };
  const key = validation.find(matches);
  if (key) return { kind: 'validation', text: t(key), retryable: false };
  const detail = message.slice(0, 1024);
  const code = status ?? Number(detail.match(/(?:^|http|[\s:：（("'=])([45]\d{2})(?!\d)/i)?.[1]);
  if (code === 401 || code === 403 || permission.test(detail) || matches('voicePermissionFailure'))
    return { kind: 'permission', text: t('voicePermissionFailure'), retryable: false };
  if (code === 429 || code === 529 || busy.test(detail) || matches('voiceBusyFailure'))
    return { kind: 'busy', text: t('voiceBusyFailure'), retryable: true };
  if (
    code === 408 ||
    (code >= 500 && code < 600) ||
    connection.test(detail) ||
    matches('voiceConnectionFailure')
  )
    return {
      kind: 'connection',
      text: t('voiceConnectionFailure'),
      retryable: !code || [408, 500, 502, 503, 504].includes(code),
    };
  return { kind: 'failed', text: t('failure'), retryable: false };
}

// Some providers send a diagnostic as a successful text delta. Match a diagnostic
// at the start of the reply or its summary, not a code mentioned in an explanation.
export function voiceFailureReply(text: string): VoiceFailure | undefined {
  const line = text
    .trimStart()
    .slice(0, 1024)
    .replace(/[*`]/g, '')
    .replace(/^[#>_\s]+/, '')
    .replace(/^(?:摘要|summary)\s*[:：]\s*/i, '')
    .replace(/^(?:⚠️?|\[error\])\s*/i, '')
    .replace(/^(?:抱歉|对不起|sorry)[，,。.!！\s]+/i, '')
    .replace(/^(?:error|错误|报错|任务失败|请求失败)\s*[:：]\s*(?![\s\d])/i, '')
    .split('\n', 1)[0]
    .trim();
  if (
    !line ||
    /(?:表示|代表|指的是|意思是|是指|通常|比如|例如|意味着|怎么|如何|是什么|\d\s*是|\b(?:means?|indicates?|refers to|is an?|explained)\b)/i.test(
      line,
    )
  )
    return;
  if (
    /^(?:llm|模型|大模型|语言模型|模型服务|上游模型|being|api)[ _:-]*(?:api[ _:-]*)?(?:connection|connect|request|service|network|调用|连接|请求|服务|网络)?[ _:-]*(?:error|fail(?:ed|ure)?|timeout|timed out|unavailable|错误|失败|异常|报错|超时|不可用)/i.test(
      line,
    ) ||
    /^(?:http(?:\/\d(?:\.\d)?)?|status(?: code)?|error(?: code)?|错误码?|状态码)[\s:：=]*[45]\d{2}(?!\d)/i.test(
      line,
    ) ||
    /^[45]\d{2}\s+(?:bad (?:gateway|request)|gateway timeout|service unavailable|internal server error|too many requests|forbidden|unauthorized|not found)\b/i.test(
      line,
    ) ||
    /^(?:TypeError|APIConnectionError|APITimeoutError|RateLimitError|NetworkError)\s*[:：]/.test(
      line,
    ) ||
    /^(?:connect |getaddrinfo |read |net::ERR_)?(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|CONNECTION_REFUSED|CONNECTION_RESET)\b/i.test(
      line,
    ) ||
    /^\{\s*"(?:error|error_code|code|status)"\s*:\s*(?:"[^"]*(?:error|ECONN)|"?[45]\d{2}|\{)/i.test(
      line,
    )
  )
    return voiceFailure(line);
}
