import { t } from '../locales/voice';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type { VoiceEvent } from '../../shared/voice';
import type { GatewayOptions, VoiceBinding } from './gateway';
import { connectionIdentity } from '../chat/connection';
const COMMANDS = new Set([
  'input_audio_buffer.append',
  'input.mute',
  'input.unmute',
  'response.cancel',
  'playback.started',
  'playback.ended',
  'playback.cancelled',
  'conversation.item.create',
  'task.create',
  'task.cancel',
]);

export class DevelopmentGateway {
  private socket?: WebSocket;
  private origin = '';
  private bindingKey = '';
  private starting?: Promise<void>;
  private preparing?: Promise<void>;
  private voiceScene = '';
  private generation = 0;
  private serviceGeneration = 0;
  private ready = false;
  private abortConnect?: () => void;
  private sessionId = randomUUID();
  private instanceId = randomUUID();
  constructor(private options: GatewayOptions) {}

  private currentKey() {
    const binding = this.options.binding();
    return binding ? connectionIdentity(binding.connection) : '';
  }
  async syncBinding() {
    if (this.bindingKey && this.bindingKey !== this.currentKey()) await this.shutdown();
    else if (this.voiceScene && this.voiceScene !== this.options.binding()?.scene.scene_id)
      this.disconnect();
  }
  ensure() {
    if (!this.preparing)
      this.preparing = this.prepare().finally(() => {
        this.preparing = undefined;
      });
    return this.preparing;
  }
  private async prepare() {
    const binding = this.options.binding();
    if (!binding) throw new Error(t('connectBeing'));
    if (this.bindingKey && this.bindingKey !== this.currentKey()) await this.shutdown();
    if (this.origin) return;
    const generation = this.serviceGeneration;
    this.bindingKey = this.currentKey();
    const env = this.options.env || process.env;
    await this.attach(binding, generation, env);
  }
  async request(pathname: string, init: RequestInit = {}) {
    const identity = this.currentKey();
    await this.ensure();
    if (identity !== this.currentKey()) throw new Error(t('switchedBeing'));
    const headers = new Headers(init.headers);
    headers.delete('origin');
    headers.delete('cookie');
    headers.delete('x-relay-secret');
    headers.delete('x-portal-being-name');
    if (
      pathname.split('?', 1)[0] === '/api/heart/chat/stream' &&
      init.method?.toUpperCase() === 'POST'
    )
      headers.set('x-portal-being-name', encodeURIComponent(this.options.townName?.() || ''));
    headers.delete('authorization');
    try {
      const response = await fetch(this.origin + pathname, { ...init, headers, redirect: 'error' });
      if (response.status === 503) {
        const status = await fetch(this.origin + '/api/dev/status', {
          redirect: 'error',
          signal: AbortSignal.timeout(5000),
        });
        const info = status.ok ? await status.json() : null;
        if (info?.kind === 'audio-agent-gateway-dev' && info.configured === false) {
          // An unconfigured dev process has not accepted this request; binding then retrying is safe.
          await response.body?.cancel();
          this.origin = '';
          await this.ensure();
          if (identity !== this.currentKey()) throw new Error(t('switchedBeing'));
          return await fetch(this.origin + pathname, { ...init, headers, redirect: 'error' });
        }
      }
      return response;
    } catch (error) {
      if (!init.signal?.aborted && identity === this.currentKey()) this.origin = '';
      throw error;
    }
  }
  async fetchChat(
    input: string | URL | Request,
    init?: import('../chat/proxy').ChatGatewayRequest,
  ): Promise<Response> {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const binding = this.options.binding();
    if (!binding || !url.href.startsWith(binding.connection.endpoint + '/'))
      throw new Error(t('switchedBeing'));
    const route = url.pathname.slice(
      new URL(binding.connection.endpoint).pathname.replace(/\/$/, '').length,
    );
    if (!['/api/chat/stream', '/api/history', '/api/stream/active', '/api/stop'].includes(route))
      throw new Error('Unsupported Gateway chat route');
    url.searchParams.delete('token');
    if (init?.portalRequestId && route === '/api/chat/stream') {
      const { portalRequestId, ...request } = init;
      const body = await new Response(request.body).json();
      init = { ...request, body: JSON.stringify({ ...body, client_request_id: portalRequestId }) };
    }
    return this.request('/api/heart/' + route.slice(5) + url.search, init);
  }
  start() {
    if (!this.starting)
      this.starting = this.connect().finally(() => {
        this.starting = undefined;
      });
    return this.starting;
  }
  private async connect() {
    const binding = this.options.binding();
    if (!binding?.scene.scene_id) throw new Error(t('selectChat'));
    if (this.bindingKey && this.bindingKey !== this.currentKey()) await this.shutdown();
    if (this.ready) return;
    const generation = this.generation;
    this.bindingKey = this.currentKey();
    this.options.emit({ type: 'desktop.voice', state: 'connecting' });
    try {
      await this.ensure();
      if (generation !== this.generation) throw new Error(t('ended'));
      const scene = await this.request('/api/scene', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(binding.scene),
      });
      if (!scene.ok) throw new Error(t('sceneSwitchFailed'));
      this.voiceScene = binding.scene.scene_id;
      const socket = new WebSocket(
        this.origin.replace(/^http/, 'ws') + '/api/realtime?sessionId=' + this.sessionId,
        { maxPayload: 2 * 1024 * 1024 },
      );
      this.socket = socket;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          socket.terminate();
          reject(new Error(t('timedOut')));
        }, 60_000);
        const fail = () => {
          clearTimeout(timer);
          reject(new Error(t('disconnected')));
        };
        this.abortConnect = fail;
        socket.once('error', fail);
        socket.once('close', () => {
          fail();
          if (this.socket === socket) {
            this.socket = undefined;
            this.ready = false;
            this.origin = '';
            this.options.emit({ type: 'desktop.voice', state: 'stopped' });
          }
        });
        socket.on('message', (bytes) => {
          if (generation !== this.generation || this.socket !== socket) return;
          let event: VoiceEvent;
          try {
            event = JSON.parse(bytes.toString());
          } catch {
            socket.terminate();
            return;
          }
          if (!event || typeof event.type !== 'string') {
            socket.terminate();
            return;
          }
          if (event.type === 'session.ping') {
            socket.send(
              JSON.stringify({
                type: 'session.pong',
                event_id: randomUUID(),
                request_event_id: event.event_id,
              }),
            );
          }
          if (event.type === 'error' && !this.ready) {
            clearTimeout(timer);
            reject(new Error(String(event.message || t('notReady'))));
          }
          if (event.type === 'voice.connection' && event.state === 'unavailable' && !this.ready) {
            clearTimeout(timer);
            const detail = String(event.message || '');
            const message = /\b(?:401|403)\b|unauthorized|forbidden/i.test(detail)
              ? t('gatewayAuth')
              : /Loom token/.test(detail)
                ? t('missingToken')
                : detail && detail.length <= 200
                  ? detail
                  : t('checkLogs');
            reject(new Error(message));
          }
          if (event.type === 'voice.ready') {
            clearTimeout(timer);
            this.abortConnect = undefined;
            this.ready = true;
            this.options.emit({ type: 'desktop.voice', state: 'ready' });
            resolve();
          }
          this.options.emit(event);
        });
        socket.once('open', () =>
          socket.send(
            JSON.stringify({
              type: 'session.hello',
              event_id: randomUUID(),
              protocol: { min: '7.0.0', max: '7.0.0' },
              client: { type: 'desktop', instance_id: this.instanceId, label: 'Portal Desktop' },
              being_name: this.options.townName?.() || '',
              capabilities: [
                'input.audio',
                'input.text',
                'playback.receipts',
                'tasks.commands',
                'session.heartbeat',
              ],
              locale: 'zh-CN',
              time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
              connection: {
                voice_enabled: true,
                input_enabled: true,
                output_enabled: true,
                text_only: false,
              },
            }),
          ),
        );
      });
      // Rehydrate the task activity after reconnect/restart. Voice messages
      // are archived separately from Gateway task records, so without this
      // snapshot a reopened voice session shows the reply but loses its
      // expandable execution state.
      try {
        const response = await this.request('/api/tasks?active=false&limit=32');
        const data = response.ok ? ((await response.json()) as { tasks?: unknown }) : null;
        if (Array.isArray(data?.tasks))
          this.options.emit({ type: 'task.snapshot', tasks: data.tasks });
      } catch {
        /* Task rehydration is best effort; voice remains usable. */
      }
    } catch (error) {
      if (generation === this.generation) {
        this.disconnect();
        this.options.emit({
          type: 'desktop.voice',
          state: 'error',
          message: error instanceof Error ? error.message : t('startFailed'),
        });
      }
      throw error;
    }
  }
  private async attach(binding: VoiceBinding, generation: number, env: NodeJS.ProcessEnv) {
    if (binding.connection.authMode === 'relay_header') throw new Error(t('devLoomRequired'));
    const url = new URL(env.PORTAL_DESKTOP_GATEWAY_URL!);
    if (
      url.protocol !== 'http:' ||
      url.hostname !== '127.0.0.1' ||
      !url.port ||
      url.pathname !== '/' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error(t('invalidDevAddress'));
    const headers = { 'Content-Type': 'application/json' };
    try {
      const status = await fetch(url.origin + '/api/dev/status', {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (!status.ok) throw new Error('HTTP ' + status.status);
      const info = await status.json();
      if (
        info.kind !== 'audio-agent-gateway-dev' ||
        info.protocol_version !== '7.0.0' ||
        info.local_history_version !== 1
      )
        throw new Error(t('devVersion'));
    } catch (cause) {
      throw new Error(t('devConnection'), { cause });
    }
    if (generation !== this.serviceGeneration) throw new Error(t('ended'));
    let configured: Response;
    try {
      configured = await fetch(url.origin + '/api/dev/configure', {
        method: 'POST',
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(60_000),
        body: JSON.stringify({
          being_endpoint: binding.connection.endpoint,
          being_token: binding.connection.token,
          being_scene: binding.scene,
          ...(this.options.scenes ? { being_scenes: this.options.scenes() } : {}),
          ...(env.PORTAL_DESKTOP_VOICE_PROVIDER_URL
            ? { doubao_url: env.PORTAL_DESKTOP_VOICE_PROVIDER_URL }
            : {}),
        }),
      });
    } catch {
      throw new Error(t('devInterrupted'));
    }
    if (configured.status === 409) throw new Error(t('devBusy'));
    if (configured.status === 503) throw new Error(t('devNotReady'));
    if (!configured.ok) throw new Error(t('developmentHttpError', { status: configured.status }));
    if (generation !== this.serviceGeneration) throw new Error(t('ended'));
    this.origin = url.origin;
    this.bindingKey = this.currentKey();
  }
  send(event: VoiceEvent) {
    if (!event || !COMMANDS.has(event.type)) throw new Error(t('unsupported'));
    if (this.bindingKey !== this.currentKey()) {
      void this.shutdown();
      return false;
    }
    if (!this.ready || this.socket?.readyState !== WebSocket.OPEN) return false;
    const payload = JSON.stringify({
      ...event,
      event_id: randomUUID(),
      ...(event.type === 'input_audio_buffer.append'
        ? { being_name: this.options.townName?.() || '' }
        : {}),
    });
    if (Buffer.byteLength(payload) > 64 * 1024) throw new Error(t('oversized'));
    if (this.socket.bufferedAmount > 64 * 1024) return false;
    this.socket.send(payload);
    return true;
  }
  disconnect() {
    this.generation++;
    this.abortConnect?.();
    this.abortConnect = undefined;
    this.ready = false;
    const socket = this.socket;
    this.socket = undefined;
    if (socket?.readyState === WebSocket.CONNECTING) socket.terminate();
    else socket?.close();
    this.options.emit({ type: 'desktop.voice', state: 'stopped' });
  }
  async shutdown() {
    this.serviceGeneration++;
    this.generation++;
    this.disconnect();
    this.origin = '';
    this.bindingKey = '';
    this.sessionId = randomUUID();
  }
}
