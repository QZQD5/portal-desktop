interface Turn {
  number: number;
  start: number;
  first: Map<string, number>;
  outcome?: string;
}

function latency(turns: Turn[], from: string, to: string) {
  const samples: number[] = [];
  for (const { first } of turns) {
    const start = first.get(from);
    const end = first.get(to);
    if (start !== undefined && end !== undefined && end >= start)
      samples.push(Math.round(end - start));
  }
  samples.sort((a, b) => a - b);
  const count = samples.length;
  if (!count) return { count };
  return {
    count,
    median: Math.round((samples[(count - 1) >> 1] + samples[count >> 1]) / 2),
    p95: samples[Math.ceil(count * 0.95) - 1],
  };
}

const percent = (part: number, total: number) =>
  total ? Math.round((part * 1000) / total) / 10 : null;

/** One connected call, including its reconnects. IDs only join in-memory observations. */
export class VoiceCallQuality {
  private turns = new Map<string, Turn>();
  private pendingInterrupts = new Map<string, number>();
  private requested = 0;
  private confirmed = 0;
  private backchannels = 0;
  private uploadStalls = 0;
  private asrTimeouts = 0;
  reconnects = 0;

  constructor(private provider: 'doubao' | 'sophon') {}

  record(phase: string, id: string, now = performance.now()) {
    // An opening greeting can also be interrupted, before the first user turn.
    if (phase === 'interrupt.requested') {
      this.requested++;
      this.pendingInterrupts.set(id, (this.pendingInterrupts.get(id) ?? 0) + 1);
    } else if (phase === 'interrupt.confirmed') {
      const pending = this.pendingInterrupts.get(id);
      if (!pending) return;
      this.confirmed++;
      if (pending === 1) this.pendingInterrupts.delete(id);
      else this.pendingInterrupts.set(id, pending - 1);
    } else if (phase === 'backchannel.kept') this.backchannels++;
    else if (phase === 'input.stalled') this.uploadStalls++;
    else if (phase === 'input.asr-timeout') this.asrTimeouts++;

    let turn = this.turns.get(id);
    if (!turn) {
      // Don't adopt a late task result or playback from a previous call.
      if (!['speech.end', 'transcript.final', 'tool.start'].includes(phase)) return;
      turn = { number: this.turns.size + 1, start: now, first: new Map() };
      this.turns.set(id, turn);
    }
    if (!turn.first.has(phase)) turn.first.set(phase, now);
    // A later receipt can resolve an accepted or unconfirmed task.
    if (
      [
        'task.accepted',
        'task.unconfirmed',
        'task.failed',
        'task.cancelled',
        'task.completed',
      ].includes(phase)
    )
      turn.outcome = phase;
    return {
      turn: turn.number,
      phase,
      elapsedMs: Math.round(now - turn.start),
      provider: this.provider,
    };
  }

  summary() {
    const turns = [...this.turns.values()];
    const spoken = turns.filter((turn) => turn.first.has('transcript.final'));
    const count = (phase: string) => spoken.filter((turn) => turn.first.has(phase)).length;
    const tasks = turns.filter((turn) => turn.first.has('task.queued'));
    const completed = tasks.filter((turn) => turn.outcome === 'task.completed');
    const retries = tasks.filter((turn) => turn.first.has('task.retry'));
    const recovered = retries.filter((turn) => turn.outcome === 'task.completed').length;
    return {
      provider: this.provider,
      reconnects: this.reconnects,
      uploadStalls: this.uploadStalls,
      asrTimeouts: this.asrTimeouts,
      unansweredPrompts: count('reply.missing'),
      turns: spoken.length,
      // Keep transcription-based timing separate when mic endpoint detection is absent.
      firstSpeechMs: latency(spoken, 'speech.end', 'playback.started'),
      transcriptToSpeechMs: latency(spoken, 'transcript.final', 'playback.started'),
      taskCompletionMs: latency(completed, 'task.queued', 'task.completed'),
      dispatch: {
        reviewed: count('dispatch.reviewed'),
        fallbackAttempts: count('dispatch.recovered'),
        fallbackQueued: tasks.filter((turn) => turn.first.has('dispatch.recovered')).length,
        unconfirmed: count('dispatch.unconfirmed'),
        statusChecks: count('dispatch.status'),
        claimsBlocked: count('claim.blocked'),
      },
      tasks: {
        queued: tasks.length,
        completed: completed.length,
        failed: tasks.filter((turn) => turn.outcome === 'task.failed').length,
        cancelled: tasks.filter((turn) => turn.outcome === 'task.cancelled').length,
        accepted: tasks.filter((turn) => turn.outcome === 'task.accepted').length,
        unconfirmed: tasks.filter((turn) => turn.outcome === 'task.unconfirmed').length,
        pending: tasks.filter((turn) => !turn.outcome).length,
        retries: retries.length,
        recovered,
        recoveryPercent: percent(recovered, retries.length),
      },
      backchannelsKept: this.backchannels,
      interruptions: {
        requested: this.requested,
        confirmed: this.confirmed,
        confirmedPercent: percent(this.confirmed, this.requested),
      },
    };
  }
}
