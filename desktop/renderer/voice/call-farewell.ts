import type { VoiceEvent } from '../../shared/voice';

// Match the complete user turn to avoid triggering on quotes, instructions or negations.
function endsCall(text: string) {
  if (text.length > 60) return false;
  const words = text
    .toLowerCase()
    .replace(/[\s.,!，、。！]/g, '')
    .replace(/^(?:嗯|好[的吧啦啊]?|行吧?|谢谢你?|那就?|ok(?:ay)?){0,4}/, '');
  if (/^(?:thanks)?(?:bye(?:bye)?|goodbye|(?:please)?(?:hangup|endthecall))$/.test(words))
    return true;
  const beforeFarewell = words.replace(/(?:拜拜|再见|回头见|明天见|下次见)[啦了呀啊哦咯哈]?$/, '');
  // i18n-ignore: Common Mandarin lead-ins must be followed by an explicit farewell.
  if (beforeFarewell !== words && ['', '先这样吧', '就这样吧', '我先走了'].includes(beforeFarewell))
    return true;
  return /^(?:我先?挂(?:电话)?了|先挂了|(?:请|帮我)?(?:挂断|结束)(?:电话|(?:本次|这次)?通话))[吧啊哈]?$/.test(
    beforeFarewell,
  );
}

function saysGoodbye(text: string) {
  return (
    text.length <= 100 &&
    !/[?？]/.test(text) &&
    /(?:^|[\s.,!，、。！])(?:拜拜|再见|回头见|明天见|下次见|bye(?: bye)?|goodbye)[啦了呀啊哦咯哈]?[\s.!。！]*$/i.test(
      text,
    )
  );
}

/** Scoped to one desktop call. ASR can finalize after the model has started replying. */
export class CallFarewell {
  private ready = false;
  private microphone = false;
  private muted = false;
  private turn?: { id: string; user?: boolean; response?: string; farewell?: boolean };
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private showEnding: (ending: boolean) => void,
    private hangUp: () => void,
  ) {}

  get ending() {
    return this.timer !== undefined;
  }

  cancel() {
    this.turn = undefined;
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.showEnding(false);
  }

  mute(muted: boolean) {
    this.muted = muted;
    this.cancel();
  }

  receive(event: VoiceEvent) {
    const { type, turnId, origin, responseId, role, content } = event;
    if (type === 'desktop.voice') this.ready = event.state === 'ready';
    if (type === 'desktop.microphone') this.microphone = event.state === 'ready';
    if (
      !this.ready ||
      !this.microphone ||
      this.muted ||
      type === 'desktop.speech-started' ||
      type === 'desktop.text-started' ||
      type === 'error' ||
      type === 'playback.clear' ||
      type === 'playback.cancelled' ||
      type === 'tool.call' ||
      type.startsWith('task.') ||
      type === 'transcript.discard' ||
      (type === 'response.started' && origin !== 'model')
    ) {
      this.cancel();
      return;
    }
    if (typeof turnId !== 'string' || !turnId) return;
    if (type === 'response.started' || (type.startsWith('transcript.') && role === 'user')) {
      if (this.ending || this.turn?.id !== turnId) this.cancel();
      this.turn ??= { id: turnId };
      if (type === 'response.started' && typeof responseId === 'string') {
        this.turn.response = responseId;
        this.turn.farewell = false;
      }
      if (type === 'transcript.final')
        this.turn.user = typeof content === 'string' && endsCall(content);
      return;
    }
    const turn = this.turn;
    if (
      !turn ||
      turn.id !== turnId ||
      !turn.response ||
      turn.response !== responseId ||
      origin !== 'model'
    )
      return;
    if (type === 'transcript.final' && role === 'assistant')
      turn.farewell = typeof content === 'string' && saysGoodbye(content);
    if (type !== 'playback.ended') return;
    this.turn = undefined;
    if (!turn.user || !turn.farewell || typeof event.playedMs !== 'number' || event.playedMs <= 0)
      return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.hangUp();
    }, 3000);
    this.showEnding(true);
  }
}
