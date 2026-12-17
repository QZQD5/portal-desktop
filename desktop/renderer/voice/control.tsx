import { useLocale } from '../shared/hooks/use-locale';
import { Phone } from 'lucide-react';
import { t as commonText } from '../shared/locales/common';
import { t } from '../locales/voice';
import type { VoiceAction, VoiceState } from '../../shared/voice';
import { useEffect, useRef, useState, type CSSProperties } from 'react';

function DictationWaveform({ recording, level }: { recording: boolean; level: number }) {
  const latest = useRef(level);
  useEffect(() => {
    latest.current = level;
  }, [level]);
  const [samples, setSamples] = useState<number[]>(() => Array(64).fill(0));
  useEffect(() => {
    if (!recording) return;
    const timer = setInterval(() => {
      const sample = latest.current;
      setSamples((previous) =>
        sample || previous.some(Boolean) ? [...previous.slice(1), sample] : previous,
      );
    }, 80);
    return () => clearInterval(timer);
  }, [recording]);
  const path = samples
    .map((sample, index) => {
      const height = 1 + sample * 19;
      return `M${2 + index * 4} ${(24 - height) / 2}v${height}`;
    })
    .join(' ');
  return (
    <svg
      className="dictation-waveform"
      viewBox="0 0 256 24"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <path d={path} stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export function VoiceControl({
  state,
  command,
}: {
  state: VoiceState;
  command(action: VoiceAction): void;
}) {
  useLocale();
  if (state.call) return null;
  const ready = state.state === 'ready';
  const connecting = state.state === 'connecting';
  const level =
    ready && !state.muted && state.microphone !== 'backpressure'
      ? Math.min(1, Math.max(0, state.inputLevel || 0))
      : 0;
  const label = connecting
    ? t('cancelConnection')
    : ready
      ? state.muted
        ? t('resumeMicrophone')
        : t('pauseMicrophone')
      : t('startCall');
  if (state.dictation) {
    const finishing = state.dictation === 'finishing';
    const recording = !finishing && ready && state.microphone === 'ready';
    const prompt = finishing
      ? t('transcribing')
      : connecting
        ? t('connectingVoice')
        : state.microphone === 'unavailable'
          ? t('microphoneUnavailable')
          : state.microphone === 'recovering'
            ? t('reconnectingMicrophone')
            : recording
              ? t('speakNow')
              : t('openingMicrophone');
    return (
      <div className="composer-dictation" data-recording={recording}>
        <span className="dictation-prompt" role={state.error ? 'alert' : 'status'}>
          {state.error || prompt}
        </span>
        <DictationWaveform recording={recording} level={level} />
        <button
          type="button"
          className="dictation-cancel"
          aria-label={t('cancelDictation')}
          title={t('cancelDictation')}
          onClick={() => command('stop')}
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="m6 6 12 12M18 6 6 18" />
          </svg>
        </button>
        <button
          type="button"
          className="dictation-finish"
          aria-label={t('finishDictation')}
          title={t('finishDictation')}
          disabled={!recording}
          onClick={() => command('finish-dictation')}
        >
          <svg
            width="19"
            height="19"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="m5 12 4 4 10-10" />
          </svg>
        </button>
      </div>
    );
  }
  return (
    <div
      className="composer-voice"
      data-state={state.state}
      data-muted={state.muted}
      data-receiving={level > 0}
      style={{ '--voice-input-level': level } as CSSProperties}
    >
      {state.dictationAvailable && !ready && !connecting && (
        <button
          type="button"
          className="dictation-trigger"
          aria-label={t('startDictation')}
          title={t('startDictation')}
          onClick={() => command('dictate')}
        >
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="9" y="2" width="6" height="13" rx="3" />
            <path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3m-3 0h6" />
          </svg>
        </button>
      )}
      <button
        type="button"
        className="voice-trigger"
        aria-label={label}
        title={label}
        aria-pressed={ready && !state.muted}
        onClick={() => command(connecting ? 'stop' : ready ? 'mute' : 'start')}
      >
        {!connecting && !ready ? (
          <Phone size={18} strokeWidth={1.8} aria-hidden="true" />
        ) : (
          <svg
            className="voice-wave"
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="11" fill="currentColor" stroke="none" />
            <g transform="translate(4 4) scale(.667)" stroke="#4b5563" strokeWidth="2">
              <path d="M2 10v3" />
              <path d="M6 6v11" />
              <path d="M10 3v18" stroke="#3979c3" />
              <path d="M14 8v7" />
              <path d="M18 5v13" />
              <path d="M22 10v3" />
            </g>
            {state.muted && <path d="M5 5 19 19" stroke="#4b5563" />}
          </svg>
        )}
      </button>
    </div>
  );
}

export function VoiceActivity({
  state,
  command,
}: {
  state: VoiceState;
  command(action: VoiceAction): void;
}) {
  useLocale();
  if (state.call) return null;
  const active = state.state === 'ready' || state.state === 'connecting';
  if (state.dictation || (!active && !state.error)) return null;
  const capture = state.microphone ?? 'ready';
  const captureLabel = {
    starting: t('openingMicrophone'),
    recovering: t('retryingMicrophone'),
    backpressure: t('sendingRecordedAudio'),
    unavailable: t('microphoneUnavailable'),
    ready: t('listening'),
  }[capture];
  const label =
    state.state === 'connecting'
      ? commonText('connecting')
      : state.muted
        ? t('microphonePaused')
        : captureLabel;
  const userTranscript =
    state.state === 'ready' && capture === 'ready' && !state.muted && state.userTranscript;
  const closeLabel = active ? t('endCall') : t('dismissNotice');
  return (
    <div className="voice-activity">
      {state.state === 'ready' && (
        <button
          type="button"
          aria-label={t('interruptReply')}
          title={t('interruptReply')}
          onClick={() => command('interrupt')}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M4 10v4m4-7v10m4-14v18m4-14v10m4-7v4" />
          </svg>
        </button>
      )}
      <span className={state.error ? 'voice-error' : ''} role={state.error ? 'alert' : 'status'}>
        {state.error || (
          <>
            {userTranscript ? (
              <span className="voice-user-transcript">
                {t('yourTranscript', { text: userTranscript })}
              </span>
            ) : (
              label
            )}
          </>
        )}
      </span>
      <button
        type="button"
        aria-label={closeLabel}
        title={closeLabel}
        onClick={() => command('stop')}
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="m7 7 10 10M17 7 7 17" />
        </svg>
      </button>
    </div>
  );
}
