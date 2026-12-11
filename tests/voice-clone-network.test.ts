import { expect, it, vi } from 'vitest';
import { VoiceCloneNetwork } from '../desktop/main/voice/clone-network';

const alice = 'https://heart.example/alice';
const bob = 'https://heart.example/bob';
const origin = 'beings://desktop';
function request(action: 'voice_clone' | 'get_voice', ticket: { key: string; speakerId: string }, source = origin) {
  return new Request(origin + '/api/v3/tts/' + action, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Origin': source, 'X-Voice-Access': ticket.key },
    body: JSON.stringify({ speaker_id: 'custom_speaker_id', custom_speaker_id: ticket.speakerId,
      ...(action === 'voice_clone' && { language: 0, audio: { format: 'wav', data: 'UklGRg==' } }) }),
  });
}

it('posts a fresh voice once and relays the original register body and query response', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ status: 1 }))
    .mockResolvedValueOnce(new Response('original provider error', { status: 429, headers: { 'Content-Type': 'text/plain' } }));
  const network = new VoiceCloneNetwork(() => origin, () => alice, () => 'private-fixture-key', fetcher);
  const register = network.access(alice);
  const upload = request('voice_clone', register);
  const body = await upload.clone().text();
  expect(await (await network.handle(upload)).json()).toEqual({ status: 1 });
  expect(fetcher.mock.calls[0]).toEqual(['https://openspeech.bytedance.com/api/v3/tts/voice_clone',
    expect.objectContaining({ body, method: 'POST', redirect: 'error', headers: {
      'X-Api-Key': 'private-fixture-key', 'X-Api-Request-Id': expect.any(String), 'Content-Type': 'application/json',
    } })]);
  expect((await network.handle(request('voice_clone', register))).status).toBe(403);
  const query = network.access(alice, register.speakerId);
  expect((await network.handle(request('voice_clone', query))).status).toBe(403);
  const response = await network.handle(request('get_voice', query));
  expect(response.status).toBe(429);
  expect(response.headers.get('Content-Type')).toBe('text/plain');
  expect(await response.text()).toBe('original provider error');
  expect(fetcher.mock.calls[1][0]).toBe('https://openspeech.bytedance.com/api/v3/tts/get_voice');
});

it('does not let another Being, foreign origin or arbitrary speaker use the operator key', async () => {
  const fetcher = vi.fn<typeof fetch>();
  let endpoint = alice;
  const network = new VoiceCloneNetwork(() => origin, () => endpoint, () => 'private-fixture-key', fetcher);
  const ticket = network.access(alice);
  expect((await network.handle(request('voice_clone', ticket, 'https://example.org'))).status).toBe(403);
  endpoint = bob;
  expect(() => network.access(alice)).toThrow();
  expect(() => network.access(bob, ticket.speakerId)).toThrow();
  expect((await network.handle(request('voice_clone', ticket))).status).toBe(403);
  endpoint = alice;
  expect((await network.handle(request('voice_clone', { ...ticket, speakerId: 'somebody_elses_voice' }))).status).toBe(400);
  expect(fetcher).not.toHaveBeenCalled();
});

it.each(['S_ready_fixture', 'custom_speaker_id'])('accepts only successful status responses as proof of a usable voice (%s)', async canonicalId => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ status: 1, speaker_id: canonicalId }))
    .mockResolvedValueOnce(Response.json({ status: 2, speaker_id: canonicalId }));
  const network = new VoiceCloneNetwork(() => origin, () => alice, () => 'private-fixture-key', fetcher);
  const { speakerId } = network.access(alice);
  const selected = canonicalId === 'custom_speaker_id' ? speakerId : canonicalId;
  const query = () => network.handle(request('get_voice', network.access(alice, speakerId)));
  await query();
  expect(network.verifiedSpeaker(alice, selected)).toBe(false);
  const result = await query();
  expect(await result.json()).toEqual({ status: 2, speaker_id: canonicalId });
  expect(network.verifiedSpeaker(alice, selected)).toBe(true);
  expect(network.verifiedSpeaker(bob, selected)).toBe(false);
});
