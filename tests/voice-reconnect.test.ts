import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_VOICE_PREFERENCES, type VoiceEvent, type VoiceHistoryMessage } from '../desktop/shared/voice';
import { RealtimeVoice, type VoiceWireHandlers } from '../desktop/shared/voice-realtime';

afterEach(() => vi.useRealTimers());

it.each(['doubao', 'sophon'] as const)('restores speech receipts silently on %s reconnect', async provider => {
  vi.useFakeTimers();
  const wire: VoiceEvent[] = [], events: VoiceEvent[] = [];
  const history: VoiceHistoryMessage[] = [];
  let socket!: VoiceWireHandlers;
  const voice = new RealtimeVoice({
    outputPreferences: { ...DEFAULT_VOICE_PREFERENCES, provider },
    history: () => history,
    connect(handlers) {
      socket = handlers;
      return { bufferedAmount: 0, send: raw => wire.push(JSON.parse(raw)), close() {} };
    },
    emit: event => events.push(event),
  });
  const handshake = async () => {
    await socket.open();
    socket.message(JSON.stringify({ type: provider === 'sophon' ? 'session.updated' : 'session.created' }));
    await vi.advanceTimersByTimeAsync(0);
  };
  const start = voice.start();
  await handshake();
  await start;
  socket.close(1006);
  wire.length = 0;
  const spoken = {
    source: 'text-being', replyId: 'text:2', spokenText: '下午带伞。', speechSource: 'being-summary',
    playbackStarted: true, playbackStatus: 'cancelled', playbackReason: 'text_interruption', playedMs: 240,
  } as const;
  const direct = {
    source: 'voice-assistant', replyId: 'voice:r', provider: 'doubao',
    playbackStarted: true, playbackStatus: 'ended', playedMs: 850,
  } as const;
  history.push(
    { role: 'user', content: '天气如何？' },
    { role: 'assistant', content: '完整预报', seq: 2, ...spoken },
    { role: 'user', content: '收到' },
    { role: 'assistant', content: '好呀。', seq: 4, ...direct },
  );
  await vi.advanceTimersByTimeAsync(500);
  await handshake();
  if (provider === 'sophon') {
    expect(wire.map(e => e.type)).toEqual(['session.update']);
    const { instructions } = wire[0].session as { instructions: string };
    const context = JSON.parse(instructions.split('<runtime_context>').at(-1)!.split('</runtime_context>')[0]);
    expect(context.recent_messages).toEqual([
      { role: 'user', content: '天气如何？' },
      { role: 'assistant', content: '完整预报', ...spoken },
      { role: 'user', content: '收到' },
      { role: 'assistant', content: '好呀。', ...direct },
    ]);
  } else {
    expect(wire.map(e => e.type)).toEqual(['session.create', 'conversation.item.create', 'input_audio_unmute.commit']);
    const items = wire[1].items as { role: string; content: { text: string }[] }[];
    expect(items.map(item => item.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(items[0].content[0].text).toBe('天气如何？');
    expect(items[2].content[0].text).toBe('收到');
    const [forecast, firstReceipt] = items[1].content[0].text.split('\n【播放记录】');
    const [reply, secondReceipt] = items[3].content[0].text.split('\n【播放记录】');
    expect(forecast).toBe('完整预报');
    expect(reply).toBe('【实时接话】好呀。');
    expect(JSON.parse(firstReceipt)).toEqual(spoken);
    expect(JSON.parse(secondReceipt)).toEqual(direct);
  }
  expect(events.some(e => e.type === 'response.started' || e.type === 'audio.delta')).toBe(false);
  voice.stop();
});
