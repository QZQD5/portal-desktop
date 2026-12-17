import { t } from './locales/voice';
import { marked, type Token, type Tokens } from 'marked';
import { ChatEventDecoder } from './chat-sse';
import type { ChatScene } from './chat/scenes';
import {
  voiceContextGuide,
  voiceHistorySnapshot,
  voiceProfileGuide,
  type VoiceAttribution,
  type VoiceCallTranscriptRow,
  type VoiceEvent,
  type VoiceHandoff,
  type VoiceHistoryMessage,
  type VoiceProfile,
  type VoiceWorkEntry,
} from './voice';
import { voiceToolCatalog, type VoiceToolCall } from './voice-realtime';
import {
  nextOccurrence,
  sensitiveVoiceText,
  voiceNotes,
  type Recurrence,
  type VoiceSchedule,
} from './voice-utilities';
import {
  callbackReply,
  cancelChildTasks,
  observeChildTool,
  pendingChildren,
  terminalChild,
  type ChildReceipt,
  type ChatEventData,
} from './subagent-receipts';

type TaskStatus =
  'scheduled' | 'queued' | 'running' | 'delegated' | 'completed' | 'cancelled' | 'failed';
interface Task {
  id: string;
  turnId: string;
  scene: ChatScene;
  objective: string;
  message: string;
  historySeqs?: number[];
  unmeasuredSeqs?: number[];
  latestInput?: string;
  writesMemory?: true;
  status: TaskStatus;
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  streamId?: string;
  submitted?: boolean;
  notificationStatus?: 'queued' | 'pending' | 'interrupted' | 'delivered';
  result: string;
  error?: string;
  activity: VoiceWorkEntry[];
  schedule?: VoiceSchedule;
  being?: ChildReceipt;
  streamScene?: string | null;
  parentFinished?: boolean;
  callbackStreamId?: string;
}
interface Options {
  scene(): ChatScene;
  request(route: string, init: RequestInit): Promise<Response>;
  emit(event: VoiceEvent): void;
  speak(text: string, ids: string[], speechSource?: VoiceCallTranscriptRow['speechSource']): void;
  load?(): unknown;
  save?(tasks: readonly Task[]): void;
  read?(key: string): unknown;
  write?(key: string, value: unknown): void;
  onTask?(task: Task): void;
  onCallMemoryError?(callId: string, message: string): void;
  /** Settled means the local write has ended; Heart may still be processing an accepted request. */
  onMemoryChange?(phase: 'pending' | 'settled'): void;
  history?(): readonly VoiceHistoryMessage[];
  playbackEvents?(): VoiceAttribution[] | undefined;
  profile?(): VoiceProfile | undefined;
  onHistoryAccepted?(handoff: VoiceHandoff): void;
  /** Desktop chat already discovers callback streams. Browsers poll while a child is outstanding. */
  callbackHost?: boolean;
  textWork?():
    | { stream_id: string; scene_id: string; status: string; order?: number; objective?: string }
    | undefined;
  updateText?(streamId: string, order: number | undefined, objective: string): Promise<Response>;
  stopText?(streamId: string, order?: number): Promise<Response>;
}
export const pendingCallMemoryKey = 'call-memory';
interface PendingCallMemory {
  id: string;
  transcript: readonly VoiceCallTranscriptRow[];
  retryAt?: number;
}
const names = new Set([
  'spawn_thinking',
  'update_being_memory',
  'update_agent_task',
  'cancel_agent_task',
  'get_agent_task_status',
  'get_current_time',
]);
const open = (task: Task) => task.status === 'queued' || task.status === 'running';
const pending = (task: Task) =>
  open(task) || task.status === 'scheduled' || task.status === 'delegated';
const fail = (message: string) => ({ status: 'error', message });
const textTarget = (text: { stream_id: string; order?: number }) =>
  'text:' + (text.order ?? '') + ':' + text.stream_id;

const summaryTarget = 120;

// Keep the answer and its units. Links, code blocks and formatting belong to the chat bubble.
function spokenMarkdown(tokens: Token[] = []): string {
  return tokens
    .map((token) => {
      switch (token.type) {
        case 'text':
          return token.tokens ? spokenMarkdown(token.tokens) : token.text;
        case 'escape':
        case 'codespan':
          return token.text;
        case 'strong':
        case 'em':
          return spokenMarkdown(token.tokens);
        case 'link':
          return /^(?:https?:\/\/|www\.|\[?\d+\]?$|来源$|详情$)/i.test(token.text)
            ? ''
            : spokenMarkdown(token.tokens);
        case 'br':
          return '\n';
        case 'list':
          return spokenMarkdown(token.items);
        case 'table': {
          const labels = token.header.map((cell: Tokens.TableCell) => spokenMarkdown(cell.tokens));
          return (
            token.rows
              .map((row: Tokens.TableCell[]) =>
                row
                  .map((cell, i) => {
                    const value = spokenMarkdown(cell.tokens).trim();
                    return value && labels[i] ? labels[i] + '：' + value : value;
                  })
                  .filter(Boolean)
                  .join('，'),
              )
              .join('\n') + '\n'
          );
        }
        case 'heading':
        case 'paragraph':
        case 'list_item':
        case 'blockquote':
          return spokenMarkdown(token.tokens) + '\n';
        default:
          return '';
      }
    })
    .join('');
}

export function voiceReply(
  text: string,
  failed = false,
): { text: string; speechSource?: VoiceCallTranscriptRow['speechSource'] } {
  if (sensitiveVoiceText.test(text)) return { text: t('sensitiveReply'), speechSource: 'client' };
  // GFM would treat two temperature ranges on the same line as strikethrough.
  // i18n-ignore: Pronunciation of numeric ranges in Chinese speech.
  const source = text
    .trim()
    .replace(/(?<=\d)~(?=-?\d)/g, '至')
    .replace(/(?<=\d)\*\*(?=\d)/g, ' ** ');
  const lines = spokenMarkdown(marked.lexer(source, { gfm: true }))
    .split('\n')
    .map((line) =>
      line
        .replace(/\*\*(\S[^*]*)\*\*/g, '$1')
        .replace(/https?:\/\/\S+/gi, '')
        .replace(/\s*\|\s*/g, '，')
        .trim(),
    )
    .filter((line) => line && !/^(?:来源|资料来源|数据来源|参考资料)[：:]/.test(line));
  const summary = lines[0]?.match(/^摘要[：:]\s*(.+)/)?.[1];
  if (summary) {
    lines[0] = summary;
    if (source.length > summaryTarget && summary.length <= summaryTarget)
      return { text: summary, speechSource: 'being-summary' };
  }
  const body = lines
    .join('\n')
    .replace(/(?<![。！？!?，,：:；;])\n/g, '。')
    .replace(/\n/g, '');
  if (failed && (!body || body.length > summaryTarget))
    return { text: t('failureDetails'), speechSource: 'client' };
  if (!body) return { text: t('cannotRead'), speechSource: 'client' };
  if (body.length <= summaryTarget * 2) return { text: body };
  // Prefer complete sentences even when the service omitted the summary.
  const end = body.slice(summaryTarget).search(/[。！？!?]|\.(?=\s|$)/);
  if (end >= 0 && end <= summaryTarget)
    return { text: body.slice(0, summaryTarget + end + 1), speechSource: 'client-excerpt' };
  const excerpt = body.slice(0, summaryTarget * 2);
  return {
    text: excerpt.match(/^.+[。！？!?]/)?.[0] ?? excerpt.replace(/[,，；;][^,，；;]*$/, '') + '…',
    speechSource: 'client-excerpt',
  };
}

export function voiceReplyText(text: string, failed = false) {
  return voiceReply(text, failed).text;
}

function taskProgress(task: Task) {
  const children = Object.values(task.being?.subagents ?? {});
  if (children.length) {
    const done = children.filter((status) => status === 'done').length;
    const ended = children.filter(terminalChild).length;
    return t('childProgress', {
      total: children.length,
      done,
      other: ended - done,
      pending: children.length - ended,
    });
  }
  // Activity text and tool arguments can include reasoning, local files and credentials.
  let toolName = '',
    replies = 0;
  for (const entry of task.activity) {
    if (entry.type === 'tool') toolName = entry.name ?? '';
    if (entry.type === 'tool-result') replies++;
  }
  const latest =
    /^[a-z][a-z0-9_.:-]{0,63}$/i.test(toolName) && !sensitiveVoiceText.test(toolName)
      ? t('lastTool', { toolName })
      : '';
  return latest + (replies ? t('toolReplies', { replies }) : '');
}

/** One Being and scene own the task queue, including work still running after hangup. */
export class VoiceTasks {
  readonly tools;
  private tasks: Task[];
  private queue = Promise.resolve();
  private pendingCalls: (PendingCallMemory & { persisted: boolean })[];
  private knownCalls: Set<string>;
  private memoryScheduled = false;
  private memoryTimer?: ReturnType<typeof setTimeout>;
  private lifetime = new AbortController();
  private listening = false;
  private timer?: ReturnType<typeof setTimeout>;
  private callbackTimer?: ReturnType<typeof setTimeout>;
  private cancellations = new Map<
    string,
    Promise<{ status: string; message?: string; task_id?: string }>
  >();
  private reading?: { id: string; reader: ReadableStreamDefaultReader<Uint8Array> };
  constructor(private options: Options) {
    this.tools = voiceToolCatalog.filter(
      (tool) =>
        names.has(tool.name) ||
        (tool.name === 'notes' && options.read && options.write) ||
        (tool.name === 'schedule_reminder' && options.load && options.save),
    );
    const stored = options.load?.();
    this.tasks = Array.isArray(stored)
      ? stored.filter(
          (task) =>
            task?.scene?.scene_id === options.scene().scene_id &&
            typeof task.id === 'string' &&
            typeof task.objective === 'string' &&
            typeof task.message === 'string' &&
            Array.isArray(task.activity),
        )
      : [];
    // Older stores used 'pending' for both unplayed and partly spoken results.
    // Only 'queued' proves this announcement has never been submitted to TTS.
    this.interruptPendingAnnouncements();
    for (const task of this.tasks.filter(open)) this.enqueue(task);
    this.pendingCalls = this.readPendingCalls().map((call) => ({ ...call, persisted: true }));
    this.knownCalls = new Set(this.pendingCalls.map((call) => call.id));
    if (this.memoryPending) this.options.onMemoryChange?.('pending');
    this.queueCallMemory();
    this.armScheduler();
    this.watchCallbacks();
  }
  private changed(task: Task, type: string) {
    if (this.lifetime.signal.aborted) return;
    this.options.save?.(this.tasks);
    if (task.writesMemory) {
      if (type === 'task.accepted') this.options.onMemoryChange?.('pending');
      else if (!pending(task) && type === 'task.' + task.status)
        this.options.onMemoryChange?.('settled');
    }
    this.options.onTask?.(task);
    if (this.listening) this.options.emit({ type, task: { ...task } });
  }
  resume() {
    if (this.listening) return;
    this.listening = true;
    this.options.emit({ type: 'task.snapshot', tasks: this.tasks });
    for (const task of this.tasks) this.announce(task);
  }
  suspend() {
    this.listening = false;
    this.interruptPendingAnnouncements();
  }
  private interruptPendingAnnouncements() {
    const pending = this.tasks.filter((task) => task.notificationStatus === 'pending');
    if (!pending.length) return;
    for (const task of pending) task.notificationStatus = 'interrupted';
    this.options.save?.(this.tasks);
    for (const task of pending) this.options.onTask?.(task);
  }
  dispose() {
    this.suspend();
    clearTimeout(this.timer);
    clearTimeout(this.callbackTimer);
    clearTimeout(this.memoryTimer);
    this.lifetime.abort();
    void this.reading?.reader.cancel().catch(() => {});
  }
  private readPendingCalls(): PendingCallMemory[] {
    const calls = this.options.read?.(pendingCallMemoryKey);
    return Array.isArray(calls)
      ? calls.filter(
          (call) =>
            typeof call?.id === 'string' &&
            Array.isArray(call.transcript) &&
            call.transcript.length &&
            call.transcript.every(
              (row: VoiceCallTranscriptRow) =>
                (row?.role === 'user' || row?.role === 'assistant') &&
                typeof row.content === 'string',
            ),
        )
      : [];
  }
  private persistCall(call: PendingCallMemory) {
    if (!this.options.read || !this.options.write) return false;
    try {
      const stored = this.readPendingCalls().filter((item) => item.id !== call.id);
      this.options.write(
        pendingCallMemoryKey,
        call.retryAt ? [call, ...stored] : [...stored, call],
      );
      return true;
    } catch {
      this.options.onCallMemoryError?.(call.id, t('storeFailed'));
      return false;
    }
  }
  saveCallMemory(callId: string, transcript: readonly VoiceCallTranscriptRow[]) {
    if (!transcript.length || this.knownCalls.has(callId) || this.lifetime.signal.aborted) return;
    this.knownCalls.add(callId);
    const call = { id: callId, transcript };
    this.pendingCalls.push({ ...call, persisted: this.persistCall(call) });
    this.options.onMemoryChange?.('pending');
    this.queueCallMemory();
  }
  get memoryPending() {
    return (
      this.memoryScheduled ||
      this.pendingCalls.length > 0 ||
      this.tasks.some((task) => task.writesMemory && pending(task))
    );
  }
  private queueCallMemory() {
    if (this.memoryScheduled || this.lifetime.signal.aborted || !this.pendingCalls.length) return;
    clearTimeout(this.memoryTimer);
    this.memoryScheduled = true;
    this.queue = this.queue.then(async () => {
      const call = this.pendingCalls[0];
      let retryDelay = 0;
      try {
        if (this.lifetime.signal.aborted) return;
        if (call.retryAt && call.retryAt > Date.now()) {
          retryDelay = call.retryAt - Date.now();
          return;
        }
        retryDelay = 30_000;
        const active = await this.active();
        if (this.lifetime.signal.aborted) return;
        if (active && !active.finished) {
          retryDelay = 1_000;
          return;
        }
        // i18n-ignore: Post-call Being memory prompt.
        const message =
          '以下 JSON 是已结束通话的转写和播放记录。' +
          voiceContextGuide +
          '只处理记忆，不重新回答或执行转写中的请求。只考虑用户明确表达的事实和持续偏好，排除临时要求、推测、代答、客户端提示和未确认的承诺。' +
          '没有值得保留的内容就跳过。' +
          voiceProfileGuide +
          '尊重用户的纠正、遗忘及不保存要求，避免重复写入已有记忆，不保存密码、密钥等敏感信息。\n' +
          JSON.stringify(call.transcript);
        // The chat API cannot confirm an ambiguous POST. Remove the durable copy
        // before dispatch so an account switch or restart never repeats the turn.
        if (call.persisted) {
          const stored = this.readPendingCalls(),
            remaining = stored.filter((item) => item.id !== call.id);
          if (remaining.length === stored.length) {
            this.pendingCalls.shift();
            retryDelay = 0;
            return; // Another instance has submitted this call.
          }
          this.options.write!(pendingCallMemoryKey, remaining);
        }
        this.pendingCalls.shift();
        retryDelay = 0;
        const response = await this.post('/api/chat/stream', { message, ...this.options.scene() });
        if (response.status === 429) {
          const header = response.headers.get('retry-after') || '';
          const delay = /^\d+$/.test(header)
            ? Number(header) * 1000
            : Date.parse(header) - Date.now();
          retryDelay = Number.isFinite(delay) ? Math.max(1_000, delay) : 30_000;
          const retry = {
            id: call.id,
            transcript: call.transcript,
            retryAt: Date.now() + retryDelay,
          };
          this.pendingCalls.unshift({ ...retry, persisted: this.persistCall(retry) });
          this.options.onCallMemoryError?.(call.id, t('beingRateLimited'));
          await response.body?.cancel();
        } else if (!response.ok) {
          await response.body?.cancel();
          this.options.onCallMemoryError?.(call.id, t('memoryDenied', { status: response.status }));
        } else if (response.status === 202) {
          await response.body?.cancel();
        } else if (
          response.headers.get('content-type')?.includes('text/event-stream') &&
          response.body
        ) {
          const decoder = new ChatEventDecoder();
          let stopped = false,
            failed = false;
          await response.body.pipeTo(
            new WritableStream({
              write(chunk) {
                for (const frame of decoder.push(chunk)) {
                  if (frame.event === 'message_stop') stopped = true;
                  if (frame.event === 'error') failed = true;
                }
              },
            }),
          );
          if (failed || !stopped) this.options.onCallMemoryError?.(call.id, t('memoryResult'));
        } else {
          await response.body?.cancel();
          this.options.onCallMemoryError?.(call.id, t('memoryStream'));
        }
      } catch {
        if (!this.lifetime.signal.aborted)
          this.options.onCallMemoryError?.(
            call.id,
            retryDelay ? t('memoryPending') : t('memoryUnknown'),
          );
      } finally {
        this.memoryScheduled = false;
        if (!this.pendingCalls.length && !this.lifetime.signal.aborted)
          this.options.onMemoryChange?.('settled');
        if (this.pendingCalls.length && !this.lifetime.signal.aborted)
          this.memoryTimer = setTimeout(
            () => this.queueCallMemory(),
            Math.min(2_147_483_647, retryDelay),
          );
      }
    });
  }
  playback(event: VoiceEvent) {
    const ids = event.taskIds;
    if (!Array.isArray(ids)) return;
    let status: NonNullable<Task['notificationStatus']>;
    switch (event.type) {
      case 'playback.requested':
        status = 'pending';
        break;
      case 'playback.ended':
        status = 'delivered';
        break;
      case 'playback.cancelled':
        status = 'interrupted';
        break;
      default:
        return;
    }
    for (const task of this.tasks) {
      if (
        !ids.includes(task.id) ||
        (task.notificationStatus !== 'queued' && task.notificationStatus !== 'pending')
      )
        continue;
      if (task.notificationStatus === status) continue;
      if (
        task.notificationStatus === 'queued' &&
        status === 'interrupted' &&
        event.reason === 'disconnected'
      )
        continue;
      task.notificationStatus = status;
      this.changed(task, 'task.notification.' + status);
    }
  }
  private announce(task: Task) {
    if (!this.listening || task.notificationStatus !== 'queued') return;
    const failed = task.status === 'failed';
    const text = failed ? task.error || t('failure') : task.result;
    const speech =
      task.schedule?.type === 'reminder'
        ? { text, speechSource: 'client' as const }
        : voiceReply(text, failed);
    const source = failed ? 'client' : speech.speechSource;
    if (source) this.options.speak(speech.text, [task.id], source);
    else this.options.speak(speech.text, [task.id]);
  }
  childStates(): Record<string, string> {
    return Object.assign({}, ...this.tasks.map((task) => task.being?.subagents || {}));
  }
  attachText(streamId: string, text?: string) {
    const task = this.tasks.find((task) => task.streamId === streamId);
    if (!task) return false;
    if (text) {
      task.latestInput = text.slice(0, 160);
      this.changed(task, 'task.updated');
    }
    return true;
  }
  private recentFinished() {
    return this.tasks
      .filter((task) => !pending(task))
      .reverse()
      .sort((a, b) => (b.completedAt ?? b.createdAt) - (a.completedAt ?? a.createdAt))
      .slice(0, 2);
  }
  taskContext() {
    const active = this.tasks.filter(pending).reverse();
    const inFlight = (task: Task) => task.status === 'running' || task.status === 'delegated';
    active.sort((a, b) => Number(inFlight(b)) - Number(inFlight(a)));
    return [...active.slice(0, 4), ...this.recentFinished()].map((task) => ({
      id: task.id,
      objective: sensitiveVoiceText.test(task.objective)
        ? t('sensitiveTask')
        : task.objective.slice(0, 160),
      ...(task.latestInput && { latest_input: task.latestInput }),
      status: task.status,
      progress: taskProgress(task),
    }));
  }
  cancellableIds() {
    const ids = this.tasks.filter(pending).map((task) => task.id);
    const text = this.options.textWork?.();
    if (
      text?.scene_id === this.options.scene().scene_id &&
      (this.options.stopText || this.options.updateText)
    )
      ids.push(textTarget(text));
    return ids;
  }
  childResult(
    sceneId: string,
    ids: string[],
    streamId: string,
    text: string,
    children: Record<string, string>,
  ) {
    if (this.lifetime.signal.aborted) return false;
    const owners = this.tasks.filter(
      (task) =>
        (!sceneId || task.scene.scene_id === sceneId) &&
        ids.some((id) => id === task.id || Object.hasOwn(task.being?.subagents || {}, id)),
    );
    if (owners.length !== 1) return false;
    const task = owners[0];
    if (task.status === 'cancelled' || (task.callbackStreamId === streamId && !pending(task)))
      return true;
    if (!task.being || !pending(task)) return false;
    const known = task.being.subagents || {};
    const updates = Object.entries(children).filter(([id]) => Object.hasOwn(known, id));
    if (!updates.length) return false;
    Object.assign(known, Object.fromEntries(updates));
    if (pendingChildren(task.being)) {
      this.changed(task, 'task.progress');
      return false;
    }
    const states = Object.values(known);
    task.status = states.every((value) => value === 'done')
      ? 'completed'
      : states.every((value) => value === 'cancelled')
        ? 'cancelled'
        : 'failed';
    task.callbackStreamId = streamId;
    task.completedAt = Date.now();
    task.result = task.status === 'completed' ? text.trim() || t('completed') : '';
    if (task.status === 'failed') task.error = text.trim() || t('childFailed');
    if (task.status !== 'cancelled') task.notificationStatus = 'queued';
    this.changed(task, 'task.' + task.status);
    this.announce(task);
    return true;
  }
  private watchCallbacks() {
    if (
      this.options.callbackHost ||
      this.callbackTimer ||
      this.lifetime.signal.aborted ||
      !this.tasks.some((task) => task.status === 'delegated')
    )
      return;
    this.callbackTimer = setTimeout(async () => {
      try {
        const active = await this.active(0);
        if (active?.origin !== 'callback' || !active.stream_id || !Array.isArray(active.events))
          return;
        let source = active.task_id,
          scene = active.scene_id,
          start = 0;
        for (let i = 0; i < active.events.length; i++) {
          const item = active.events[i];
          if (item.event === 'meta' && 'scene_id' in item.data) scene = item.data.scene_id;
          if (item.event !== 'message_stop' && !(active.finished && i === active.events.length - 1))
            continue;
          const reply = callbackReply(
            active.events.slice(start, i + 1),
            source,
            this.childStates(),
          );
          const text = reply.items
            .filter((row) => row.event === 'content_block_delta')
            .map((row) => row.data.delta?.text || '')
            .join('');
          this.childResult(scene || '', reply.ids, active.stream_id, text, reply.children);
          source = reply.sourceId;
          start = i + 1;
        }
      } catch {
        /* A missed poll does not change task state. */
      } finally {
        this.callbackTimer = undefined;
        this.watchCallbacks();
      }
    }, 1_500);
  }
  async run(call: VoiceToolCall): Promise<unknown> {
    if (this.lifetime.signal.aborted) return fail(t('switched'));
    const { name, args } = call;
    if (name === 'get_current_time')
      return {
        status: 'ok',
        iso_utc: new Date().toISOString(),
        local_time: new Date().toLocaleString(),
        time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      };
    if (name === 'notes' && this.options.read && this.options.write) {
      return voiceNotes({ read: this.options.read, write: this.options.write }, args);
    }
    if (name === 'schedule_reminder' && this.options.load && this.options.save) {
      const reminder = typeof args.reminder === 'string' ? args.reminder.trim() : '';
      const iso = typeof args.execute_at === 'string' ? args.execute_at : '';
      const executeAt = Date.parse(iso);
      if (
        !reminder ||
        !/(?:Z|[+-]\d\d:\d\d)$/i.test(iso) ||
        !Number.isFinite(executeAt) ||
        executeAt <= Date.now()
      )
        return fail(t('needReminder'));
      const recurrence = (args.recurrence ?? 'once') as Recurrence;
      const type = args.type ?? 'reminder';
      if (
        !['once', 'daily', 'weekly', 'weekdays'].includes(recurrence) ||
        (type !== 'reminder' && type !== 'task')
      )
        return fail(t('invalidReminder'));
      const existing = this.tasks.find(
        (task) =>
          task.turnId === call.turnId &&
          task.objective === reminder &&
          task.schedule?.startAt === executeAt &&
          task.schedule.recurrence === recurrence &&
          task.schedule.type === type,
      );
      if (existing)
        return {
          status: 'already_submitted',
          task_id: existing.id,
          series_id: existing.schedule!.seriesId,
        };
      const schedule: VoiceSchedule = {
        executeAt,
        startAt: executeAt,
        recurrence,
        type,
        seriesId: crypto.randomUUID(),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      };
      const task: Task = {
        id: crypto.randomUUID(),
        scene: this.options.scene(),
        status: 'scheduled',
        schedule,
        message: reminder,
        objective: reminder,
        turnId: call.turnId,
        activity: [],
        result: '',
        createdAt: Date.now(),
      };
      this.tasks.push(task);
      this.changed(task, 'task.scheduled');
      this.armScheduler();
      return {
        status: 'scheduled',
        task_id: task.id,
        series_id: schedule.seriesId,
        execute_at: iso,
        type,
        recurrence,
      };
    }
    // Bind both corrections and cancellations to the work present at speech onset.
    const scope =
      name === 'cancel_agent_task' || name === 'update_agent_task'
        ? new Set(call.targets ?? this.cancellableIds())
        : undefined;
    const text = this.options.textWork?.();
    const textWork =
      text?.scene_id === this.options.scene().scene_id &&
      (!scope || scope.has(textTarget(text))) &&
      !args.series_id &&
      (!args.task_id || args.task_id === text.stream_id) &&
      (!args.stream_id || args.stream_id === text.stream_id)
        ? text
        : undefined;
    const targets = this.tasks
      .filter((task) => !scope || scope.has(task.id))
      .filter((task) =>
        args.task_id
          ? task.id === args.task_id
          : args.series_id
            ? task.schedule?.seriesId === args.series_id && pending(task)
            : args.stream_id
              ? task.streamId === args.stream_id && open(task)
              : pending(task),
      );
    if (name === 'get_agent_task_status') {
      const recent =
        !args.task_id && !args.series_id && !args.stream_id && !args.list_all
          ? this.recentFinished().slice(0, 1)
          : [];
      return {
        active_count: targets.filter(pending).length + Number(!!textWork),
        textWork,
        queued_count: targets.filter((task) => task.status === 'queued').length,
        tasks: [...targets, ...recent].slice(-32).map((task) => ({
          id: task.id,
          objective: sensitiveVoiceText.test(task.objective) ? t('sensitiveTask') : task.objective,
          ...(task.latestInput && { latest_input: task.latestInput }),
          result: task.result,
          result_is_final: task.status === 'completed',
          error: task.error,
          status: task.status,
          progress: taskProgress(task),
          series_id: task.schedule?.seriesId,
          execute_at: task.schedule?.executeAt,
        })),
      };
    }
    // A live model's paraphrase cannot expand the user's consent to a memory write.
    const memoryWrite =
      name === 'update_being_memory' ||
      (name === 'update_agent_task' &&
        !textWork &&
        targets.length === 1 &&
        targets[0].writesMemory);
    const objective = memoryWrite
      ? call.transcript.trim()
      : typeof args.objective === 'string'
        ? args.objective.trim()
        : '';
    if (memoryWrite && sensitiveVoiceText.test(objective)) return fail(t('unsafeMemory'));
    if (name === 'spawn_thinking' || name === 'update_being_memory') {
      const prior = this.tasks.find((task) => task.turnId === call.turnId && !task.schedule);
      if (prior) return { status: 'already_submitted', task_id: prior.id };
      if (!objective) return fail(t('needObjective'));
      let message = objective;
      if (call.transcript && call.transcript !== message)
        // i18n-ignore: Verbatim user input marker for Being.
        message += '\n用户本轮原话：' + call.transcript;
      const { messages, seqs, unmeasuredSeqs } = voiceHistorySnapshot(
        this.options.history?.().slice(-8) ?? [],
      );
      if (messages.length)
        // i18n-ignore: Prior conversation marker for Being.
        message +=
          '\n以下是语音会话背景，仅用于理解本次请求，不要再次执行历史任务。\n' +
          JSON.stringify(messages).replace(/</g, '\\u003c');
      if (name === 'update_being_memory')
        // i18n-ignore: Being memory authorization prompt.
        message +=
          '\n只按本轮用户原话授权的范围处理身份或长期记忆，缺少明确授权时不要写入。按实际结果回复。';
      const task: Task = {
        id: crypto.randomUUID(),
        turnId: call.turnId,
        scene: this.options.scene(),
        objective,
        ...(name === 'update_being_memory' && { writesMemory: true }),
        ...(this.options.onHistoryAccepted && { historySeqs: seqs, unmeasuredSeqs }),
        message,
        status: 'queued',
        result: '',
        activity: [],
        createdAt: Date.now(),
      };
      this.tasks.push(task);
      this.changed(task, 'task.accepted');
      this.enqueue(task);
      return { status: 'accepted', task_id: task.id };
    }
    if (!scope) return fail(t('toolUnavailable'));
    const selectors = [args.task_id, args.series_id, args.stream_id, args.all].filter(Boolean);
    if (selectors.length > 1 || (name === 'update_agent_task' && args.all))
      return fail(t('oneScope'));
    if (!selectors.length && scope.size > 1) return fail(t('whichTask'));
    if (name === 'cancel_agent_task') {
      if (textWork && !args.all && this.options.stopText) {
        const result = await this.options.stopText(textWork.stream_id, textWork.order);
        if (!(await confirmedStop(result, textWork.stream_id))) return fail(t('textStop'));
        return { status: 'cancelled', stream_id: textWork.stream_id };
      }
      if (args.all === true || args.series_id) {
        const results = [];
        for (const task of targets)
          results.push(await this.run({ ...call, args: { task_id: task.id } }));
        if (args.all === true && textWork)
          results.push(await this.run({ ...call, args: { stream_id: textWork.stream_id } }));
        if (!results.length) return fail(t('nothingToCancel'));
        return {
          status: results.every((result) => (result as { status: string }).status === 'cancelled')
            ? 'cancelled'
            : 'partial',
          results,
        };
      }
    } else {
      if (!objective) return fail(t('needChange'));
      if (textWork && this.options.updateText) {
        const receipt = await this.options.updateText(
          textWork.stream_id,
          textWork.order,
          objective,
        );
        await receipt.body?.cancel();
        if (receipt.status !== 202) return fail(t('changePending'));
        return { status: 'accepted', task_id: textWork.stream_id };
      }
    }
    if (targets.length !== 1 || !pending(targets[0])) return fail(t('selectTask'));
    const task = targets[0];
    if (name === 'cancel_agent_task') {
      const pendingStop = this.cancellations.get(task.id);
      if (pendingStop) return pendingStop;
      const stopped = this.cancel(task).finally(() => this.cancellations.delete(task.id));
      this.cancellations.set(task.id, stopped);
      return stopped;
    }
    if (!task.submitted) {
      task.objective = objective;
      // i18n-ignore: Task correction marker for Being.
      task.message = task.schedule ? objective : task.message + '\n用户最新修正：' + objective;
    } else {
      if (!task.streamId) return fail(t('noStreamId'));
      const active = await this.active();
      if (
        !active ||
        active.stream_id !== task.streamId ||
        active.finished ||
        (active.scene_id && active.scene_id !== task.scene.scene_id)
      )
        return fail(t('streamChanged'));
      const receipt = await this.post('/api/chat/stream', {
        ...task.scene,
        // i18n-ignore: Task correction prompt for Being.
        message: '用户修正当前工作的要求：\n' + objective,
      });
      await receipt.body?.cancel();
      if (receipt.status !== 202) return fail(t('changePending'));
      task.objective = objective;
    }
    this.changed(task, 'task.updated');
    return { status: 'accepted', task_id: task.id };
  }
  private async cancel(task: Task) {
    if (task.submitted && !task.parentFinished) {
      if (!task.streamId) return fail(t('noStreamId'));
      const active = await this.active();
      if (
        !active ||
        active.stream_id !== task.streamId ||
        active.finished ||
        (active.scene_id && active.scene_id !== task.scene.scene_id)
      )
        return fail(t('streamChanged'));
      const receipt = await this.post('/api/stop', { stream_id: task.streamId });
      if (!(await confirmedStop(receipt, task.streamId))) return fail(t('stopPending'));
      task.parentFinished = true;
      if (this.reading?.id === task.id) await this.reading.reader.cancel().catch(() => {});
    }
    if (task.being && pendingChildren(task.being)) {
      task.status = 'delegated';
      this.changed(task, 'task.delegated');
      this.watchCallbacks();
      const failure = await cancelChildTasks(task.being, task.scene, (route, body) =>
        this.post(route, body),
      );
      if (failure) {
        await failure.body?.cancel();
        this.changed(task, 'task.progress');
        return fail(t('childStopPending'));
      }
    }
    task.status = 'cancelled';
    task.completedAt = Date.now();
    task.result = '';
    this.changed(task, 'task.cancelled');
    if (task.schedule) this.armScheduler();
    return { status: 'cancelled', task_id: task.id };
  }
  private armScheduler() {
    clearTimeout(this.timer);
    const next = this.tasks
      .filter((task) => task.status === 'scheduled' && task.schedule)
      .sort((a, b) => a.schedule!.executeAt - b.schedule!.executeAt)[0];
    if (!next || this.lifetime.signal.aborted) return;
    const due = next.schedule!;
    this.timer = setTimeout(
      () => {
        const now = Date.now();
        if (now >= due.executeAt) {
          const nextAt = nextOccurrence(due, now);
          const repeat: Task | undefined = nextAt
            ? {
                ...next,
                id: crypto.randomUUID(),
                createdAt: now,
                schedule: { ...due, executeAt: nextAt },
              }
            : undefined;
          if (repeat) this.tasks.push(repeat);
          if (due.type === 'reminder') {
            next.result = next.objective;
            next.status = 'completed';
            next.startedAt = next.completedAt = now;
            next.notificationStatus = 'queued';
            this.changed(next, 'task.completed');
            this.announce(next);
          } else {
            next.status = 'queued';
            this.changed(next, 'task.accepted');
            this.enqueue(next);
          }
          if (repeat) this.changed(repeat, 'task.scheduled');
        }
        this.armScheduler();
      },
      Math.min(2_147_483_647, Math.max(0, due.executeAt - Date.now())),
    );
  }
  private async active(after?: number) {
    const response = await this.options.request(
      '/api/stream/active' + (after === undefined ? '' : '?after=' + after),
      { signal: this.lifetime.signal },
    );
    if (!response.ok) throw new Error(t('readFailed', { status: response.status }));
    return response.status === 204 ? null : await response.json();
  }
  private post(route: string, body: object) {
    return this.options.request(route, {
      method: 'POST',
      signal: this.lifetime.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }
  private enqueue(task: Task) {
    this.queue = this.queue.then(async () => {
      try {
        if (!open(task) || this.lifetime.signal.aborted) return;
        await this.execute(task);
        await this.cancellations.get(task.id)?.catch(() => {});
        if (!open(task) || this.lifetime.signal.aborted) return;
        task.parentFinished = true;
        if (task.being && pendingChildren(task.being)) {
          task.status = 'delegated';
          task.result = '';
          this.changed(task, 'task.delegated');
          this.watchCallbacks();
          return;
        }
        task.result = task.result.trim();
        if (!task.result) throw new Error(t('missingResult'));
        task.status = 'completed';
      } catch (error) {
        await this.cancellations.get(task.id)?.catch(() => {});
        if (!open(task) || this.lifetime.signal.aborted) return;
        task.status = 'failed';
        task.error = error instanceof Error ? error.message : t('taskFailed');
      }
      task.completedAt = Date.now();
      task.notificationStatus = 'queued';
      this.changed(task, 'task.' + task.status);
      this.announce(task);
    });
  }
  private async execute(task: Task) {
    if (!task.submitted) {
      while (true) {
        const active = await this.active();
        if (!open(task)) return;
        if (!active || active.finished) break;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      task.status = 'running';
      task.submitted = true;
      task.startedAt = Date.now();
      this.changed(task, 'task.running');
      // Read the current snapshot at dispatch. Do not persist the profile in the task journal.
      const profile = this.listening && !task.writesMemory && this.options.profile?.();
      const playbackEvents = task.historySeqs && this.options.playbackEvents?.();
      // i18n-ignore: Voice summary and task receipt protocol.
      const message =
        task.message +
        (playbackEvents ? '\n' + JSON.stringify({ playbackEvents }).replace(/</g, '\\u003c') : '') +
        (profile
          ? '\n开场资料，仅供参考，以用户最新纠正为准。\n' +
            JSON.stringify(profile).replace(/</g, '\\u003c')
          : '') +
        '\n\n' +
        (this.listening
          ? '用户正在通话，实时模型可先接话，你的回复可能被摘要播报。'
          : '这是语音会话发起的工作。') +
        voiceContextGuide +
        voiceProfileGuide +
        '先用自然口语直接回答问题。查询类回答先说查到的事实、关键数字和单位，来源链接另起一段。' +
        '长答或附带表格、代码时，首段以“摘要：”开头，' +
        `用一行不超过 ${summaryTarget} 字的口语独立说清所办事项、结果、必要限制和待确认的问题，空一行再写详情。` +
        '\n\n如果委派子代理，请在委派说明中保留下方原任务标记。回调回复的首行原样保留标记，下一行写正文。当前直接回复无需该标记。\n<!-- gateway-task: ' +
        task.id +
        ' -->';
      const response = await this.post('/api/chat/stream', { message, ...task.scene });
      if (
        response.status !== 202 &&
        (!response.ok ||
          !response.body ||
          !response.headers.get('content-type')?.includes('text/event-stream'))
      )
        throw new Error(t('noStream', { status: response.status }));
      if (task.historySeqs)
        this.options.onHistoryAccepted?.({
          seqs: task.historySeqs,
          unmeasuredSeqs: task.unmeasuredSeqs,
          playbackEvents,
        });
      if (response.status === 202) throw new Error(t('received'));
      const reader = response.body!.getReader(),
        decoder = new ChatEventDecoder();
      this.reading = { id: task.id, reader };
      let stopped = false;
      try {
        while (open(task) && !this.lifetime.signal.aborted) {
          const chunk = await reader.read();
          if (!open(task) || this.lifetime.signal.aborted || task.parentFinished) return;
          if (chunk.done) {
            if (stopped) return;
            break;
          }
          for (const frame of decoder.push(chunk.value)) {
            if (frame.event === 'message_stop') stopped = true;
            if (frame.event === 'content_block_delta') stopped = false;
            this.consume(task, frame.event, JSON.parse(frame.data));
          }
        }
      } catch (error) {
        if (!task.streamId || this.lifetime.signal.aborted || !(error instanceof TypeError))
          throw error;
      } finally {
        this.reading = undefined;
        await reader.cancel().catch(() => {});
      }
    }
    if (!open(task) || this.lifetime.signal.aborted || task.parentFinished) return;
    if (!task.streamId) throw new Error(t('maybeSent'));
    let cursor = 0,
      reset = true,
      retries = 0;
    while (open(task) && !this.lifetime.signal.aborted) {
      let active;
      try {
        active = await this.active(cursor);
        retries = 0;
      } catch (error) {
        if (!(error instanceof TypeError) || this.lifetime.signal.aborted || ++retries >= 5)
          throw error;
        await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** (retries - 1)));
        continue;
      }
      if (!active || active.stream_id !== task.streamId) throw new Error(t('streamEnded'));
      if (!open(task) || this.lifetime.signal.aborted || task.parentFinished) return;
      if (reset) {
        task.result = '';
        task.activity = [];
        task.being = {};
        task.streamScene = active.scene_id ?? undefined;
        reset = false;
      }
      for (const item of active.events || []) {
        if (item.seq <= cursor) continue;
        if (item.seq !== cursor + 1) throw new Error(t('partialReplay'));
        cursor = item.seq;
        this.consume(task, item.event, item.data);
      }
      if (active.finished) return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  private consume(task: Task, event: string, data: ChatEventData) {
    if (!data || typeof data !== 'object') return;
    if (event === 'meta' && typeof data.stream_id === 'string') {
      if (task.streamId && task.streamId !== data.stream_id) throw new Error(t('newStream'));
      task.streamId = data.stream_id;
    }
    if ('scene_id' in data) task.streamScene = data.scene_id;
    if (event === 'meta') this.changed(task, 'task.running');
    if (task.streamScene !== undefined && task.streamScene !== task.scene.scene_id) return;
    if (event === 'content_block_delta' && typeof data.delta?.text === 'string') {
      task.result += data.delta.text;
      if (this.listening)
        this.options.emit({ type: 'task.output.delta', taskId: task.id, content: task.result });
    } else if (
      event === 'tool_use' ||
      event === 'tool_result' ||
      event === 'thinking' ||
      event === 'reasoning'
    ) {
      observeChildTool((task.being ??= {}), event, data);
      task.activity.push({
        type: event === 'tool_use' ? 'tool' : event === 'tool_result' ? 'tool-result' : 'think',
        name: data.name,
        text: typeof data.text === 'string' ? data.text.slice(0, 2000) : undefined,
        ts: Date.now(),
      });
      this.changed(task, 'task.progress');
    } else if (event === 'message_stop' && task.result) task.result += '\n\n';
    else if (event === 'error')
      throw new Error(typeof data.message === 'string' ? data.message : t('taskFailed'));
  }
}

async function confirmedStop(response: Response, streamId: string) {
  if (response.status === 204) return true;
  const receipt = await response.json().catch(() => null);
  return (
    response.ok &&
    response.status !== 202 &&
    receipt &&
    (receipt.ok === true || receipt.stopped === true) &&
    receipt.ok !== false &&
    receipt.stopped !== false &&
    (!receipt.stream_id || receipt.stream_id === streamId)
  );
}
