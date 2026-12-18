import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import {
  Captions,
  ChevronDown,
  GripVertical,
  Hand,
  Mic,
  MicOff,
  Phone,
  PhoneCall,
} from 'lucide-react';
import {
  formatCallDuration,
  maxImmediateTasks,
  type VoiceAction,
  type VoiceAPI,
  type VoicePresentation,
  type VoiceState,
  type VoiceWork,
} from '../../../shared/voice';
import { taskTopic } from '../../../shared/voice-supervision';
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

function callTasks(presentation?: VoicePresentation) {
  if (!presentation?.tasks) return [];
  const pending = (task: VoiceWork) =>
    ['queued', 'submitting', 'running', 'delegated'].includes(task.status);
  // A snapshot also contains old calls, reminders and individual tool invocations.
  const tasks = presentation.tasks.filter((task) => {
    if (task.sceneId !== presentation.sceneId || task.chatStreamId || task.id.startsWith('tool:'))
      return false;
    return (
      pending(task) ||
      (task.taskNumber && (task.completedAt ?? task.startedAt) >= presentation.since)
    );
  });
  // Once a new group starts, the old numbers no longer identify the same requests.
  const first = tasks.findLastIndex((task) => task.taskNumber === 1);
  const batch = tasks.slice(Math.max(0, first));
  // Make room for new rows by retiring only the oldest finished ones.
  const overflow = batch.length - maxImmediateTasks;
  if (overflow <= 0) return batch;
  const retired = batch
    .filter((task) => !pending(task))
    .sort((a, b) => (a.completedAt ?? a.startedAt) - (b.completedAt ?? b.startedAt))
    .slice(0, overflow);
  return batch.filter((task) => !retired.includes(task));
}

function taskStatus(task: VoiceWork, position: number) {
  switch (task.status) {
    case 'queued':
      return t('taskQueued', { position });
    case 'submitting':
      return t('taskSubmitting');
    case 'accepted':
      return t('taskAccepted');
    case 'running':
      return task.entries.at(-1)?.type === 'think' ? t('taskThinking') : t('taskRunning');
    case 'delegated':
      return t('taskDelegated');
    case 'completed':
      return t('taskCompleted');
    case 'failed':
      return t('taskFailed');
    case 'cancelled':
      return t('taskCancelled');
    default:
      return t('taskUnconfirmed');
  }
}

function TaskProgress({ tasks, limit }: { tasks: VoiceWork[]; limit?: number }) {
  let position = 0;
  const topics = {
    weather: t('taskWeather'),
    schedule: t('taskSchedule'),
    inbox: t('taskInbox'),
    news: t('taskNews'),
  };
  return (
    <section className={styles.tasks} aria-live="polite" aria-label={t('callTasks')} tabIndex={0}>
      {limit && <p>{t('taskQueueFull', { limit })}</p>}
      <ol>
        {tasks.map((task) => {
          // Captions may be off. Never echo names, message bodies or tool output here.
          const topic = taskTopic(task.objective);
          if (task.status === 'queued') position++;
          return (
            <li key={task.id} data-status={task.status}>
              <span>
                {task.taskNumber ? t('callTaskNumber', { number: task.taskNumber }) : t('callTask')}
              </span>
              <span>{topic && topics[topic]}</span>
              <strong>{taskStatus(task, position)}</strong>
            </li>
          );
        })}
      </ol>
    </section>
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
  const ending = ready && state.call?.ending;
  const interruptLabel = ending ? t('keepTalking') : t('interruptReply');
  const restoreLabel = ending ? t('keepTalking') : t('expandCall');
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
          aria-label={restoreLabel}
          title={restoreLabel}
          onClick={() => {
            if (ending) return command('interrupt');
            if (panel && callWindow) void callWindow('restore').catch(() => {});
            setMinimized(false);
          }}
        >
          {avatar}
          <span className={styles.miniInfo}>
            <strong>{ending ? t('endingCall') : name}</strong>
            {ending ? (
              <span>{t('keepTalking')}</span>
            ) : ready && since ? (
              <CallTime since={since} />
            ) : (
              <span>{status}</span>
            )}
          </span>
        </button>
        {mute}
        {hangUp}
      </section>
    );
    return panel ? createPortal(compact, panel.document.body) : compact;
  }
  const tasks = callTasks(state.presentation);
  const hasTasks = tasks.length > 0 || !!state.call?.queueLimit;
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
      data-tasks={hasTasks}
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
          <span role="status">{ending ? t('endingCall') : status}</span>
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
      {hasTasks && <TaskProgress tasks={tasks} limit={state.call?.queueLimit} />}
      <footer className={styles.actions}>
        {mute}
        {hangUp}
        <button
          type="button"
          disabled={!ready}
          aria-label={interruptLabel}
          title={interruptLabel}
          onClick={() => command('interrupt')}
        >
          {ending ? <PhoneCall aria-hidden="true" /> : <Hand aria-hidden="true" />}
          <span>{ending ? t('keepTalking') : t('stopSpeaking')}</span>
        </button>
      </footer>
    </Dialog>
  );
}
