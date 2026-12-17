// Keep call cues on the same speaker as the conversation and outside the reply queue.
export class CallTones {
  private release?: () => void;

  cancel() {
    this.release?.();
    this.release = undefined;
  }

  ring(context: AudioContext) {
    const output = context.createGain();
    output.connect(context.destination);
    const pulse = () => {
      const now = context.currentTime;
      output.gain.setValueAtTime(0, now);
      output.gain.linearRampToValueAtTime(0.03, now + 0.05);
      output.gain.setValueAtTime(0.03, now + 0.62);
      output.gain.linearRampToValueAtTime(0, now + 0.8);
    };
    pulse();
    const notes = [392, 493.88].map((frequency) => {
      const note = context.createOscillator();
      note.frequency.value = frequency;
      note.connect(output);
      note.start();
      return note;
    });
    const timer = setInterval(pulse, 3400);
    this.release = () => {
      clearInterval(timer);
      const now = context.currentTime;
      output.gain.cancelAndHoldAtTime(now);
      output.gain.linearRampToValueAtTime(0, now + 0.025);
      for (const note of notes) note.stop(now + 0.025);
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
