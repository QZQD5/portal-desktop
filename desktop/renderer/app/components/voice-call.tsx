import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Captions, ChevronDown, GripVertical, Hand, Mic, MicOff, Phone } from 'lucide-react';
import {
  formatCallDuration,
  type VoiceAction,
  type VoiceAPI,
  type VoiceState,
} from '../../../shared/voice';
import { Dialog } from '../../shared/components/dialog';
import { useLocale } from '../../shared/hooks/use-locale';
import { t } from '../../locales/voice';
import { beingMonogram } from '../models/being-monogram';
import styles from './voice-call.module.scss';

interface CallProps {
  state: VoiceState;
  name: string;
  beingId: string;
  command(action: VoiceAction): void;
  callWindow?: VoiceAPI['callWindow'];
}

function CallTime({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <time className={styles.time}>{formatCallDuration(now - since)}</time>;
}

function CaptionsPanel({ state, name }: Pick<CallProps, 'state' | 'name'>) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [state.userTranscript, state.transcript]);
  return (
    <div className={styles.subtitles} ref={box} aria-label={t('captions')} tabIndex={0}>
      {state.userTranscript && <p>{t('yourTranscript', { text: state.userTranscript })}</p>}
      {state.transcript && (
        <p>
          <b>{name}</b> {state.transcript}
        </p>
      )}
      {!state.userTranscript && !state.transcript && <p>{t('waitingForSpeech')}</p>}
    </div>
  );
}

function useCallPanel(minimized: boolean, callWindow: VoiceAPI['callWindow']) {
  const [panel, setPanel] = useState<Window | null>(null);
  useEffect(() => {
    if (!minimized || !callWindow) return;
    let released = false;
    let popup: Window | null = null;
    // Keep the in-app controls available when the OS window cannot be opened.
    void callWindow('request')
      .then((name) => {
        if (!name || released) return;
        popup = window.open('about:blank', name, 'popup');
        if (!popup) return;
        const doc = popup.document;
        doc.open();
        doc.write('<!doctype html><html><head></head><body></body></html>');
        doc.close();
        doc.title = t('voiceCall');
        doc.documentElement.lang = document.documentElement.lang;
        doc.body.style.cssText = 'margin:0; background:transparent; overflow:hidden';
        doc.documentElement.style.background = 'transparent';
        for (const sheet of document.querySelectorAll<HTMLLinkElement | HTMLStyleElement>(
          'link[rel="stylesheet"],style',
        )) {
          const copy = doc.importNode(sheet, true);
          if (sheet instanceof HTMLLinkElement) (copy as HTMLLinkElement).href = sheet.href;
          doc.head.append(copy);
        }
        popup.addEventListener(
          'pagehide',
          () => {
            if (!released) setPanel(null);
          },
          { once: true },
        );
        setPanel(popup);
      })
      .catch(() => {
        popup?.close();
      });
    return () => {
      released = true;
      popup?.close();
      setPanel(null);
    };
  }, [minimized, callWindow]);
  return panel;
}

export function VoiceCall({ state, command, name, beingId, callWindow }: CallProps) {
  useLocale();
  const [minimized, setMinimized] = useState(false);
  const [captions, setCaptions] = useState(false);
  const panel = useCallPanel(minimized, callWindow);
  const ready = state.state === 'ready';
  const { initial, palette } = beingMonogram(name, beingId);
  const since = state.call?.connectedAt;
  const speaking = ready && state.call?.speaking;
  const isMuted = state.muted;
  const muteLabel = isMuted ? t('resumeMicrophone') : t('pauseMicrophone');
  const endLabel = since ? t('endCall') : t('cancelConnection');
  const MicIcon = isMuted ? MicOff : Mic;
  const level = ready && !isMuted && state.microphone === 'ready' ? (state.inputLevel ?? 0) : 0;
  const status = !ready
    ? since
      ? t('reconnecting')
      : t('calling')
    : isMuted
      ? t('muted')
      : {
          starting: t('openingMicrophone'),
          recovering: t('retryingMicrophone'),
          backpressure: t('sendingRecordedAudio'),
          unavailable: t('microphoneUnavailable'),
          ready: speaking ? t('speaking') : t('listening'),
        }[state.microphone ?? 'ready'];
  const avatar = (
    <span className={styles.avatar} aria-hidden="true">
      {initial}
    </span>
  );
  const mute = (
    <button
      type="button"
      aria-label={muteLabel}
      aria-pressed={isMuted}
      disabled={!ready}
      title={muteLabel}
      onClick={() => command('mute')}
    >
      <MicIcon aria-hidden="true" />
      {!minimized && <span>{isMuted ? t('unmute') : t('mute')}</span>}
    </button>
  );
  const hangUp = (
    <button
      className={styles.end}
      type="button"
      aria-label={endLabel}
      title={endLabel}
      onClick={() => command('stop')}
    >
      <Phone aria-hidden="true" />
      {!minimized && <span>{since ? t('hangUp') : t('cancelCall')}</span>}
    </button>
  );
  if (minimized) {
    const compact = (
      <section
        className={styles.mini}
        data-popup={!!panel}
        data-speaking={!!speaking}
        data-palette={palette}
        aria-label={t('voiceCall')}
      >
        {panel && <GripVertical className={styles.grip} size={15} aria-hidden="true" />}
        <button
          className={styles.restore}
          type="button"
          aria-label={t('expandCall')}
          title={t('expandCall')}
          onClick={() => {
            if (panel && callWindow) void callWindow('restore').catch(() => {});
            setMinimized(false);
          }}
        >
          {avatar}
          <span className={styles.miniInfo}>
            <strong>{name}</strong>
            {ready && since ? <CallTime since={since} /> : <span>{status}</span>}
          </span>
        </button>
        {mute}
        {hangUp}
      </section>
    );
    return panel ? createPortal(compact, panel.document.body) : compact;
  }
  return (
    <Dialog
      open
      onClose={() => setMinimized(true)}
      className={styles.call}
      aria-label={t('voiceCall')}
      data-palette={palette}
      data-speaking={!!speaking}
      data-dialing={!ready}
      data-captions={captions}
      style={{ '--call-level': level } as CSSProperties}
    >
      <header className={styles.heading}>
        <button
          type="button"
          aria-label={t('minimizeCall')}
          title={t('minimizeCall')}
          onClick={() => setMinimized(true)}
        >
          <ChevronDown size={23} aria-hidden="true" />
        </button>
        <span>
          <Phone size={14} aria-hidden="true" />
          {t('voiceCall')}
        </span>
        <button
          type="button"
          title={t('captions')}
          aria-label={t('captions')}
          aria-pressed={captions}
          onClick={() => setCaptions(!captions)}
        >
          <Captions size={22} aria-hidden="true" />
        </button>
      </header>
      <div className={styles.person}>
        <div className={styles.portrait}>
          <div className={styles.rings} aria-hidden="true">
            <i />
            <i />
            <i />
          </div>
          {avatar}
        </div>
        <h2 title={name}>{name}</h2>
        <div className={styles.status}>
          {since !== undefined && <CallTime since={since} />}
          <span role="status">{status}</span>
        </div>
      </div>
      <div className={styles.middle}>
        {state.error ? (
          <p role="alert">{state.error}</p>
        ) : captions ? (
          <CaptionsPanel state={state} name={name} />
        ) : (
          <div className={styles.meter} data-muted={isMuted} aria-hidden="true">
            {[0.24, 0.5, 0.82, 0.48, 1, 0.66, 0.88, 0.43, 0.2].map((amount, index) => (
              <i
                key={amount}
                style={
                  { '--amplitude': amount, animationDelay: -index * 0.14 + 's' } as CSSProperties
                }
              />
            ))}
          </div>
        )}
      </div>
      <footer className={styles.actions}>
        {mute}
        {hangUp}
        <button
          type="button"
          disabled={!ready}
          aria-label={t('interruptReply')}
          title={t('interruptReply')}
          onClick={() => command('interrupt')}
        >
          <Hand aria-hidden="true" />
          <span>{t('stopSpeaking')}</span>
        </button>
      </footer>
    </Dialog>
  );
}
