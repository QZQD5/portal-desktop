import { t } from '../../locales/app';
import { publicErrorMessage } from '../../../shared/errors';
import { VOICE_CLONE_PREVIEW_TEXT } from '../../../shared/voice';

export class VoiceCloneRejection extends Error {}

export async function voiceCloneRequest(
  operation: 'voice_clone' | 'get_voice',
  key: string,
  speakerId: string,
  signal: AbortSignal,
  sample?: Blob,
) {
  let data: string | undefined;
  if (sample) {
    const bytes = new Uint8Array(await sample.arrayBuffer());
    let binary = '';
    for (let start = 0; start < bytes.length; start += 8192) {
      binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
    }
    data = btoa(binary);
  }
  const response = await fetch('beings://desktop/api/v3/tts/' + operation, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Voice-Access': key },
    credentials: 'omit',
    cache: 'no-store',
    signal,
    body: JSON.stringify({
      speaker_id: 'custom_speaker_id',
      custom_speaker_id: speakerId,
      ...(data && {
        audio: { format: 'wav', data },
        language: 0,
        extra_params: { demo_text: VOICE_CLONE_PREVIEW_TEXT },
      }),
    }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result || (result.code && result.code !== 20000000)) {
    const fallback = t('voiceServiceError', { status: response.status });
    const message = publicErrorMessage(result?.message || result?.error || fallback, fallback);
    if (response.status >= 400 && response.status < 500) throw new VoiceCloneRejection(message);
    throw new Error(message);
  }
  const previews: { demo_audio?: string; model_type?: number }[] = Array.isArray(
    result.speaker_status,
  )
    ? result.speaker_status
    : [];
  const demo =
    previews.find((row) => row?.model_type === 5 && row.demo_audio) ||
    previews.find((row) => row?.demo_audio);
  const preview =
    demo?.demo_audio && URL.canParse(demo.demo_audio) ? new URL(demo.demo_audio) : null;
  return {
    status: result.status as number | undefined,
    voiceId:
      typeof result.speaker_id === 'string' &&
      result.speaker_id &&
      result.speaker_id !== 'custom_speaker_id'
        ? (result.speaker_id as string)
        : speakerId,
    previewUrl:
      preview?.protocol === 'https:' && preview.hostname.endsWith('.bytespeech.com')
        ? preview.href
        : '',
  };
}
