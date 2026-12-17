import { t } from '../locales/voice';
import { createHash, randomUUID } from 'node:crypto';
import { VOICE_CLONE_PREVIEW_TEXT } from '../../shared/voice';

const registerPath = '/api/v3/tts/voice_clone';
const statusPath = '/api/v3/tts/get_voice';
const upstreamOrigin = 'https://openspeech.bytedance.com';
// Volcengine Voice Clone V3 limits the decoded reference recording to 10 MB.
const maxAudioBase64Length = 4 * Math.ceil((10 * 1024 * 1024) / 3);

/** The shell can enrol a freshly allocated voice, or query one in this Being's namespace. */
export class VoiceCloneNetwork {
  private tickets = new Map<
    string,
    { endpoint: string; speakerId: string; path: string; expiry: ReturnType<typeof setTimeout> }
  >();
  private verified?: { endpoint: string; speakerId: string };
  constructor(
    private shellURL: () => string,
    private connectedEndpoint: () => string | undefined,
    private apiKey: () => string | undefined,
    private fetchUpstream: typeof fetch = fetch,
  ) {}

  get configured() {
    return Boolean(this.apiKey());
  }

  verifiedSpeaker(endpoint: string, speakerId: string) {
    return this.verified?.endpoint === endpoint && this.verified.speakerId === speakerId;
  }

  access(endpoint: string, existingSpeakerId?: string) {
    if (!endpoint || endpoint !== this.connectedEndpoint()) throw new Error(t('reopenSettings'));
    if (!this.configured) throw new Error(t('cloneUnavailable'));
    const prefix =
      'portal_' + createHash('sha256').update(endpoint).digest('hex').slice(0, 24) + '_';
    if (
      existingSpeakerId !== undefined &&
      (typeof existingSpeakerId !== 'string' ||
        !existingSpeakerId.startsWith(prefix) ||
        !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(
          existingSpeakerId.slice(prefix.length),
        ))
    ) {
      throw new Error(t('notOwned'));
    }
    const speakerId = existingSpeakerId ?? prefix + randomUUID();
    const key = randomUUID();
    const expiry = setTimeout(() => this.tickets.delete(key), 5 * 60_000);
    expiry.unref();
    this.tickets.set(key, {
      endpoint,
      speakerId,
      path: existingSpeakerId ? statusPath : registerPath,
      expiry,
    });
    return { key, speakerId };
  }

  matches(path: string) {
    return path === registerPath || path === statusPath;
  }

  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (
      url.protocol !== 'beings:' ||
      url.host !== 'desktop' ||
      !this.matches(url.pathname) ||
      url.search
    )
      return new Response(null, { status: 404 });
    const shell = new URL(this.shellURL());
    const origin = `${shell.protocol}//${shell.host}`;
    if (request.headers.has('Origin') && request.headers.get('Origin') !== origin)
      return new Response(null, { status: 403 });
    const headers = {
      'Access-Control-Allow-Origin': origin,
      'Cache-Control': 'no-store',
      Vary: 'Origin',
    };
    if (request.method === 'OPTIONS')
      return new Response(null, {
        status: 204,
        headers: {
          ...headers,
          'Access-Control-Allow-Methods': 'POST',
          'Access-Control-Allow-Headers': 'Content-Type, X-Voice-Access',
        },
      });
    if (request.method !== 'POST') return new Response(null, { status: 405, headers });
    const key = request.headers.get('X-Voice-Access') ?? '';
    const ticket = this.tickets.get(key);
    if (!ticket || ticket.path !== url.pathname || ticket.endpoint !== this.connectedEndpoint())
      return new Response(null, { status: 403, headers });
    clearTimeout(ticket.expiry);
    this.tickets.delete(key);
    const body = await request.text();
    let input;
    try {
      input = JSON.parse(body);
    } catch {
      return new Response(null, { status: 400, headers });
    }
    if (input?.speaker_id !== 'custom_speaker_id' || input.custom_speaker_id !== ticket.speakerId)
      return Response.json({ error: t('wrongId') }, { status: 400, headers });
    const registering = ticket.path === registerPath;
    const fields = registering
      ? ['speaker_id', 'custom_speaker_id', 'audio', 'language', 'extra_params']
      : ['speaker_id', 'custom_speaker_id'];
    if (!Object.keys(input).every((field) => fields.includes(field)))
      return new Response(null, { status: 400, headers });
    const { audio } = input;
    if (
      registering &&
      input.extra_params !== undefined &&
      (input.extra_params?.demo_text !== VOICE_CLONE_PREVIEW_TEXT ||
        Object.keys(input.extra_params).length !== 1)
    )
      return Response.json({ error: t('invalidText') }, { status: 400, headers });
    if (
      registering &&
      (input.language !== 0 ||
        audio?.format !== 'wav' ||
        typeof audio.data !== 'string' ||
        !audio.data.length ||
        audio.data.length > maxAudioBase64Length ||
        !Object.keys(audio).every((field) => field === 'data' || field === 'format'))
    ) {
      return Response.json({ error: t('invalidRecording') }, { status: 400, headers });
    }
    const apiKey = this.apiKey();
    if (!apiKey) return Response.json({ error: t('cloneUnavailable') }, { status: 503, headers });
    try {
      const upstream = await this.fetchUpstream(upstreamOrigin + ticket.path, {
        method: 'POST',
        body,
        redirect: 'error',
        credentials: 'omit',
        signal: request.signal,
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': apiKey,
          'X-Api-Request-Id': randomUUID(),
        },
      });
      if (!registering && upstream.ok) {
        const state = await upstream
          .clone()
          .json()
          .catch(() => null);
        if (state?.status === 2 || state?.status === 4) {
          const provided = state.speaker_id;
          this.verified = {
            endpoint: ticket.endpoint,
            speakerId:
              typeof provided === 'string' && provided && provided !== 'custom_speaker_id'
                ? provided
                : ticket.speakerId,
          };
        }
      }
      return new Response(upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: {
          ...headers,
          'Content-Type': upstream.headers.get('Content-Type') || 'application/octet-stream',
        },
      });
    } catch {
      return Response.json({ error: t('cloneFailed') }, { status: 502, headers });
    }
  }
}
