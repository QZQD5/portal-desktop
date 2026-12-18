import type { SecretStorage } from '../app/settings';
import type { NativeHistory } from '../chat/native-history';
import { exportOpeningMemory, type OpeningMemory } from './opening-memory';

const maxAge = 60 * 60_000;
const exportTimeout = 180_000;
const idleDelay = 5_000;
// The same Heart stream serves interactive chat. Coalesce ordinary turns before starting an export.
export const afterTextChat = 30_000;
type Saved = { at: number; memory: OpeningMemory };

// A correction can withdraw the old self-introduction. Only the paired Being supplies a new one.
export function changesBeingName(text: string) {
  return (
    /给你(?:重新)?(?:改|换|取|起)(?:一?个|的)?新?名|你改名(?:为|叫|成)|(?:别|不要|不再)再?(?:自称|叫自己)|(?:修改|更改|更正|清空|删除|忘记|忘掉|撤回)(?:你|自己)的?(?:旧|原来的|之前的)?(?:名字|昵称|身份)/.test(
      text,
    ) ||
    /你(?:的)?(?:名字|昵称|身份)(?:以后|现在)?(?:改|换|不[是叫]|[是叫](?!什么|啥|谁|不是|[?？]))|(?:以后|从现在起|今后)(?:我?就?叫你|你就?(?:是(?!不是)|自称))|你不是.{1,24}你是/.test(
      text,
    ) ||
    /你(?:以后|今后|现在|改|不再|不)?就?叫(?![我他她]|什么|啥|谁)[^?？\s，。]{1,20}(?<!吗|呢|么)(?:$|[，。！])/m.test(
      text,
    ) ||
    /\b(?:rename yourself|call yourself|your (?:new )?name is|forget your (?:old )?name)\b/i.test(
      text,
    )
  );
}

/** One paired account. Only the OS-encrypted snapshot is persisted. */
export class VoiceOpeningMemory {
  private saved?: Saved;
  private timer?: NodeJS.Timeout;
  private expiry?: NodeJS.Timeout;
  private refreshAfterText = false;
  private revision = 0;
  private exporting = false;
  private lifetime = new AbortController();

  constructor(
    private options: {
      store: Pick<NativeHistory, 'get' | 'set'>;
      key: string;
      storage?: SecretStorage;
      busy(): boolean;
      onChange?(nameWithdrawn?: boolean): void;
      request(route: string, init: RequestInit): Promise<Response>;
    },
  ) {
    const { store, key, storage } = options;
    const ciphertext = store.get<string>(key);
    if (ciphertext && storage?.isEncryptionAvailable()) {
      try {
        this.saved = JSON.parse(storage.decryptString(Buffer.from(ciphertext, 'base64')));
        this.watchExpiry();
      } catch {
        // A restored profile may have been encrypted under a different OS login.
        store.set(key, null);
      }
    }
  }

  current() {
    return this.saved && Date.now() - this.saved.at < maxAge ? this.saved.memory : undefined;
  }

  private watchExpiry() {
    clearTimeout(this.expiry);
    if (!this.saved) return;
    // Expiration must reach a live call even when Heart is busy. A renewal in flight is still valid.
    this.expiry = setTimeout(() => this.clear(), this.saved.at + maxAge - Date.now());
    this.expiry.unref();
  }

  private clear(nameWithdrawn?: boolean) {
    clearTimeout(this.expiry);
    this.saved = undefined;
    this.options.store.set(this.options.key, null);
    this.options.onChange?.(nameWithdrawn);
  }

  textSent(user: string) {
    // Keep a confirmed profile available when switching straight from chat to a call.
    // Changes can suppress stale details immediately but never teach a new identity locally.
    this.refreshAfterText = true;
    const nameWithdrawn = changesBeingName(user);
    if (
      nameWithdrawn ||
      /(?:^|[，。！,\s])(?:请|麻烦)?你?(?:帮我)?(?:忘掉|遗忘|撤回|记住|忘记)|忘记我|清空记忆|删除记忆|我改名|我不?叫(?!你|什么|啥|谁)|(?:^|请你?|别|不要|不用|以后|今后|改)(?:再|这么|这样)?(?:叫我|称呼我)(?!什么|啥|谁)/.test(
        user,
      ) ||
      /(?:改|换|更正|纠正|忘记|清除|删除|清空|更新).{0,10}(?:称呼|昵称|关系|身份|偏好|语音资料|说话风格|口吻|约定)|(?:称呼|昵称|关系|偏好|语音资料|说话风格|口吻|约定).{0,6}(?:改|换|错了|取消|作废)/.test(
        user,
      ) ||
      /(?:^|[,.!]\s*|\b(?:please|now|from now on) )(?:call me|stop calling me|my name is|remember that|forget|clear my memory)\b/i.test(
        user,
      )
    )
      this.invalidate(afterTextChat, nameWithdrawn);
    else this.schedule(afterTextChat);
  }

  invalidate(delay = idleDelay, nameWithdrawn?: boolean) {
    if (this.lifetime.signal.aborted) return;
    ++this.revision;
    this.clear(nameWithdrawn);
    this.schedule(delay);
  }

  schedule(delay = idleDelay) {
    clearTimeout(this.timer);
    if (this.lifetime.signal.aborted || this.exporting) return;
    const renewIn =
      this.saved && !this.refreshAfterText
        ? this.saved.at + maxAge - exportTimeout - Date.now()
        : 0;
    this.timer = setTimeout(() => void this.refresh(), Math.max(renewIn, delay));
    this.timer.unref();
  }

  private async refresh() {
    const { busy, request, key, storage, store } = this.options;
    if (busy()) {
      this.schedule(30_000);
      return;
    }
    this.exporting = true;
    this.refreshAfterText = false;
    const revision = this.revision;
    let next = maxAge;
    try {
      const result = await exportOpeningMemory(
        request,
        AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(exportTimeout)]),
      );
      if (this.lifetime.signal.aborted || revision !== this.revision) return;
      if (result === 'busy' || result === 'unavailable') {
        next = 30_000;
        return;
      }
      if (!result) return;
      const saved = { at: Date.now(), memory: result };
      if (storage?.isEncryptionAvailable())
        store.set(key, storage.encryptString(JSON.stringify(saved)).toString('base64'));
      this.saved = saved;
      this.watchExpiry();
      next = idleDelay;
      this.options.onChange?.();
    } catch {
      // An unconfirmed export never replaces the snapshot or holds up a call.
    } finally {
      this.exporting = false;
      this.schedule(
        this.refreshAfterText ? afterTextChat : revision !== this.revision ? idleDelay : next,
      );
    }
  }

  dispose() {
    clearTimeout(this.timer);
    clearTimeout(this.expiry);
    this.saved = undefined;
    this.lifetime.abort();
  }
}
