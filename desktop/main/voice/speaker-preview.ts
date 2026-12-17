import { t } from '../locales/voice';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import WebSocket from 'ws';
import {
  DEFAULT_CALL_VOICE,
  voiceSessionRequest,
  VOICE_ADJUSTMENT_MAX,
  VOICE_ADJUSTMENT_MIN,
  VOICE_PRESETS,
  VOICE_PREVIEW_TEXT,
} from '../../shared/voice';
import { decodeProviderAudio } from '../../shared/voice-realtime';

type PreviewSession = ReturnType<typeof voiceSessionRequest>;

export function isSpeakerPreviewSession(value: unknown): value is PreviewSession {
  const output = (value as PreviewSession | null)?.session?.audio?.output;
  if (
    !output ||
    !(
      output.voice === DEFAULT_CALL_VOICE ||
      VOICE_PRESETS.some((preset) => preset.id === output.voice)
    ) ||
    ![output.speed, output.loudness].every(
      (n) => Number.isInteger(n) && n >= VOICE_ADJUSTMENT_MIN && n <= VOICE_ADJUSTMENT_MAX,
    )
  )
    return false;
  return isDeepStrictEqual(
    value,
    voiceSessionRequest({
      selectedId: output.voice,
      speed: output.speed,
      loudness: output.loudness,
    }),
  );
}

function previewWav(chunks: Buffer[]): Response {
  const pcmBytes = chunks.reduce((total, chunk) => total + chunk.length, 0);
  if (!pcmBytes) return new Response(t('noAudio'), { status: 502 });
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmBytes, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(24000, 24);
  header.writeUInt32LE(48000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmBytes, 40);
  return new Response(Buffer.concat([header, ...chunks]), {
    headers: { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store' },
  });
}

export function renderSpeakerPreview(
  socket: WebSocket,
  session: PreviewSession,
  signal: AbortSignal,
): Promise<Response> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let ended = false;
    const cancel = () => finish(new Response(null, { status: 499 }));
    const timeout = setTimeout(
      () => finish(new Response(t('previewTimeout'), { status: 504 })),
      45_000,
    );
    function finish(response: Response) {
      if (ended) return;
      ended = true;
      clearTimeout(timeout);
      signal.removeEventListener('abort', cancel);
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'session.close', event_id: randomUUID() }));
        socket.close();
      } else if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
      resolve(response);
    }
    socket.on('error', () => finish(new Response(t('previewFailure'), { status: 502 })));
    socket.on('close', () => finish(new Response(t('previewDisconnected'), { status: 502 })));
    socket.on('unexpected-response', (_req, upstream) => {
      const body: Buffer[] = [];
      upstream.on('data', (chunk: Buffer) => body.push(chunk));
      upstream.on('error', () => finish(new Response(t('previewInterrupted'), { status: 502 })));
      upstream.on('end', () =>
        finish(
          new Response(body.length ? Buffer.concat(body) : null, {
            status: upstream.statusCode,
            statusText: upstream.statusMessage,
            headers: upstream.headers['content-type']
              ? { 'Content-Type': upstream.headers['content-type'] }
              : {},
          }),
        ),
      );
    });
    socket.on('open', () => socket.send(JSON.stringify(session)));
    socket.on('message', (raw) => {
      if (ended) return;
      const text = raw.toString();
      try {
        const event = JSON.parse(text);
        switch (event.type) {
          case 'session.created':
            socket.send(
              JSON.stringify({ type: 'input_audio_mute.commit', event_id: randomUUID() }),
            );
            socket.send(
              JSON.stringify({
                type: 'speech_text_buffer.commit',
                text: VOICE_PREVIEW_TEXT,
                event_id: randomUUID(),
              }),
            );
            break;
          case 'response.output_audio.delta':
            chunks.push(Buffer.from(decodeProviderAudio(event.delta ?? event.audio), 'base64'));
            break;
          case 'response.output_audio.done':
            finish(previewWav(chunks));
            break;
          case 'response.done':
            if (
              ['failed', 'cancelled', 'canceled', 'incomplete'].includes(event.response?.status)
            ) {
              finish(
                new Response(text, {
                  status: 502,
                  headers: { 'Content-Type': 'application/json' },
                }),
              );
              break;
            }
            if (!event.response?.usage) finish(previewWav(chunks));
            break;
          case 'session.closed':
          case 'response.canceled':
          case 'error':
            finish(
              new Response(text, { status: 502, headers: { 'Content-Type': 'application/json' } }),
            );
            break;
        }
      } catch {
        finish(new Response(t('invalidAudio'), { status: 502 }));
      }
    });
    signal.addEventListener('abort', cancel, { once: true });
  });
}
