import { useEffect, useState } from 'react';
import type { VoiceCallLine, VoiceCallRecord as Call } from '../../../shared/chat/history';
import { formatCallDuration } from '../../../shared/voice';
import { t } from '../../locales/chat';
import { Icon } from '../../shared/icons/icon';
import { messageTimeLabel } from '../../shared/lib/message-time';
import { t as commonText } from '../../shared/locales/common';
import styles from './voice-call-record.module.scss';

interface Props {
  endpoint: string;
  sceneId: string;
  call: Call;
  at?: number;
  name: string;
}

// Read only the selected call, even when its first turns are outside the chat history window.
function CallTranscript({ endpoint, sceneId, call, name }: Props) {
  const [lines, setLines] = useState<VoiceCallLine[] | null>();
  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ scene: sceneId, voice_call: call.sessionId });
    void fetch('beings://chat/api/local-history?' + params, {
      headers: { 'X-Portal-Being-Endpoint': endpoint },
      signal: controller.signal,
      cache: 'no-store',
    })
      .then(async (response) => {
        if (!response.ok) return null;
        const { messages } = await response.json();
        return Array.isArray(messages) &&
          messages.every(
            (row: VoiceCallLine) =>
              Number.isSafeInteger(row?.seq) &&
              (row.role === 'assistant' || row.role === 'user') &&
              typeof row.content === 'string' &&
              typeof row.interrupted === 'boolean',
          )
          ? messages
          : null;
      })
      .then((messages) => {
        if (!controller.signal.aborted) setLines(messages);
      })
      .catch(() => {
        if (!controller.signal.aborted) setLines(null);
      });
    return () => controller.abort();
  }, [endpoint, sceneId, call.sessionId]);

  if (lines === undefined) return <p role="status">{commonText('loading')}</p>;
  if (!lines) return <p role="alert">{t('unableToLoadChatHistory')}</p>;
  if (!lines.length) return <p>{t('voiceCallEmpty')}</p>;
  return (
    <ol aria-label={t('voiceCallTranscript')} tabIndex={0}>
      {lines.map((line) => (
        <li key={line.seq}>
          <strong>{line.role === 'user' ? t('you') : name}</strong>
          {line.interrupted && <span>{t('voiceCallInterrupted')}</span>}
          <div>{line.content}</div>
        </li>
      ))}
    </ol>
  );
}

export function VoiceCallRecord(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <details
      data-voice-call=""
      className={styles.record}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <Icon name="chat-phone" width={15} height={15} />
        <span>{t('voiceCallRecord')}</span>
        <b>{formatCallDuration(props.call.durationMs)}</b>
        <Icon name="chat-chevron-down" width={14} height={14} />
      </summary>
      {props.at !== undefined && (
        <time dateTime={new Date(props.at).toISOString()}>{messageTimeLabel(props.at)}</time>
      )}
      {open && <CallTranscript {...props} />}
    </details>
  );
}
