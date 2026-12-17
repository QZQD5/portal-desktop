import { getLocale } from '../../shared/i18n';
import type { VoiceGreeting } from '../../shared/voice';
import { t } from '../locales/voice';
import { greetingKey, type OpeningMemory } from './opening-memory';

/** Ephemeral state for one pairing. Never use the contents of the previous conversation. */
export class CallGreetings {
  private last?: { scene: string; kind: 'call' | 'text'; at: number };
  private recent: string[] = [];

  finished(scene: string, kind: 'call' | 'text') {
    this.last = { scene, kind, at: Date.now() };
  }

  played(text: string) {
    const key = greetingKey(text);
    if (this.recent[0] !== key) this.recent = [key, ...this.recent.slice(0, 3)];
  }

  choose(scene: string, memory?: OpeningMemory): VoiceGreeting {
    const fresh = (text: string) => !this.recent.includes(greetingKey(text));
    const pick = (lines: string[]) => lines[Math.floor(Math.random() * lines.length)];
    if (this.last?.scene === scene) {
      const age = Date.now() - this.last.at;
      const replies =
        this.last.kind === 'call' && age < 120_000
          ? [t('answerRedial'), t('answerAgain')]
          : this.last.kind === 'text' && age < 300_000
            ? [t('answerAfterText'), t('answerSwitchToVoice')]
            : [];
      const available = replies.filter(fresh);
      if (available.length) return { text: pick(available), speechSource: 'client-greeting' };
    }

    const drafts = memory?.greetings;
    const lines = drafts?.language === getLocale() ? drafts.lines.filter(fresh) : [];
    const options = lines.length
      ? [...lines]
      : [
          t('answerCall'),
          t('answerHello'),
          t('answerGoAhead'),
          t('answerHi'),
          t('answerChat'),
          t('answerHere'),
          t('answerWhatsUp'),
        ].filter(fresh);
    const name = memory?.user_address.trim();
    if (name && /^[\p{L}·]{1,12}$/u.test(name)) {
      const named = t('answerCallByName', { name });
      if (fresh(named) && !options.includes(named)) options.push(named);
    }
    const text = pick(options);
    return { text, speechSource: lines.includes(text) ? 'being-greeting' : 'client-greeting' };
  }
}
