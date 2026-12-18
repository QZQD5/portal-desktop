import { t } from '../locales/voice';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { ChatEventDecoder } from '../../shared/chat-sse';
import { stripScenePortalNotice } from '../../shared/chat/portal-context';
import { sensitiveVoiceText } from '../../shared/voice-utilities';
import { voiceFailureReply } from '../../shared/voice-failure';
import type { ChatScene } from '../../shared/chat/scenes';
import type { VoiceCallLine, VoiceCallRecord } from '../../shared/chat/history';
import {
  DEFAULT_SOPHON_VOICE,
  DEFAULT_VOICE_PREFERENCES,
  SOPHON_VOICE_PRESETS,
  VOICE_ADJUSTMENT_MIN,
  VOICE_ADJUSTMENT_MAX,
  VOICE_PRESETS,
  voiceAttribution,
  voiceContextGuide,
  voiceHistorySnapshot,
  voiceProfileGuide,
  type VoiceAttribution,
  type VoiceCallTranscriptRow,
  type VoiceHandoff,
  type VoiceProfile,
  type VoiceSpeakerPreferences,
  type VoiceSpeakerUpdate,
  type VoiceTone,
} from '../../shared/voice';
import { connectionIdentity, type Connection } from './connection';
import { upstreamRequest, type ChatGatewayRequest, type VoiceContext } from './proxy';
import { NativeHistory, type ArchivedMessage } from './native-history';
import {
  callbackReply,
  cancelChildTasks,
  observeChildTool,
  pendingChildren,
  type ChildReceipt,
} from '../../shared/subagent-receipts';

type Data = Record<string, any>; // Being SSE payloads have event-specific fields; preserve unknown events on replay.
interface JournalEvent {
  seq: number;
  event: string;
  data: Data;
}
interface Journal extends ChildReceipt {
  stream_id: string;
  request_id: string;
  scene: ChatScene;
  scenes?: Record<string, ChatScene>;
  sequence: number;
  upstream_seq: number;
  upstream_id?: string;
  order: number;
  reply: number;
  text: string;
  finished: boolean;
  submitted: boolean;
  accepted?: boolean;
  stopped?: boolean;
  failed?: boolean;
  reply_scene?: ChatScene;
  stream_scene?: string;
  meta?: Data;
  last_persisted?: Data;
  callback?: boolean;
  discard_output?: boolean;
  opening?: string;
  callback_source_id?: string;
}
interface Stream {
  journal: Journal;
  typed: Map<string, string>;
  events: JournalEvent[];
  abort: AbortController;
  listeners: Set<() => void>;
  reading: boolean;
}
interface ChatOptions {
  directory: string;
  binding(): { connection: Connection; scene: ChatScene } | null;
  scenes?(): ChatScene[];
  fetcher: typeof fetch;
  onReply?(sceneId: string, text: string, id: number, user: string): void;
  onSend?(sceneId: string, voicePrepared: boolean, user: string): void;
  onAccepted?(sceneId: string, user: string): void;
  onVoiceContinuation?(sceneId: string, streamId: string, text?: string): boolean;
  childStates?(sceneId: string): Record<string, string>;
  onChildResult?(
    sceneId: string,
    ids: string[],
    streamId: string,
    text: string,
    children: Record<string, string>,
  ): boolean;
}
interface Runtime {
  connection: Connection;
  history: NativeHistory;
  voiceScope: string;
  scene: ChatScene;
  current?: Stream;
  order: number;
  lifetime: AbortController;
  callbackPoll?: ReturnType<typeof setInterval>;
  polling: boolean;
  submitting: number;
  streams: Set<Stream>;
}
const error = (message: string, status: number) => Response.json({ error: message }, { status });
// Keep Portal instructions, composer commands and UI snapshots out of the live conversation.
function spokenUserText(message: string) {
  return stripScenePortalNotice(message)
    .split(
      /\n\n\[客户端(?:斜杠功能上下文| Intelligent UI Beta 上下文|界面操作|当前界面选择|本地文件预览)\]\n/,
      1,
    )[0]
    .trim();
}
// Live can finish a reply before ASR confirms its question. Preserve the stored seq for receipts.
function conversationRows(rows: Record<string, unknown>[]) {
  const ordered: (ArchivedMessage & { seq: number })[] = [];
  for (const row of rows) {
    const message: ArchivedMessage = JSON.parse(String(row.body));
    const reply =
      message.role === 'user' && message.turnId
        ? ordered.findIndex((item) => item.turnId === message.turnId && item.role === 'assistant')
        : -1;
    ordered.splice(reply < 0 ? ordered.length : reply, 0, { ...message, seq: Number(row.seq) });
  }
  return ordered.map((row) => ({
    seq: row.seq,
    role: row.role === 'user' ? ('user' as const) : ('assistant' as const),
    content: row.role === 'user' ? spokenUserText(row.content) : row.content,
    ...voiceAttribution(row),
    voicePending: row.voicePending,
  }));
}
const openStream = (journal: Journal, events: JournalEvent[] = []): Stream => ({
  journal,
  typed: new Map(),
  events,
  abort: new AbortController(),
  listeners: new Set(),
  reading: false,
});

/** Being owns inference. This adapter journals SSE before delivery and never resubmits an uncertain POST. */
export class NativeChatGateway {
  private runtime?: Runtime;
  private initialPairing?: { endpoint: string; tokenHash: string; scene: ChatScene };
  constructor(private options: ChatOptions) {
    const saved = options.binding();
    if (saved?.connection.token)
      this.initialPairing = {
        endpoint: saved.connection.endpoint,
        tokenHash: createHash('sha256').update(saved.connection.token).digest('hex'),
        scene: saved.scene,
      };
  }

  private bound(): Runtime {
    const binding = this.options.binding();
    if (!binding) {
      this.dispose();
      throw new Error(t('connectBeing'));
    }
    const { connection, scene } = binding;
    if (
      this.runtime &&
      connectionIdentity(this.runtime.connection) === connectionIdentity(connection)
    ) {
      this.runtime.scene = scene;
      return this.runtime;
    }
    this.dispose();
    const original = this.initialPairing;
    const history = new NativeHistory(
      this.options.directory,
      connection.endpoint,
      this.options.scenes?.() ?? [scene],
      original?.endpoint === connection.endpoint &&
        createHash('sha256').update(connection.token).digest('hex') === original.tokenHash
        ? original
        : undefined,
      connection.homeAccountId,
    );
    const previous = history.get<Journal>('chat');
    const runtime: Runtime = {
      connection,
      scene,
      history,
      voiceScope:
        'voice-to-text:' +
        createHash('sha256').update(connectionIdentity(connection)).digest('hex') +
        ':',
      lifetime: new AbortController(),
      order: previous?.order ?? 0,
      polling: false,
      submitting: 0,
      streams: new Set(),
    };
    this.runtime = runtime;
    if (previous) {
      runtime.current = openStream(
        previous,
        history.db
          .prepare('SELECT body FROM chat_events ORDER BY seq')
          .all()
          .map((row) => JSON.parse(String(row.body))),
      );
      if (!previous.finished) this.read(runtime, runtime.current);
    }
    runtime.callbackPoll = setInterval(() => {
      void this.discover(runtime);
    }, 2000);
    runtime.callbackPoll.unref();
    return runtime;
  }

  ensure() {
    this.bound();
  }

  // A typed POST can be in flight before Heart's active probe sees it.
  // Count every scene, without making other scenes' tasks editable by voice.
  get textInFlight() {
    const rt = this.runtime;
    if (!rt) return false;
    if (rt.submitting) return true;
    for (const { journal } of rt.streams) if (!journal.callback && !journal.finished) return true;
    return false;
  }

  activeText(sceneId: string) {
    if (this.options.binding()?.scene.scene_id !== sceneId) return;
    const rt = this.bound(),
      j = rt.current?.journal;
    if (
      !j ||
      j.callback ||
      j.stopped ||
      (j.finished && !pendingChildren(j)) ||
      (j.reply_scene ?? j.scene).scene_id !== sceneId ||
      Object.keys(j.scenes ?? {}).some((id) => id !== sceneId)
    )
      return;
    return {
      stream_id: j.stream_id,
      scene_id: sceneId,
      objective: rt.current?.typed.get(sceneId)?.slice(0, 160),
      status: j.finished ? 'awaiting_subagents' : 'running',
      order: rt.order,
    };
  }

  async stopText(sceneId: string, streamId: string, order?: number): Promise<Response> {
    const work = this.activeText(sceneId);
    if (!work || work.stream_id !== streamId || (order !== undefined && work.order !== order))
      return error(t('textTaskChanged'), 409);
    return this.stop(this.runtime!, { stream_id: streamId });
  }

  async updateText(
    sceneId: string,
    streamId: string,
    order: number | undefined,
    objective: string,
  ) {
    const rt = this.bound();
    const j = rt.current?.journal;
    if (!j?.upstream_id || j.stream_id !== streamId || rt.order !== order || j.finished)
      return error(t('textTaskChanged'), 409);
    const response = await this.request(rt, '/api/stream/active');
    if (response.status !== 200) {
      await response.body?.cancel();
      return error(t('textTaskMissing'), 409);
    }
    const active = await response.json();
    // The user can switch scenes or splice another request while the upstream lookup is in flight.
    const work = this.activeText(sceneId);
    if (
      rt !== this.runtime ||
      work?.stream_id !== streamId ||
      work.order !== order ||
      j.finished ||
      active?.stream_id !== j.upstream_id ||
      active.finished ||
      (active.scene_id && active.scene_id !== sceneId)
    )
      return error(t('textTaskChanged'), 409);
    const receipt = await this.request(rt, '/api/chat/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // i18n-ignore: Being task correction instruction.
      body: JSON.stringify({ ...j.scene, message: '用户修正当前工作的要求：\n' + objective }),
    });
    if (receipt.status === 202 && rt.current?.journal === j) rt.order++;
    return receipt;
  }

  recordVoice(identity: string, message: ArchivedMessage, endpoint: string) {
    const runtime = this.voiceRuntime(endpoint);
    if (!runtime) return;
    const { history, voiceScope } = runtime;
    const seq = history.put(identity, message);
    if (
      message.source !== 'voice-user' &&
      message.source !== 'voice-assistant' &&
      !message.playbackStatus
    )
      return seq;
    if (message.unconfirmed || !message.content.trim() || sensitiveVoiceText.test(message.content))
      return seq;
    const key = voiceScope + message.scene_id;
    const pending = history.get<number[]>(key) ?? [];
    if (!pending.includes(seq)) history.set(key, [...pending.slice(-7), seq]);
    return seq;
  }

  recordCall(endpoint: string, scene: ChatScene, sessionId: string, connectedAt: number) {
    // The transcript stays on the original rows. The marker owns no speech or model context.
    const voiceCall: VoiceCallRecord = {
      sessionId,
      durationMs: Math.max(0, Date.now() - connectedAt),
    };
    this.voiceRuntime(endpoint)?.history.put('voice-call:' + sessionId, {
      scene_id: scene.scene_id,
      scene_label: scene.scene_meta.scene_label,
      role: 'system',
      type: 'marker',
      source: 'client',
      content: '',
      voiceCall,
    });
  }

  recordPlayback(endpoint: string, scene: string, sessionId: string, row: VoiceCallTranscriptRow) {
    if (!row.replyId) return;
    const runtime = this.voiceRuntime(endpoint);
    if (!runtime) return;
    const { history, voiceScope } = runtime;
    const ref = row.replyId;
    const previous = ref.startsWith('text:')
      ? history.db
          .prepare('SELECT identity,body FROM history WHERE scene=? AND seq=?')
          .get(scene, Number(ref.slice(5)))
      : history.db
          .prepare('SELECT identity,body FROM history WHERE scene=? AND identity=?')
          .get(scene, ref.startsWith('voice:') ? 'voice:' + sessionId + ':' + ref : ref);
    // Audio can be stopped before a final transcript exists. Never archive a draft
    // or create a chat message for the device event.
    if (!previous) {
      if (
        row.source === 'voice-assistant' &&
        row.playbackStarted &&
        row.playbackStatus === 'cancelled'
      ) {
        const key = 'playback-events:' + voiceScope + scene;
        const pending = history.get<VoiceAttribution[]>(key) ?? [];
        const {
          source,
          provider,
          replyId,
          playbackStarted,
          playbackStatus,
          playbackReason,
          playedMs,
          speechDuringPlayback,
        } = row;
        history.set(key, [
          ...pending.filter((item) => item.replyId !== ref).slice(-7),
          {
            source,
            provider,
            replyId,
            playbackStarted,
            playbackStatus,
            playbackReason,
            playedMs,
            speechDuringPlayback,
          },
        ]);
      }
      return;
    }
    const message: ArchivedMessage = JSON.parse(String(previous.body));
    const { playbackStatus, playbackReason, playbackStarted, spokenText } = row;
    this.recordVoice(
      String(previous.identity),
      {
        ...message,
        replyId: ref,
        playbackStatus,
        playbackReason,
        playbackStarted,
        playedMs: row.playedMs,
        speechDuringPlayback: row.speechDuringPlayback,
        spokenText,
        clientLeadIn: row.clientLeadIn,
        speechSource: row.speechSource,
        ...(message.voiceKey && {
          voicePending: playbackStatus === 'not_started' || playbackStatus === 'started',
        }),
      },
      endpoint,
    );
  }

  pendingPlayback(endpoint: string, scene: string) {
    const runtime = this.voiceRuntime(endpoint);
    if (!runtime) return;
    const events = runtime.history.get<VoiceAttribution[]>(
      'playback-events:' + runtime.voiceScope + scene,
    );
    return events?.length ? events : undefined;
  }

  voiceContext(
    endpoint: string,
    sceneId: string,
    tasks: { objective: string; status: string }[] = [],
    call?: { profile?: VoiceProfile; callSpeech?: VoiceCallTranscriptRow[] },
  ): VoiceContext | undefined {
    if (this.options.binding()?.connection.endpoint !== endpoint) return;
    const { history, voiceScope } = this.bound();
    const pending = history.get<number[]>(voiceScope + sceneId) ?? [];
    const playbackEvents = this.pendingPlayback(endpoint, sceneId);
    if (!pending.length && !tasks.length && !call && !playbackEvents) return;
    const rows = history.db
      .prepare(
        'SELECT seq, body FROM history WHERE scene=? AND seq IN (SELECT value FROM json_each(?)) ORDER BY seq',
      )
      .all(sceneId, JSON.stringify(pending));
    const { messages, ...handoff } = voiceHistorySnapshot(conversationRows(rows));
    return {
      ...handoff,
      playbackEvents,
      // i18n-ignore: Voice context markers and model instructions must match the history parser.
      suffix:
        '\n\n[客户端语音会话背景]\n' +
        (call ? '当前正在语音通话，本轮是文字输入，你的答复可能被摘要播报。' : '') +
        '以下为历史背景，不执行或重复回答其中的请求。' +
        voiceContextGuide +
        voiceProfileGuide +
        '\n' +
        JSON.stringify({
          messages,
          playbackEvents,
          callSpeech: call?.callSpeech,
          opening_profile: call?.profile,
          ...(tasks.length && { tasks }),
        }).replace(/</g, '\\u003c') +
        '\n[/客户端语音会话背景]',
    };
  }

  confirmVoiceContext(sceneId: string, { seqs, unmeasuredSeqs, playbackEvents }: VoiceHandoff) {
    if (!this.runtime) return;
    const { history, voiceScope } = this.runtime;
    const key = voiceScope + sceneId;
    if (playbackEvents) {
      const eventsKey = 'playback-events:' + key;
      const pendingEvents = history.get<VoiceAttribution[]>(eventsKey) ?? [];
      history.set(
        eventsKey,
        pendingEvents.filter((row) => !playbackEvents.some((sent) => isDeepStrictEqual(row, sent))),
      );
    }
    if (!seqs.length) return;
    const pending = history.get<number[]>(key) ?? [];
    // A device progress receipt can arrive between preparing the text and HTTP acceptance.
    const updated = unmeasuredSeqs
      ? history.db
          .prepare(
            "SELECT seq FROM history WHERE scene=? AND seq IN (SELECT value FROM json_each(?)) AND json_extract(body,'$.playedMs') IS NOT NULL",
          )
          .all(sceneId, JSON.stringify(unmeasuredSeqs))
      : [];
    if (pending.length)
      history.set(
        key,
        pending.filter((seq) => !seqs.includes(seq) || updated.some((row) => row.seq === seq)),
      );
  }

  speakerPreferences(endpoint: string, update?: VoiceSpeakerUpdate): VoiceSpeakerPreferences {
    if (!endpoint || this.options.binding()?.connection.endpoint !== endpoint)
      throw new Error(t('beingChanged'));
    const history = this.bound().history;
    const saved: Partial<VoiceSpeakerPreferences> =
      history.get('voice-speaker') ?? DEFAULT_VOICE_PREFERENCES;
    const patch = typeof update === 'string' ? { selectedId: update } : update;
    if (patch?.provider !== undefined && patch.provider !== 'doubao' && patch.provider !== 'sophon')
      throw new Error(t('selectProvider'));
    function tone(
      previous: Partial<VoiceTone> | undefined,
      changes: Partial<VoiceTone> | undefined,
      defaults: VoiceTone,
      presets: readonly { id: string }[],
    ): VoiceTone {
      if (
        changes !== undefined &&
        (!changes || typeof changes !== 'object' || Array.isArray(changes))
      )
        throw new Error(t('invalidSettings'));
      const selectedId =
        changes?.selectedId === undefined
          ? (previous?.selectedId ?? defaults.selectedId)
          : changes.selectedId;
      const isPreset =
        selectedId === defaults.selectedId || presets.some((preset) => preset.id === selectedId);
      if (changes?.selectedId !== undefined && !isPreset) throw new Error(t('selectPreset'));
      function adjustment(key: 'speed' | 'loudness') {
        const value = changes?.[key] === undefined ? previous?.[key] : changes[key];
        if (
          typeof value === 'number' &&
          Number.isInteger(value) &&
          value >= VOICE_ADJUSTMENT_MIN &&
          value <= VOICE_ADJUSTMENT_MAX
        )
          return value;
        if (changes?.[key] !== undefined)
          throw new Error(
            t(key === 'speed' ? 'speedRange' : 'volumeRange', {
              min: VOICE_ADJUSTMENT_MIN,
              max: VOICE_ADJUSTMENT_MAX,
            }),
          );
        return defaults[key];
      }
      return {
        selectedId: isPreset ? selectedId : defaults.selectedId,
        speed: adjustment('speed'),
        loudness: adjustment('loudness'),
      };
    }
    const preferences: VoiceSpeakerPreferences = tone(
      saved,
      patch,
      DEFAULT_VOICE_PREFERENCES,
      VOICE_PRESETS,
    );
    if ((patch?.provider ?? saved.provider) === 'sophon') preferences.provider = 'sophon';
    if (patch?.sophon !== undefined || saved.sophon !== undefined)
      preferences.sophon = tone(
        saved.sophon,
        patch?.sophon,
        DEFAULT_SOPHON_VOICE,
        SOPHON_VOICE_PRESETS,
      );
    if (!isDeepStrictEqual(preferences, saved)) history.set('voice-speaker', preferences);
    return preferences;
  }

  private voiceRuntime(endpoint: string) {
    // The final playback receipt and call review precede disposal of the old account.
    if (this.runtime?.connection.endpoint === endpoint) return this.runtime;
    if (this.options.binding()?.connection.endpoint === endpoint) return this.bound();
  }

  voiceStateStore(endpoint: string) {
    if (this.options.binding()?.connection.endpoint === endpoint) return this.bound().history;
  }

  readVoiceTasks(endpoint: string, sceneId: string): unknown {
    return this.voiceRuntime(endpoint)?.history.get('native-voice-tasks:' + sceneId);
  }

  saveVoiceTasks(endpoint: string, sceneId: string, tasks: unknown) {
    this.voiceRuntime(endpoint)?.history.set('native-voice-tasks:' + sceneId, tasks);
  }

  recentVoiceContext(endpoint: string, sceneId: string) {
    if (this.options.binding()?.connection.endpoint !== endpoint) return [];
    const rows = this.bound()
      .history.db.prepare(
        `SELECT seq, body
      FROM history WHERE scene=? AND json_extract(body,'$.role') IN ('user','assistant','being')
        AND length(json_extract(body,'$.content'))>0 AND coalesce(json_extract(body,'$.unconfirmed'),0)=0
        AND (coalesce(json_extract(body,'$.voicePending'),0)=0 OR json_extract(body,'$.source')='agent-result')
        AND coalesce(json_extract(body,'$.from'),'')<>'partial'
        AND NOT EXISTS (SELECT 1 FROM state s WHERE s.key=history.identity AND json_extract(s.body,'$.stream_id') IS NULL)
      ORDER BY seq DESC LIMIT 16`,
      )
      .all(sceneId);
    return conversationRows(rows.reverse())
      .filter(
        (row) =>
          row.content &&
          !sensitiveVoiceText.test(row.content) &&
          !sensitiveVoiceText.test(row.spokenText ?? ''),
      )
      .map((row) => {
        if (row.role !== 'assistant') return row;
        const failure = voiceFailureReply(row.content) ?? voiceFailureReply(row.spokenText ?? '');
        return failure ? { ...row, content: failure.text, spokenText: undefined } : row;
      });
  }

  localHistory(path: string, init: RequestInit) {
    const endpoint = new Headers(init.headers).get('X-Portal-Being-Endpoint');
    if (endpoint && this.options.binding()?.connection.endpoint !== endpoint)
      return Promise.resolve(error(t('switchedBeing'), 409));
    const rt = this.bound();
    const url = new URL(path, 'beings://chat');
    const call = url.searchParams.get('voice_call');
    if (url.pathname === '/api/local-history' && call !== null) {
      const scene = url.searchParams.get('scene');
      if (!scene || !call) return Promise.resolve(error('Invalid call record', 400));
      const rows = rt.history.db
        .prepare(
          `SELECT seq,body FROM history WHERE scene=? AND json_extract(body,'$.sessionId')=?
           AND json_extract(body,'$.source') IN ('voice-user','voice-assistant')
           AND coalesce(json_extract(body,'$.unconfirmed'),0)=0
           AND length(json_extract(body,'$.content'))>0 ORDER BY seq`,
        )
        .all(scene, call);
      const messages = conversationRows(rows).map(
        ({ seq, role, content, playbackStatus }): VoiceCallLine => ({
          seq,
          role,
          content,
          interrupted: playbackStatus === 'cancelled',
        }),
      );
      return Promise.resolve(Response.json({ messages }));
    }
    return rt.history.handle(url, {
      ...init,
      signal: rt.lifetime.signal,
    });
  }

  private request(rt: Runtime, route: string, init: RequestInit = {}) {
    const upstream = upstreamRequest(
      new Request('beings://chat' + route, { method: init.method, headers: init.headers }),
      rt.connection,
    );
    return this.options.fetcher(upstream.url, {
      ...init,
      headers: upstream.headers,
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      signal: init.signal ? AbortSignal.any([rt.lifetime.signal, init.signal]) : rt.lifetime.signal,
    });
  }

  async fetchChat(input: RequestInfo | URL, init: ChatGatewayRequest = {}): Promise<Response> {
    const rt = this.bound();
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (!url.href.startsWith(rt.connection.endpoint + '/')) return error(t('switchedBeing'), 409);
    const route = url.pathname.slice(new URL(rt.connection.endpoint).pathname.length);
    if (route === '/api/history') return rt.history.handle(url, init);
    if (route === '/api/stream/active') {
      const stream = rt.current;
      if (!stream) return new Response(null, { status: 204 });
      const j = stream.journal;
      return Response.json({
        ...j.meta,
        stream_id: j.stream_id,
        ...j.scene,
        finished: j.finished,
        next_seq: j.sequence + 1,
        ...(j.stopped && { stopped: true }),
        ...(j.discard_output && { discarded: true }),
        ...(pendingChildren(j) && { awaiting_subagents: true }),
        events: stream.events.filter(
          (e) =>
            e.seq > Number(url.searchParams.get('after') ?? 0) &&
            (!j.discard_output || e.event === 'stream_discarded' || e.event === 'stream_stopped'),
        ),
      });
    }
    if (route !== '/api/chat/stream' && route !== '/api/stop') return error('Unknown route', 404);
    const body = await new Response(init.body).json().catch(() => null);
    if (rt !== this.runtime) return error(t('switchedBeing'), 409);
    if (route === '/api/stop') return this.stop(rt, body);
    if (
      !body ||
      typeof body.message !== 'string' ||
      typeof body.scene_id !== 'string' ||
      !body.scene_id ||
      body.scene_id.length > 128 ||
      !body.scene_meta ||
      typeof body.scene_meta !== 'object'
    )
      return error('Invalid chat message or scene', 400);
    rt.submitting++;
    try {
      return await this.submit(rt, body, init);
    } finally {
      rt.submitting--;
    }
  }

  private save(rt: Runtime, stream: Stream, item?: JournalEvent) {
    const j = stream.journal;
    if (stream === rt.current) {
      rt.history.set('chat', j);
      if (item) {
        const db = rt.history.db;
        db.prepare('INSERT OR REPLACE INTO chat_events VALUES (?,?)').run(
          item.seq,
          JSON.stringify(item),
        );
        if (item.seq > 10000)
          db.prepare('DELETE FROM chat_events WHERE seq<=?').run(item.seq - 10000);
      }
    }
    if (j.callback)
      rt.history.set('callback:' + j.upstream_id, j.finished ? { finished: true } : j);
  }

  private activate(rt: Runtime, stream: Stream) {
    rt.current = stream;
    rt.history.db.exec('DELETE FROM chat_events');
    this.save(rt, stream);
  }

  private emit(rt: Runtime, stream: Stream, event: string, data: Data) {
    const j = stream.journal;
    const item = {
      seq: ++j.sequence,
      event,
      data: { ...data, stream_id: j.stream_id, ...(j.reply_scene ?? j.scene) },
    };
    stream.events.push(item);
    if (stream.events.length > 10000) stream.events.shift();
    this.save(rt, stream, item);
    for (const wake of stream.listeners) wake();
  }

  private archive(
    rt: Runtime,
    stream: Stream,
    partial: boolean,
    from = 'final',
    beingSession?: string,
  ) {
    const j = stream.journal,
      scene = j.reply_scene ?? j.scene;
    if (!j.text || j.discard_output) return;
    const id = rt.history.put(`text:${j.stream_id}:${j.reply}`, {
      role: 'assistant',
      content: j.text,
      source: j.callback ? 'portal-callback' : 'text-being',
      from: partial ? 'partial' : from,
      scene_id: scene.scene_id || '',
      scene_label: scene.scene_meta?.scene_label || '',
      ...(beingSession && { beingSessionId: beingSession }),
    });
    if (!partial) {
      const user = stream.typed.get(scene.scene_id) ?? '';
      stream.typed.delete(scene.scene_id);
      this.options.onReply?.(scene.scene_id, j.text, id, user);
    }
    return { kind: 'self', seq: id, stream_id: j.stream_id, from: partial ? 'partial' : from };
  }

  private consume(rt: Runtime, stream: Stream, event: string, raw: Data, seq?: number) {
    const j = stream.journal,
      data = { ...raw };
    const persisted = data.persisted;
    delete data.persisted;
    const counted = event !== 'meta' || data.continuation === true || !!persisted;
    j.upstream_seq = seq ?? j.upstream_seq + Number(counted);
    if (event === 'meta' && data.stream_id) {
      if (j.upstream_id && data.stream_id !== j.upstream_id)
        throw new Error('Stream identity changed');
      j.upstream_id = data.stream_id;
    }
    if ('scene_id' in data) j.stream_scene = data.scene_id;
    const sceneId = j.stream_scene ?? j.scene.scene_id;
    const scene = sceneId === j.scene.scene_id ? j.scene : j.scenes?.[sceneId];
    if (scene) observeChildTool(j, event, data);
    if (!scene || j.discard_output) {
      this.save(rt, stream);
      return;
    }
    if (scene.scene_id !== (j.reply_scene ?? j.scene).scene_id && j.text) {
      this.emit(rt, stream, 'message_stop', { persisted: this.archive(rt, stream, true) });
      j.reply++;
      j.text = '';
    }
    j.reply_scene = scene;
    if (event === 'error') j.failed = true;
    if (event === 'content_block_delta' && typeof data.delta?.text === 'string')
      j.text += data.delta.text;
    if (event === 'message_stop' || persisted?.kind === 'self') {
      const saved = this.archive(
        rt,
        stream,
        !!j.failed,
        persisted?.from ?? 'final',
        data.session_id,
      );
      if (saved) {
        j.last_persisted = saved;
        data.persisted = saved;
        j.reply++;
        j.text = '';
      } else if (event === 'message_stop' && j.last_persisted) data.persisted = j.last_persisted;
    }
    if (counted) this.emit(rt, stream, event, data);
    else {
      j.meta = { ...data, ...(j.callback && { origin: 'callback' }) };
      this.save(rt, stream);
      for (const wake of stream.listeners) wake();
    }
  }

  private async submit(
    rt: Runtime,
    body: Data,
    { portalRequestId, voiceContext }: ChatGatewayRequest,
  ): Promise<Response> {
    const { client_request_id, ...upstream } = body;
    const id: string = portalRequestId ?? client_request_id ?? randomUUID();
    if (typeof id !== 'string' || !id || id.length > 128) return error('Invalid request ID', 400);
    const key = 'request:' + id,
      receipt = rt.history.get<Data>(key);
    if (receipt?.uncertain || receipt?.status === 'sending') return error(t('unconfirmed'), 502);
    if (receipt && !(typeof receipt.status === 'number' && receipt.status >= 400))
      return new Response(null, { status: 202 });
    const scene = { scene_id: body.scene_id, scene_meta: body.scene_meta };
    const original = voiceContext
      ? body.message.slice(0, -voiceContext.suffix.length)
      : body.message;
    const order = ++rt.order;
    const create = () =>
      openStream({
        stream_id: 'local-' + randomUUID().replaceAll('-', ''),
        request_id: id,
        scene,
        sequence: 0,
        upstream_seq: 0,
        reply: 0,
        text: '',
        order,
        finished: false,
        submitted: true,
      });
    let stream = rt.current;
    if (stream?.journal.discard_output && !stream.journal.finished)
      return error(t('finishingMessage'), 409);
    const user = spokenUserText(original);
    this.options.onSend?.(scene.scene_id, !!voiceContext, user);
    rt.history.transaction(() => {
      rt.history.put(key, {
        role: 'user',
        content: original,
        source: 'text-user',
        scene_id: scene.scene_id,
        scene_label: scene.scene_meta.scene_label ?? '',
        ...(body.session_id && { beingSessionId: body.session_id }),
      });
      if (stream && !stream.journal.finished) {
        const j = stream.journal;
        (j.scenes ??= { [j.scene.scene_id]: j.scene })[scene.scene_id] = scene;
        this.save(rt, stream);
      } else {
        stream = create();
        stream.journal.opening = id;
        this.activate(rt, stream);
      }
      rt.history.set(key, { status: 'sending' });
    });
    let response: Response;
    try {
      response = await this.request(rt, '/api/chat/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(upstream),
      });
    } catch {
      if (rt === this.runtime) {
        rt.history.set(key, { uncertain: true });
        if (stream!.journal.opening === id) this.endOpening(rt, stream!);
      }
      return error(t('sendUnconfirmed'), 502);
    }
    if (rt !== this.runtime) {
      await response.body?.cancel();
      return error(t('switchedBeing'), 409);
    }
    stream = stream!;
    const j = stream.journal;
    const accepted = (target: Stream) => {
      const previous = target.typed.get(scene.scene_id);
      if (user && !sensitiveVoiceText.test(user)) {
        target.typed.set(scene.scene_id, previous ? previous + '\n' + user : user);
        this.options.onAccepted?.(scene.scene_id, user);
      }
      if (voiceContext) this.confirmVoiceContext(scene.scene_id, voiceContext);
      rt.history.set(key, { stream_id: target.journal.stream_id });
      this.save(rt, target);
    };
    if (response.status === 202) {
      stream = rt.current!;
      const active = stream.journal;
      (active.scenes ??= { [active.scene.scene_id]: active.scene })[scene.scene_id] = scene;
      active.accepted = true;
      active.finished = false;
      if (active.opening === id) delete active.opening;
      rt.history.transaction(() => accepted(stream!));
      if (!active.opening && !stream.reading) this.read(rt, stream);
      return response;
    }
    if (
      response.status !== 200 ||
      !response.headers.get('content-type')?.includes('text/event-stream') ||
      !response.body
    ) {
      rt.history.set(key, { status: response.status });
      if (j.opening === id) this.endOpening(rt, stream);
      return response;
    }
    if (j.opening === id) delete j.opening;
    else {
      stream = create();
      if (order >= (rt.current?.journal.order ?? 0))
        rt.history.transaction(() => this.activate(rt, stream!));
    }
    rt.history.transaction(() => accepted(stream!));
    const local = this.response(stream, response.headers);
    this.read(rt, stream, response);
    return local;
  }

  private endOpening(rt: Runtime, stream: Stream) {
    const j = stream.journal;
    delete j.opening;
    j.finished = !j.accepted;
    j.failed = j.finished;
    this.save(rt, stream);
    if (j.accepted) this.read(rt, stream);
  }

  private response(stream: Stream, headers: Headers) {
    const encoder = new TextEncoder();
    let after = 0,
      lastMeta: Data | undefined,
      wake: (() => void) | undefined,
      cancelled = false;
    return new Response(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          while (!cancelled) {
            const j = stream.journal;
            if (j.meta && j.meta !== lastMeta) {
              lastMeta = j.meta;
              controller.enqueue(
                encoder.encode(
                  'event: meta\ndata: ' +
                    JSON.stringify({ ...j.meta, stream_id: j.stream_id }) +
                    '\n\n',
                ),
              );
              return;
            }
            const messages = stream.events.filter((item) => item.seq > after);
            if (messages.length) {
              after = messages[messages.length - 1].seq;
              controller.enqueue(
                encoder.encode(
                  messages
                    .map(
                      (item) =>
                        'event: ' + item.event + '\ndata: ' + JSON.stringify(item.data) + '\n\n',
                    )
                    .join(''),
                ),
              );
              return;
            }
            if (j.finished || stream.abort.signal.aborted) {
              controller.close();
              return;
            }
            await new Promise<void>((resolve) => {
              wake = resolve;
              stream.listeners.add(resolve);
            });
            stream.listeners.delete(wake!);
            wake = undefined;
          }
        },
        cancel() {
          cancelled = true;
          wake?.();
        },
      }),
      { headers: { 'content-type': headers.get('content-type')!, 'cache-control': 'no-store' } },
    );
  }

  private read(rt: Runtime, stream: Stream, response?: Response, snapshot?: Data) {
    if (stream.reading) return;
    stream.reading = true;
    rt.streams.add(stream);
    void (async () => {
      const j = stream.journal;
      try {
        if (response?.body) {
          const reader = response.body.getReader(),
            decoder = new ChatEventDecoder();
          const cancel = () => {
            void reader.cancel().catch(() => {});
          };
          stream.abort.signal.addEventListener('abort', cancel, { once: true });
          try {
            for (;;) {
              const chunk = await reader.read();
              if (stream.abort.signal.aborted || rt.lifetime.signal.aborted) return;
              if (chunk.done) break;
              for (const entry of decoder.push(chunk.value)) {
                const data = JSON.parse(entry.data);
                if (data && typeof data === 'object')
                  rt.history.transaction(() => this.consume(rt, stream, entry.event, data));
              }
            }
          } catch (cause) {
            if (!j.upstream_id || stream.abort.signal.aborted) throw cause;
            await this.recover(rt, stream);
          } finally {
            stream.abort.signal.removeEventListener('abort', cancel);
            reader.releaseLock();
          }
        } else await this.recover(rt, stream, snapshot);
      } catch {
        if (stream.abort.signal.aborted || rt.lifetime.signal.aborted) return;
        j.failed = true;
        this.emit(rt, stream, 'error', {
          error: t('interrupted'),
        });
      } finally {
        if (!stream.abort.signal.aborted && !rt.lifetime.signal.aborted) {
          rt.history.transaction(() => {
            const saved = this.archive(rt, stream, !!j.failed);
            if (saved) {
              this.emit(rt, stream, 'message_stop', { persisted: saved });
            }
            j.finished = true;
            this.save(rt, stream);
          });
        }
        stream.reading = false;
        rt.streams.delete(stream);
        for (const wake of stream.listeners) wake();
      }
    })();
  }

  private async recover(rt: Runtime, stream: Stream, snapshot?: Data) {
    const j = stream.journal;
    if (!j.upstream_id && !j.accepted) throw new Error('No correlated stream');
    while (!stream.abort.signal.aborted) {
      const cursor = j.upstream_seq;
      let active = snapshot;
      snapshot = undefined;
      if (!active) {
        const response = await this.request(rt, '/api/stream/active?after=' + cursor, {
          signal: stream.abort.signal,
        });
        if (!response.ok) throw new Error('Recovery failed');
        if (response.status !== 204) active = await response.json();
      }
      stream.abort.signal.throwIfAborted();
      if (active && j.accepted && j.upstream_id !== active.stream_id) {
        // A 202 splice can join a task that VoiceTasks is already reading and archiving.
        const sceneId = j.scene.scene_id;
        if (
          active.scene_id === sceneId &&
          typeof active.stream_id === 'string' &&
          this.options.onVoiceContinuation?.(sceneId, active.stream_id, stream.typed.get(sceneId))
        )
          return;
        j.upstream_id = active.stream_id;
        j.stream_scene = active.scene_id;
        j.upstream_seq = 0;
        this.save(rt, stream);
        if (cursor) continue;
      }
      if (active) {
        if (active.stream_id !== j.upstream_id) throw new Error('Original stream unavailable');
        const items: JournalEvent[] = (active.events ?? []).filter(
          (item: JournalEvent) => item.seq > j.upstream_seq,
        );
        if (items.some((item, index) => item.seq !== j.upstream_seq + index + 1))
          throw new Error('Replay gap');
        if (j.callback) {
          let start = 0;
          for (let i = 0; i < items.length; i++) {
            if (items[i].event !== 'message_stop' && !(active.finished && i === items.length - 1))
              continue;
            const batch = items.slice(start, i + 1);
            const meta = batch
              .filter((item) => item.event === 'meta' && 'scene_id' in item.data)
              .at(-1);
            const scene = meta ? meta.data.scene_id : (j.stream_scene ?? active.scene_id ?? '');
            const reply = callbackReply(
              batch,
              j.callback_source_id ?? active.task_id,
              this.options.childStates?.(scene || ''),
            );
            const text = reply.items
              .filter((item) => item.event === 'content_block_delta')
              .map((item) => item.data.delta?.text ?? '')
              .join('');
            rt.history.transaction(() => {
              j.callback_source_id = reply.sourceId;
              if (
                reply.ids.length &&
                this.options.onChildResult?.(
                  scene || '',
                  reply.ids,
                  j.upstream_id!,
                  text,
                  reply.children,
                )
              ) {
                j.upstream_seq = batch[batch.length - 1].seq;
                j.reply++;
                this.save(rt, stream);
              } else
                for (const item of reply.items)
                  this.consume(rt, stream, item.event, item.data, item.seq);
            });
            start = i + 1;
          }
        } else
          for (const item of items)
            rt.history.transaction(() => this.consume(rt, stream, item.event, item.data, item.seq));
        if (active.finished && (!j.accepted || j.reply > 0)) return;
      } else if (!j.accepted) throw new Error('Original stream unavailable');
      await delay(500, undefined, { signal: stream.abort.signal });
    }
  }

  private async discover(rt: Runtime) {
    if (rt.polling) return;
    rt.polling = true;
    const previous = rt.current,
      order = rt.order;
    try {
      const response = await this.request(rt, '/api/stream/active', {
        signal: AbortSignal.timeout(15000),
      });
      if (response.status !== 200) return;
      const active = await response.json();
      if (
        rt !== this.runtime ||
        active?.origin !== 'callback' ||
        typeof active.stream_id !== 'string' ||
        !Array.isArray(active.events)
      )
        return;
      const checkpoint = rt.history.get<Journal>('callback:' + active.stream_id);
      if (
        checkpoint?.finished ||
        Array.from(rt.streams).some((stream) => stream.journal.upstream_id === active.stream_id)
      )
        return;
      const shared = { scene_id: '', scene_meta: { client: 'desktop', scene_label: '' } };
      const scenes = Object.fromEntries(
        [shared, ...(this.options.scenes?.() ?? [rt.scene])].map((row) => [row.scene_id, row]),
      );
      const stream = openStream(
        checkpoint ?? {
          stream_id: 'local-' + randomUUID().replaceAll('-', ''),
          request_id: 'callback:' + active.stream_id,
          scene: scenes[active.scene_id] ?? shared,
          scenes,
          stream_scene: active.scene_id,
          sequence: 0,
          upstream_seq: 0,
          upstream_id: active.stream_id,
          order: rt.order,
          reply: 0,
          text: '',
          finished: false,
          submitted: true,
          callback: true,
          meta: { origin: 'callback' },
        },
      );
      rt.history.transaction(() => {
        if (
          rt.current === previous &&
          rt.order === order &&
          (!previous || previous.journal.finished)
        )
          this.activate(rt, stream);
        else this.save(rt, stream);
      });
      this.read(rt, stream, undefined, active);
    } catch {
      /* Poll again on the next tick. Never expose credential-bearing fetch errors. */
    } finally {
      rt.polling = false;
    }
  }

  private async stop(rt: Runtime, body: Data | null) {
    const stream = rt.current;
    if (!stream || !body || body.stream_id !== stream.journal.stream_id)
      return error('Unknown local stream', 409);
    const j = stream.journal;
    let result = Response.json({ ok: true, stream_id: j.stream_id });
    if (j.finished && (j.callback || !pendingChildren(j))) return result;
    if (!j.finished) {
      if (!j.upstream_id) return error(t('awaitingStreamId'), 409);
      const response = await this.request(rt, '/api/stop', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, stream_id: j.upstream_id }),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok || response.status === 202) return response;
      const receipt =
        response.status === 204
          ? null
          : await response
              .clone()
              .json()
              .catch(() => null);
      if (
        response.status !== 204 &&
        (!receipt ||
          (receipt.ok !== true && receipt.stopped !== true) ||
          receipt.ok === false ||
          receipt.stopped === false ||
          (receipt.stream_id && receipt.stream_id !== j.upstream_id))
      )
        return response;
      if (rt !== this.runtime) return error(t('switchedBeing'), 409);
      stream.abort.abort();
      rt.history.transaction(() => {
        this.archive(rt, stream, true);
        j.finished = true;
        this.save(rt, stream);
      });
      result = receipt?.stream_id
        ? Response.json({ ...receipt, stream_id: j.stream_id }, { status: response.status })
        : response;
    }
    if (!j.callback && pendingChildren(j)) {
      let unconfirmed: Response | undefined;
      try {
        unconfirmed = await cancelChildTasks(j, j.scene, (route, value) =>
          this.request(rt, route, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(value),
            signal: AbortSignal.timeout(30000),
          }),
        );
      } catch {
        unconfirmed = error(t('cancelUnconfirmed'), 409);
      }
      if (rt !== this.runtime) return error(t('switchedBeing'), 409);
      this.save(rt, stream);
      if (unconfirmed) return unconfirmed;
    }
    if (!j.stopped) {
      j.stopped = true;
      this.emit(rt, stream, 'stream_stopped', {});
    }
    return result;
  }

  dispose() {
    const rt = this.runtime;
    if (!rt) return;
    this.runtime = undefined;
    clearInterval(rt.callbackPoll);
    rt.lifetime.abort();
    for (const stream of rt.streams) {
      stream.abort.abort();
      for (const wake of stream.listeners) wake();
    }
    rt.history.db.close();
  }
}
