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
