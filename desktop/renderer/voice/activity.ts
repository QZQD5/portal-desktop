import { t } from '../locales/voice';
export interface VoiceActivity {
  started: boolean;
  speaking: boolean;
  barge: boolean;
  quietFrames: number;
}

/** Audio capture submits in order. On stop, release both the model and any pending sends. */
export class ActivityDetector {
  private worker = new Worker(new URL('./activity-worker.ts', import.meta.url), { type: 'module' });
  private pending: { resolve(value: VoiceActivity): void; reject(reason: Error): void }[] = [];
  private failure?: Error;

  constructor() {
    this.worker.onmessage = ({ data }: MessageEvent<VoiceActivity | { error: true }>) => {
      if ('error' in data) this.close(new Error(t('detectorFailed')));
      else this.pending.shift()?.resolve(data);
    };
    this.worker.onerror = () => this.close(new Error(t('detectorStartupFailed')));
  }
  analyze(audio: string, reset: boolean): Promise<VoiceActivity> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
      this.worker.postMessage({ audio, reset });
    });
  }
  close(reason = new Error(t('callEnded'))) {
    this.failure = reason;
    this.worker.terminate();
    for (const request of this.pending.splice(0)) request.reject(reason);
  }
}
