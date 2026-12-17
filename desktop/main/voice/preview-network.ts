import { t } from '../locales/voice';
import { randomUUID } from 'node:crypto';

export class VoicePreviewNetwork {
  private ticket?: {
    key: string;
    endpoint: string;
    expires: number;
    request?: AbortController;
    apiKey?: string;
  };
  constructor(
    private shellURL: () => string,
    private currentEndpoint: () => string | undefined,
    private render: (request: Request, apiKey?: string) => Promise<Response>,
  ) {}

  access(endpoint: string, apiKey?: string) {
    if (!endpoint || endpoint !== this.currentEndpoint()) throw new Error(t('beingChanged'));
    if (
      apiKey !== undefined &&
      (typeof apiKey !== 'string' || !/^[a-zA-Z0-9._~-]{1,256}$/.test(apiKey))
    )
      throw new Error(t('invalidKey'));
    this.ticket?.request?.abort();
    const key = randomUUID();
    this.ticket = { key, endpoint, apiKey, expires: Date.now() + 60_000 };
    return key;
  }

  // Aborting a renderer fetch does not cancel a pending Electron protocol handler.
  release(key: string) {
    if (this.ticket && this.ticket.key === key) {
      this.ticket.request?.abort();
      this.ticket = undefined;
    }
  }

  async handle(request: Request) {
    const shell = new URL(this.shellURL());
    const origin = shell.protocol + '//' + shell.host;
    if (request.headers.has('Origin') && request.headers.get('Origin') !== origin)
      return new Response(null, { status: 403 });
    const headers = {
      'Access-Control-Allow-Origin': origin,
      'Cache-Control': 'no-store',
      Vary: 'Origin',
    };
    const method = new URL(request.url).pathname === '/sophon/v1/health' ? 'GET' : 'POST';
    if (request.method === 'OPTIONS')
      return new Response(null, {
        status: 204,
        headers: {
          ...headers,
          'Access-Control-Allow-Methods': method,
          'Access-Control-Allow-Headers': 'Content-Type, X-Voice-Access, X-Portal-Being-Endpoint',
        },
      });
    if (request.method !== method) return new Response(null, { status: 405, headers });
    const ticket = this.ticket;
    if (
      !ticket ||
      ticket.request ||
      ticket.key !== request.headers.get('X-Voice-Access') ||
      ticket.expires < Date.now() ||
      ticket.endpoint !== request.headers.get('X-Portal-Being-Endpoint')
    )
      return new Response(null, { status: 403, headers });
    ticket.request = new AbortController();
    let response: Response;
    try {
      response = await this.render(
        new Request(request, { signal: AbortSignal.any([request.signal, ticket.request.signal]) }),
        ticket.apiKey,
      );
    } finally {
      if (this.ticket === ticket) this.ticket = undefined;
    }
    const resultHeaders = new Headers(response.headers);
    for (const [key, value] of Object.entries(headers)) resultHeaders.set(key, value);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: resultHeaders,
    });
  }
}
