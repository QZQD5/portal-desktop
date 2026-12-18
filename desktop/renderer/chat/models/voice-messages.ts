import { t } from '../../locales/chat-runtime';
import type { ChatItem, Message } from './chat';
import type { Run } from '../../shared/models/chat-activity';
import type { VoiceState } from '../../../shared/voice';

/** Weave local voice completions into the typed timeline without assigning them a server sequence. */
export function withVoiceHistory(items: ChatItem[], archived: readonly Message[]): ChatItem[] {
  if (!archived.length) return items;
  const present = new Set(
    items.flatMap((item) =>
      item.kind === 'message' && item.voiceKey ? [item.sceneId + '/' + item.voiceKey] : [],
    ),
  );
  const rows = archived.filter((row) => !present.has(row.sceneId + '/' + row.voiceKey));
  const result: ChatItem[] = [];
  let index = 0;
  for (const item of items) {
    const at =
      item.kind === 'run' ? item.start : item.kind === 'message' ? item.createdAt : undefined;
    while (at && index < rows.length && rows[index].createdAt! <= at) result.push(rows[index++]);
    result.push(item);
  }
  return result.concat(rows.slice(index));
}

/** Keep the durable history intact while projecting the live speaker's text onto its bubble. */
export function voiceMessages(items: ChatItem[], voice: VoiceState | null): ChatItem[] {
  const presentation = voice?.presentation;
  const calls = new Map<string, string>();
  let archivedCall = false;
  for (const item of items) {
    if (item.kind !== 'separator' || !item.voiceCall || !item.sceneId) continue;
    calls.set(item.voiceCall.sessionId, item.sceneId);
    if (
      presentation?.sceneId === item.sceneId &&
      (item.createdAt ?? 0) >= presentation.since &&
      (voice?.dictation || voice?.state === 'stopped' || voice?.state === 'error')
    )
      archivedCall = true;
  }
  // Fold only this session's speech into the call record. Text and tasks keep their own rows.
  if (calls.size)
    items = items.filter(
      (item) =>
        item.kind !== 'message' ||
        !item.voiceSessionId ||
        calls.get(item.voiceSessionId) !== item.sceneId,
    );
  const discarded = new Set<string>();
  for (const task of presentation?.tasks || [])
    if (task.outputDiscarded && task.id) discarded.add(task.id);
  // Local history identifies durable task results with an agent:<task id> voice key.
  if (discarded.size)
    items = items.filter((item) => {
      if (item.kind !== 'message' || item.role !== 'being') return true;
      return !item.voiceKey?.startsWith('agent:') || !discarded.has(item.voiceKey.slice(6));
    });
  if (!presentation) return items;
  items = voiceWorkRuns(items, presentation, voice!.state === 'ready');
  const pending = new Map(
    presentation.messages
      .filter(
        (row) =>
          !(archivedCall && row.key.startsWith('voice:')) &&
          !discarded.has(row.key.replace(/^agent:/, '')),
      )
      .map((row) => [row.key, row]),
  );
  const saved = new Map<string, Message>();
  const result: ChatItem[] = [];
  for (const item of items) {
    if (item.kind !== 'message' || !item.voiceKey || item.sceneId !== presentation.sceneId) {
      result.push(item);
      continue;
    }
    const live = pending.get(item.voiceKey);
    if (live) {
      saved.set(item.voiceKey, item);
    } else if (!(item.voicePending && (item.createdAt || 0) >= presentation.since))
      result.push(item);
  }
  for (const live of pending.values()) {
    const archived = saved.get(live.key);
    if (!live.visible || (!live.text && (live.streaming || !archived))) continue;
    const at = archived?.createdAt ?? live.at;
    const message: Message = {
      kind: 'message',
      id: 'voice-live:' + live.key,
      role: 'being',
      timestamp: '',
      label: 'Being',
      consecutive: false,
      sceneId: presentation.sceneId,
      voiceKey: live.key,
      ...archived,
      text: !live.streaming && archived ? archived.text : live.text,
      streaming: live.streaming,
      createdAt: at,
    };
    message.id = 'voice-live:' + live.key;
    const next = result.findIndex(
      (item) =>
        (item.kind === 'message' || (item.kind === 'separator' && item.voiceCall)) &&
        (item.createdAt || 0) > at,
    );
    result.splice(next < 0 ? result.length : next, 0, message);
  }
  // Project each finalized user utterance into the same chronological timeline.
  // This is intentionally separate from the short bottom voice status bar.
  if (archivedCall) return result;
  const userRows =
    voice.userTranscripts ||
    (voice.userTranscript
      ? [{ id: 'voice-user-live', text: voice.userTranscript, streaming: true, at: Date.now() }]
      : []);
  for (const row of userRows) {
    const text = row.text.trim();
    if (!text) continue;
    const exists = result.some(
      (item) =>
        item.kind === 'message' &&
        item.role === 'user' &&
        item.sceneId === presentation.sceneId &&
        (item.voiceKey ? item.voiceKey === 'user:' + row.id : item.text.trim() === text),
    );
    if (exists) continue;
    const message: Message = {
      kind: 'message',
      id: 'voice-user-live:' + row.id,
      role: 'user',
      timestamp: '',
      label: t('voiceYou'),
      consecutive: false,
      sceneId: presentation.sceneId,
      text,
      streaming: row.streaming,
      createdAt: row.at,
    };
    const next = result.findIndex(
      (item) =>
        (item.kind === 'message' ? item.createdAt || 0 : item.kind === 'run' ? item.start : 0) >
        row.at,
    );
    result.splice(next < 0 ? result.length : next, 0, message);
  }
  return result;
}

/** Reuse the text-chat execution panel; activity is independent of speech timing. */
function voiceWorkRuns(
  items: ChatItem[],
  presentation: NonNullable<VoiceState['presentation']>,
  connected: boolean,
): ChatItem[] {
  if (!presentation.tasks?.length) return items;
  const result = items.filter(
    (item) => !presentation.tasks!.some((task) => item.id === 'voice-work:' + task.id),
  );
  for (const task of presentation.tasks) {
    if (task.sceneId !== presentation.sceneId) continue;
    let ownerIndex = -1;
    if (task.chatStreamId)
      for (let index = result.length - 1; index >= 0; index--) {
        const item = result[index];
        if (
          item.kind === 'run' &&
          item.sceneId === task.sceneId &&
          item.streamId === task.chatStreamId
        ) {
          ownerIndex = index;
          break;
        }
      }
    if (ownerIndex < 0 && task.responseId) {
      const responseKey = 'voice:' + task.responseId;
      const messageIndex = result.findIndex(
        (item) =>
          item.kind === 'message' && item.sceneId === task.sceneId && item.voiceKey === responseKey,
      );
      if (messageIndex >= 0) ownerIndex = messageIndex;
    }
    const receipt =
      task.status === 'accepted'
        ? t('voiceTaskAccepted')
        : task.status === 'unconfirmed'
          ? t('voiceTaskUnknown')
          : undefined;
    const terminal = !!receipt || ['completed', 'failed', 'cancelled'].includes(task.status);
    const pending = task.entries.some((entry) => entry.type === 'tool' && !entry.done);
    const owner = result[ownerIndex];
    if (owner?.kind === 'message' && task.responseId) {
      const run: Run = {
        kind: 'run',
        id: 'voice-work:' + task.id,
        sceneId: task.sceneId,
        sceneLabel: task.sceneLabel,
        entries: task.entries,
        start: task.startedAt,
        end: terminal ? task.completedAt || task.startedAt : undefined,
        status: receipt
          ? 'stopped'
          : terminal
            ? task.status === 'failed'
              ? 'error'
              : task.status === 'cancelled'
                ? 'stopped'
                : 'done'
            : !connected
              ? 'reconnecting'
              : pending
                ? 'working'
                : 'thinking',
        outcome:
          terminal && !receipt
            ? task.status === 'failed'
              ? 'error'
              : task.status === 'cancelled'
                ? 'stopped'
                : 'done'
            : undefined,
        label: receipt || task.objective || t('voiceTool'),
        hint: task.error || task.objective,
        arg: '',
        context: pending ? t('voiceWaitingTool') : undefined,
      };
      result.splice(ownerIndex, 0, run);
      continue;
    }
    if (owner?.kind === 'run') {
      const stopped =
        receipt ??
        (task.status === 'cancelled'
          ? t('voiceTaskStopped')
          : task.outputDiscarded
            ? t('voiceStopReceiving')
            : undefined);
      result[ownerIndex] = {
        ...owner,
        entries: task.entries.length ? task.entries : owner.entries,
        ...(stopped
          ? {
              status: 'stopped',
              outcome: 'stopped',
              label: stopped,
              waitingForReply: false,
              end: owner.end ?? task.completedAt ?? task.startedAt,
            }
          : {}),
      };
      continue;
    }
    const run: Run = {
      kind: 'run',
      id: 'voice-work:' + task.id,
      sceneId: task.sceneId,
      sceneLabel: task.sceneLabel,
      entries: task.entries,
      start: task.startedAt,
      end: terminal ? task.completedAt || task.startedAt : undefined,
      status: receipt
        ? 'stopped'
        : terminal
          ? task.status === 'failed'
            ? 'error'
            : task.status === 'cancelled'
              ? 'stopped'
              : 'done'
          : !connected
            ? 'reconnecting'
            : task.status === 'queued' || task.status === 'scheduled'
              ? 'queued'
              : pending
                ? 'working'
                : 'thinking',
      outcome:
        terminal && !receipt
          ? task.status === 'failed'
            ? 'error'
            : task.status === 'cancelled'
              ? 'stopped'
              : 'done'
          : undefined,
      label:
        receipt ??
        (task.status === 'submitting'
          ? t('voiceTaskSubmitting')
          : terminal
            ? task.status === 'failed'
              ? t('voiceTaskFailed')
              : task.status === 'cancelled'
                ? t('voiceTaskStopped')
                : t('voiceTaskDone')
            : !connected
              ? t('voiceTaskRefresh')
              : pending
                ? t('voiceTaskWaiting')
                : task.status === 'queued'
                  ? t('voiceTaskQueued')
                  : t('voiceTaskProcessing')),
      hint: task.error || task.objective,
      arg: '',
      context: !connected
        ? t('voiceReconnect')
        : pending
          ? t('voiceToolUnconfirmed')
          : t('voiceWaitingReply'),
    };
    const next = result.findIndex(
      (item) =>
        (item.kind === 'message' ? item.createdAt || 0 : item.kind === 'run' ? item.start : 0) >
        run.start,
    );
    result.splice(next < 0 ? result.length : next, 0, run);
  }
  return result;
}
