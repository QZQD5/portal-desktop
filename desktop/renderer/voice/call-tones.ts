// Four rising, three-register chimes. Loop on the audio clock even when minimized.
function ringback(context: AudioContext) {
  const rate = 24_000;
  const samples = new Float32Array(rate * 2.5);
  for (const [group, root] of [130.81, 164.81, 196, 261.63].entries()) {
    for (const octave of [0, 1, 2]) {
      const frequency = root * 2 ** octave;
      const start = Math.round((0.055 + group * 0.495 + octave * 0.155) * rate);
      const count = Math.min(rate, samples.length - start);
      for (let i = 0; i < count; i++) {
        const time = i / rate;
        const phase = 2 * Math.PI * frequency * time;
        // A mallet strike fades into a rounded, gently resonating wooden tone.
        const strike =
          0.32 * Math.sin(4.01 * phase) +
          0.145 * Math.sin(9.43 * phase) +
          (frequency < 300 ? 0.155 * Math.sin(31.8 * phase) : 0);
        const body = Math.sin(phase) * (1 - Math.exp(-(23 + 30 * octave) * time));
        const envelope = Math.min(1, time / 0.002, (count - i) / (rate * 0.17));
        samples[start + i] +=
          0.084 * envelope * (body * Math.exp(-3.8 * time) + strike * Math.exp(-12 * time));
      }
    }
  }
  const buffer = context.createBuffer(1, samples.length, rate);
  buffer.copyToChannel(samples, 0);
  return buffer;
}

// Keep call cues on the same speaker as the conversation and outside the reply queue.
export class CallTones {
  private release?: () => void;

  cancel() {
    this.release?.();
    this.release = undefined;
  }

  ring(context: AudioContext) {
    const source = context.createBufferSource();
    source.buffer = ringback(context);
    source.loop = true;
    const output = context.createGain();
    source.connect(output);
    output.connect(context.destination);
    source.start(context.currentTime);
    this.release = () => {
      const at = context.currentTime;
      output.gain.cancelAndHoldAtTime(at);
      output.gain.linearRampToValueAtTime(0, at + 0.015);
      source.stop(at + 0.015);
    };
    source.onended = () => {
      source.disconnect();
      output.disconnect();
    };
  }

  hangUp(context: AudioContext) {
    const now = context.currentTime;
    for (const [index, frequency] of [493.88, 392].entries()) {
      const at = now + index * 0.09;
      const note = context.createOscillator();
      const output = context.createGain();
      note.frequency.value = frequency;
      output.gain.setValueAtTime(0, at);
      output.gain.linearRampToValueAtTime(0.04, at + 0.012);
      output.gain.linearRampToValueAtTime(0, at + 0.125);
      note.connect(output);
      output.connect(context.destination);
      note.start(at);
      note.stop(at + 0.125);
    }
    // Capture and the upstream call are already stopped. Only the output tail remains.
    const timer = setTimeout(() => this.cancel(), 260);
    this.release = () => {
      clearTimeout(timer);
      void context.close().catch(() => {});
    };
  }
}
