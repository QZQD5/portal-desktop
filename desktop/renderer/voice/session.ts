import { t } from '../locales/voice';
import type { VoiceAPI, VoiceEvent } from '../../shared/voice';
import {
  createStreamingResampler,
  pcmBase64,
  decodePcm,
  audioSchedulingLeadSeconds,
  createPcmPlaybackQueue,
  type PcmPlaybackItem,
} from './audio.js';
import { createMicrophoneAudioWorkletNode } from './microphone-audio-worklet.js';
import { createMicrophoneCaptureLifecycle } from './microphone-capture.js';
import { createPlaybackOutputFollow } from './playback-lifecycle.js';
import { VoicePresentationStream } from './presentation';
import { MicrophoneInputLevel } from './input-level';
import { ActivityDetector } from './activity';
import { createSophonAudio } from './sophon-audio';
import type { CallTones } from './call-tones';

interface Playback {
  sources: Map<AudioBufferSourceNode, number>;
  playedSeconds: number;
  resampler: ReturnType<typeof createStreamingResampler>;
  adjust?: ReturnType<typeof createSophonAudio>;
  done: boolean;
  started: boolean;
}

export class VoiceSession {
  private context?: AudioContext;
  private capture?: ReturnType<typeof createMicrophoneCaptureLifecycle>;
  private flushMicrophone?: () => Promise<void>;
  private follow?: ReturnType<typeof createPlaybackOutputFollow>;
  private unsubscribe?: () => void;
  private playing = new Map<string, Playback>();
  private speaking = false;
  // The local Gateway still delivers cloud audio with network jitter.
  private queue = createPcmPlaybackQueue({
    remote: true,
    onFlush: (items) => items.forEach((item) => this.schedule(item)),
  });
  private suppressed = new Set<string>();
  private nextTime = 0;
  private queuedBytes = 0;
  private generation = 0;
  private ready = false;
  private muted = false;
  private microphoneEpoch = 0;
  private inputLevel = new MicrophoneInputLevel();
  private detector?: ActivityDetector;
  private lastInputLevel = 0;
  private presentation: VoicePresentationStream;
  private presentationTimer?: ReturnType<typeof setInterval>;
  constructor(
    private api: VoiceAPI,
    private event: (event: VoiceEvent) => void,
    sceneId = '',
    readonly mode?: 'dictation',
    private callTones?: CallTones,
  ) {
    this.presentation = new VoicePresentationStream(sceneId, (presentation) =>
      this.event({ type: 'desktop.presentation', presentation }),
    );
  }

  async start() {
    const generation = ++this.generation;
    this.callTones?.cancel();
    this.context = new AudioContext();
    try {
      if (!this.mode) this.callTones?.ring(this.context);
      // The provider may finish its handshake while the local audio runtime is still loading.
      let upstreamReady: VoiceEvent | undefined;
      this.unsubscribe = this.api.onEvent((event) => {
        if (!this.ready && event.type === 'desktop.voice') {
          upstreamReady = event.state === 'ready' ? event : undefined;
          if (upstreamReady) return;
        }
        this.receive(event);
      });
      if (this.api.localActivity) this.detector = new ActivityDetector();
      await Promise.all([
        this.context.resume(),
        this.detector?.analyze('', true),
        this.mode ? this.api.start(this.mode) : this.api.start(),
      ]);
      if (generation !== this.generation) return;
      this.callTones?.cancel();
      this.ready = true;
      if (!this.mode) this.presentation.tick(this.context.currentTime);
      this.presentationTimer = setInterval(() => {
        if (!this.mode) {
          const now = this.context?.currentTime || 0;
          let speaking = false;
          // A suspended output device can leave the audio clock behind the wall clock.
          for (const [id, item] of this.playing) {
            const at = item.sources.values().next().value;
            if (at !== undefined && now > at) {
              this.started(id, item);
              speaking = true;
            }
          }
          this.publishPlayback(speaking && this.context?.state === 'running');
          this.presentation.tick(now);
        }
        this.publishInputLevel(this.inputLevel.read());
      }, 80);
      this.capture = createMicrophoneCaptureLifecycle({
        mediaDevices: navigator.mediaDevices,
        acquire: () => this.acquire(generation),
        onState: ({ state }) => {
          if (state !== 'ready') this.resetInputLevel();
          this.event({ type: 'desktop.microphone', state });
        },
        onFatalError: (error) => this.failMicrophone(error.message || t('microphoneFailed')),
      });
      this.capture.start();
      if (!this.mode) {
        this.follow = createPlaybackOutputFollow({
          mediaDevices: navigator.mediaDevices,
          getContext: () => this.context,
        });
        this.follow.start();
      }
      if (upstreamReady) this.receive(upstreamReady);
    } catch (error) {
      if (generation !== this.generation) return;
      await this.stop();
      throw error;
    }
  }
  private async acquire(generation: number) {
    const context = this.context!;
    const media = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const resampler = createStreamingResampler();
    // Five seconds of PCM at the provider's 16 kHz input rate.
    const buffer = new Float32Array(5 * 16000);
    let size = 0,
      epoch = this.microphoneEpoch,
      sending = false,
      closed = false,
      resetActivity = true;
    let pausedForDelivery = false;
    let waitingFor = 'capture';
    let delivery: Promise<void> | undefined;
    const drain = async () => {
      sending = true;
      while (!closed && epoch === this.microphoneEpoch && size >= 640) {
        // A delayed IPC call can catch up without feeding a whole second to VAD in one event.
        const length = Math.min(size - (size % 640), 4 * 640),
          batch = epoch;
        const audio = pcmBase64(buffer.subarray(0, length));
        waitingFor = 'voice-activity';
        const localActivity = this.detector
          ? await this.detector.analyze(audio, resetActivity)
          : undefined;
        if (closed || batch !== this.microphoneEpoch) continue;
        resetActivity = false;
        const event = {
          type: 'input_audio_buffer.append',
          audio,
          ...(localActivity && { localActivity }),
        };
        waitingFor = 'send-ack';
        let sent = await this.api.send(event).catch(() => null);
        // Retry these bytes without advancing Silero's recurrent state a second time.
        while (sent === false && !closed && batch === this.microphoneEpoch) {
          waitingFor = 'send-refused';
          await new Promise((resolve) => setTimeout(resolve, 40));
          if (!closed && batch === this.microphoneEpoch)
            sent = await this.api.send(event).catch(() => null);
        }
        if (closed || batch !== this.microphoneEpoch) continue;
        if (sent === null) {
          this.failMicrophone(t('microphoneSendFailed'));
          break;
        }
        buffer.copyWithin(0, length, size);
        size -= length;
      }
      if (pausedForDelivery && !size && !closed && epoch === this.microphoneEpoch) {
        pausedForDelivery = false;
        resetActivity = true;
        resampler.reset();
        this.event({ type: 'desktop.microphone', state: 'ready' });
      }
      sending = false;
    };
    let source: MediaStreamAudioSourceNode | undefined;
    let processor: Awaited<ReturnType<typeof createMicrophoneAudioWorkletNode>> | undefined;
    const close = () => {
      closed = true;
      size = 0;
      if (this.flushMicrophone === flush) this.flushMicrophone = undefined;
      this.resetInputLevel();
      media.getTracks().forEach((track) => track.stop());
      source?.disconnect();
      processor?.close();
    };
    const flush = async () => {
      await delivery;
      if (closed) return;
      const tail = resampler.flush();
      buffer.set(tail, size);
      size += tail.length;
      if (size) {
        const padded = Math.ceil(size / 640) * 640;
        buffer.fill(0, size, padded);
        size = padded;
        await drain();
      }
    };
    try {
      if (generation !== this.generation) throw new Error(t('callEnded'));
      source = context.createMediaStreamSource(media);
      const workletURL = new URL('./microphone-audio-worklet-processor.js', import.meta.url).href;
      processor = await createMicrophoneAudioWorkletNode({
        context,
        moduleUrl: workletURL,
        onSamples: (samples) => {
          if (closed || !this.ready || this.muted || generation !== this.generation) return;
          if (epoch !== this.microphoneEpoch) {
            epoch = this.microphoneEpoch;
            size = 0;
            resetActivity = true;
            resampler.reset();
            if (pausedForDelivery) {
              pausedForDelivery = false;
              this.event({ type: 'desktop.microphone', state: 'ready' });
            }
          }
          if (pausedForDelivery) return;
          this.inputLevel.add(samples);
          const chunk = resampler.process(samples, context.sampleRate, 16000);
          if (size + chunk.length > buffer.length) {
            console.warn(
              `[voice-input] Microphone buffer full, queuedMs=${Math.round(size / 16)} waitingFor=${waitingFor}`,
            );
            if (this.mode === 'dictation') {
              this.failMicrophone(t('dictationBacklog'));
              return;
            }
            buffer.set(chunk.subarray(0, buffer.length - size), size);
            size = buffer.length;
            pausedForDelivery = true;
            this.resetInputLevel();
            this.event({ type: 'desktop.microphone', state: 'backpressure' });
          } else {
            buffer.set(chunk, size);
            size += chunk.length;
          }
          if (!sending && size >= 640)
            delivery = drain().catch((error) => {
              if (!closed) this.failMicrophone(error.message);
            });
        },
      });
      if (generation !== this.generation) throw new Error(t('callEnded'));
      source.connect(processor.node);
      processor.node.connect(context.destination);
      if (this.mode) this.flushMicrophone = flush;
      return { media, track: media.getAudioTracks()[0], close };
    } catch (error) {
      close();
      throw error;
    }
  }
  private publishInputLevel(level: number) {
    if (level === this.lastInputLevel) return;
    this.lastInputLevel = level;
    this.event({ type: 'desktop.input-level', level });
  }
  private resetInputLevel() {
    this.inputLevel.reset();
    this.publishInputLevel(0);
  }
  private receipt(type: string, responseId: string, playedSeconds?: number, reason?: string) {
    void this.api
      .send({
        type,
        responseId,
        ...(playedSeconds !== undefined && { playedMs: Math.round(playedSeconds * 1000) }),
        ...(reason && { reason }),
      })
      .catch(() => {});
  }
  private started(id: string, item: Playback) {
    if (this.playing.get(id) !== item || item.started) return;
    item.started = true;
    this.receipt('playback.started', id);
  }
  private publishPlayback(speaking: boolean) {
    if (!this.callTones || this.speaking === speaking) return;
    this.speaking = speaking;
    this.event({ type: 'desktop.playback', speaking });
  }
  private finish(id: string, item: Playback) {
    if (this.playing.get(id) !== item || !item.done || item.sources.size) return;
    this.playing.delete(id);
    this.receipt('playback.ended', id, item.playedSeconds);
    if (!this.playing.size) {
      this.publishPlayback(false);
      this.queue.reset();
    }
    this.presentation.ended(id);
    this.presentation.tick(this.context?.currentTime || 0);
  }
  private play(event: VoiceEvent) {
    const context = this.context,
      id = String(event.responseId || '');
    if (!context || !id || typeof event.audio !== 'string' || this.suppressed.has(id)) return;
    const rate = Number(event.sampleRate || 24000);
    if (!Number.isFinite(rate) || rate < 8000 || rate > 96000) return;
    const samples = decodePcm(event.audio);
    if (!samples.length) return;
    let item = this.playing.get(id);
    if (!item) {
      item = {
        sources: new Map(),
        playedSeconds: 0,
        resampler: createStreamingResampler(),
        done: false,
        started: false,
      };
      if (event.speed || event.loudness)
        item.adjust = createSophonAudio(Number(event.speed), Number(event.loudness));
      this.playing.set(id, item);
    }
    // Preserve phase across packets; per-source resampling introduces boundary spikes at 44.1 kHz.
    this.enqueue(
      id,
      item.resampler.process(
        item.adjust ? item.adjust(samples) : samples,
        rate,
        context.sampleRate,
      ),
    );
  }
  private enqueue(id: string, samples: Float32Array) {
    const context = this.context;
    if (!context || !samples.length) return;
    const bytes = samples.byteLength;
    // Bound PCM memory, not speech duration: TTS can arrive much faster than playback.
    if (this.queuedBytes + bytes > 64 * 1024 * 1024) {
      this.clear('playback_overflow');
      this.event({ type: 'error', message: t('replyTooLong') });
      return;
    }
    this.queuedBytes += bytes;
    this.queue.push(
      {
        samples,
        sampleRate: context.sampleRate,
        responseId: id,
        duration: samples.length / context.sampleRate,
      },
      { timelineAheadSeconds: this.nextTime - context.currentTime },
    );
  }
  private schedule({ samples, sampleRate, responseId: id }: PcmPlaybackItem) {
    const context = this.context,
      playback = this.playing.get(id);
    if (!context || !playback) return;
    const bytes = samples.byteLength;
    const buffer = context.createBuffer(1, samples.length, sampleRate);
    buffer.copyToChannel(Float32Array.from(samples), 0);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    const at = Math.max(this.nextTime, context.currentTime + audioSchedulingLeadSeconds());
    this.nextTime = at + buffer.duration;
    this.presentation.audio(id, at, buffer.duration);
    playback.sources.set(source, at);
    source.onended = () => {
      source.disconnect();
      if (this.playing.get(id) !== playback) return;
      this.queuedBytes -= bytes;
      this.started(id, playback);
      playback.sources.delete(source);
      playback.playedSeconds += buffer.duration;
      this.finish(id, playback);
    };
    source.start(at);
  }
  private receive(event: VoiceEvent) {
    if (this.mode) {
      if (event.type === 'desktop.voice' || event.type === 'error') this.event(event);
      return;
    }
    if (event.type === 'audio.done') {
      const id = String(event.responseId || ''),
        item = this.playing.get(id);
      if (item) {
        if (item.adjust && this.context) {
          const tail = item.adjust(new Float32Array(0), true);
          this.enqueue(id, item.resampler.process(tail, 24000, this.context.sampleRate));
        }
        this.enqueue(id, item.resampler.flush());
        this.queue.finish();
      }
    }
    // Flush short replies before the presentation decides whether they contain audio.
    this.presentation.receive(event);
    if (event.type === 'playback.clear') this.clear(String(event.reason || 'interrupted'));
    if (event.type === 'audio.delta') this.play(event);
    if (event.type === 'audio.done') {
      const id = String(event.responseId || ''),
        item = this.playing.get(id);
      if (item) {
        item.done = true;
        this.finish(id, item);
      }
    }
    if (event.type === 'desktop.voice' && ['error', 'stopped'].includes(String(event.state))) {
      this.ready = false;
      this.capture?.stop();
      this.resetInputLevel();
      this.clear('disconnected');
    }
    this.event(event);
    this.presentation.tick(this.context?.currentTime || 0);
  }
  clear(reason = 'manual_stop', preservePresentation = false) {
    if (!preservePresentation) this.presentation.clear();
    this.queue.reset();
    const items = [...this.playing];
    const now = this.context?.currentTime ?? 0;
    this.playing.clear();
    this.publishPlayback(false);
    this.nextTime = 0;
    this.queuedBytes = 0;
    for (const [id, item] of items) {
      this.suppressed.add(id);
      // Count each scheduled segment separately so buffering gaps never count as speech.
      for (const [source, at] of item.sources) {
        item.playedSeconds += Math.max(0, Math.min(source.buffer!.duration, now - at));
        source.stop();
        source.disconnect();
      }
      this.receipt('playback.cancelled', id, item.playedSeconds, reason);
    }
    while (this.suppressed.size > 256)
      this.suppressed.delete(this.suppressed.values().next().value!);
    this.presentation.tick(this.context?.currentTime || 0);
  }
  mute(value: boolean) {
    this.muted = value;
    if (value) this.microphoneEpoch++;
    this.resetInputLevel();
    void this.api.send({ type: value ? 'input.mute' : 'input.unmute' }).catch(() => {});
  }
  interrupt() {
    void this.api.send({ type: 'response.cancel', reason: 'manual_stop' }).catch(() => {});
    this.clear();
  }
  private failMicrophone(message: string) {
    void this.stop().catch(() => {});
    this.event({ type: 'desktop.voice', state: 'error', message });
  }
  async finishDictation() {
    if (!this.ready || !this.flushMicrophone || !this.api.finishDictation)
      throw new Error(t('microphoneNotReady'));
    this.ready = false;
    // Recording is frozen while finishing, so new frames can no longer signal an overflow.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.flushMicrophone(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(t('dictationIncomplete'))), 10_000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (!this.context) throw new Error(t('dictationCancelled'));
    this.capture?.stop();
    return this.api.finishDictation();
  }
  async stop(hangUp = false) {
    if (!this.context) return;
    const connected = this.ready && !this.mode;
    clearInterval(this.presentationTimer);
    this.resetInputLevel();
    this.generation++;
    this.ready = false;
    this.capture?.stop();
    this.follow?.stop();
    this.detector?.close();
    this.detector = undefined;
    // Preserve the rendered conversation and task records after hang-up.
    if (!this.mode) this.clear('call_ended', true);
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    const context = this.context;
    this.context = undefined;
    this.callTones?.cancel();
    const close =
      connected && hangUp && this.callTones
        ? this.callTones.hangUp(context)
        : context.close().catch(() => {});
    await Promise.all([close, this.api.stop()]);
  }
}
