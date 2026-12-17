import { translator } from '../../shared/i18n';

export const messages = {
  cancelConnection: { en: 'Cancel connection', zh: '取消连接' },
  resumeMicrophone: { en: 'Resume microphone', zh: '恢复收音' },
  pauseMicrophone: { en: 'Pause microphone', zh: '暂停收音' },
  startCall: { en: 'Start voice call', zh: '开启语音通话' },
  transcribing: { en: 'Transcribing…', zh: '正在转写…' },
  connectingVoice: { en: 'Connecting to voice…', zh: '正在连接语音…' },
  microphoneUnavailable: {
    en: 'Microphone unavailable. Check your input device.',
    zh: '麦克风不可用，请检查输入设备',
  },
  reconnectingMicrophone: { en: 'Reconnecting to the microphone…', zh: '正在重新连接麦克风…' },
  speakNow: { en: 'Speak now…', zh: '请说话…' },
  openingMicrophone: { en: 'Starting microphone…', zh: '正在打开麦克风…' },
  cancelDictation: { en: 'Cancel dictation', zh: '取消听写' },
  finishDictation: { en: 'Finish dictation', zh: '完成听写' },
  startDictation: { en: 'Start dictation', zh: '开始听写' },
  retryingMicrophone: { en: 'Microphone unavailable. Retrying…', zh: '麦克风暂不可用，正在重试…' },
  sendingRecordedAudio: {
    en: 'Microphone paused while sending recorded audio…',
    zh: '收音暂缓，正在发送已录音频…',
  },
  listening: { en: 'Listening', zh: '正在聆听' },
  microphonePaused: {
    en: 'Microphone paused. Replies will still play.',
    zh: '收音已暂停，回复仍会播放',
  },
  endCall: { en: 'End voice call', zh: '结束语音通话' },
  dismissNotice: { en: 'Dismiss voice notification', zh: '关闭语音提示' },
  interruptReply: { en: 'Interrupt reply', zh: '打断回复' },
  yourTranscript: { en: 'You: {text}', zh: '你：{text}' },
  toolCall: { en: 'Tool call', zh: '工具调用' },
  detectorFailed: {
    en: 'Could not load or run local speech detection.',
    zh: '本地人声检测加载或运行失败。',
  },
  detectorStartupFailed: {
    en: 'Could not start local speech detection.',
    zh: '本地人声检测未能启动。',
  },
  callEnded: { en: 'The voice call has ended.', zh: '语音通话已结束。' },
  microphoneFailed: { en: 'Could not access the microphone.', zh: '无法使用麦克风。' },
  microphoneSendFailed: {
    en: 'Could not send microphone audio. Restart the call.',
    zh: '麦克风音频发送失败，请重新开始语音。',
  },
  dictationBacklog: {
    en: 'The upload fell behind and dictation was incomplete. Please dictate again.',
    zh: '听写音频发送积压，本次录入未完成，请重新听写。',
  },
  replyTooLong: {
    en: 'This reply is too long to read aloud. See the full reply in chat.',
    zh: '语音内容过长，已停止播报，请查看聊天中的完整结果。',
  },
  microphoneNotReady: { en: 'The microphone is not ready yet.', zh: '麦克风尚未就绪。' },
  dictationIncomplete: {
    en: 'Some audio could not be sent. Please dictate again.',
    zh: '听写音频未能全部发送，请重新听写。',
  },
  dictationCancelled: { en: 'Dictation canceled.', zh: '听写已取消。' },
  voiceServiceUnavailable: {
    en: 'The desktop voice service is disconnected. Restart the app.',
    zh: '桌面语音服务尚未连接，请重启客户端。',
  },
  connectionError: { en: 'Voice connection interrupted. Try again.', zh: '语音连接异常，请重试。' },
  connectionFailed: { en: 'Could not connect to voice. Try again.', zh: '语音连接失败，请重试。' },
  dictationFailed: { en: 'Dictation failed. Try again.', zh: '听写失败，请重试。' },
  emptyRecording: {
    en: 'No audio was recorded. Check your microphone and record again.',
    zh: '没有录到声音，请检查麦克风后重录。',
  },
} as const;

declare module '../../shared/i18n' {
  interface LocaleNamespaceMap {
    'renderer.voice': typeof messages;
  }
}

export const t = translator(messages, 'renderer.voice');
