import { translator } from '../i18n';

export const messages = {
  badFrame: {
    en: 'The voice service returned an invalid audio frame.',
    zh: '语音服务返回的音频帧无效。',
  },
  badSample: {
    en: 'The voice service returned an invalid audio sample.',
    zh: '语音服务返回的音频采样无效。',
  },
  timeout: { en: 'The connection to the voice service timed out.', zh: '语音服务连接超时。' },
  restoreFailed: {
    en: 'Could not restore the voice context for this conversation.',
    zh: '无法恢复本场景的语音上下文。',
  },
  invalidEvent: {
    en: 'The voice service returned an invalid event.',
    zh: '语音服务返回了无效事件。',
  },
  dataError: {
    en: 'Invalid voice data. Reconnect to try again.',
    zh: '语音数据格式错误，请重新连接。',
  },
  connectFailed: { en: 'Could not connect to the voice service.', zh: '无法连接语音服务。' },
  credentials: {
    en: 'The voice service refused the connection. Check your Being credentials.',
    zh: '语音服务拒绝连接，请检查 Being 凭据。',
  },
  disconnected: { en: 'The voice connection was lost.', zh: '语音连接已断开。' },
  sendFailed: { en: 'Could not send data to the voice service.', zh: '无法向语音服务发送数据。' },
  cancelled: { en: 'Dictation canceled.', zh: '已取消语音输入。' },
  callEnded: { en: 'The voice call ended.', zh: '语音通话已结束。' },
  notConnected: { en: 'Dictation is disconnected.', zh: '语音输入未连接。' },
  emptyTranscript: { en: 'No speech was recognized.', zh: '没有识别到文字。' },
  transcriptionTimeout: {
    en: 'Transcription timed out. Try dictating again.',
    zh: '语音转写等待超时，请重新录入。',
  },
  retryAsr: {
    en: 'Speech recognition timed out. Reconnecting. Please repeat what you said.',
    zh: '语音识别超时，正在重连，请重说刚才的话。',
  },
  asrTimeout: { en: 'Speech recognition timed out.', zh: '语音识别超时。' },
  retryVoice: {
    en: 'The voice service was slow to respond. Reconnecting.',
    zh: '语音服务回复超时，正在重连。',
  },
  replyTimeout: { en: 'The voice service response timed out.', zh: '语音服务回复超时。' },
  ended: { en: 'The voice service closed the connection.', zh: '语音服务结束了连接。' },
  serviceError: { en: 'The voice provider reported an error.', zh: '上游语音服务报错。' },
  outOfOrder: { en: 'Voice responses arrived out of order.', zh: '语音服务响应顺序异常。' },
  transcriptionFailed: {
    en: 'Transcription failed. Try dictating again.',
    zh: '语音转写失败，请重新录入。',
  },
  disabledTool: { en: 'This tool is unavailable for this call.', zh: '此语音会话未启用该工具。' },
  badArguments: { en: 'Invalid voice tool arguments.', zh: '语音工具参数无效。' },
  unconfirmed: {
    en: 'The transcript is unconfirmed. The request has not been submitted.',
    zh: '语音转写尚未确认，这次还没提交。',
  },
  tooLong: {
    en: 'The tool returned too much data. Narrow your search.',
    zh: '工具结果过长，请缩小查询范围。',
  },
  toolFailed: { en: 'The tool failed.', zh: '工具执行失败。' },
  denied: {
    en: 'The voice service rejected the Being credentials (HTTP {status}). Check connection settings.',
    zh: '语音服务拒绝了当前 Being 凭据（HTTP {status}），请检查连接设置。',
  },
  rateLimited: {
    en: 'Too many voice requests (HTTP 429). Try again later.',
    zh: '语音服务已限流（HTTP 429），请稍后重试。',
  },
  unavailable: {
    en: 'The voice gateway is unavailable (HTTP {status}). Try again later.',
    zh: '语音网关暂时不可用（HTTP {status}），请稍后重试。',
  },
  rejected: {
    en: 'The voice connection was rejected (HTTP {status}).',
    zh: '语音连接请求未获接受（HTTP {status}）。',
  },
  unknownListAction: {
    en: 'Could not identify the list action.',
    zh: '没有识别出要执行的清单操作。',
  },
  nameRequired: { en: 'Specify the list name.', zh: '需要明确要操作的清单名称。' },
  itemRequired: {
    en: 'Specify which item to add or cross off.',
    zh: '需要明确要添加或划掉的内容。',
  },
  sensitiveNote: {
    en: 'Passwords, keys, verification codes and tokens cannot be saved.',
    zh: '不能保存密码、密钥、验证码或令牌。',
  },
  childStopPending: {
    en: 'The subagent has not confirmed it stopped. Check the chat with your Being.',
    zh: '子代理停止尚未确认，请在 Being 聊天中核对。',
  },
  sensitiveReply: {
    en: 'This reply contains sensitive information. Read it in chat.',
    zh: '这条回复涉及敏感信息，请在聊天里查看。',
  },
  failureDetails: {
    en: 'I could not finish that. Check the chat for details.',
    zh: '这次没能完成，具体原因在聊天里。',
  },
  cannotRead: {
    en: 'This reply cannot be read aloud. Read it in chat.',
    zh: '这条内容不适合朗读，请在聊天里查看。',
  },
  childProgress: {
    en: 'Subtasks: {total} total, {done} successful, {other} otherwise finished, {pending} pending.',
    zh: '子任务共 {total} 项，成功 {done} 项，其他已结束 {other} 项，待结束 {pending} 项。',
  },
  lastTool: { en: 'Last tool used: {toolName}.', zh: '最近调用 {toolName}。' },
  toolReplies: { en: 'Tool results received: {replies}.', zh: '已收到 {replies} 次工具返回。' },
  storeFailed: {
    en: 'Could not save the pending voice transcript.',
    zh: '无法持久保存待提交的语音记录。',
  },
  beingRateLimited: {
    en: 'Being rate limit reached (HTTP 429). The transcript is queued for retry.',
    zh: 'Being 限流（HTTP 429），语音记录等待重试。',
  },
  memoryDenied: {
    en: 'Being rejected the voice memory request (HTTP {status}).',
    zh: 'Being 拒绝语音记忆请求（HTTP {status}）。',
  },
  memoryResult: {
    en: 'Being did not confirm the voice memory update.',
    zh: 'Being 未确认语音记忆处理结果。',
  },
  memoryStream: {
    en: 'Being did not return a voice memory stream.',
    zh: 'Being 未返回语音记忆处理流。',
  },
  memoryPending: { en: 'The voice transcript is pending submission.', zh: '语音记录仍待提交。' },
  memoryUnknown: {
    en: 'Could not confirm submission of the voice memory request.',
    zh: '语音记忆请求的提交结果未知。',
  },
  failure: { en: 'I could not complete this request.', zh: '这次没能完成。' },
  sensitiveTask: { en: 'Task with sensitive content', zh: '含敏感信息的任务' },
  completed: { en: 'Being completed the task.', zh: 'Being 已完成任务。' },
  childFailed: { en: 'The Being subtask failed.', zh: 'Being 子任务未能完成。' },
  switched: { en: 'The Being connection has changed.', zh: 'Being 连接已切换。' },
  needReminder: {
    en: 'Specify the reminder and a future time with a time zone.',
    zh: '请给出提醒内容和带时区的未来时间。',
  },
  invalidReminder: {
    en: 'Invalid reminder type or repeat interval.',
    zh: '提醒类型或重复方式无效。',
  },
  unsafeMemory: {
    en: 'This sensitive data cannot be saved to long-term memory.',
    zh: '这类敏感信息不能写入长期记忆。',
  },
  needObjective: { en: 'Describe the task goal.', zh: '请说明任务目标。' },
  toolUnavailable: { en: 'This tool is unavailable.', zh: '此工具不可用。' },
  oneScope: { en: 'Choose one scope.', zh: '请指定一种操作范围。' },
  whichTask: {
    en: 'There are several tasks this turn. Specify one.',
    zh: '本轮有多项工作，请明确是哪一项。',
  },
  textStop: {
    en: 'Being has not confirmed cancellation of this text request.',
    zh: 'Being 尚未确认停止这条文字请求。',
  },
  nothingToCancel: {
    en: 'There is nothing to cancel in this conversation.',
    zh: '当前场景没有可取消的目标。',
  },
  needChange: { en: 'Specify the change.', zh: '请说明修正内容。' },
  changePending: {
    en: 'The change is unconfirmed. Check the chat.',
    zh: '修正请求尚未确认，请在聊天中核对。',
  },
  selectTask: {
    en: 'List the tasks in this conversation and choose one.',
    zh: '请先查询当前场景的任务，并指定一项进行操作。',
  },
  noStreamId: {
    en: 'The task stream ID is unavailable. Check the chat.',
    zh: '尚未取得原任务流标识，请在聊天中核对。',
  },
  streamChanged: {
    en: 'The original task stream ended or changed.',
    zh: '原任务流已结束或发生变化。',
  },
  stopPending: {
    en: 'Being has not confirmed the task stopped.',
    zh: 'Being 尚未确认停止这项任务。',
  },
  readFailed: {
    en: 'Could not read the Being task status ({status}).',
    zh: '读取 Being 任务状态失败（{status}）。',
  },
  missingResult: {
    en: 'Being returned no task result. Check the chat.',
    zh: 'Being 未返回任务结果，请在聊天中核对。',
  },
  taskFailed: { en: 'The Being task failed.', zh: 'Being 任务执行失败。' },
  received: {
    en: 'Being accepted the task. Check the chat for the result.',
    zh: 'Being 已接收任务，请在聊天中核对结果。',
  },
  noStream: {
    en: 'Being returned no task stream ({status}).',
    zh: 'Being 未返回任务流（{status}）。',
  },
  maybeSent: {
    en: 'This request may have been submitted. Check the chat for the result.',
    zh: '请求可能已提交，请在聊天中核对结果。',
  },
  streamEnded: {
    en: 'The original task stream ended. Check the chat history for the result.',
    zh: '原任务流已结束，请在聊天历史中核对结果。',
  },
  partialReplay: {
    en: 'Part of the original task stream is missing. Check the chat.',
    zh: '原任务流回放不完整，请在聊天中核对。',
  },
  newStream: { en: 'The original task stream has changed.', zh: '原任务流已发生变化。' },
} as const;

declare module '../i18n' {
  interface LocaleNamespaceMap {
    'shared.voice': typeof messages;
  }
}

export const t = translator(messages, 'shared.voice');
