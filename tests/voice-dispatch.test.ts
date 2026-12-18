import { afterEach, expect, it, vi } from 'vitest';
import { dispatchIntent, isReadOnlyVoiceQuery } from '../desktop/shared/voice-dispatch';
import { RealtimeVoice, voiceToolCatalog, type RealtimeVoiceOptions, type VoiceToolCall, type VoiceWireHandlers } from '../desktop/shared/voice-realtime';
import type { VoiceEvent } from '../desktop/shared/voice';
import { t } from '../desktop/shared/locales/voice';
import { VoiceTasks } from '../desktop/shared/voice-tasks';

afterEach(() => vi.useRealTimers());

it.each([
  '查私信', '帮我查一下我的私信。', '帮我看看有没有新私信', '杭州今天天气怎么样？', '查一下今天上海的天气',
  '请帮我查天气。', '查一下天气预报', '帮我看看小镇的私信', 'Please check my DMs.', 'look up the weather tomorrow',
  '帮我查下明天的日程安排', '请查一下我今天的待办', '帮我看看我的未读邮件', '看看最新的新闻', '查一下篝火的最新消息',
])('allows only a standalone lookup for %s', text => {
  expect(isReadOnlyVoiceQuery(text)).toBe(true);
  expect(dispatchIntent(text)).toBe('read');
});

it.each([
  '不要查天气', '不查天气了', '查私信然后帮我回复', '帮我查一下别人的私信', '帮我查一下张三的私信',
  '再帮我查天气', '我说的是北京', '天气是什么意思？', '如果我说查私信呢？', '他说“帮我查私信”', '取消刚才查天气的任务',
  '查一下天气顺便删除私信', '把天气发给小李', '查看私信并转发', '查私信，发一封邮件', '帮我发邮件', '查密码', '帮我打开文件',
  '几点了', '昨天看到了天气预报', '现在你可以查天气了吗', '不要查上海的天气，改成查杭州。',
  'check my DMs then reply', 'read someone else’s messages', '你说“查私信”这几个字', '“查私信”',
  '帮我看看日程然后取消会议', '查一下小李的邮件', '查一下新闻发到篝火',
])('does not automatically execute or retry %s', text => {
  expect(isReadOnlyVoiceQuery(text)).toBe(false);
});

const asr = 'conversation.item.input_audio_transcription.';
const audio = { type: 'response.output_audio.delta', response_id: 'r', audio: 'AAAAAA==' };
const tool = { type: 'response.function_call_arguments.done', response_id: 'r', call_id: 'call', name: 'spawn_thinking', arguments: '{"objective":"查天气"}' };
const progress = '进度测试';

async function connect(options: Partial<RealtimeVoiceOptions> = {}) {
  vi.useFakeTimers();
  const events: VoiceEvent[] = [], wire: VoiceEvent[] = [];
  const runTool = vi.fn(async (_call: VoiceToolCall): Promise<unknown> => ({ status: 'queued' }));
  const onTiming = vi.fn();
  let socket!: VoiceWireHandlers;
  const voice = new RealtimeVoice({
    desktopCall: true, runTool, tools: voiceToolCatalog, onTiming,
    connect(handlers) {
      socket = handlers;
      return { bufferedAmount: 0, send: text => wire.push(JSON.parse(text)), close: vi.fn() };
    },
    emit: e => events.push(e), ...options,
  });
  const receive = (event: VoiceEvent) => socket.message(JSON.stringify(event));
  const started = voice.start();
  socket.open();
  receive({ type: 'session.created' });
  await started;
  const finalize = (text = '帮我查一下天气', item_id = 'u') => {
    receive({ type: asr + 'completed', text, item_id });
    return String(events.filter(e => e.type === 'transcript.final' && e.role === 'user').at(-1)?.turnId);
  };
  const answer = (text = '行，我去查一下。') => {
    receive({ type: 'response.output_text.done', text, response_id: 'r' });
    receive({ type: 'response.output_audio.done', response_id: 'r' });
  };
  const speech = () => wire.filter(e => e.type === 'speech_text_buffer.commit').map(e => e.text);
  return { events, receive, voice, wire, runTool, finalize, answer, speech, onTiming, socket };
}

it('waits for final ASR when an early Seeduplex call and duplicate finish before the user transcript', async () => {
  const c = await connect();
  c.receive({ type: asr + 'started', item_id: 'u' });
  c.receive({ type: asr + 'delta', item_id: 'u', delta: '帮我查' });
  c.receive(tool);
  c.receive(tool);
  c.answer();
  expect(c.runTool).not.toHaveBeenCalled();
  const turnId = c.finalize('帮我查一下杭州的天气');
  await vi.advanceTimersByTimeAsync(8000);
  expect(c.runTool).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    id: 'call', turnId, transcript: '帮我查一下杭州的天气', args: { objective: '帮我查一下杭州的天气' },
  }));
  expect(JSON.stringify(c.wire.at(-1))).toContain('queued');
  c.voice.stop();
});

it.each(['interrupted', 'failed', 'negated', 'superseded', 'stopped'] as const)(
  'does not revive an early function call when %s', async reason => {
    const c = await connect();
    c.receive({ type: asr + 'started', item_id: 'u' });
    c.receive(tool);
    c.answer();
    if (reason === 'interrupted') c.voice.send({ type: 'response.cancel', reason: 'text_interruption' });
    if (reason === 'failed') c.receive({ type: asr + 'failed', item_id: 'u' });
    if (reason === 'superseded') c.finalize('算了', 'new');
    if (reason === 'stopped') c.voice.stop();
    c.finalize(reason === 'negated' ? '不要查天气了' : '帮我查天气');
    await vi.advanceTimersByTimeAsync(8000);
    expect(c.runTool).not.toHaveBeenCalled();
    c.voice.stop();
  },
);

it.each(['promise', 'late-asr', 'silent', 'empty-response'] as const)(
  'recovers a missed private inbox lookup once for %s', async mode => {
    const c = await connect();
    const text = '帮我查一下我的私信。';
    c.receive({ type: asr + 'started', item_id: 'u' });
    if (mode === 'late-asr') c.answer();
    const turnId = c.finalize(text);
    if (mode === 'promise') c.answer();
    if (mode === 'empty-response') c.receive({ type: 'response.created', response_id: 'r' });
    await vi.advanceTimersByTimeAsync(7000);
    c.receive(tool);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(c.runTool).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      name: 'spawn_thinking', args: { objective: text }, turnId, transcript: text,
    }));
    expect(c.speech()).toEqual([]);
    expect(c.events.some(e => e.type === 'error')).toBe(false);
    c.voice.stop();
  },
);

it('never acts on a promise to send a message and corrects it once when playback finishes', async () => {
  const c = await connect();
  c.finalize('帮我给小李发个消息');
  c.receive(audio);
  c.answer('好，我现在就发。');
  expect(c.speech()).toEqual([]);
  c.voice.send({ type: 'playback.ended', responseId: 'r', playedMs: 400 });
  expect(c.speech()).toEqual([t('dispatchUnconfirmed')]);
  expect(JSON.stringify(c.wire)).not.toContain('pendingRequest: {');
  c.receive({ ...audio, response_id: 'question' });
  c.receive({ type: 'response.output_audio.done', response_id: 'question' });
  c.voice.send({ type: 'playback.ended', responseId: 'question', playedMs: 870 });
  const context = JSON.stringify(c.wire.at(-1));
  expect(context).toContain('pendingRequest');
  expect(context).toContain('帮我给小李发个消息');
  expect(context).toContain(t('dispatchUnconfirmed'));
  c.finalize('好，继续。', 'follow-up');
  await vi.advanceTimersByTimeAsync(9000);
  expect(c.runTool).not.toHaveBeenCalled();
  c.voice.stop();
});

it.each([
  ['给小李发个消息', '给小王发个消息'],
  ['取消任务', '不要取消任务了'],
  ['发消息给小王', '发消息给小王，算了'],
  ['帮我发消息', '帮我发消息，改成发邮件吧'],
])('does not execute an early action after the request changes from %s to %s', async (partial, final) => {
  const c = await connect();
  c.receive({ type: asr + 'delta', item_id: 'u', delta: partial });
  c.receive({ ...tool, arguments: JSON.stringify({ objective: partial }) });
  c.finalize(final);
  await vi.advanceTimersByTimeAsync(0);
  expect(c.runTool).not.toHaveBeenCalled();
  expect(JSON.stringify(c.wire.at(-1))).toContain('transcript_changed');
  c.voice.stop();
});

it('discards an unplayed confirmation when the caller interrupts it', async () => {
  const c = await connect();
  c.finalize('帮我整理一下这份资料');
  c.answer('我来处理。');
  expect(c.speech()).toEqual([t('dispatchUnconfirmed')]);
  c.receive({ ...audio, response_id: 'question' });
  c.voice.send({ type: 'playback.started', responseId: 'question' });
  c.voice.send({ type: 'response.cancel', reason: 'text_interruption' });
  c.voice.send({ type: 'playback.cancelled', responseId: 'question', playedMs: 120 });
  expect(JSON.stringify(c.wire)).not.toContain('帮我整理一下这份资料');
  c.voice.stop();
});

it.each(['new-input', 'cancel', 'disconnect', 'normal-tool', 'clarification', 'ambiguous-change', 'web', 'silent-chat', 'local'] as const)(
  'skips missed-call recovery for %s', async mode => {
    const c = await connect({ desktopCall: mode !== 'web', captureTargets: () => mode === 'ambiguous-change' ? ['active'] : [] });
    c.finalize(mode === 'silent-chat' ? '我想一想' : mode === 'local' ? '给我设个提醒' : mode === 'ambiguous-change' ? '我说的是北京' : undefined);
    if (mode === 'new-input') c.finalize('算了', 'new');
    if (mode === 'cancel') c.voice.send({ type: 'response.cancel' });
    if (mode === 'disconnect') c.socket.close();
    if (mode === 'normal-tool') c.receive(tool);
    if (mode === 'local') c.receive({ ...tool, name: 'schedule_reminder' });
    if (!['new-input', 'cancel', 'disconnect', 'silent-chat'].includes(mode))
      c.answer(mode === 'clarification' ? '你想查哪个城市？' : undefined);
    await vi.advanceTimersByTimeAsync(7500);
    expect(c.runTool).toHaveBeenCalledTimes(mode === 'normal-tool' || mode === 'local' ? 1 : 0);
    expect(c.speech()).toEqual([]);
    c.voice.stop();
  },
);

it('reports only phases and the current turn ID, without repeating a progress prompt after an audible acknowledgement', async () => {
  const c = await connect();
  c.receive({ type: asr + 'started', item_id: 'u' });
  c.receive({ type: 'input_audio_buffer.speech_stopped', item_id: 'u' });
  const turnId = c.finalize();
  c.receive(tool);
  await vi.advanceTimersByTimeAsync(0);
  c.receive(audio);
  c.answer();
  c.voice.send({ type: 'playback.started', responseId: 'r' });
  c.voice.send({ type: 'playback.started', responseId: 'r' });
  expect(c.onTiming.mock.calls).toEqual(['speech.end', 'transcript.final', 'dispatch.reviewed', 'tool.start', 'tool.end', 'audio.first', 'playback.started'].map(phase => [phase, turnId]));
  await vi.advanceTimersByTimeAsync(6000);
  c.voice.speakProgress(turnId, progress);
  expect(c.speech()).toEqual([]);
  c.voice.send({ type: 'playback.ended', responseId: 'r', playedMs: 500 });
  await vi.advanceTimersByTimeAsync(1500);
  c.voice.speakProgress(turnId, progress);
  expect(c.speech()).toEqual([]);
  c.finalize('继续', 'later');
  c.voice.speakProgress(turnId, progress);
  expect(c.speech()).toEqual([]);
  c.voice.stop();
});

const waiting: ReturnType<NonNullable<RealtimeVoiceOptions['taskContext']>> = [
  { id: 'forecast', objective: '查天气', status: 'running', progress: '', task_number: 1 },
  {
    id: 'inbox',
    objective: '看私信',
    status: 'queued',
    progress: '',
    task_number: 2,
    queue_position: 1,
  },
];

it.each(['caller', 'queue notice'])(
  'keeps both requests and announces each result once, in completion order, after the %s stops',
  async (mode) => {
    const posts: string[] = [];
    let busy = true;
    let tasks: VoiceTasks;
    const c = await connect({
      captureTargets: () => tasks.cancellableIds(),
      taskContext: () => tasks?.taskContext() ?? [],
      runTool: (call) => tasks.run(call),
    });
    tasks = new VoiceTasks({
      callbackHost: true,
      scene: () => ({ scene_id: 'room', scene_meta: { client: 'desktop', scene_label: '工作' } }),
      emit: () => {},
      speak: (text, ids, speechSource, delivery) =>
        c.voice.speak(text, ids, 'announcement', { speechSource, taskTurn: delivery?.turnId }),
      request: async (_route, init) => {
        if (init.method !== 'POST')
          return busy
            ? Response.json({ stream_id: 'busy', finished: false })
            : new Response(null, { status: 204 });
        posts.push(JSON.parse(String(init.body)).message.split('\n')[0]);
        const text = posts.length === 1 ? '明天有雨。' : '有两条未读。';
        return new Response(
          'event: content_block_delta\ndata: ' +
            JSON.stringify({ delta: { text } }) +
            '\n\nevent: message_stop\ndata: {}\n\n',
          { headers: { 'Content-Type': 'text/event-stream' } },
        );
      },
    });
    try {
      tasks.resume();
      const end = (response_id: string) => {
        c.receive({ ...audio, response_id });
        c.receive({ type: 'response.output_audio.done', response_id });
        c.voice.send({ type: 'playback.ended', responseId: response_id, playedMs: 800 });
      };
      c.finalize('帮我查天气', 'a');
      c.receive(tool);
      await vi.advanceTimersByTimeAsync(2300);
      c.finalize('再帮我查私信', 'b');
      c.receive({
        ...tool,
        response_id: 'second',
        call_id: 'inbox',
        arguments: { objective: '查私信' },
      });
      await vi.advanceTimersByTimeAsync(2300);
      expect(c.speech()).toEqual([t('voiceQueueNext')]);
      if (mode === 'caller') {
        end('queue-notice');
        c.receive({ type: asr + 'started', item_id: 'other' });
      }
      busy = false;
      await vi.advanceTimersByTimeAsync(1500);
      expect(posts).toEqual(['帮我查天气', '再帮我查私信']);
      expect(c.speech()).toHaveLength(1);
      if (mode === 'caller') {
        c.finalize('今天有点累。', 'other');
        end('small-talk');
      } else end('queue-notice');
      await vi.advanceTimersByTimeAsync(2200);
      expect(c.speech()[1]).toContain('明天有雨');
      end('read-weather');
      await vi.advanceTimersByTimeAsync(2200);
      expect(c.speech()[2]).toContain('有两条未读');
      end('read-inbox');
      await vi.advanceTimersByTimeAsync(7500);
      expect(c.speech()).toHaveLength(3);
    } finally {
      tasks.dispose();
      c.voice.stop();
    }
  },
);

it.each(['再帮我看看未读私信', '帮我看一下私信'])(
  'queues an independent lookup during another task and tells the caller only once for %s',
  async (question) => {
    const c = await connect({ captureTargets: () => ['forecast'], taskContext: () => waiting });
    c.runTool.mockResolvedValue({
      status: 'queued',
      task_id: 'inbox',
      ahead_count: 1,
      task_number: 2,
    });
    const id = c.finalize(question);
    c.answer('好的。');
    await vi.advanceTimersByTimeAsync(7000);
    expect(c.runTool).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: 'spawn_thinking', args: { objective: question } }),
    );
    c.voice.speakProgress(id, progress);
    expect(c.speech()).toEqual([t('voiceQueueNext')]);
    c.voice.stop();
  },
);

it.each(['tool', 'missed'])(
  'tells the caller when nothing was queued, including silent provider replies (%s)',
  async (mode) => {
    const c = await connect({ captureTargets: () => ['forecast'], taskContext: () => waiting });
    const warning = t('voiceQueueFull', { limit: 6 });
    c.runTool.mockResolvedValue({
      status: 'rejected',
      reason: 'queue_full',
      user_message: warning,
    });
    c.finalize('帮我看一下私信');
    if (mode === 'tool') {
      c.receive(tool);
      await vi.advanceTimersByTimeAsync(10);
      expect(JSON.stringify(c.wire)).toContain('queue_full');
    }
    await vi.advanceTimersByTimeAsync(8000);
    expect(c.runTool).toHaveBeenCalledOnce();
    expect(c.speech()).toEqual([warning]);
    c.voice.stop();
  },
);

it.each(['第二件怎么样了？', '第2个任务的进度呢', '私信查到了吗？'])(
  'checks only the requested task when asked %s',
  async (question) => {
    const c = await connect({
      captureTargets: () => ['forecast', 'inbox'],
      taskContext: () => waiting,
    });
    c.runTool.mockResolvedValue({ tasks: waiting });
    c.finalize(question);
    await vi.advanceTimersByTimeAsync(2300);
    expect(c.runTool).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: 'get_agent_task_status', args: { task_id: 'inbox' } }),
    );
    expect(c.speech()).toEqual([t('voiceQueuePosition', { position: 1 })]);
    c.voice.stop();
  },
);

it.each(['这六件事的进度呢？', '这6件都办完了吗？', '第六件还在排队吗？', '第六件排到哪了？', '第6件现在排第几位？'])(
  'reports all six tasks or only the last depending on the request %s',
  async (question) => {
    const tasks = [
      ...waiting,
      ...['日程', '新闻', '待办', '邮件'].map((objective, i) => ({
        ...waiting[1], id: 'job-' + (i + 3), objective, task_number: i + 3, queue_position: i + 2,
      })),
    ];
    const c = await connect({
      captureTargets: () => tasks.map((task) => task.id),
      taskContext: () => tasks,
    });
    c.runTool.mockResolvedValue({ tasks });
    c.finalize(question);
    await vi.advanceTimersByTimeAsync(2500);
    const single = question.startsWith('第');
    expect(c.runTool).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        name: 'get_agent_task_status',
        args: single ? { task_id: 'job-6' } : { list_all: true },
      }),
    );
    if (single) expect(c.speech()).toEqual([t('voiceQueuePosition', { position: 5 })]);
    else expect(c.speech()[0]).toMatch(/第 1 件.*在等结果.*第 2 件.*第 3 件.*第 4 件.*第 5 件.*第 6 件.*排在第 5 位/);
    c.voice.stop();
  },
);

it.each(['现在几个任务都怎么样了？', '这两件事的进度呢', '都办完了吗？'])(
  'summarizes each status without reading tools, raw objectives, or results for %s',
  async (question) => {
    const c = await connect({
      captureTargets: () => ['forecast', 'inbox'],
      taskContext: () => waiting,
    });
    c.runTool.mockResolvedValue({
      tasks: waiting.map((task) => ({
        ...task,
        progress: 'internal_tool',
        result: 'private',
        objective: 'secret',
      })),
    });
    c.finalize(question);
    await vi.advanceTimersByTimeAsync(2500);
    expect(c.runTool).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: 'get_agent_task_status', args: { list_all: true } }),
    );
    expect(c.speech()).toHaveLength(1);
    expect(c.speech()[0]).toMatch(/1.*处理.*2.*排/);
    expect(c.speech()[0]).not.toMatch(/secret|internal|private/);
    c.voice.stop();
  },
);

it('keeps a thrown network diagnostic out of tool feedback', async () => {
  const c = await connect();
  c.runTool.mockRejectedValue(new Error('LLM 502 upstream http://127.0.0.1:8088?token=private'));
  c.finalize();
  c.receive(tool);
  await vi.advanceTimersByTimeAsync(1);
  expect(JSON.stringify(c.wire.at(-1))).toContain('user_message');
  expect(JSON.stringify([c.events, c.wire])).not.toContain('127.0.0.1:8088');
  await vi.advanceTimersByTimeAsync(4000);
  expect(c.speech()).toEqual([t('voiceConnectionFailure')]);
  c.voice.stop();
});

it('does not talk over a model that actually followed up on a rejected tool', async () => {
  const c = await connect();
  c.runTool.mockResolvedValue({ status: 'rejected', message: 'HTTP 403 API_KEY invalid' });
  c.finalize();
  c.receive(tool);
  await vi.advanceTimersByTimeAsync(1);
  expect(JSON.stringify(c.wire.at(-1))).toContain(t('voicePermissionFailure'));
  expect(JSON.stringify(c.wire.at(-1))).not.toContain('API_KEY');
  c.receive(audio);
  c.answer('没拿到权限。');
  c.voice.send({ type: 'playback.ended', responseId: 'r', playedMs: 420 });
  await vi.advanceTimersByTimeAsync(7000);
  expect(c.speech()).toHaveLength(0);
  expect(c.runTool).toHaveBeenCalledOnce();
  c.voice.stop();
});

it('binds the second early call to the new ASR item when the previous response has closed', async () => {
  const c = await connect();
  c.finalize('你好', 'u0');
  c.answer('嗨！');
  c.receive({ type: asr + 'started', item_id: 'u' });
  c.receive({ type: 'response.created', response_id: 'new' });
  c.receive({ ...tool, response_id: 'new' });
  c.finalize('帮我查天气');
  await vi.advanceTimersByTimeAsync(10);
  expect(c.runTool).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ transcript: '帮我查天气', id: 'call' }));
  c.voice.stop();
});

it('records a local speech end once without adding timing to microphone frames', async () => {
  const c = await connect();
  const sendActivity = (speaking: boolean) => c.voice.send({
    type: 'input_audio_buffer.append', audio: 'AAA=', localActivity: {
      speaking, started: speaking, barge: false, quietFrames: speaking ? 0 : 10,
    },
  });
  sendActivity(true);
  sendActivity(false);
  sendActivity(false);
  c.receive({ type: 'input_audio_buffer.speech_stopped' });
  const id = c.finalize();
  expect(c.onTiming.mock.calls).toEqual([['speech.end', id], ['transcript.final', id], ['dispatch.reviewed', id]]);
  expect(JSON.stringify(c.wire)).not.toContain(id);
  c.voice.stop();
});

it('checks a premature completion before either PCM or the assistant transcript is delivered', async () => {
  const c = await connect();
  const turn = c.finalize('帮我给小王发条消息');
  c.receive(audio);
  c.receive({ type: 'response.output_text.delta', response_id: 'r', delta: '已经发' });
  expect(c.events.some(e => e.type === 'audio.delta')).toBe(false);
  c.answer('已经发给小王了。');
  expect(c.runTool).not.toHaveBeenCalled();
  expect(c.speech()).toEqual([t('dispatchUnconfirmed')]);
  expect(c.events.filter(e => e.role === 'assistant' || e.type === 'audio.delta')).toEqual([]);
  expect(c.onTiming).toHaveBeenCalledWith('claim.blocked',turn);
  c.voice.stop();
});

it.each([
  ['queued','已经交给他处理了。','followQueued'],
  ['accepted','已经发出去了。','voiceAccepted'],
  ['running','全都办好了。','followRunning'],
] as const)('uses the real %s receipt instead of announcing an unsupported outcome', async (status, answer, message) => {
  const c = await connect();
  c.runTool.mockResolvedValue({ status, task_id: 'mail' });
  c.finalize('帮我给小李发个消息');
  c.receive({ ...tool, arguments:JSON.stringify({objective:'给小李发个消息'}) });
  await vi.advanceTimersByTimeAsync(1);
  c.receive(audio);
  c.answer(answer);
  await vi.advanceTimersByTimeAsync(7000);
  expect(c.runTool).toHaveBeenCalledOnce();
  expect(c.events.some(e=>e.type==='audio.delta')).toBe(false);
  expect(c.speech()).toEqual([t(message)]);
  c.voice.stop();
});

it('a clock lookup cannot fulfill a request to read the inbox', async () => {
  const c = await connect();
  c.finalize('帮我查一下私信');
  c.receive({...tool,name:'get_current_time',arguments:'{}'});
  await vi.advanceTimersByTimeAsync(10);
  c.answer('好，我帮你看看。');
  await vi.advanceTimersByTimeAsync(6100);
  expect(c.runTool.mock.calls.map(([x])=>x.name)).toEqual(['get_current_time','spawn_thinking']);
  c.voice.stop();
});

it('never executes a write tool for a standalone read request and still checks the missing read',async ()=>{
  const c = await connect();
  c.finalize('帮我看看未读私信。');
  c.receive({...tool,name:'update_being_memory'});
  await vi.advanceTimersByTimeAsync(5);
  c.answer('好，我去看看。');
  await vi.advanceTimersByTimeAsync(6000);
  expect(c.runTool).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({name:'spawn_thinking',transcript:'帮我看看未读私信。'}));
  c.voice.stop();
});

it.each(['normal','interrupted','hangup'])('bounds audio wait if transcript lags the first packet (%s)',async mode=>{
  const c = await connect();
  c.finalize('帮我查天气');
  c.receive(audio);
  expect(c.events.some(e=>e.type==='audio.delta')).toBe(false);
  if(mode==='interrupted') c.voice.send({type:'response.cancel'});
  if(mode==='hangup') c.voice.stop();
  await vi.advanceTimersByTimeAsync(250);
  expect(c.events.filter(e=>e.type==='audio.delta')).toHaveLength(mode==='normal'?1:0);
  c.voice.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['silent','empty','wrong-tool'] as const)('checks the single original task on a status follow-up (%s)', async mode => {
  const c = await connect({ captureTargets:()=>['job'] });
  c.runTool.mockResolvedValue({tasks:[{id:'job',status:'completed',result_is_final:true,
    spoken_result:'已经送达了。',result:'详细记录。'}]});
  c.finalize('刚才那个怎么样了？');
  if (mode==='wrong-tool') {
    c.receive(tool);
    await vi.advanceTimersByTimeAsync(10);
  }
  if (mode!=='silent') c.answer('我再发一次。');
  await vi.advanceTimersByTimeAsync(6500);
  expect(c.runTool).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({name:'get_agent_task_status',args:{task_id:'job'}}));
  expect(c.speech()).toEqual(['已经送达了。']);
  c.voice.stop();
});

it('does not read another task into a status update after the caller starts a new turn', async () => {
  const c = await connect({captureTargets:()=>['job']});
  let resolve!: (result: unknown) => void;
  c.runTool.mockReturnValue(new Promise(done => {resolve = done;}));
  c.finalize('刚才那个怎么样了？');
  await vi.advanceTimersByTimeAsync(2000);
  expect(c.runTool).toHaveBeenCalledOnce();
  c.finalize('先说别的。','other');
  resolve({tasks:[{id:'job',status:'completed',result_is_final:true,result:'这条不能插话'}]});
  await vi.advanceTimersByTimeAsync(1000);
  expect(c.speech()).toEqual([]);
  c.voice.stop();
});

it.each([
  ['刚才那个怎么样了？',['job','another'],'followSelect'],
  ['那你再帮我改一下',['job'],'followChange'],
] as const)('asks for missing information without opening another task for %s', async (question, ids, message) => {
  const c = await connect({captureTargets:()=>ids});
  c.finalize(question);
  c.answer('好，我马上处理。');
  await vi.advanceTimersByTimeAsync(7000);
  expect(c.runTool).not.toHaveBeenCalled();
  expect(c.speech()).toEqual([t(message)]);
  c.voice.stop();
});

it.each(['silent', 'empty-continuation', 'ack-first', 'ack-still-playing'])('delivers the queued Being answer even if the tool gets no model continuation (%s)', async mode => {
  const c = await connect();
  const taskTurn = c.finalize();
  if (mode.startsWith('ack-')) {
    c.receive(audio);
    c.receive({ type:'response.output_text.done',response_id:'r',text:'我去查查。' });
    c.voice.send({type:'playback.started',responseId:'r'});
  }
  c.receive(tool);
  c.receive({type:'response.done',response_id:'r'});
  await vi.advanceTimersByTimeAsync(20);
  if (mode === 'ack-first') c.voice.send({type:'playback.ended',responseId:'r',playedMs:450});
  if (mode === 'empty-continuation') c.receive({type:'response.created',response_id:'empty'});
  c.voice.syncTextTurn('', '明天晴。', 2, 'agent-result');
  c.voice.speak('明天晴。',['job'],'announcement',{taskTurn});
  await vi.advanceTimersByTimeAsync(3000);
  if (mode === 'ack-still-playing') {
    expect(c.speech()).toEqual([]);
    c.voice.send({type:'playback.ended',responseId:'r',playedMs:3000});
    await vi.advanceTimersByTimeAsync(500);
  }
  expect(c.speech()).toEqual(['明天晴。']);
  expect(c.events.some(e=>e.type==='playback.cancelled' && (e.taskIds as string[])?.includes('job'))).toBe(false);
  c.voice.stop();
});

it('keeps regular conversation streaming and counts an interruption only after the device cancels playback',async ()=>{
  const c = await connect();
  const original = c.finalize('今天有点累。');
  c.receive(audio);
  expect(c.events.at(-1)?.type).toBe('audio.delta');
  c.voice.send({type:'playback.started',responseId:'r'});
  c.answer('我听你说。');
  c.finalize('对。','yes');
  expect(c.events.some(e=>e.type==='playback.cancelled')).toBe(false);
  c.finalize('等一下，先听我说。','no');
  expect(c.onTiming).toHaveBeenCalledWith('interrupt.requested',original);
  expect(c.onTiming).not.toHaveBeenCalledWith('interrupt.confirmed',original);
  for (let i=0;i<2;i++) c.voice.send({type:'playback.cancelled',responseId:'r',playedMs:300});
  expect(c.onTiming.mock.calls.filter(([phase])=>phase==='interrupt.confirmed')).toEqual([['interrupt.confirmed',original]]);
  c.voice.stop();
});

it('a short yes in response to a question stays a user answer, never an implicit task authorization',async ()=>{
  const c = await connect();
  c.voice.speak('是周三吗？');
  c.receive(audio);
  c.voice.send({type:'playback.started',responseId:'r'});
  c.finalize('对。','yes');
  expect(c.events.some(e=>e.type==='transcript.final' && e.content==='对。')).toBe(true);
  expect(c.runTool).not.toHaveBeenCalled();
  c.voice.stop();
});

it('waits longer for a reply to a question and uses a topic cue without reading out the objective',async ()=>{
  const c = await connect({taskContext:()=>[{id:'forecast',objective:'给小王查天气',status:'completed',progress:''}]});
  c.finalize('给我点建议吧。');
  c.receive(audio);
  c.answer('你想先聊什么？');
  c.voice.send({type:'playback.ended',responseId:'r',playedMs:720});
  c.voice.speak('明天晴。',['forecast'],'announcement',{taskTurn:'old'});
  await vi.advanceTimersByTimeAsync(2200);
  expect(c.speech()).toEqual([]);
  await vi.advanceTimersByTimeAsync(2900);
  expect(c.speech()).toEqual([t('earlierWeather')+'明天晴。']);
  c.voice.stop();
});
