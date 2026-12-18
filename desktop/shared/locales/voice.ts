import { translator } from '../i18n';

export const messages = {
  heardCheck: { en: 'Yes, I can hear you. I’m here.', zh: '听得到，我在。' },
  missedAnswer: {
    en: 'I got your question but couldn’t answer just now. Should I try again?',
    zh: '刚才的问题我听到了，但没接上。要我再试一下吗？',
  },
  earlierAnswer: { en: 'By the way, ', zh: '对了，' },
  earlierWeather: { en: 'About the weather, ', zh: '刚才你问的天气，' },
  earlierSchedule: { en: 'About your schedule, ', zh: '说回刚才的日程，' },
  earlierLookup: { en: 'About that earlier request, ', zh: '刚才你让我查的事，' },
  earlierNews: { en: 'About the news, ', zh: '说到刚才的新闻，' },
  voiceTextWorking: { en: 'Your chat request is also in progress.', zh: '聊天里那件也在处理。' },
  followSelect: {
    en: 'Which one do you mean?',
    zh: '你说的是哪一件事？',
  },
  followChange: {
    en: 'What would you like me to change?',
    zh: '你想把哪一处改成什么样？',
  },
  followNotFound: {
    en: 'I can’t match that to a task yet. Which one do you mean?',
    zh: '我还没对上是哪件事，你指的是哪一件？',
  },
  followQueued: {
    en: 'It’s in the queue. I don’t have a result yet.',
    zh: '这件事还在排队，暂时没有结果。',
  },
  followRunning: {
    en: 'It’s still in progress. I don’t have a result yet.',
    zh: '还在处理，结果还没回来。',
  },
  followScheduled: { en: 'It’s scheduled for later.', zh: '已经安排好了，还没到时间。' },
  followCancelled: { en: 'It was cancelled.', zh: '这件事已经取消了。' },
  followUpdated: {
    en: 'I’ve updated the request. It’s still in the queue.',
    zh: '要求已经改了，这件事还在排队。',
  },
  dispatchUnconfirmed: {
    en: 'I haven’t done that yet. Would you like me to go ahead?',
    zh: '这件事还没办，需要我接着处理吗？',
  },
  dispatchUnavailable: {
    en: 'I can’t confirm whether that went through. I can check the status for you.',
    zh: '这次还没确认是否提交成功，我可以帮你查进度。',
  },
  voicePendingQueue: {
    en: 'This one is next in line.',
    zh: '这件排在前一件后面，轮到就办。',
  },
  voicePendingSubmit: {
    en: 'I’m waiting for confirmation.',
    zh: '还没收到确认。',
  },
  voicePendingResult: {
    en: 'I’m still waiting for the result.',
    zh: '还得等一会儿才有结果。',
  },
  voicePendingWork: {
    en: 'I’m still working on it.',
    zh: '这件我还在处理。',
  },
  voiceQueueFull: {
    en: 'I already have {limit} things pending. I haven’t added this one. Let’s finish one first.',
    zh: '手上还有 {limit} 件事，这件没排进去。等办完一件再交给我吧。',
  },
  voiceQueueAhead: {
    en: 'There are {count} ahead of this one. I’ll take it in order.',
    zh: '前面还有 {count} 件，我按顺序来。',
  },
  voiceQueueNext: {
    en: 'I’ll take this one right after the current one.',
    zh: '手头这件办完就接着办这个。',
  },
  voiceQueuePosition: {
    en: 'Number {position} in line.',
    zh: '排在第 {position} 位。',
  },
  voiceNumberedTask: {
    en: 'Task {number}, ',
    zh: '第 {number} 件，',
  },
  voiceAllClear: {
    en: 'Nothing is waiting or running right now.',
    zh: '现在没有等着办或正在办的事。',
  },
  voiceProgressDone: {
    en: 'Done.',
    zh: '办好了。',
  },
  voiceProgressWaiting: {
    en: 'Waiting for a result.',
    zh: '在等结果。',
  },
  voiceProgressWorking: {
    en: 'In progress.',
    zh: '在处理。',
  },
  voiceProgressFailed: {
    en: 'It didn’t go through.',
    zh: '没办成。',
  },
  voiceQueueTimeout: {
    en: 'The previous task is still running. I haven’t sent this one. Ask me again when it finishes.',
    zh: '前面的事还没结束，这次没发出去。等前面那件办完再叫我吧。',
  },
  voiceNotSent: {
    en: 'I couldn’t connect. Your request hasn’t gone out, so you can ask me to try again.',
    zh: '刚才没连上，这件事还没发出去。需要的话，可以再让我试一次。',
  },
  voiceConnectionFailure: {
    en: 'I lost the connection and couldn’t get the result. Let’s check before trying again.',
    zh: '刚才连接出了点问题，我没拿到结果。再操作前先核对一下吧。',
  },
  voiceReadFailedAgain: {
    en: 'I tried looking it up again, but couldn’t get the result. Let’s check later.',
    zh: '我又查了一次，还是没拿到结果。过一会儿再查吧。',
  },
  voiceBusyFailure: {
    en: 'The service is busy. I couldn’t get the result. Let’s check again later.',
    zh: '这会儿有点忙，我没拿到结果。晚点再核对吧。',
  },
  voicePermissionFailure: {
    en: 'I don’t have the access I need. Please check the connection settings.',
    zh: '这件事我现在没有权限处理，得先检查一下连接设置。',
  },
  voiceUnknownResult: {
    en: 'I can’t confirm the outcome yet. Let’s check before sending it again.',
    zh: '我还没确认这件事办成没有，先核对一下，免得重复操作。',
  },
  voiceAccepted: {
    en: 'Your request went through. I don’t have the result yet. You can ask me for an update later.',
    zh: '已经收到请求了，结果还没回来。你可以晚点问我进度。',
  },
  voiceStopUnknown: {
    en: 'I can’t confirm that it stopped yet.',
    zh: '还没确认这件事有没有停下来。',
  },
  voiceChangeUnknown: {
    en: 'I can’t confirm whether the change went through yet.',
    zh: '我还没确认刚才的修改有没有生效。',
  },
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
    en: 'There’s more than one task. Which one do you mean?',
    zh: '有好几件事，你说的是哪一件？',
  },
  voiceCheckProgress: {
    en: 'Let’s check the original request first. I haven’t started anything new.',
    zh: '先核对原来那件事的进度吧，我没有另外再办一次。',
  },
  voiceScheduledChange: {
    en: 'The reminder hasn’t changed. To move it, cancel the original one and set a new time.',
    zh: '提醒还没改动。要换时间，得先取消原来的提醒，再设一个新的。',
  },
  textStop: {
    en: 'Being has not confirmed cancellation of this text request.',
    zh: 'Being 尚未确认停止这条文字请求。',
  },
  nothingToCancel: {
    en: 'There is nothing to cancel in this conversation.',
    zh: '当前场景没有可取消的目标。',
  },
  needChange: { en: 'What would you like me to change?', zh: '你想具体怎么改？' },
  changePending: {
    en: 'The change is unconfirmed. Check the chat.',
    zh: '修正请求尚未确认，请在聊天中核对。',
  },
  selectTask: {
    en: 'I couldn’t match that to an ongoing task. Which one did you mean?',
    zh: '我没找到能接着处理的那件事。你指的是哪一件？',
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
