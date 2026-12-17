import { Stretch } from '@soundtouchjs/core';
import type { VoiceTone } from '../../shared/voice';
import { encodeVoiceSample } from './voice-sample';

// Live and Talker both deliver 24 kHz mono PCM. Keep one pitch-preserving
// stretch buffer per reply so packet boundaries don't restart the waveform.
export function createSophonAudio(speed: number, loudness: number) {
  const gain = 1 + loudness / 100;
  const stretch = speed ? new Stretch({ sampleRate: 24000, createBuffers: true }) : undefined;
  if (stretch) {
    stretch.setStretchParameters({ sequenceMs: 40, seekWindowMs: 16, overlapMs: 8 });
    stretch.tempo = 1 + speed / 100;
  }
  let received = 0,
    emitted = 0;
  return (samples: Float32Array, final = false) => {
    if (stretch) {
      received += samples.length;
      // SoundTouch consumes interleaved stereo. Pad the last analysis window,
      // then trim the result back to the requested speech duration.
      const stereo = new Float32Array(2 * (samples.length + (final ? 2 * stretch.sampleReq : 0)));
      for (let i = 0; i < samples.length; i++) stereo[2 * i] = stereo[2 * i + 1] = samples[i];
      stretch.inputBuffer!.putSamples(stereo);
      stretch.process();
      const output = stretch.outputBuffer!;
      const frames = Math.min(output.frameCount, Math.round(received / stretch.tempo) - emitted);
      const processed = new Float32Array(2 * frames);
      output.extract(processed, 0, frames);
      output.receive(frames);
      samples = new Float32Array(frames);
      for (let i = 0; i < frames; i++) samples[i] = processed[2 * i];
      emitted += frames;
    }
    if (loudness) {
      for (let i = 0; i < samples.length; i++)
        samples[i] = Math.max(-1, Math.min(1, samples[i] * gain));
    }
    return samples;
  };
}

export async function adjustSophonPreview(blob: Blob, { speed, loudness }: VoiceTone) {
  if (!speed && !loudness) return blob;
  const context = new OfflineAudioContext(1, 1, 24000);
  const audio = await context.decodeAudioData(await blob.arrayBuffer());
  return encodeVoiceSample([createSophonAudio(speed, loudness)(audio.getChannelData(0), true)]);
}
