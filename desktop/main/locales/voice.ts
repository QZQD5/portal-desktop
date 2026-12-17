import { translator } from '../../shared/i18n';

export const messages = {
  legacyReceipt: {
    en: 'The old task has no receipt that can safely restore its state. Check the task with your Being.',
    zh: '旧任务缺少可安全恢复的回执，请在 Being 中核对。',
  },
  connectBeing: {
    en: 'Connect to a Being first.',
    zh: '请先连接 Being。',
  },
  textTaskChanged: {
    en: 'The original chat task changed. Check it again.',
    zh: '原文字任务已变化，请重新核对。',
  },
  textTaskMissing: {
    en: 'The original chat task could not be found. Check it again.',
    zh: '未查到原文字任务，请重新核对。',
  },
  beingChanged: {
    en: 'The current Being connection has changed.',
    zh: '当前 Being 连接已更改。',
  },
  selectProvider: {
    en: 'Select an available voice model.',
    zh: '请选择可用的通话模型。',
  },
  invalidSettings: {
    en: 'The call voice settings are invalid.',
    zh: '通话音色设置无效。',
  },
  selectPreset: {
    en: 'Select an available voice preset.',
    zh: '请选择可用的预设音色。',
  },
  switchedBeing: {
    en: 'You switched to a different Being.',
    zh: 'Being 连接已切换。',
  },
  unconfirmed: {
    en: 'The original request is unconfirmed. It will not be submitted again automatically.',
    zh: '原请求结果尚未确认，不会自动重复提交。',
  },
  finishingMessage: {
    en: 'The previous message is still being processed. Try again shortly.',
    zh: '上一条文字请求仍在结束，请稍后发送。',
  },
  sendUnconfirmed: {
    en: 'Delivery is unconfirmed. Check your history. The message will not be sent again automatically.',
    zh: '发送结果无法确认，请核对记录；不会自动重复提交。',
  },
  interrupted: {
    en: 'The connection was lost before confirmation. The local record was kept. The message will not be sent again automatically.',
    zh: '连接中断，无法确认原请求结果；本地记录已保留，不会自动重发。',
  },
  awaitingStreamId: {
    en: 'Your Being has not returned a stream ID yet. Try stopping again shortly.',
    zh: 'Being 尚未返回流标识，请稍后停止。',
  },
  cancelUnconfirmed: {
    en: 'Subagent cancellation is unconfirmed. Check the chat with your Being.',
    zh: '子代理取消结果尚未确认，请在 Being 聊天中核对。',
  },
  reopenSettings: {
    en: 'The Being connection changed. Reopen voice settings.',
    zh: '当前 Being 连接已变化，请重新打开音色设置。',
  },
  cloneUnavailable: {
    en: 'Personal voice enrollment is currently unavailable.',
    zh: '个人音色录入暂不可用。',
  },
  notOwned: {
    en: 'This voice does not belong to the current Being.',
    zh: '该音色不属于当前 Being。',
  },
  wrongId: {
    en: 'The voice ID does not match this operation.',
    zh: '音色 ID 与当前操作不一致。',
  },
  invalidText: {
    en: 'The voice preview text is invalid.',
    zh: '试听文本无效。',
  },
  invalidRecording: {
    en: 'Invalid voice request. Recordings can be up to 10 MB.',
    zh: '音色请求格式无效，录音最大为 10 MB。',
  },
  cloneFailed: {
    en: 'Could not connect to the Volcengine voice cloning service.',
    zh: '无法连接火山引擎声音复刻服务。',
  },
  loomRequired: {
    en: 'The voice gateway requires a Loom token. This Home connection only provides relay credentials.',
    zh: '语音网关需要 Loom token，当前 Home 连接仅提供中继凭据。',
  },
  invalidLoom: {
    en: 'The current Loom credentials cannot be used for the voice proxy.',
    zh: '当前 Loom 凭据不能用于语音代理。',
  },
  testKeyRequired: {
    en: 'The test server requires DOUBAO_API_KEY.',
    zh: '测试上游需要 DOUBAO_API_KEY。',
  },
  sophonAuth: {
    en: 'Sophon authentication failed. Update the API key in call voice settings.',
    zh: 'Sophon 鉴权失败，请在通话音色中更新 API Key。',
  },
  stopBeforeSwitch: {
    en: 'End the call or dictation before switching voice models.',
    zh: '请先结束通话或语音输入，再切换通话模型。',
  },
  sophonUnverified: {
    en: 'The Sophon connection has not been verified. Save again.',
    zh: 'Sophon 连接尚未验证，请重新保存。',
  },
  switchUnavailable: {
    en: 'This voice connection does not support switching.',
    zh: '当前语音连接不支持切换。',
  },
  sophonKeyRequired: {
    en: 'Enter the Sophon API key.',
    zh: '请填写 Sophon API Key。',
  },
  sophonStorage: {
    en: 'The Sophon API key cannot be saved securely.',
    zh: '无法安全保存 Sophon API Key。',
  },
  noExternalPreview: {
    en: 'The external development gateway does not support voice previews.',
    zh: '外部开发网关不支持试听。',
  },
  stopBeforePreview: {
    en: 'End the call or dictation before previewing a voice.',
    zh: '请先结束通话或语音输入，再试听音色。',
  },
  previewParameters: {
    en: 'Invalid voice preview parameters.',
    zh: '试听参数无效。',
  },
  sophonPreviewFailed: {
    en: 'Could not connect to the Sophon preview service.',
    zh: '无法连接 Sophon 试听服务。',
  },
  checkPreviewConnection: {
    en: 'Could not connect to the preview service. Check your Being connection.',
    zh: '无法连接试听服务，请检查 Being 连接。',
  },
  setSophonKey: {
    en: 'Set the Sophon API key in call voice settings.',
    zh: '请在通话音色中设置 Sophon API Key。',
  },
  noExternalDictation: {
    en: 'The external development gateway does not support dictation.',
    zh: '外部开发 Gateway 不支持语音输入。',
  },
  ended: {
    en: 'The voice connection ended.',
    zh: '语音连接已结束。',
  },
  selectChat: {
    en: 'Connect to a Being and select a conversation first.',
    zh: '请先连接 Being 并选择聊天场景。',
  },
  answerCall: { en: "Hey, I'm here.", zh: '喂？我在呢。' },
  answerCallByName: { en: "Hey, {name}. What's up?", zh: '喂，{name}，怎么啦？' },
  answerHello: { en: 'Hello?', zh: '喂？' },
  answerGoAhead: { en: 'Hey, go ahead.', zh: '嗯，你说。' },
  answerHi: { en: 'Hi there!', zh: '嗨，来啦。' },
  answerChat: { en: "Hey, what's on your mind?", zh: '嘿，想聊点什么？' },
  answerHere: { en: "Yeah, I'm here.", zh: '诶，在呢。' },
  answerWhatsUp: { en: "Hi, what's up?", zh: '喂，怎么啦？' },
  answerRedial: { en: "Hey, we're back.", zh: '喂，又接上啦。' },
  answerAgain: { en: 'Hi again!', zh: '嗯，还在呢。' },
  answerAfterText: { en: 'Want to keep chatting here?', zh: '喂，咱们接着聊？' },
  answerSwitchToVoice: { en: 'Shall we switch to talking?', zh: '来，换语音聊吧。' },
  stopCurrent: {
    en: 'End the current call or dictation first.',
    zh: '请先结束当前语音通话或语音输入。',
  },
  dictationDisconnected: {
    en: 'Dictation is disconnected.',
    zh: '语音输入未连接。',
  },
  sceneSwitchFailed: {
    en: 'Could not switch voice conversations.',
    zh: '语音场景切换失败。',
  },
  timedOut: {
    en: 'The real-time voice connection timed out.',
    zh: '实时语音连接超时。',
  },
  disconnected: {
    en: 'Voice disconnected. Try again.',
    zh: '语音连接已断开，请重试。',
  },
  notReady: {
    en: 'The voice service is not ready yet.',
    zh: '语音服务尚未就绪。',
  },
  gatewayAuth: {
    en: 'Voice gateway authentication failed. Check the Loom token in the current Being link.',
    zh: '语音 Gateway 鉴权失败，请检查当前 Being 链接中的 Loom token。',
  },
  missingToken: {
    en: 'The current Being link is missing a Loom token.',
    zh: '当前 Being 链接缺少 Loom token。',
  },
  checkLogs: {
    en: 'Could not connect to the voice service. Check the gateway logs.',
    zh: '语音服务连接失败，请查看 Gateway 日志。',
  },
  startFailed: {
    en: 'Could not start voice.',
    zh: '语音启动失败。',
  },
  devLoomRequired: {
    en: 'The development gateway requires a Loom token. This Home connection only provides relay credentials.',
    zh: '开发 Gateway 需要 Loom token，当前 Home 连接仅提供中继凭据。',
  },
  invalidDevAddress: {
    en: 'Use http://127.0.0.1:port for the development gateway.',
    zh: '开发 Gateway 地址必须是 http://127.0.0.1:端口。',
  },
  devVersion: {
    en: 'The development gateway version is incompatible.',
    zh: '开发 Gateway 版本不兼容。',
  },
  devConnection: {
    en: 'Could not connect to the development gateway. Check that it is running and verify its address and port.',
    zh: '无法连接开发 Gateway。请确认进程已启动、地址和端口正确。',
  },
  devInterrupted: {
    en: 'The connection was interrupted or timed out while configuring the development gateway. Try again.',
    zh: '开发 Gateway 配置连接中断或超时，请重试。',
  },
  devBusy: {
    en: 'The development gateway is using another voice session. End it first.',
    zh: '开发 Gateway 正在使用另一个语音会话，请先结束该会话。',
  },
  devNotReady: {
    en: 'The voice service is not ready. Check the gateway configuration.',
    zh: '语音服务尚未就绪，请检查 Gateway 配置。',
  },
  unsupported: {
    en: 'Unsupported voice action.',
    zh: '不支持的语音操作。',
  },
  oversized: {
    en: 'The voice message is too large.',
    zh: '语音消息过大。',
  },
  invalidKey: {
    en: 'Check the format of the Sophon API key.',
    zh: '请检查 Sophon API Key 格式。',
  },
  invalidSophonAddress: {
    en: 'The Sophon test address must point to a local real-time voice endpoint.',
    zh: 'Sophon 测试地址须为本机实时语音端点。',
  },
  checkSophon: {
    en: 'Could not connect to Sophon. Check your network and the voice service.',
    zh: '无法连接 Sophon，请检查网络和语音服务。',
  },
  sophonInterrupted: {
    en: 'Sophon playback was interrupted. Check the result in chat.',
    zh: 'Sophon 播报中断，请在聊天中查看结果。',
  },
  noAudio: {
    en: 'The preview service did not return any audio.',
    zh: '试听服务没有返回音频。',
  },
  previewTimeout: {
    en: 'The voice preview timed out.',
    zh: '音色试听超时。',
  },
  previewFailure: {
    en: 'Could not connect to the preview service.',
    zh: '无法连接试听服务。',
  },
  previewDisconnected: {
    en: 'The preview connection closed.',
    zh: '试听连接已断开。',
  },
  previewInterrupted: {
    en: 'The preview gateway response was interrupted.',
    zh: '试听网关响应中断。',
  },
  invalidAudio: {
    en: 'The preview service returned invalid audio or events.',
    zh: '试听服务返回了无效的音频或事件。',
  },
  speedRange: {
    en: 'Speed must be an integer from {min} to {max}.',
    zh: '语速调节值须为 {min} 至 {max} 的整数。',
  },
  volumeRange: {
    en: 'Volume must be an integer from {min} to {max}.',
    zh: '音量调节值须为 {min} 至 {max} 的整数。',
  },
  sophonHttpError: {
    en: 'Could not connect to Sophon (HTTP {status}). Try again later.',
    zh: 'Sophon 连接失败（HTTP {status}），请稍后重试。',
  },
  sophonConnectError: {
    en: 'Could not connect to Sophon{code}. Check your network or switch back to Doubao in settings.',
    zh: '无法连接 Sophon{code}，请检查网络或在设置中切回豆包。',
  },
  gatewayConnectError: {
    en: 'Could not connect to the voice gateway{code}. Check your network.',
    zh: '无法连接语音网关{code}，请检查网络连接。',
  },
  developmentHttpError: {
    en: 'Could not configure the development gateway (HTTP {status}).',
    zh: '开发 Gateway 配置失败（HTTP {status}）。',
  },
} as const;

declare module '../../shared/i18n' {
  interface LocaleNamespaceMap {
    'main.voice': typeof messages;
  }
}

export const t = translator(messages, 'main.voice');
