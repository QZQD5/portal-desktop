import { t } from '../locales/chat';
import { llmMethods, llmPaths } from '../../shared/llm';
import { randomUUID } from 'node:crypto';
import { ATTACHMENT_TRANSFER_TIMEOUT_MS, attachmentError } from '../../shared/files/attachments';
import { attachmentRoute, handleAttachment } from './attachments';
import { handleImageGeneration, imageGenerationRoute } from './image-generations';
import { connectionIdentity, type Connection } from './connection';
import { submittedWorkSplits, type SubmittedWorkSplit } from '../../shared/work/split';
import type { ChatScene, PreparedChatScene } from '../../shared/chat/scenes';
import type { VoiceHandoff } from '../../shared/voice';
import { usableVoiceName } from '../../shared/town/identity';
import { workCommandHint, workPageHint } from '../../shared/work/prompts';
import { stripScenePortalNotice, withScenePortalNotice } from '../../shared/chat/portal-context';

export interface VoiceContext extends VoiceHandoff {
  suffix: string;
}
export interface ChatGatewayRequest extends RequestInit {
  portalRequestId?: string;
  voiceContext?: VoiceContext;
}

export const localHistoryRoutes: Record<string, readonly string[]> = {
  '/api/local-history': ['GET'],
  '/api/local-history/scenes': ['GET'],
  '/api/local-history/import': ['POST'],
};

// i18n-ignore: Slash command envelope shared with composer-command-context.
const commandEnd = '\n[/客户端斜杠功能上下文]';
// i18n-ignore: Work source marker stored in Heart history.
const sourcePrefix = '事项消息标识 ';

export const chatRoutes: Record<string, readonly string[]> = {
  '/health': ['GET'],
  '/api/status': ['GET'],
  '/api/history': ['GET'],
  '/api/stream/active': ['GET'],
  '/api/chat/stream': ['POST'],
  '/api/stop': ['POST'],
  ...llmMethods,
};
export function upstreamRequest(request: Request, connection: Connection) {
  const local = new URL(request.url);
  if (
    local.protocol !== 'beings:' ||
    local.hostname !== 'chat' ||
    !chatRoutes[local.pathname]?.includes(request.method)
  ) {
    throw new Error('API route not allowed');
  }
  const url = new URL(connection.endpoint + local.pathname);
  for (const key of ['limit', 'after']) {
    const value = local.searchParams.get(key);
    if (value !== null && /^\d{1,16}$/.test(value)) url.searchParams.set(key, value);
  }
  if (local.pathname === '/api/history') {
    const epoch = local.searchParams.get('history_epoch');
    if (epoch && epoch.length <= 256) url.searchParams.set('history_epoch', epoch);
  }
  if (local.pathname === llmPaths.models) {
    const route = local.searchParams.get('route');
    if (route && route.length <= 256) url.searchParams.set('route', route);
  }
  const headers = new Headers();
  if (connection.authMode === 'relay_header') headers.set('X-Relay-Secret', connection.relaySecret);
  else url.searchParams.set('token', connection.token);
  if (request.headers.has('content-type'))
    headers.set('content-type', request.headers.get('content-type')!);
  headers.set('accept', request.headers.get('accept') || '*/*');
  if (!connection.homeAccountId && local.pathname.startsWith('/api/llm/'))
    headers.set('X-Relay-Secret', connection.relaySecret);
  return { url: url.href, headers };
}

export class ChatProxy {
  localHistory?: (path: string, init: RequestInit) => Promise<Response>;
  voiceContext?: (endpoint: string, sceneId: string) => VoiceContext | undefined;
  onWorkSplit?: (endpoint: string, sceneId: string, split: SubmittedWorkSplit) => Promise<string>;
  onAttachmentUploaded?: (
    token: string,
    endpoint: string,
    id: string,
    checksum: string,
  ) => Promise<void>;
  private requests = new Set<AbortController>();
  private readonly beingNames = new WeakMap<Connection, { sequence: number; name?: string }>();
  private statusSequence = 0;
  private chatSends = new Set<AbortController>();
  private lastWorkSource?: {
    endpoint: string;
    reference: string;
    source: { sceneId: string; seq: number };
  };
  private noticeSequence = 0;
  private portalRevision = 0;
  private acceptedNotice?: { key: string; sequence: number };
  private prepared = new Map<
    string,
    {
      key: string;
      sequence: number;
      includePortalNotice: boolean;
      plainWork?: boolean;
      voice?: VoiceContext;
    }
  >();
  constructor(
    private getConnection: () => Connection | null,
    private fetchUpstream: typeof fetch,
    private scene?: ChatScene | (() => ChatScene | undefined),
    private resolveScene?: (id: string) => ChatScene | undefined,
    private notifyScenePortal = false,
  ) {}
  setFetchUpstream(fetcher: typeof fetch) {
    this.fetchUpstream = fetcher;
  }
  get beingName() {
    const connection = this.getConnection();
    return connection ? this.beingNames.get(connection)?.name : undefined;
  }
  async resolveBeingName(connection: Connection, signal: AbortSignal) {
    if (signal.aborted || connection !== this.getConnection()) return;
    // Refresh even a known name. A rename may have happened since the chat opened.
    const response = await this.handle(new Request('beings://chat/api/status', { signal }));
    // handle() has already read the status and retained the original body for chat.
    await response.body?.cancel();
    if (!signal.aborted && connection === this.getConnection()) return this.beingName;
  }
  get sending() {
    return this.chatSends.size > 0;
  }
  abortAll() {
    for (const controller of this.requests) controller.abort();
    this.requests.clear();
    this.chatSends.clear();
    this.prepared.clear();
  }
  portalStateChanged() {
    this.portalRevision++;
  }
  prepareScene(endpoint: string, sceneId: string, requestId: string) {
    if (
      endpoint !== this.getConnection()?.endpoint ||
      typeof requestId !== 'string' ||
      !requestId ||
      requestId.length > 128
    )
      return null;
    const current = typeof this.scene === 'function' ? this.scene() : this.scene;
    const scene = current?.scene_id === sceneId ? current : this.resolveScene?.(sceneId);
    if (!scene) return null;
    const key = JSON.stringify([endpoint, scene, this.portalRevision]);
    const prepared = {
      key,
      sequence: ++this.noticeSequence,
      includePortalNotice: this.notifyScenePortal && key !== this.acceptedNotice?.key,
    };
    this.prepared.set(requestId, prepared);
    // The shell may close between preparing the visible body and submitting it.
    setTimeout(() => {
      if (this.prepared.get(requestId) === prepared) this.prepared.delete(requestId);
    }, 30_000).unref();
    return { scene, includePortalNotice: prepared.includePortalNotice };
  }
  async prepareChatScene(
    endpoint: string,
    sceneId: string,
    requestId: string,
    text?: string,
  ): Promise<PreparedChatScene | null> {
    const capture = this.prepareScene(endpoint, sceneId, requestId);
    if (!capture || typeof text !== 'string') return capture;
    const prepared = this.prepared.get(requestId)!;
    let message: string | undefined;
    if (text.includes(commandEnd.trimStart())) {
      const work = await this.prepareWorkMessage(endpoint, sceneId, text);
      if (this.prepared.get(requestId) !== prepared) return null;
      if (work.plainWork) {
        prepared.plainWork = true;
        prepared.includePortalNotice = false;
      }
      message = work.text;
    }
    prepared.voice = this.voiceContext?.(endpoint, sceneId);
    if (prepared.voice) message = (message ?? text) + prepared.voice.suffix;
    return message === undefined
      ? capture
      : { scene: capture.scene, includePortalNotice: prepared.includePortalNotice, message };
  }
  private async prepareWorkMessage(endpoint: string, sceneId: string, text: string) {
    if (this.onWorkSplit) {
      const splits = submittedWorkSplits(text);
      if (splits.length) {
        const refs = [];
        for (const split of splits) {
          const ref = await this.onWorkSplit(endpoint, sceneId, split);
          refs.push(`${split.title} → ${ref}`);
        }
        // i18n-ignore: Instructions attached to a confirmed Work plan before dispatch.
        const hint = `本轮确认的拆分记录（按方案顺序）：${refs.join('；')}。单项任务确认按交付要求创建或更新一项任务；目标确认按预期和验收条件创建或更新目标，并落实已选任务及依赖。显式自定义的任务步骤沿用确认的编排。通过 portal_work 执行 task.create、goal.create、task.update、goal.update 时在 input 加入对应的 splitRef，复用已有任务时用 task.update 关联原记录。`;
        // i18n-ignore: Preserve the existing instruction for Work requirement quotations.
        text = text.replace(
          commandEnd,
          () =>
            '\n' +
            hint +
            ' 任务的 quote 字段逐字引用确认方案正文中对应本任务的交付要求，最多 2000 字；你的补充写入 description 或 specification。' +
            commandEnd,
        );
      }
    }
    // i18n-ignore: Extract the last slash command envelope.
    const context = text.split('\n\n[客户端斜杠功能上下文]\n').at(-1);
    const workHintEnd = workCommandHint + commandEnd;
    const plainWork =
      context === workHintEnd ||
      (context?.startsWith(workPageHint) && context.endsWith('\n' + workHintEnd));
    if (
      !plainWork &&
      text.includes(commandEnd.trimStart()) &&
      /\bportal_work\b/.test(context ?? '')
    ) {
      const reference = randomUUID();
      text = text.replace(
        commandEnd,
        () =>
          // i18n-ignore: Existing Work source reference protocol.
          '\n' +
          sourcePrefix +
          reference +
          '。本轮创建或更新任务、目标时将此标识作为 sourceRef 放入 portal_work 的 input。' +
          commandEnd,
      );
    }
    return { text, plainWork };
  }
  async workChatSource(endpoint: string, sceneId: string, reference: string, signal: AbortSignal) {
    const connection = this.getConnection();
    if (connection?.endpoint !== endpoint || !/^(?:[0-9a-f]{24}|[0-9a-f-]{36})$/.test(reference))
      return;
    const cached = this.lastWorkSource;
    if (
      cached?.endpoint === endpoint &&
      cached.reference === reference &&
      cached.source.sceneId === sceneId
    )
      return cached.source;
    const history = upstreamRequest(new Request('beings://chat/api/history?limit=100'), connection);
    const marker = reference.length === 24 ? ' → ' + reference : sourcePrefix + reference;
    try {
      const response = await this.fetchUpstream(history.url, {
        headers: history.headers,
        redirect: 'error',
        credentials: 'omit',
        signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
      });
      if (!response.ok) return;
      const data = (await response.json()) as {
        messages?: { role: string; seq: number; scene_id: string; content: string }[];
      };
      const matches = data.messages?.filter(
        (row) =>
          row.role === 'user' &&
          row.scene_id === sceneId &&
          Number.isSafeInteger(row.seq) &&
          row.seq > 0 &&
          typeof row.content === 'string' &&
          // i18n-ignore: Match historic client metadata only.
          row.content
            .split('\n\n[客户端')
            .slice(1)
            .some((context) => context.includes(marker)),
      );
      if (matches?.length === 1) {
        const source = { sceneId, seq: matches[0].seq };
        if (reference.length === 36) this.lastWorkSource = { endpoint, reference, source };
        return source;
      }
    } catch {
      /* The task can still keep its conversation when history is unavailable. */
    }
  }
  async handle(request: Request): Promise<Response> {
    const connection = this.getConnection();
    let scene = typeof this.scene === 'function' ? this.scene() : this.scene;
    if (!connection) return Response.json({ error: t('connectToABeingFirst') }, { status: 401 });
    const expectedEndpoint = request.headers.get('X-Portal-Being-Endpoint');
    if (expectedEndpoint && expectedEndpoint !== connection.endpoint)
      return Response.json({ error: t('conversationConnectionChanged') }, { status: 409 });
    const local = new URL(request.url);
    if (
      local.protocol === 'beings:' &&
      local.hostname === 'chat' &&
      localHistoryRoutes[local.pathname]
    ) {
      if (!this.localHistory || !localHistoryRoutes[local.pathname].includes(request.method))
        return new Response('Not found', { status: 404 });
      const body = request.method === 'POST' ? await request.text() : undefined;
      const active = this.getConnection();
      if (!active || connectionIdentity(active) !== connectionIdentity(connection))
        return Response.json({ error: t('conversationConnectionChanged') }, { status: 409 });
      return this.localHistory(local.pathname + local.search, {
        method: request.method,
        headers: {
          'Content-Type': 'application/json',
          'X-Portal-Being-Endpoint': connection.endpoint,
        },
        body,
        signal: request.signal,
      });
    }
    if (
      local.protocol === 'beings:' &&
      local.hostname === 'chat' &&
      imageGenerationRoute(local.pathname)
    ) {
      const controller = new AbortController();
      this.requests.add(controller);
      try {
        return await handleImageGeneration(
          request,
          connection,
          this.fetchUpstream,
          AbortSignal.any([controller.signal, request.signal, AbortSignal.timeout(30000)]),
        );
      } catch {
        return Response.json({ error: t('imageStatusUnavailableTryAgainLater') }, { status: 502 });
      } finally {
        this.requests.delete(controller);
      }
    }
    const attachment =
      local.protocol === 'beings:' &&
      local.hostname === 'chat' &&
      attachmentRoute(local.pathname, request.method);
    if (attachment) {
      const requestedScene = request.headers.get('X-Portal-Scene-Id');
      if (requestedScene && requestedScene !== scene?.scene_id)
        scene = this.resolveScene?.(requestedScene);
      const controller = new AbortController();
      this.requests.add(controller);
      const signal = AbortSignal.any([
        controller.signal,
        request.signal,
        AbortSignal.timeout(
          (request.method === 'POST' && local.pathname === '/api/attachments') ||
            local.pathname.endsWith('/content')
            ? ATTACHMENT_TRANSFER_TIMEOUT_MS
            : 60000,
        ),
      ]);
      if (
        request.method === 'POST' &&
        local.pathname === '/api/attachments' &&
        request.headers.get('Accept') === 'application/x-ndjson'
      ) {
        const encoder = new TextEncoder();
        const cleanup = () => this.requests.delete(controller);
        let cancelled = false;
        let stage = t('preparingAttachment');
        return new Response(
          new ReadableStream({
            start: (stream) => {
              const emit = (value: unknown) => {
                if (!cancelled) stream.enqueue(encoder.encode(JSON.stringify(value) + '\n'));
              };
              void handleAttachment(
                request,
                connection,
                scene,
                this.fetchUpstream,
                signal,
                (progress) => {
                  stage =
                    progress.phase === 'uploading'
                      ? t('uploadingToObjectStorage')
                      : progress.phase === 'confirming'
                        ? t('confirmingUpload')
                        : t('preparingAttachmentHint');
                  emit({ type: 'progress', ...progress });
                },
                this.onAttachmentUploaded,
              )
                .then(async (response) => {
                  const value = await response.json().catch(() => ({}));
                  emit(
                    response.ok
                      ? { type: 'complete', attachment: value }
                      : {
                          type: 'error',
                          status: response.status,
                          error: t('stageHttpError', {
                            stage,
                            status: response.status,
                            value: attachmentError(
                              new Error(
                                typeof value.error === 'string'
                                  ? value.error
                                  : String(value.error?.code || t('serviceReturnedAnError')),
                              ),
                            ),
                          }),
                        },
                  );
                })
                .catch((error) =>
                  emit({
                    type: 'error',
                    error: t('stageError', {
                      stage,
                      value: attachmentError(signal.aborted ? signal.reason : error),
                    }),
                  }),
                )
                .finally(() => {
                  cleanup();
                  if (!cancelled) stream.close();
                });
            },
            cancel() {
              cancelled = true;
              controller.abort();
              cleanup();
            },
          }),
          { headers: { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' } },
        );
      }
      try {
        const response = await handleAttachment(
          request,
          connection,
          scene,
          this.fetchUpstream,
          signal,
          undefined,
          this.onAttachmentUploaded,
        );
        if (!response.body) {
          this.requests.delete(controller);
          return response;
        }
        const reader = response.body.getReader();
        const cleanup = () => this.requests.delete(controller);
        return new Response(
          new ReadableStream({
            async pull(stream) {
              try {
                const chunk = await reader.read();
                if (chunk.done) {
                  cleanup();
                  stream.close();
                } else stream.enqueue(chunk.value);
              } catch (error) {
                cleanup();
                stream.error(error);
              }
            },
            async cancel() {
              controller.abort();
              cleanup();
              await reader.cancel().catch(() => {});
            },
          }),
          { status: response.status, headers: response.headers },
        );
      } catch {
        this.requests.delete(controller);
        return Response.json({ error: t('attachmentRequestFailed') }, { status: 502 });
      }
    }
    let upstream: ReturnType<typeof upstreamRequest>;
    try {
      upstream = upstreamRequest(request, connection);
    } catch {
      return new Response('Not found', { status: 404 });
    }
    const isChatSend =
      request.method === 'POST' && new URL(request.url).pathname === '/api/chat/stream';
    const localId = isChatSend ? request.headers.get('X-Portal-Request-Id') : null;
    if (isChatSend && !scene) {
      return Response.json({ error: t('chatUnavailable') }, { status: 409 });
    }
    const expectedScene = request.headers.get('X-Portal-Scene-Id');
    if (isChatSend && expectedScene && expectedScene !== scene?.scene_id)
      scene = this.resolveScene?.(expectedScene);
    if (isChatSend && expectedScene && expectedScene !== scene?.scene_id)
      return Response.json({ error: t('conversationChangedRetryInTheOriginal') }, { status: 409 });
    const controller = new AbortController();
    this.requests.add(controller);
    if (isChatSend) this.chatSends.add(controller);
    const abort = () => controller.abort();
    request.signal.addEventListener('abort', abort, { once: true });
    if (request.signal.aborted) abort();
    const cleanup = () => {
      this.requests.delete(controller);
      this.chatSends.delete(controller);
      request.signal.removeEventListener('abort', abort);
    };
    // Header timeout only. Long-running chat streams must remain open.
    const timeout = setTimeout(abort, 30_000);
    let notice: { key: string; sequence: number } | undefined;
    let voiceContext: VoiceContext | undefined;
    try {
      let body: ArrayBuffer | string | undefined = ['POST', 'PATCH'].includes(request.method)
        ? await request.arrayBuffer()
        : undefined;
      if (body && (local.pathname === llmPaths.config || local.pathname === llmPaths.keys)) {
        let input;
        try {
          input = JSON.parse(new TextDecoder().decode(body));
        } catch {
          clearTimeout(timeout);
          cleanup();
          return Response.json({ error: t('invalidModelRequest') }, { status: 400 });
        }
        const valid =
          input &&
          typeof input === 'object' &&
          !Array.isArray(input) &&
          body.byteLength <= 16384 &&
          (local.pathname === llmPaths.keys
            ? typeof input.route === 'string' &&
              input.route.length > 0 &&
              input.route.length <= 256 &&
              typeof input.api_key === 'string' &&
              input.api_key.trim().length > 0
            : Object.entries(input).every(
                ([key, value]) =>
                  [
                    'model',
                    'provider',
                    'base_url',
                    'api',
                    'api_key',
                    'thinking',
                    'temperature',
                    'rollback',
                    'sbs_enabled',
                  ].includes(key) && ['string', 'number', 'boolean'].includes(typeof value),
              ));
        if (!valid) {
          clearTimeout(timeout);
          cleanup();
          return Response.json({ error: t('invalidModelRequest') }, { status: 400 });
        }
      }
      if (isChatSend) {
        let message;
        try {
          message = JSON.parse(new TextDecoder().decode(body as ArrayBuffer));
          if (!message || typeof message !== 'object' || Array.isArray(message))
            throw new Error('Invalid chat body');
        } catch {
          clearTimeout(timeout);
          cleanup();
          return Response.json({ error: t('invalidChatRequest') }, { status: 400 });
        }
        // The main process owns send identity, regardless of the visible history
        // scope or any scene fields supplied by the renderer, splices or retries.
        // The short Portal cue is opt-in for desktop sends, and is generated
        // from main-process identity rather than renderer-supplied metadata.
        const key = JSON.stringify([connection.endpoint, scene, this.portalRevision]);
        if (localId) {
          const prepared = this.prepared.get(localId);
          this.prepared.delete(localId);
          voiceContext = prepared?.voice;
          const text =
            typeof message.message === 'string'
              ? stripScenePortalNotice(message.message)
              : undefined;
          const expected =
            text !== undefined && scene && prepared?.includePortalNotice
              ? withScenePortalNotice(text, scene)
              : text;
          if (
            !prepared ||
            prepared.key !== key ||
            text === undefined ||
            message.message !== expected ||
            (voiceContext && !text.endsWith(voiceContext.suffix)) ||
            message.scene_id !== scene?.scene_id ||
            JSON.stringify(message.scene_meta) !== JSON.stringify(scene?.scene_meta) ||
            Object.hasOwn(message, 'client_request_id')
          ) {
            clearTimeout(timeout);
            cleanup();
            return Response.json({ error: t('sceneContextChanged') }, { status: 409 });
          }
          if (this.notifyScenePortal && !prepared.plainWork)
            notice = { key, sequence: prepared.sequence };
        } else if (scene && typeof message.message === 'string') {
          const work = await this.prepareWorkMessage(
            connection.endpoint,
            scene.scene_id,
            message.message,
          );
          message.message = work.text;
          if (!work.plainWork && this.notifyScenePortal) {
            notice = { key, sequence: ++this.noticeSequence };
            message.message = stripScenePortalNotice(message.message);
            if (notice.key !== this.acceptedNotice?.key)
              message.message = withScenePortalNotice(message.message, scene);
          }
        }
        body = JSON.stringify({ ...message, ...scene });
        upstream.headers.set('content-type', 'application/json');
      }
      const statusSequence = local.pathname === '/api/status' ? ++this.statusSequence : undefined;
      const response = await this.fetchUpstream(upstream.url, {
        method: request.method,
        headers: upstream.headers,
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        // Passed to the in-process gateway, never included in HTTP headers or body.
        ...(localId && { portalRequestId: localId }),
        ...(voiceContext && { voiceContext }),
        body,
        signal: controller.signal,
      });
      // A failed request must not consume the notice. Ignore late responses
      // from older sends so they cannot replace the latest accepted context.
      if (response.ok && notice && notice.sequence > (this.acceptedNotice?.sequence || 0))
        this.acceptedNotice = notice;
      clearTimeout(timeout);
      const headers = new Headers({
        'Cache-Control': 'no-store',
        'Content-Type': response.headers.get('content-type') || 'application/json',
      });
      if (!response.body || response.status === 204 || response.status === 304) {
        cleanup();
        return new Response(null, { status: response.status, headers });
      }
      if (response.ok && statusSequence) {
        const status = await response
          .clone()
          .json()
          .catch(() => null);
        // A poll started before a call must not restore an older name after a rename.
        if (
          status &&
          typeof status === 'object' &&
          !Array.isArray(status) &&
          !controller.signal.aborted &&
          connection === this.getConnection() &&
          statusSequence > (this.beingNames.get(connection)?.sequence ?? 0)
        ) {
          const name = [status.being_name, status.name]
            .map((value) => usableVoiceName(value, connection.being))
            .find(
              (value) => value && value !== connection.token && value !== connection.relaySecret,
            );
          this.beingNames.set(connection, { sequence: statusSequence, name });
        }
      }
      const reader = response.body.getReader();
      return new Response(
        new ReadableStream({
          async pull(stream) {
            try {
              const result = await reader.read();
              if (result.done) {
                cleanup();
                stream.close();
              } else stream.enqueue(result.value);
            } catch (error) {
              cleanup();
              stream.error(error);
            }
          },
          async cancel() {
            controller.abort();
            cleanup();
            await reader.cancel().catch(() => {});
          },
        }),
        { status: response.status, headers },
      );
    } catch {
      clearTimeout(timeout);
      cleanup();
      return Response.json({ error: t('couldNotConnectToBeingCheck') }, { status: 502 });
    }
  }
}
