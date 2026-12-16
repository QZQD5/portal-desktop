import { expect, it, vi } from 'vitest';
import { VoicePreviewNetwork } from '../desktop/main/voice/preview-network';

it('restricts a preview to one paired shell request and preserves the gateway error in Network', async () => {
  const endpoint = 'https://fixture.invalid/alice';
  const shell = 'http://localhost:5173';
  const provider = vi.fn(async () => new Response('temporarily busy', { status: 429, headers: { 'Content-Type': 'text/plain' } }));
  const preview = new VoicePreviewNetwork(() => shell, () => endpoint, provider);
  const key = preview.access(endpoint);
  const request = (origin: string) => new Request('beings://desktop/v1/realtime/alice', {
    method: 'POST', headers: { Origin: origin, 'X-Voice-Access': key, 'X-Portal-Being-Endpoint': endpoint },
  });
  expect((await preview.handle(request('beings://plugins'))).status).toBe(403);
  expect(provider).not.toHaveBeenCalled();
  const response = await preview.handle(request(shell));
  expect(response.status).toBe(429);
  expect(response.headers.get('Access-Control-Allow-Origin')).toBe(shell);
  expect(response.headers.get('Content-Type')).toBe('text/plain');
  expect(await response.text()).toBe('temporarily busy');
  expect((await preview.handle(request(shell))).status).toBe(403);
  expect(provider).toHaveBeenCalledTimes(1);
});

it('keeps the Sophon secret outside the health and preview requests and scopes it to one access ticket', async () => {
  const endpoint = 'https://fixture.invalid/alice';
  const shell = 'http://localhost:5173';
  const secret = 'sophon-fixture-key';
  const calls: object[] = [];
  const preview = new VoicePreviewNetwork(() => shell, () => endpoint, async (request, apiKey) => {
    calls.push({ url: request.url, method: request.method, headers: Object.fromEntries(request.headers), body: await request.text(), apiKey });
    return new Response('ok');
  });
  const health = 'beings://desktop/sophon/v1/health';
  const speech = 'beings://desktop/sophon/v1/audio/speech';
  expect(() => preview.access(endpoint, 'bad\nkey')).toThrow('API Key');
  const ticket = preview.access(endpoint, secret);
  expect(ticket).not.toContain(secret);
  const headers = { origin: shell, 'x-voice-access': ticket, 'x-portal-being-endpoint': endpoint };
  expect((await preview.handle(new Request(health, { method: 'POST', headers }))).status).toBe(405);
  expect((await preview.handle(new Request(speech, { headers }))).status).toBe(405);
  expect((await preview.handle(new Request(health, { headers }))).status).toBe(200);
  expect((await preview.handle(new Request(health, { headers }))).status).toBe(403);
  const speechHeaders = { ...headers, 'x-voice-access': preview.access(endpoint, secret), 'content-type': 'application/json' };
  const body = '{"input":"试听","voice":"chelsie","response_format":"wav"}';
  expect((await preview.handle(new Request(speech, { method: 'POST', headers: speechHeaders, body }))).status).toBe(200);
  const nextHeaders = { ...headers, 'x-voice-access': preview.access(endpoint) };
  expect((await preview.handle(new Request(health, { headers: nextHeaders }))).status).toBe(200);
  expect(calls).toEqual([
    { url: health, method: 'GET', headers, body: '', apiKey: secret },
    { url: speech, method: 'POST', headers: speechHeaders, body, apiKey: secret },
    { url: health, method: 'GET', headers: nextHeaders, body: '', apiKey: undefined },
  ]);
});
