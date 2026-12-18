import { expect, it } from 'vitest';
import { VoiceCallQuality } from '../desktop/main/voice/quality';

it('counts input stalls without an ASR result separately from unanswered questions', () => {
  const call = new VoiceCallQuality('doubao');
  call.record('input.stalled','before-asr');
  call.record('input.asr-timeout','noise');
  call.record('transcript.final','user');
  call.record('reply.missing','user');
  expect(call.summary()).toMatchObject({turns:1, uploadStalls:1, asrTimeouts:1, unansweredPrompts:1});
  expect(new VoiceCallQuality('sophon').summary()).toMatchObject({turns:0, uploadStalls:0, asrTimeouts:0, unansweredPrompts:0});
});

it('uses the first device playback per transcribed turn and separates endpoint and transcript timing', () => {
  const call = new VoiceCallQuality('sophon');
  for (let i = 1; i <= 20; i++) {
    const turn = 'private-turn-' + i;
    call.record('speech.end', turn, i * 1000);
    call.record('transcript.final', turn, i * 1000 + 10);
    call.record('audio.first', turn, i * 1000 + 15);
    call.record('playback.started', turn, i * 1000 + 20 * i);
    call.record('playback.started', turn, i * 1000 + 950);
  }
  call.record('speech.end', 'noise', 21000);
  call.record('playback.started', 'noise', 21010);
  call.record('transcript.final', 'missing-end', 22000);
  call.record('playback.started', 'missing-end', 22210);
  call.record('speech.end', 'silent', 24000);
  call.record('transcript.final', 'silent', 24006);
  call.record('audio.first', 'silent', 24020);
  const result = call.summary();
  expect(result).toMatchObject({
    provider: 'sophon',
    turns: 22,
    firstSpeechMs: { count: 20, median: 210, p95: 380 },
    transcriptToSpeechMs: { count: 21, median: 210, p95: 370 },
    tasks: { recoveryPercent: null },
    interruptions: { confirmedPercent: null },
  });
  expect(JSON.stringify(result)).not.toMatch(/private-turn|noise|missing-end|silent/);
});

it('separates missed-call attempts, queued requests, completed retries and unresolved outcomes', () => {
  const call = new VoiceCallQuality('doubao');
  expect(call.record('task.completed', 'previous-call')).toBeUndefined();
  for (const id of [
    'recovered',
    'failed',
    'pending',
    'accepted',
    'unconfirmed',
    'cancelled',
    'blocked',
  ]) {
    call.record('transcript.final', id, 0);
    call.record('dispatch.reviewed', id, 20);
    if (id === 'blocked') {
      call.record('claim.blocked', id, 30);
      call.record('dispatch.unconfirmed', id, 40);
    } else {
      if (id === 'recovered') call.record('dispatch.recovered', id, 50);
      call.record('task.queued', id, 100);
    }
  }
  call.record('task.retry', 'recovered', 500);
  call.record('task.retry', 'failed', 550);
  call.record('task.unconfirmed', 'recovered', 600);
  call.record('task.accepted', 'accepted', 620);
  call.record('task.unconfirmed', 'unconfirmed', 650);
  call.record('task.failed', 'failed', 660);
  call.record('task.cancelled', 'cancelled', 680);
  call.record('transcript.final', 'status', 700);
  call.record('dispatch.status', 'status', 740);
  call.record('task.completed', 'recovered', 980);
  call.record('task.completed', 'recovered', 1040);
  call.record('transcript.final', 'not-queued', 1100);
  call.record('dispatch.reviewed', 'not-queued', 1140);
  call.record('dispatch.recovered', 'not-queued', 1160);
  expect(call.summary()).toMatchObject({
    dispatch: {
      reviewed: 8,
      fallbackAttempts: 2,
      fallbackQueued: 1,
      claimsBlocked: 1,
      unconfirmed: 1,
      statusChecks: 1,
    },
    tasks: {
      queued: 6,
      completed: 1,
      failed: 1,
      cancelled: 1,
      accepted: 1,
      unconfirmed: 1,
      pending: 1,
      retries: 2,
      recovered: 1,
      recoveryPercent: 50,
    },
    taskCompletionMs: { count: 1, median: 880, p95: 880 },
  });
});

it('counts interruption success only for a matching device receipt, including greeting interruptions', () => {
  const call = new VoiceCallQuality('doubao');
  call.record('interrupt.requested', 'greeting');
  call.record('interrupt.confirmed', 'greeting');
  call.record('interrupt.confirmed', 'greeting');
  call.record('transcript.final', 'turn-1');
  call.record('backchannel.kept', 'turn-1');
  call.record('interrupt.requested', 'turn-1');
  call.record('interrupt.requested', 'turn-1');
  call.record('interrupt.confirmed', 'turn-2');
  call.record('interrupt.confirmed', 'turn-1');
  expect(call.summary()).toMatchObject({
    turns: 1,
    backchannelsKept: 1,
    interruptions: { requested: 3, confirmed: 2, confirmedPercent: 66.7 },
  });
});
