import { getLocale } from '../../shared/i18n';
import type { VoiceCallTranscriptRow, VoiceGreeting } from '../../shared/voice';
import { sensitiveVoiceText } from '../../shared/voice-utilities';
import { t } from '../locales/voice';
import { greetingKey, isCallGreeting, type OpeningMemory } from './opening-memory';

type Contact = 'call' | 'disconnected' | 'text';

/** Ephemeral state for one pairing. Retain the kind of handoff, never its wording. */
export class CallGreetings {
  private last?: { scene: string; kind: Contact; at: number; question: boolean; cutOff: boolean };
  private recent: string[] = [];
  private recentFollowUps: string[] = [];

  finished(scene: string, kind: Contact, turn?: VoiceCallTranscriptRow) {
    const question =
      !!turn &&
      turn.source !== 'client' &&
      (kind === 'text' || turn.role === 'user' || turn.playbackStatus === 'ended') &&
      /[?？]\s*$/.test(turn.spokenText ?? turn.content);
    const cutOff =
      turn?.role === 'assistant' &&
      turn.source !== 'client' &&
      !!turn.playbackStarted &&
      turn.playbackStatus === 'cancelled' &&
      (turn.playbackReason === 'disconnected' || turn.playbackReason === 'call_ended');
    this.last = { scene, kind, at: Date.now(), question, cutOff };
  }

  played(text: string) {
    const key = greetingKey(text);
    if (this.recent[0] !== key) this.recent = [key, ...this.recent.slice(0, 3)];
  }

  playedFollowUp(text: string) {
    const key = greetingKey(text);
    if (this.recentFollowUps[0] !== key)
      this.recentFollowUps = [key, ...this.recentFollowUps.slice(0, 3)];
  }

  // The caller has already heard a reply. Only pick a line the Being actually
  // wrote for this kind of personal exchange, never a generic silence prompt.
  followUp(user: string, reply: string, memory?: OpeningMemory) {
    const drafts = memory?.followUps;
    if (!drafts || drafts.language !== getLocale()) return;
    const exchange = user + '\n' + reply;
    if (
      sensitiveVoiceText.test(exchange) ||
      /[?？]|再见|拜拜|回头聊|挂了|想一想|想想|缓缓|等等|安静|(?<!特)别|不想|不聊|没[有能法想]|失败|难受|但是|不过|算了|等一下|先停|\b(?:bye|goodbye|quiet|wait|don['’]t|but|failed)\b/i.test(
        exchange,
      ) ||
      /怎么样|为什么|怎么想|要不要|好不好|[吗呢][。！!~～]*$/.test(reply)
    )
      return;
    let lines: string[];
    const topic = drafts.thoughts?.find(({ topic }) => {
      if (drafts.language === 'zh') return user.includes(topic);
      return user
        .toLowerCase()
        .split(/[^a-z ]+/)
        .some((words) => (' ' + words + ' ').includes(' ' + topic.toLowerCase() + ' '));
    });
    if (topic) {
      if (/不喜欢|讨厌|烦|不想|伤心|失去|别提|难过|累|受不了|\b(?:hate|sad|tired)\b/i.test(user))
        return;
      lines = [topic.text];
    } else if (
      /我(?:刚才?|现在|今天|突然|又|刚刚|忽然){0,3}(?:有|想到|冒出|想出)了?(?:一?个|一?些)?[新好小]?(?:点子|想法|创意|主意)|\bi (?:just )?(?:have|had|got) (?:an? |this )(?:new )?idea\b/i.test(
        user,
      )
    )
      lines = drafts.idea;
    else if (
      /我.{0,12}(?:终于|总算).{0,15}(?:搞定|完成|做完|做好|做出来|成功|通过|拿到|解决|上线|跑通)|\bi finally (?:did it|made it|finished|won|solved|passed)\b/i.test(
        user,
      )
    )
      lines = drafts.win;
    else {
      // A topic opener fits a bare invitation and short assent only. If the
      // reply already introduced a subject, leave the conversation there.
      const invitation = user.replace(/[，,。！! ]/g, '');
      const assent = reply.replace(/[，,。！! ]/g, '');
      const openChat =
        drafts.language === 'zh'
          ? /^(?:我?(?:有点|好)?无聊了?)?(?:你?陪我|咱们|我们)?(?:随便)?聊(?:聊|会儿?|一会儿?|几句)?天?[吧呀啊嘛]?$|^我?(?:有点|好)?无聊了?$/.test(
              invitation,
            ) &&
            /^(?:好|行|可以|当然|没问题)[呀啊的]?(?:我陪你|咱们|我们)?(?:随便)?(?:聊聊?天?|聊会儿?)?[吧呀啊]?$/.test(
              assent,
            )
          : /^(?:let['’]s (?:talk|chat)|i['’]m bored|keep me company)[.!]*$/i.test(user) &&
            /^(?:sure|of course|i['’]d love to|okay|absolutely)[.!]*$/i.test(reply);
      if (!openChat) return;
      lines = drafts.chat;
    }
    const spoken = greetingKey(exchange);
    return lines.find((line) => {
      const key = greetingKey(line);
      return !this.recentFollowUps.includes(key) && !spoken.includes(key);
    });
  }

  choose(scene: string, memory?: OpeningMemory): VoiceGreeting {
    const fresh = (text: string) => !this.recent.includes(greetingKey(text));
    const pick = (lines: string[]) => lines[Math.floor(Math.random() * lines.length)];
    const name = memory?.user_address.trim();
    const address = name && /^[\p{L}·]{1,12}$/u.test(name) ? t('callAddress', { name }) : '';
    // Older encrypted profiles can still contain acknowledgements instead of greetings.
    const language = getLocale();
    const drafts = memory?.greetings?.language === language ? memory.greetings : undefined;
    const lines =
      drafts?.lines.filter((text) => isCallGreeting(text, language) && fresh(text)) ?? [];
    const last = this.last;
    if (
      last?.scene === scene &&
      Date.now() - last.at < (last.kind === 'text' ? 300_000 : 120_000)
    ) {
      const unfinished = last.cutOff || last.question;
      let replies: string[];
      if (last.kind === 'disconnected')
        replies = unfinished
          ? [t('answerResumeCall', { address }), t('answerResume', { address })]
          : [t('answerDisconnected', { address }), t('answerRedial', { address })];
      else if (last.cutOff)
        replies = [t('answerInterrupted', { address }), t('answerResume', { address })];
      else if (last.question)
        replies = [t('answerQuestion', { address }), t('answerResume', { address })];
      else if (last.kind === 'text')
        replies = [t('answerAfterText', { address }), t('answerSwitchToVoice', { address })];
      else replies = [t('answerAgain', { address }), t('answerWelcomeBack', { address })];

      const own =
        unfinished || last.kind === 'text'
          ? (drafts?.resume ?? [])
          : lines.filter((line) => !/[?？]/.test(line));
      const available = [...own, ...replies].filter(fresh);
      if (available.length) {
        const text = pick(available);
        return { text, speechSource: own.includes(text) ? 'being-greeting' : 'client-greeting' };
      }
    }
    const local = [];
    if (!lines.length || address) {
      local.push(t('answerCall', { address }), t('answerHello', { address }));
      const hour = new Date().getHours();
      if (hour >= 5 && hour < 11) local.push(t('answerMorning', { address }));
      if (hour >= 13 && hour < 18) local.push(t('answerAfternoon', { address }));
      if (hour >= 18 && hour < 23) local.push(t('answerEvening', { address }));
    }
    if (!lines.length)
      local.push(
        t('answerHi', { address }),
        t('answerChat', { address }),
        t('answerWhatsNew', { address }),
      );
    const text = pick([...lines, ...local.filter(fresh)]);
    return { text, speechSource: lines.includes(text) ? 'being-greeting' : 'client-greeting' };
  }
}
