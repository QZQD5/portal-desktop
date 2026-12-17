import { t } from '../locales/voice';
import { isDeepStrictEqual } from 'node:util';
import WebSocket from 'ws';
import { SOPHON_VOICE_PRESETS, sophonPreviewRequest } from '../../shared/voice';

// Only the local development fixture may override the trusted H20 gateway.
export function sophonConnection(apiKey: string, fixture?: NodeJS.ProcessEnv) {
  const override = fixture?.PORTAL_DESKTOP_SOPHON_URL;
  if (override && !/^ws:\/\/127\.0\.0\.1:\d+\/v1\/realtime$/.test(override))
    throw new Error(t('invalidSophonAddress'));
  const host = override ? new URL(override).host : '115.190.110.32';
  return {
    http: (override ? 'http://' : 'https://') + host + '/sophon/v1',
    ws: (override ? 'ws://' : 'wss://') + host + '/sophon/v1',
    headers: { Authorization: 'Bearer ' + apiKey },
  };
}

export type SophonConnection = ReturnType<typeof sophonConnection>;

export async function sophonHealth(connection: SophonConnection, signal: AbortSignal) {
  try {
    return await fetch(connection.http + '/health', {
      headers: connection.headers,
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      redirect: 'manual',
      credentials: 'omit',
    });
  } catch {
    return new Response(t('checkSophon'), { status: 502 });
  }
}

export async function previewSophon(
  connection: SophonConnection,
  input: unknown,
  signal: AbortSignal,
) {
  if (
    !SOPHON_VOICE_PRESETS.some(({ id }) =>
      isDeepStrictEqual(input, sophonPreviewRequest({ selectedId: id })),
    )
  )
    return new Response(t('previewParameters'), { status: 400 });
  return fetch(connection.http + '/audio/speech', {
    method: 'POST',
    body: JSON.stringify(input),
    headers: { ...connection.headers, 'Content-Type': 'application/json' },
    redirect: 'manual',
    credentials: 'omit',
    signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
  });
}

// Live accepts speech and tool results. Read text replies and task notifications through its Talker.
export function speakSophon(
  connection: SophonConnection,
  voice: string,
  text: string,
  signal: AbortSignal,
  audio: (pcm: string) => void,
) {
  return new Promise<void>((resolve, reject) => {
    const socket = new WebSocket(connection.ws + '/audio/speech/stream', {
      headers: connection.headers,
      handshakeTimeout: 5000,
    });
    const abort = () => finish(false);
    function finish(ok: boolean) {
      signal.removeEventListener('abort', abort);
      socket.off('close', abort);
      if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
      else socket.close();
      if (ok) resolve();
      else reject(new Error(t('sophonInterrupted')));
    }
    signal.addEventListener('abort', abort, { once: true });
    socket.on('open', () => {
      socket.send(
        JSON.stringify({
          type: 'session.config',
          voice,
          response_format: 'pcm',
          split_granularity: 'none',
        }),
      );
      socket.send(JSON.stringify({ type: 'input.text', text }));
      socket.send(JSON.stringify({ type: 'input.done' }));
    });
    socket.on('message', (data, binary) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (binary) return audio(data.toString('base64'));
      try {
        const { type } = JSON.parse(data.toString());
        if (type === 'session.done' || type === 'error') finish(type === 'session.done');
      } catch {
        finish(false);
      }
    });
    socket.on('error', abort);
    socket.once('close', abort);
  });
}
