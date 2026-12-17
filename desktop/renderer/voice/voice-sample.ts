import { t } from '../locales/voice';
import { createStreamingResampler } from './audio.js';
import { createMicrophoneAudioWorkletNode } from './microphone-audio-worklet.js';

const sampleRate = 24_000;

export async function recordVoiceSample(signal: AbortSignal): Promise<{ finish(): Blob }> {
  signal.throwIfAborted();
  const media = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
  let context: AudioContext | undefined;
  let processor: Awaited<ReturnType<typeof createMicrophoneAudioWorkletNode>> | undefined;
  const release = () => {
    signal.removeEventListener('abort', release);
    media.getTracks().forEach((track) => track.stop());
    processor?.close();
    processor = undefined;
    if (context && context.state !== 'closed') void context.close();
    context = undefined;
  };
  try {
    signal.throwIfAborted();
    signal.addEventListener('abort', release, { once: true });
    const audio = new AudioContext();
    context = audio;
    await audio.resume();
    signal.throwIfAborted();
    const resampler = createStreamingResampler();
    const chunks: Float32Array[] = [];
    const source = audio.createMediaStreamSource(media);
    processor = await createMicrophoneAudioWorkletNode({
      context: audio,
      moduleUrl: new URL('./microphone-audio-worklet-processor.js', import.meta.url).href,
      onSamples(samples) {
        chunks.push(resampler.process(samples, audio.sampleRate, sampleRate));
      },
    });
    signal.throwIfAborted();
    source.connect(processor.node);
    processor.node.connect(audio.destination);
    return {
      finish() {
        signal.throwIfAborted();
        release();
        chunks.push(resampler.flush());
        if (!chunks.some((chunk) => chunk.some((sample) => Math.abs(sample) > 0.0001)))
          throw new Error(t('emptyRecording'));
        return encodeVoiceSample(chunks);
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}

export function encodeVoiceSample(chunks: Float32Array[]) {
  const count = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const wav = new ArrayBuffer(44 + count * 2);
  const bytes = new Uint8Array(wav);
  const view = new DataView(wav);
  const encoder = new TextEncoder();
  bytes.set(encoder.encode('RIFF'), 0);
  view.setUint32(4, wav.byteLength - 8, true);
  bytes.set(encoder.encode('WAVEfmt '), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  bytes.set(encoder.encode('data'), 36);
  view.setUint32(40, count * 2, true);
  let offset = 44;
  for (const chunk of chunks) {
    for (const sample of chunk) {
      const value = Math.max(-1, Math.min(1, sample));
      view.setInt16(offset, Math.round(value * (value < 0 ? 32768 : 32767)), true);
      offset += 2;
    }
  }
  return new Blob([wav], { type: 'audio/wav' });
}
