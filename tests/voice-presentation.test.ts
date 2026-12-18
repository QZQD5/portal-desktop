import { expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { VoiceActivity, VoiceControl } from '../desktop/renderer/voice/control';
import { VoiceCall } from '../desktop/renderer/app/components/voice-call';
import { VoicePresentationStream } from '../desktop/renderer/voice/presentation';
import { voiceMessages } from '../desktop/renderer/chat/models/voice-messages';
import { normalizeHistoryRows } from '../desktop/renderer/chat/history/history-cache';
import { formatCallDuration, isVoiceState, type VoicePresentation, type VoiceState } from '../desktop/shared/voice';
import type { Message } from '../desktop/renderer/chat/models/chat';

it('reserves phone controls for the desktop call surface and validates the call clock', () => {
  const state: VoiceState = { state: 'connecting', muted: false, error: '', transcript: '', task: '',
    call: { speaking: false } };
  expect(isVoiceState(state)).toBe(true);
  expect(isVoiceState({ ...state, call: { speaking: 'true' } })).toBe(false);
  expect(isVoiceState({ ...state, call: { speaking: true, connectedAt: Infinity } })).toBe(false);
  expect(isVoiceState({ ...state, dictation: 'recording' })).toBe(false);
  expect(isVoiceState({ ...state, state: 'stopped' })).toBe(false);
  expect(renderToStaticMarkup(createElement(VoiceActivity, { state, command() {} }))).toBe('');
  expect(renderToStaticMarkup(createElement(VoiceControl, { state, command() {} }))).toBe('');
  expect([0, 61999, 3600000, 3723001].map(formatCallDuration)).toEqual(['00:00', '01:01', '1:00:00', '1:02:03']);
});

it('shows when capture pauses for pending audio and restores normal call controls on recovery', () => {
  const state: VoiceState = { state: 'ready', muted: false, microphone: 'backpressure', inputLevel: 0.8,
    error: '', userTranscript: '上一句话', transcript: '', task: '' };
  expect(isVoiceState(state)).toBe(true);
  const props = { state, command() {} };
  const activity = renderToStaticMarkup(createElement(VoiceActivity, props));
  expect(activity).toContain('收音暂缓，正在发送已录音频');
  expect(activity).not.toContain('上一句话');
  expect(activity).toContain('结束语音通话');
  expect(renderToStaticMarkup(createElement(VoiceControl, props))).toContain('data-receiving="false"');
  expect(renderToStaticMarkup(createElement(VoiceActivity, { ...props, state: { ...state, microphone: 'ready' } }))).toContain('上一句话');
});

it('offers dictation beside calls and only enables finish once the microphone is recording', () => {
  const idle: VoiceState = { state: 'stopped', muted: false, error: '', transcript: '', task: '', dictationAvailable: true };
  const controls = (state: VoiceState) => renderToStaticMarkup(createElement(VoiceControl, { state, command() {} }));
  const activity = (state: VoiceState) => renderToStaticMarkup(createElement(VoiceActivity, { state, command() {} }));
  expect(controls(idle)).toContain('开始听写');
  expect(controls(idle)).toContain('开启语音通话');
  expect(controls({ ...idle, state: 'ready' })).not.toContain('开始听写');
  const opening: VoiceState = { ...idle, state: 'connecting', dictation: 'recording', microphone: 'starting' };
  expect(controls(opening)).toMatch(/aria-label="完成听写"[^>]*disabled/);
  expect(controls(opening)).toContain('正在连接语音');
  expect(controls(opening)).toContain('取消听写');
  expect(controls({ ...opening, state: 'ready' })).toContain('正在打开麦克风');
  const recording: VoiceState = { ...opening, state: 'ready', microphone: 'ready' };
  expect(controls(recording)).not.toMatch(/开启语音通话|暂停收音|disabled/);
  expect(controls(recording)).toContain('完成听写');
  expect(controls(recording)).toContain('请说话');
  expect(controls(recording)).toContain('dictation-waveform');
  expect(activity(recording)).toBe('');
  const finishing = controls({ ...recording, dictation: 'finishing' });
  expect(finishing).toContain('正在转写');
  expect(finishing).toMatch(/aria-label="完成听写"[^>]*disabled/);
});

function fixture() {
  let value!: VoicePresentation;
  const stream = new VoicePresentationStream('scene', snapshot => { value = snapshot; });
  const receive = (event: Parameters<typeof stream.receive>[0]) => { stream.receive(event); stream.tick(0); };
  const state = (): VoiceState => ({ state: 'ready', muted: false, error: '', transcript: '', task: '', presentation: value });
  const message = (key: string, text: string): Message => ({ kind: 'message', id: key, role: 'being',
    text, streaming: false, timestamp: '', label: 'Being', consecutive: false, sceneId: 'scene',
    createdAt: Date.now(), voiceKey: key, voicePending: true });
  return { stream, receive, state, message, value: () => value };
}

it('shows each call task once, keeps its number as the queue advances and hides private content', () => {
  const f = fixture();
  const panel = (queueLimit?: number) => renderToStaticMarkup(createElement(VoiceCall, {
    state: { ...f.state(), call: { speaking: true, queueLimit } },
    name: 'Alice', beingId: 'alice', command() {},
  }));
  const first = { id: 'a', taskNumber: 1, objective: '查明天天气', status: 'running' };
  const second = { id: 'b', taskNumber: 2, objective: '私信里有不公开的地址', status: 'queued' };
  const third = { id: 'c', taskNumber: 3, objective: '查日程', status: 'queued' };
  const fourth = { id: 'd', taskNumber: 4, objective: '处理私人报告', status: 'queued' };
  const fifth = { id: 'e', taskNumber: 5, objective: '查新闻', status: 'queued' };
  const sixth = { id: 'f', taskNumber: 6, objective: '查后天天气', status: 'queued' };
  f.receive({ type: 'task.snapshot', tasks: [
    { ...first, id: 'old', status: 'completed', completedAt: 1 },
    { id: 'later', status: 'scheduled', objective: '明天提醒' },
  ] });
  f.receive({ type: 'tool.call', name: 'get_current_time', callId: 'tool', status: 'running' });
  expect(panel()).not.toContain('通话任务');
  for (const task of [first, second, third, fourth, fifth, sixth]) f.receive({ type: 'task.' + task.status, task });
  f.receive({ type: 'task.queue_full', limit: 6 });
  f.receive({ type: 'task.progress', task: { ...first, activity: [{ type: 'think', text: '内部信息' }] } });
  const full = panel(6);
  expect(full).toContain('正在说话');
  expect(full).toContain('最多同时接 6 件');
  expect(full.match(/<li\b/g)).toHaveLength(6);
  expect(full).toMatch(/第 1 件.*天气.*思考中.*第 2 件.*消息.*排队第 1 位.*第 3 件.*日程.*排队第 2 位.*第 4 件.*排队第 3 位/);
  expect(full).toMatch(/第 5 件.*新闻.*排队第 4 位.*第 6 件.*天气.*排队第 5 位/);
  expect(full).not.toMatch(/不公开|私人报告|内部信息/);
  f.receive({ type: 'task.completed', task: { ...first, status: 'completed', completedAt: Date.now() } });
  f.receive({ type: 'task.running', task: { ...second, status: 'running' } });
  f.receive({ type: 'task.failed', task: { ...third, status: 'failed', error: 'HTTP 503', completedAt: Date.now() } });
  const next = panel();
  expect(next).toMatch(/第 1 件.*已完成.*第 2 件.*处理中.*第 3 件.*未成功.*第 4 件.*排队第 1 位/);
  expect(next).toMatch(/第 5 件.*排队第 2 位.*第 6 件.*排队第 3 位/);
  expect(next).not.toContain('HTTP 503');
  expect(isVoiceState(f.state())).toBe(true);
  f.receive({ type: 'task.completed', task: { ...second, status: 'completed' } });
  for (const task of [fourth, fifth, sixth]) f.receive({ type: 'task.cancelled', task: { ...task, status: 'cancelled' } });
  f.receive({ type: 'task.queued', task: { ...first, id: 'g', status: 'queued' } });
  expect(panel().match(/<li\b/g)).toHaveLength(1);
  expect(panel()).toMatch(/第 1 件.*排队第 1 位/);
});

it('keeps an older background task visible as new requests replace finished tasks', () => {
  const f = fixture();
  const tasks = ['delegated','completed','running','queued','queued','queued','queued'].map((status, index) => ({
    id: 'job-' + index, objective: '查新闻', taskNumber: index + 1, status,
  }));
  f.receive({ type: 'task.snapshot', tasks });
  const panel = renderToStaticMarkup(createElement(VoiceCall, {
    state: { ...f.state(), call: { speaking: false } }, name: 'Alice', beingId: 'alice', command() {},
  }));
  expect(panel).not.toContain('第 2 件');
  expect(panel.match(/<li\b/g)).toHaveLength(6);
  expect(panel).toMatch(/第 1 件.*后台处理中.*第 3 件.*处理中.*第 4 件.*排队第 1 位.*第 5 件.*新闻.*排队第 2 位/);
  expect(panel).toMatch(/第 6 件.*排队第 3 位.*第 7 件.*排队第 4 位/);
});

it('renders actual voice deltas before transcript.final or audio.done and advances with the speaker clock', () => {
  const f = fixture();
  f.receive({ type: 'response.started', responseId: 'config', origin: 'model' });
  f.receive({ type: 'transcript.delta', role: 'assistant', responseId: 'config', content: '这台电脑的配置是' });
  expect(f.value().messages[0].text).toBe('这台电');
  expect(f.value().messages[0].streaming).toBe(true);
  f.stream.audio('config', 0, 10);
  f.stream.tick(0.5);
  expect(f.value().messages[0].text.length).toBeGreaterThan(3);
  f.receive({ type: 'transcript.delta', role: 'assistant', responseId: 'config', content: '实时读取的结果，继续说明。' });
  f.stream.tick(1);
  expect(f.value().messages[0].text).toBe('这台电脑的配置是实时读');
  f.receive({ type: 'transcript.final', role: 'assistant', responseId: 'config', content: '这台电脑的配置是实时读取的结果，继续说明。' });
  f.receive({ type: 'audio.done', responseId: 'config' });
  const before = f.value().messages[0].text;
  f.stream.tick(1);
  expect(f.value().messages[0].text).toBe(before);
  expect(f.value().messages[0].text.length).toBeLessThan(22);
  f.stream.ended('config'); f.stream.tick(10);
  expect(f.value().messages[0].streaming).toBe(false);
});

it('keeps the next result hidden through history refresh and audio.done until actual playback ends', () => {
  const f = fixture();
  f.receive({ type: 'response.started', responseId: 'config', origin: 'announcement' });
  f.receive({ type: 'transcript.final', role: 'assistant', origin: 'announcement', responseId: 'config', taskIds: ['config'], content: '电脑配置详细结果' });
  f.stream.audio('config', 0, 20);
  f.receive({ type: 'task.output.delta', taskId: 'memory', content: '内存实时读数' });
  f.receive({ type: 'audio.done', responseId: 'config' });
  const saved = [f.message('agent:config', '电脑配置详细结果'), f.message('agent:memory', '内存实时读数')];
  expect(voiceMessages(saved, f.state()).map(row => row.id)).toEqual(['voice-live:agent:config']);
  f.stream.tick(5);
  expect(voiceMessages(saved, f.state())).toHaveLength(1);
  f.stream.ended('config'); f.stream.tick(20);
  expect(voiceMessages(saved, f.state()).map(row => row.id)).toEqual(['voice-live:agent:config', 'voice-live:agent:memory']);
  expect((voiceMessages(saved, f.state())[1] as Message).text).toBe('内存实');
  expect(saved[0].text).toBe('电脑配置详细结果');
});

it('streams Being output immediately, replaces replay snapshots, and never creates a duplicate archive bubble', () => {
  const f = fixture();
  f.receive({ type: 'task.output.delta', taskId: 'memory', content: '内存' });
  expect(voiceMessages([], f.state()).map(row => 'text' in row && row.text)).toEqual(['内存']);
  f.receive({ type: 'task.output.delta', taskId: 'memory', content: '内存实时读数' });
  f.receive({ type: 'task.output.delta', taskId: 'memory', content: '内存实时读数' });
  const projected = voiceMessages([f.message('agent:memory', '内存实时读数，完整结果')], f.state());
  expect(projected).toHaveLength(1);
  expect((projected[0] as Message).text).toBe('内存实时读数');
  expect((projected[0] as Message).streaming).toBe(true);
});

it.each(['stream', 'snapshot'])('keeps the full task %s in one bubble during and after a shortened announcement', source => {
  const f = fixture();
  const result = '摘要：青石还有一项待确认。\n\n| 事项 | 进度 |\n| 日期 | 待确认 |';
  if (source === 'stream') f.receive({ type: 'task.output.delta', taskId: 'job', content: result });
  else f.receive({ type: 'task.snapshot', tasks: [{ id: 'job', status: 'completed', notificationStatus: 'queued', result }] });
  const speech = { role: 'assistant', responseId: 'short', origin: 'announcement', taskIds: ['job'] };
  f.receive({ type: 'transcript.delta', ...speech, content: '青石还有' });
  expect(f.value().messages).toMatchObject([{ key: 'agent:job', text: result }]);
  f.receive({ type: 'transcript.final', ...speech, content: '青石还有一项待确认。' });
  expect(voiceMessages([], f.state())).toMatchObject([{ text: result }]);
  f.stream.clear();
  f.stream.tick(1);
  expect(voiceMessages([f.message('agent:job', result)], f.state())).toMatchObject([{ text: result, streaming: false }]);
  expect(f.value().messages).toMatchObject([{ text: result, streaming: false }]);
});

it('releases buffered results as text on interruption and ignores voice visibility when disconnected', () => {
  const f = fixture();
  f.receive({ type: 'response.started', responseId: 'config', origin: 'model' });
  f.receive({ type: 'transcript.delta', role: 'assistant', responseId: 'config', content: '配置说明' });
  f.stream.audio('config', 0, 10);
  f.receive({ type: 'task.output.delta', taskId: 'memory', content: '内存实时读数' });
  const saved = [f.message('voice:config', '配置说明'), f.message('agent:memory', '内存实时读数')];
  f.stream.clear(); f.stream.tick(1);
  expect(voiceMessages(saved, f.state()).map(row => (row as Message).text)).toEqual(['配置说明', '内存实时读数']);
  expect(voiceMessages(saved, { ...f.state(), state: 'stopped' }).filter(row => row.kind === 'message').map(row => row.text))
    .toEqual(['配置说明', '内存实时读数']);
  expect(isVoiceState(f.state())).toBe(true);
});

it('preserves presentation identity through normalization and hides a pending row even before its websocket event', () => {
  const f = fixture(); f.stream.tick(0);
  const rows = normalizeHistoryRows([{ seq: 1, role: 'assistant', content: '内存读数', voiceKey: 'agent:memory', voicePending: true }]);
  expect(rows[0].voiceKey).toBe('agent:memory');
  expect(rows[0].voicePending).toBe(true);
  expect(voiceMessages([f.message('agent:memory', '内存读数')], f.state())).toEqual([]);
  expect(voiceMessages([{ ...f.message('agent:memory', '内存读数'), sceneId: 'other' }], f.state())).toHaveLength(1);
});

it('keeps spoken progress separate from the task result and does not rewind a recovered Being stream', () => {
  const f = fixture();
  f.receive({ type: 'task.snapshot', tasks: [{ id: 'memory', notificationStatus: 'pending' }] });
  f.receive({ type: 'response.started', origin: 'progress', responseId: 'progress' });
  f.receive({ type: 'transcript.final', origin: 'progress', role: 'assistant', responseId: 'progress', taskIds: ['memory'], content: '正在读取内存' });
  f.stream.audio('progress', 0, 10);
  f.receive({ type: 'task.output.delta', taskId: 'memory', content: '内存读取完成' });
  expect(f.value().messages.find(row => row.key === 'agent:memory')?.visible).toBe(false);
  expect(f.value().messages.find(row => row.key === 'voice:progress')?.text).toBe('正在读');
  f.stream.ended('progress'); f.stream.tick(10);
  f.receive({ type: 'transcript.final', origin: 'announcement', role: 'assistant', responseId: 'result', taskIds: ['memory'], content: '内存读取完成' });
  f.stream.audio('result', 10, 1);
  f.receive({ type: 'audio.done', responseId: 'result' });
  f.stream.tick(11);
  const text = f.value().messages.find(row => row.key === 'agent:memory')?.text;
  f.receive({ type: 'task.output.delta', taskId: 'memory', content: '内存' });
  expect(f.value().messages.find(row => row.key === 'agent:memory')?.text).toBe(text);
});

it('never reopens an older result after an interruption and a newer spoken reply', () => {
  const f = fixture();
  const result = '内存实时读数：物理内存已用 88.5%，完整结果与建议。';
  f.receive({ type: 'task.output.delta', taskId: 'memory', content: '内存实时读数' });
  f.stream.clear(); f.stream.tick(0);
  f.receive({ type: 'task.output.delta', taskId: 'memory', content: result });
  f.receive({ type: 'task.completed', task: { id: 'memory', status: 'completed', notificationStatus: 'pending', result } });
  f.receive({ type: 'response.started', responseId: 'disk', origin: 'model' });
  f.receive({ type: 'transcript.final', role: 'assistant', responseId: 'disk', origin: 'model', content: '好，我把磁盘分析也加上。' });
  f.stream.audio('disk', 0, 7);
  f.receive({ type: 'audio.done', responseId: 'disk' });
  f.stream.ended('disk'); f.stream.tick(7);
  const saved = [f.message('agent:memory', result), f.message('voice:disk', '好，我把磁盘分析也加上。')];
  expect((voiceMessages(saved, f.state())[0] as Message).text).toBe(result);
  f.receive({ type: 'transcript.final', role: 'assistant', origin: 'announcement', responseId: 'memory-speech', taskIds: ['memory'], content: result });
  f.stream.audio('memory-speech', 7, 40);
  f.receive({ type: 'audio.done', responseId: 'memory-speech' });
  f.stream.tick(8);
  const rows = voiceMessages(saved, f.state()) as Message[];
  expect(rows.map(row => row.streaming)).toEqual([false, false]);
  expect(rows[0].text).toBe(result);
  expect(f.value().messages[0].text).toBe(result);
  f.receive({ type: 'task.output.delta', taskId: 'memory', content: '内存实时读数' });
  expect(f.value().messages[0].text).toBe(result);
});

it('keeps text released by interruption complete when the task produces more output before history refresh', () => {
  const f = fixture();
  f.receive({ type: 'task.output.delta', taskId: 'memory', content: '内存' });
  f.stream.clear(); f.stream.tick(0);
  f.receive({ type: 'task.output.delta', taskId: 'memory', content: '内存实时读数，后续输出。' });
  expect(voiceMessages([], f.state()).map(row => ({ text: (row as Message).text, streaming: (row as Message).streaming })))
    .toEqual([{ text: '内存实时读数，后续输出。', streaming: false }]);
});

it('orders archived voice bubbles by the same timestamp displayed on them', () => {
  const f = fixture(), now = Date.now();
  f.receive({ type: 'task.output.delta', taskId: 'memory', content: '内存实时读数' });
  f.stream.clear(); f.stream.tick(0);
  const user = { ...f.message('', '再分析一下磁盘。'), id: 'disk-request', voiceKey: undefined,
    role: 'user' as const, createdAt: now + 1000, timestamp: '17:46:36' };
  const memory = { ...f.message('agent:memory', '内存实时读数'), createdAt: now + 4000, timestamp: '17:46:39' };
  const disk = { ...f.message('', '好，我把磁盘分析也加上。'), id: 'disk-reply', voiceKey: undefined,
    createdAt: now + 5000, timestamp: '17:46:40' };
  const rows = voiceMessages([user, memory, disk], f.state()) as Message[];
  expect(rows.map(row => row.text)).toEqual([user.text, memory.text, disk.text]);
  expect(rows.map(row => row.createdAt)).toEqual([user.createdAt, memory.createdAt, disk.createdAt]);
  expect(rows.map(row => row.timestamp)).toEqual(['17:46:36', '17:46:39', '17:46:40']);
});

it('hides only the archived agent result for a task whose output was discarded', () => {
  const f = fixture();
  f.receive({ type: 'task.snapshot', tasks: [{ id: 'cancelled', status: 'cancelled', objective: '任务', discard_output: true }] });
  const rows = voiceMessages([
    { ...f.message('agent:cancelled', '已丢弃的结果'), voicePending: false },
    { ...f.message('voice:cancelled', '另一个语音回复'), voicePending: false },
    { ...f.message('ordinary', '普通文字回复'), voiceKey: undefined },
  ], f.state());
  expect(rows.flatMap(row => row.kind === 'message' ? [row.text] : [])).toEqual(['另一个语音回复', '普通文字回复']);
});

it('projects delegated task activity immediately above its spoken result', () => {
  const f = fixture();
  f.receive({ type: 'task.snapshot', tasks: [{
    id: 'delegate', scene: { scene_id: 'scene', scene_meta: { scene_label: '当前场景' } },
    status: 'running', objective: '查询任务状态', startedAt: 10,
    activity: [
      { type: 'think', id: 'think-1', text: '正在分析', done: true },
      { type: 'tool', id: 'tool-1', name: '查询任务', inputDetail: '{"scope":"all"}', done: true,
        result: '已完成', resultDetail: '任务列表返回 2 项' },
    ],
  }] });
  f.receive({ type: 'transcript.final', role: 'assistant', origin: 'announcement', responseId: 'reply', taskIds: ['delegate'], content: '任务结果已返回。' });
  f.stream.audio('reply', 0, 1); f.receive({ type: 'audio.done', responseId: 'reply' });
  f.stream.ended('reply'); f.stream.tick(2);
  const rows = voiceMessages([f.message('agent:delegate', '任务结果已返回。')], f.state());
  expect(rows.map(row => row.kind)).toEqual(['run', 'message']);
  expect(rows[0].kind === 'run' && rows[0].entries[1].name).toBe('查询任务');
});

it('projects voice tool calls above the response that owns them', () => {
  const f = fixture();
  f.receive({ type: 'tool.call', callId: 'call-1', responseId: 'reply', name: 'get_agent_task_status', status: 'running', arguments: { task_id: 'opd' } });
  f.receive({ type: 'tool.call', callId: 'call-1', responseId: 'reply', name: 'get_agent_task_status', status: 'completed', result: '{"status":"running"}' });
  f.receive({ type: 'response.started', responseId: 'reply', origin: 'model' });
  f.receive({ type: 'transcript.final', role: 'assistant', responseId: 'reply', content: '正在帮你查询。' });
  f.stream.audio('reply', 0, 1); f.receive({ type: 'audio.done', responseId: 'reply' });
  f.stream.ended('reply'); f.stream.tick(2);
  const rows = voiceMessages([f.message('voice:reply', '正在帮你查询。')], f.state());
  expect(rows.map(row => row.kind)).toEqual(['run', 'message']);
  expect(rows[0].kind === 'run' && rows[0].entries[0].name).toBe('get_agent_task_status');
});
