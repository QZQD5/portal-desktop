import { createHash, randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type { ChatScene } from '../../shared/types';
import { voiceHandshakeFailure, type VoiceEvent, type VoiceSpeakerUpdate } from '../../shared/voice';
import { RealtimeVoice, type RealtimeVoiceOptions, type VoiceWireHandlers } from '../../shared/voice-realtime';
import { pendingCallMemoryKey, VoiceTasks } from '../../shared/voice-tasks';
import { NativeChatGateway } from '../chat/native-gateway';
import type { ArchivedMessage } from '../chat/native-history';
import { upstreamRequest } from '../chat/proxy';
import { connectionIdentity, type Connection } from '../chat/connection';
import { DevelopmentGateway } from './legacy-gateway';
import { isSpeakerPreviewSession, renderSpeakerPreview } from './speaker-preview';
import { afterTextChat, VoiceOpeningMemory } from './opening-memory-cache';
import type { SecretStorage } from '../app/settings';

export interface VoiceBinding {
  connection: Connection;
  scene: ChatScene;
}
export interface GatewayOptions {
  directory: string;
  secretStorage?: SecretStorage;
  canPrepareOpeningMemory?(): boolean;
  resources: string;
  packaged: boolean;
  binding(): VoiceBinding | null;
  scenes?(): ChatScene[];
  townName?(): string;
  emit(event: VoiceEvent): void;
  logConnection?(event: 'gateway-open' | 'gateway-error' | 'session-ready' | 'session-failed', elapsedMs: number, code?: string | number): void;
  onCallMemoryError?(callId: string, message: string): void;
  env?: NodeJS.ProcessEnv;
}

function providerSocket(binding: VoiceBinding, fixture: NodeJS.ProcessEnv | undefined) {
  const being = new URL(binding.connection.endpoint).pathname.slice(1);
  const override = fixture?.PORTAL_DESKTOP_VOICE_PROVIDER_URL;
  if (!override && binding.connection.authMode === 'relay_header') throw new Error('语音网关需要 Loom token，当前 Home 连接仅提供中继凭据。');
  if (
    !override &&
    (!/^[a-zA-Z0-9_-]{1,128}$/.test(being) || !/^[a-zA-Z0-9._~-]{16,2048}$/.test(binding.connection.token))
  )
    throw new Error('当前 Loom 凭据不能用于语音代理。');
  if (override && !fixture?.DOUBAO_API_KEY) throw new Error('测试上游需要 DOUBAO_API_KEY。');
  const url = override || 'wss://101.132.86.87/v1/realtime/' + encodeURIComponent(being);
  return new WebSocket(url, {
    headers: override
      ? { 'X-Api-Key': fixture!.DOUBAO_API_KEY! }
      : { Authorization: 'Bearer ' + binding.connection.token },
    handshakeTimeout: override ? 10000 : 35000,
    maxPayload: 4 * 1024 * 1024,
  });
}

function openProvider(binding: VoiceBinding, fixture: NodeJS.ProcessEnv | undefined, handlers: VoiceWireHandlers, log: GatewayOptions['logConnection']) {
  const dialedAt = performance.now();
  const socket = providerSocket(binding, fixture);
  socket.on('open', () => {
    log?.('gateway-open', Math.round(performance.now() - dialedAt));
    handlers.open();
  });
  socket.on('message', (data, binary) => {
    if (binary) socket.close(1003);
    else handlers.message(data.toString());
  });
  socket.on('unexpected-response', (_request, response) => {
    response.resume();
    log?.('gateway-error', Math.round(performance.now() - dialedAt), response.statusCode);
    handlers.error(...voiceHandshakeFailure(response.statusCode!));
    socket.terminate();
  });
  socket.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code) log?.('gateway-error', Math.round(performance.now() - dialedAt), error.code);
    const transient = ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE'].includes(error.code || '');
    const code = error.code ? `（${error.code}）` : '';
    handlers.error(`无法连接语音网关${code}，请检查网络连接。`, transient || undefined);
  });
  socket.on('close', code => handlers.close(code));
  return {
    get bufferedAmount() {
      return socket.bufferedAmount;
    },
    send(text: string) {
      socket.send(text);
    },
    close() {
      if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
      else socket.close();
    },
  };
}

export class VoiceGateway {
  private legacy?: DevelopmentGateway;
  private chat: NativeChatGateway;
  private openingMemory?: VoiceOpeningMemory;
  private session?: { client: RealtimeVoice; mode?: 'dictation' };
  private preview?: { identity: string; controller: AbortController };
  private voiceScene = '';
  private tasks = new Map<string, VoiceTasks>();
  private account = '';
  private generation = 0;
  private get conversation() {
    return this.session?.mode === 'dictation' ? undefined : this.session?.client;
  }
  private get identity() {
    const binding = this.options.binding();
    return binding ? connectionIdentity(binding.connection) : '';
  }
  constructor(private options: GatewayOptions) {
    if (!options.packaged && (options.env || process.env).PORTAL_DESKTOP_GATEWAY_URL)
      this.legacy = new DevelopmentGateway(options);
    this.chat = new NativeChatGateway({
      ...options,
      fetcher: fetch,
      onSend: scene => {
        this.openingMemory?.invalidate(afterTextChat);
        if (scene === this.voiceScene) this.conversation?.send({ type: 'response.cancel' });
      },
      onReply: (scene, text) => {
        this.openingMemory?.schedule(afterTextChat);
        if (scene === this.voiceScene) this.conversation?.speak(text, [], 'text');
      },
      childStates: scene =>
        scene
          ? (this.tasks.get(scene)?.childStates() ?? {})
          : Object.assign({}, ...Array.from(this.tasks.values(), tasks => tasks.childStates())),
      onChildResult: (scene, ids, stream, text, children) => {
        const candidates = scene ? [this.tasks.get(scene)] : this.tasks.values();
        for (const tasks of candidates) if (tasks?.childResult(scene, ids, stream, text, children)) return true;
        return false;
      },
    });
  }
  async ensure() {
    if (this.legacy) return this.legacy.ensure();
    await this.syncBinding();
    this.chat.ensure();
  }
  async syncBinding() {
    if (this.legacy) return this.legacy.syncBinding();
    const key = this.identity;
    if (this.preview && this.preview.identity !== key) this.preview.controller.abort();
    if (this.account && this.account !== key) await this.shutdown();
    else if (this.voiceScene && this.voiceScene !== this.options.binding()?.scene.scene_id) this.disconnect();
    if (key === this.account) return;
    this.account = key;
    const binding = this.options.binding();
    if (binding) {
      const scope = this.taskScope(binding);
      const store = this.chat.voiceStateStore(binding.connection.endpoint);
      if (store) this.openingMemory = new VoiceOpeningMemory({
        store, key: scope + 'voice-opening-memory', storage: this.options.secretStorage,
        busy: () => this.options.canPrepareOpeningMemory?.() === false || !!this.session ||
          !!this.chat.activeText(this.options.binding()?.scene.scene_id ?? '') ||
          Array.from(this.tasks.values()).some(tasks => tasks.memoryPending),
        request: (route, init) => this.requestBeing(binding.connection, route, init),
      });
      for (const scene of this.options.scenes?.() ?? [binding.scene]) {
        const key = scope + scene.scene_id;
        const pendingCalls = this.chat.readVoiceTasks(binding.connection.endpoint, JSON.stringify([key, pendingCallMemoryKey]));
        if ((Array.isArray(pendingCalls) && pendingCalls.length) || this.chat.readVoiceTasks(binding.connection.endpoint, key))
          this.sceneTasks({ ...binding, scene });
      }
      this.openingMemory?.schedule();
    }
  }
  async fetchChat(input: RequestInfo | URL, init?: RequestInit) {
    if (this.legacy) return this.legacy.fetchChat(input, init);
    await this.syncBinding();
    return this.chat.fetchChat(input, init);
  }
  async request(pathname: string, init: RequestInit = {}) {
    if (this.legacy) return this.legacy.request(pathname, init);
    await this.syncBinding();
    return this.chat.localHistory(pathname, init);
  }
  speakerPreferences(endpoint: string, update?: VoiceSpeakerUpdate) {
    return this.chat.speakerPreferences(endpoint, update);
  }
  async previewSpeaker(request: Request): Promise<Response> {
    const input = await request.json().catch(() => null);
    const binding = this.options.binding();
    if (!binding || request.headers.get('X-Portal-Being-Endpoint') !== binding.connection.endpoint ||
        new URL(request.url).pathname !== '/v1/realtime/' + encodeURIComponent(binding.connection.being))
      return new Response('当前 Being 连接已更改。', { status: 403 });
    if (!isSpeakerPreviewSession(input)) return new Response('试听参数无效。', { status: 400 });
    if (this.legacy) return new Response('外部开发网关不支持试听。', { status: 409 });
    if (this.session) return new Response('请先结束通话或语音输入，再试听音色。', { status: 409 });
    this.preview?.controller.abort();
    const controller = new AbortController();
    this.preview = { identity: this.identity, controller };
    try {
      const signal = AbortSignal.any([request.signal, controller.signal]);
      if (signal.aborted) return new Response(null, { status: 499 });
      const fixture = this.options.packaged ? undefined : this.options.env || process.env;
      return await renderSpeakerPreview(providerSocket(binding, fixture), input, signal);
    } catch {
      return new Response('无法连接试听服务，请检查 Being 连接。', { status: 502 });
    } finally {
      if (this.preview?.controller === controller) this.preview = undefined;
    }
  }
  private taskScope(binding: VoiceBinding) {
    return createHash('sha256').update(binding.connection.token || connectionIdentity(binding.connection)).digest('hex') + ':';
  }
  private requestBeing(connection: Connection, route: string, init: RequestInit) {
    const upstream = upstreamRequest(new Request('beings://chat' + route, init), connection);
    return fetch(upstream.url, { ...init, headers: upstream.headers, redirect: 'error', credentials: 'omit' });
  }
  private sceneTasks(binding: VoiceBinding) {
    const { connection, scene } = binding,
      id = scene.scene_id;
    const existing = this.tasks.get(id);
    if (existing) return existing;
    const storeKey = this.taskScope(binding) + id;
    const openingMemory = this.openingMemory;
    const tasks = new VoiceTasks({
      callbackHost: true,
      textWork: () => this.chat.activeText(id),
      stopText: (streamId, order) => this.chat.stopText(id, streamId, order),
      scene: () => {
        const current = this.options.binding();
        return current?.scene.scene_id === id && connectionIdentity(current.connection) === connectionIdentity(connection) ? current.scene : scene;
      },
      onCallMemoryError: this.options.onCallMemoryError,
      onMemoryChange: phase => {
        if (phase === 'pending') openingMemory?.invalidate();
        else openingMemory?.schedule();
      },
      history: () => this.chat.recentVoiceContext(connection.endpoint, id),
      load: () => this.chat.readVoiceTasks(connection.endpoint, storeKey),
      save: rows => this.chat.saveVoiceTasks(connection.endpoint, storeKey, rows),
      read: key => this.chat.readVoiceTasks(connection.endpoint, JSON.stringify([storeKey, key])),
      write: (key, value) => this.chat.saveVoiceTasks(connection.endpoint, JSON.stringify([storeKey, key]), value),
      request: (route, init) => this.requestBeing(connection, route, init),
      emit: event => {
        if (this.voiceScene === id && this.conversation) this.options.emit(event);
      },
      speak: (text, ids) => {
        if (this.voiceScene === id) this.conversation?.speak(text, ids);
      },
      onTask: task => {
        if (this.voiceScene === id) this.conversation?.refreshTaskContext();
        if (task.status !== 'completed' || !task.result) return;
        this.chat.recordVoice(
          'task-result:' + task.id,
          {
            role: 'assistant',
            content: task.result,
            ...scene,
            scene_label: scene.scene_meta?.scene_label,
            source: 'agent-result',
            taskId: task.id,
            voiceKey: 'agent:' + task.id,
            at: new Date(task.completedAt ?? task.createdAt).toISOString(),
            voicePending: task.notificationStatus === 'queued' || task.notificationStatus === 'pending',
          },
          connection.endpoint,
        );
      },
    });
    this.tasks.set(id, tasks);
    return tasks;
  }
  private createConversation(binding: VoiceBinding, connect: RealtimeVoiceOptions['connect']) {
    const { scene, connection } = binding;
    const tasks = this.sceneTasks(binding),
      sessionId = randomUUID();
    const pending = new Map<string, ArchivedMessage>();
    const voice = new RealtimeVoice({
      connect,
      outputPreferences: this.speakerPreferences(connection.endpoint),
      history: () => this.chat.recentVoiceContext(connection.endpoint, scene.scene_id),
      context: () => ({ being_name: this.options.townName?.() || connection.being, scene, being_memory: this.openingMemory?.current() }),
      taskContext: () => tasks.taskContext(),
      captureTargets: () => tasks.cancellableIds(),
      tools: tasks.tools,
      runTool: call => tasks.run(call),
      onCallMemory: (callId, transcript) => tasks.saveCallMemory(callId, transcript),
      emit: event => {
        if (this.conversation !== voice) return;
        if (event.type === 'voice.ready') tasks.resume();
        if (event.type === 'desktop.voice' && (event.state === 'connecting' || event.state === 'error')) tasks.suspend();
        if (event.type === 'playback.requested') tasks.playback(event);
        if (event.type === 'playback.ended' || event.type === 'playback.cancelled') {
          tasks.playback(event);
          const key = 'voice:' + event.responseId,
            message = pending.get(key);
          if (message) {
            this.chat.recordVoice(
              'voice:' + sessionId + ':' + key,
              {
                ...message,
                voicePending: false,
                playbackStatus: event.type === 'playback.ended' ? 'ended' : 'cancelled',
              },
              connection.endpoint,
            );
            pending.delete(key);
          }
        }
        if (
          event.type === 'transcript.final' &&
          typeof event.content === 'string' &&
          event.content &&
          (event.role === 'user' ||
            (event.role === 'assistant' && event.origin !== 'announcement' && event.origin !== 'text'))
        ) {
          const assistant = event.role === 'assistant';
          const key = (assistant ? 'voice:' : 'user:') + (assistant ? event.responseId : event.turnId);
          const row: ArchivedMessage = {
            id: key,
            role: event.role,
            content: event.content,
            ...scene,
            scene_label: scene.scene_meta?.scene_label,
            createdAt: Date.now(),
            sessionId,
            turnId: event.turnId,
            source: assistant ? 'voice-assistant' : 'voice-user',
            at: new Date().toISOString(),
            ...(assistant && { voiceKey: key, voicePending: true, playbackStatus: 'not_started' }),
          };
          if (assistant) pending.set(key, row);
          this.chat.recordVoice('voice:' + sessionId + ':' + key, row, connection.endpoint);
        }
        this.options.emit(event);
      },
    });
    return voice;
  }
  async start(mode?: 'dictation') {
    if (this.legacy) {
      if (mode === 'dictation') throw new Error('外部开发 Gateway 不支持语音输入。');
      return this.legacy.start();
    }
    const generation = this.generation;
    if (mode === 'dictation') await this.syncBinding();
    else await this.ensure();
    if (generation !== this.generation) throw new Error('语音连接已结束。');
    const binding = this.options.binding();
    if (!binding) throw new Error('请先连接 Being 并选择聊天场景。');
    if (this.session) {
      if (mode !== this.session.mode) throw new Error('请先结束当前语音通话或语音输入。');
      return this.session.client.start();
    }
    const startedAt = performance.now();
    this.preview?.controller.abort();
    const connect = (handlers: VoiceWireHandlers) =>
      openProvider(binding, this.options.packaged ? undefined : this.options.env || process.env, handlers, this.options.logConnection);
    const voice = mode === 'dictation'
      ? new RealtimeVoice({ connect, dictation: true, emit: event => this.options.emit(event) })
      : this.createConversation(binding, connect);
    this.voiceScene = binding.scene.scene_id;
    this.session = { client: voice, mode };
    try {
      await voice.start();
      this.options.logConnection?.('session-ready', Math.round(performance.now() - startedAt));
    } catch (error) {
      if (this.session?.client === voice) {
        this.options.logConnection?.('session-failed', Math.round(performance.now() - startedAt));
        this.disconnect();
      }
      throw error;
    }
  }
  private get boundVoice() {
    if (this.account !== this.identity || this.voiceScene !== this.options.binding()?.scene.scene_id) return undefined;
    return this.session?.client;
  }
  async finishDictation() {
    const voice = this.boundVoice;
    if (!voice) throw new Error('语音输入未连接。');
    return voice.finishDictation();
  }
  send(event: VoiceEvent) {
    if (this.legacy) return this.legacy.send(event);
    return this.boundVoice?.send(event) ?? false;
  }
  disconnect() {
    this.preview?.controller.abort();
    if (this.legacy) return this.legacy.disconnect();
    this.generation++;
    if (this.conversation) this.tasks.get(this.voiceScene)?.suspend();
    this.session?.client.stop();
    this.session = undefined;
    this.voiceScene = '';
    this.openingMemory?.schedule();
  }
  async shutdown() {
    if (this.legacy) return this.legacy.shutdown();
    this.disconnect();
    this.openingMemory?.dispose();
    this.openingMemory = undefined;
    for (const tasks of this.tasks.values()) tasks.dispose();
    this.tasks.clear();
    this.chat.dispose();
    this.account = '';
  }
}
