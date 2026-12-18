import { t } from '../locales/voice';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { VoiceAPI, VoiceAction, VoiceState, VoicePresentation } from '../../shared/voice';
import { publicErrorMessage } from '../../shared/errors';
import { VoiceSession } from './session';
import { CallTones } from './call-tones';
import { CallFarewell } from './call-farewell';

const idle: VoiceState = {
  state: 'stopped',
  muted: false,
  inputLevel: 0,
  error: '',
  transcript: '',
  userTranscript: '',
  userTranscripts: [],
  task: '',
};
export function useVoice(
  api: VoiceAPI | undefined,
  scope: string,
  enabled: boolean,
  sceneId = '',
  onDictated?: (text: string, sceneId: string) => void,
  desktopCall = false,
) {
  const [tones] = useState(() => new CallTones());
  const farewell = useRef<CallFarewell | undefined>(undefined);
  const session = useRef<VoiceSession | undefined>(undefined);
  const finishing = useRef<VoiceSession | undefined>(undefined);
  const dictated = useRef(onDictated);
  dictated.current = onDictated;
  const dictationAvailable = Boolean(
    enabled && api?.finishDictation && api.localActivity !== false && onDictated,
  );
  const generation = useRef(0);
  // Keep the rendered conversation independent from the short-lived call
  // state. The API/session can be recreated while the chat timeline remains
  // mounted, and closing the call must not erase the last presentation.
  const lastPresentation = useRef<VoicePresentation | undefined>(undefined);
  const presentationScope = useRef(scope);
  const [state, setState] = useState(idle);
  useEffect(() => {
    if (presentationScope.current !== scope) {
      lastPresentation.current = undefined;
      presentationScope.current = scope;
    }
    setState({ ...idle, presentation: lastPresentation.current });
    return () => {
      generation.current += 1;
      const current = session.current;
      session.current = undefined;
      farewell.current?.cancel();
      farewell.current = undefined;
      tones.cancel();
      void current?.stop().catch(() => {});
    };
  }, [api, scope, tones]);
  const command = useCallback(
    function command(action: VoiceAction) {
      if (!api) {
        setState((value) => ({ ...value, state: 'error', error: t('voiceServiceUnavailable') }));
        return;
      }
      if (action === 'start' || action === 'dictate') {
        if (session.current) return;
        const mode = action === 'dictate' ? 'dictation' : undefined;
        if (mode && !dictationAvailable) return;
        const request = ++generation.current;
        setState({
          ...idle,
          state: 'connecting',
          microphone: 'starting',
          ...(desktopCall && !mode && { call: { speaking: false } }),
          ...(mode && { dictation: 'recording', presentation: lastPresentation.current }),
        });
        let unconfirmedStop: string | undefined;
        const current = new VoiceSession(
          api,
          (event) => {
            if (session.current !== current) return;
            farewell.current?.receive(event);
            if (event.type === 'desktop.playback') {
              setState((value) =>
                value.call
                  ? {
                      ...value,
                      call: { ...value.call, speaking: event.speaking === true },
                    }
                  : value,
              );
            }
            if (
              desktopCall &&
              !mode &&
              (event.type === 'response.started' || event.type === 'playback.clear')
            )
              setState((value) => (value.transcript ? { ...value, transcript: '' } : value));
            if (
              desktopCall &&
              !mode &&
              event.role === 'assistant' &&
              (event.type === 'transcript.delta' || event.type === 'transcript.final')
            ) {
              const content = String(event.content || '');
              setState((value) => ({
                ...value,
                transcript: (event.type === 'transcript.final' || event.replace === true
                  ? content
                  : value.transcript + content
                ).slice(-6000),
              }));
            }
            if (event.type === 'desktop.microphone') {
              const microphone = event.state as VoiceState['microphone'];
              setState((value) => ({ ...value, microphone }));
            }
            if (event.type === 'desktop.input-level' && typeof event.level === 'number') {
              const inputLevel = event.level;
              setState((value) => ({ ...value, inputLevel }));
            }
            if (event.type === 'desktop.presentation') {
              const presentation = event.presentation as VoicePresentation;
              lastPresentation.current = presentation;
              setState((value) => ({ ...value, presentation }));
            }
            if (event.type === 'task.queue_full') {
              const limit = event.limit;
              if (typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0)
                setState((value) =>
                  value.call ? { ...value, call: { ...value.call, queueLimit: limit } } : value,
                );
            }
            if (event.type === 'desktop.voice') {
              const connectedAt =
                typeof event.connectedAt === 'number' ? event.connectedAt : Date.now();
              if (event.state === 'stopped' || event.state === 'error') {
                session.current = undefined;
                farewell.current = undefined;
                void current.stop().catch(() => {});
              }
              if (['stopped', 'connecting', 'ready', 'error'].includes(String(event.state)))
                setState((value) => ({
                  ...value,
                  state: event.state as VoiceState['state'],
                  call:
                    value.call && (event.state === 'ready' || event.state === 'connecting')
                      ? {
                          speaking: false,
                          connectedAt:
                            value.call.connectedAt ??
                            (event.state === 'ready' ? connectedAt : undefined),
                        }
                      : undefined,
                  inputLevel: 0,
                  dictation:
                    event.state === 'stopped' || event.state === 'error'
                      ? undefined
                      : value.dictation,
                  error: event.state === 'ready' ? '' : value.error,
                }));
            }
            if (
              event.type === 'error' ||
              (event.type === 'desktop.voice' && event.state === 'error')
            ) {
              unconfirmedStop =
                (event.error as { code?: string } | undefined)?.code === 'stop_unconfirmed' &&
                typeof event.streamId === 'string'
                  ? event.streamId
                  : undefined;
              setState((value) => ({
                ...value,
                error: String(event.message || t('connectionError')).slice(0, 6000),
              }));
            }
            if (
              event.type === 'text.stop.resolved' &&
              unconfirmedStop &&
              event.streamId === unconfirmedStop
            ) {
              unconfirmedStop = undefined;
              setState((value) => ({ ...value, error: '' }));
            }
            if (event.type === 'transcript.discard' && event.role === 'user') {
              const id = event.turnId || event.itemId;
              setState((value) => {
                const rows = value.userTranscripts || [];
                const remaining = rows.filter((row) => row.id !== id || !row.streaming);
                if (remaining.length === rows.length) return value;
                return {
                  ...value,
                  userTranscripts: remaining,
                  userTranscript: remaining.at(-1)?.text || '',
                };
              });
            }
            if (
              (event.type === 'transcript.final' || event.type === 'transcript.delta') &&
              event.role === 'user'
            ) {
              const content = String(event.content || '');
              setState((value) => {
                const id = String(event.turnId || event.itemId || `speech-${Date.now()}`);
                const rows = [...(value.userTranscripts || [])];
                const index = rows.findIndex((row) => row.id === id);
                const text =
                  event.replace === true || event.type === 'transcript.final'
                    ? content
                    : (rows[index]?.text || '') + content;
                const row = {
                  id,
                  text: text.slice(0, 6000),
                  streaming: event.type !== 'transcript.final',
                  at: index >= 0 ? rows[index].at : Date.now(),
                };
                if (index >= 0) rows[index] = row;
                else rows.push(row);
                while (rows.length > 64) rows.shift();
                return {
                  ...value,
                  call: value.call?.queueLimit
                    ? { ...value.call, queueLimit: undefined }
                    : value.call,
                  userTranscript: rows[rows.length - 1].text,
                  userTranscripts: rows,
                  transcript: '',
                };
              });
            }
            if (event.task && typeof event.task === 'object') {
              const task = event.task as Record<string, unknown>;
              setState((value) => ({
                ...value,
                task: String(
                  task.result || task.error || task.message || task.objective || '',
                ).slice(0, 6000),
              }));
            }
          },
          sceneId,
          mode,
          desktopCall ? tones : undefined,
        );
        session.current = current;
        if (desktopCall && !mode)
          farewell.current = new CallFarewell(
            (ending) => {
              if (session.current !== current) return;
              setState((value) =>
                value.call ? { ...value, call: { ...value.call, ending } } : value,
              );
            },
            () => {
              if (session.current === current) command('stop');
            },
          );
        void current.start().catch((error) => {
          if (generation.current !== request) return;
          session.current = undefined;
          farewell.current?.cancel();
          farewell.current = undefined;
          setState((value) => ({
            ...value,
            state: 'error',
            call: undefined,
            dictation: undefined,
            inputLevel: 0,
            error: publicErrorMessage(error, t('connectionFailed')),
          }));
        });
      } else if (action === 'finish-dictation') {
        const current = session.current;
        if (current?.mode !== 'dictation' || finishing.current === current) return;
        finishing.current = current;
        setState((value) => ({ ...value, dictation: 'finishing' }));
        void current
          .finishDictation()
          .then((text) => {
            if (session.current !== current) return;
            dictated.current?.(text, sceneId);
            setState({ ...idle, presentation: lastPresentation.current });
          })
          .catch((error) => {
            if (session.current !== current) return;
            setState({
              ...idle,
              state: 'error',
              error: publicErrorMessage(error, t('dictationFailed')),
              presentation: lastPresentation.current,
            });
          })
          .finally(() => {
            if (finishing.current === current) finishing.current = undefined;
            if (session.current !== current) return;
            session.current = undefined;
            void current.stop().catch(() => {});
          });
      } else if (action === 'stop') {
        generation.current++;
        const current = session.current;
        session.current = undefined;
        farewell.current?.cancel();
        farewell.current = undefined;
        setState((value) => ({
          ...idle,
          presentation: value.presentation || lastPresentation.current,
        }));
        void current?.stop(true).catch(() => {});
      } else if (session.current?.mode === 'dictation') return;
      else if (action === 'mute') {
        farewell.current?.mute(!state.muted);
        session.current?.mute(!state.muted);
        setState((value) => ({ ...value, muted: !value.muted, inputLevel: 0 }));
      } else if (action === 'interrupt') {
        const ending = farewell.current?.ending;
        farewell.current?.cancel();
        if (!ending) session.current?.interrupt();
      }
    },
    [api, dictationAvailable, state.muted, sceneId, desktopCall, tones],
  );
  const visibleState = useMemo(
    () => (api || state.presentation ? { ...state, dictationAvailable } : null),
    [api, state, dictationAvailable],
  );
  return { state: visibleState, command };
}
