import type { SecretStorage } from '../app/settings';
import type { NativeHistory } from '../chat/native-history';
import { exportOpeningMemory, type OpeningMemory } from './opening-memory';

const maxAge = 60 * 60_000;
const exportTimeout = 180_000;
const idleDelay = 5_000;
// The same Heart stream serves interactive chat. Coalesce ordinary turns before starting an export.
export const afterTextChat = 30_000;
type Saved = { at: number; memory: OpeningMemory };

/** One paired account. Only the OS-encrypted snapshot is persisted. */
export class VoiceOpeningMemory {
  private saved?: Saved;
  private timer?: NodeJS.Timeout;
  private revision = 0;
  private exporting = false;
  private lifetime = new AbortController();

  constructor(
    private options: {
      store: Pick<NativeHistory, 'get' | 'set'>;
      key: string;
      storage?: SecretStorage;
      busy(): boolean;
      request(route: string, init: RequestInit): Promise<Response>;
    },
  ) {
    const { store, key, storage } = options;
    const ciphertext = store.get<string>(key);
    if (ciphertext && storage?.isEncryptionAvailable()) {
      try {
        this.saved = JSON.parse(storage.decryptString(Buffer.from(ciphertext, 'base64')));
      } catch {
        // A restored profile may have been encrypted under a different OS login.
        store.set(key, null);
      }
    }
  }

  current() {
    return this.saved && Date.now() - this.saved.at < maxAge ? this.saved.memory : undefined;
  }

  invalidate(delay = idleDelay) {
    if (this.lifetime.signal.aborted) return;
    ++this.revision;
    this.saved = undefined;
    this.options.store.set(this.options.key, null);
    this.schedule(delay);
  }

  schedule(delay = idleDelay) {
    clearTimeout(this.timer);
    if (this.lifetime.signal.aborted || this.exporting) return;
    const renewIn = this.saved ? this.saved.at + maxAge - exportTimeout - Date.now() : 0;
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
      this.saved = { at: Date.now(), memory: result };
      next = idleDelay;
      if (storage?.isEncryptionAvailable())
        store.set(key, storage.encryptString(JSON.stringify(this.saved)).toString('base64'));
    } catch {
      // An unconfirmed export never replaces the snapshot or holds up a call.
    } finally {
      this.exporting = false;
      this.schedule(revision !== this.revision ? idleDelay : next);
    }
  }

  dispose() {
    clearTimeout(this.timer);
    this.lifetime.abort();
  }
}
