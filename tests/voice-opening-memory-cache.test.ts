import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { VoiceOpeningMemory } from '../desktop/main/voice/opening-memory-cache';
import { exportOpeningMemory, type OpeningMemory } from '../desktop/main/voice/opening-memory';

vi.mock('../desktop/main/voice/opening-memory', () => ({ exportOpeningMemory: vi.fn() }));
const exportMemory = vi.mocked(exportOpeningMemory);
const profile: OpeningMemory = {
  role: '阅读伙伴', user_address: '旧称呼', relationship: '朋友', speaking_style: '', preferences: [], agreements: [],
};
const forgotten = { ...profile, user_address: '', relationship: '' };

function fixture(hasKeyring = true) {
  const state = new Map<string, unknown>();
  const secrets = new Map<string, string>();
  return {
    key: 'account-a', request: vi.fn(), busy: () => false,
    store: {
      get: <T>(key: string) => state.get(key) as T | undefined,
      set: vi.fn((key: string, value: unknown) => { state.set(key, value); }),
    },
    storage: {
      isEncryptionAvailable: () => hasKeyring,
      encryptString: vi.fn((value: string) => {
        const ciphertext = Buffer.from('ciphertext-' + secrets.size);
        secrets.set(ciphertext.toString(), value);
        return ciphertext;
      }),
      decryptString: vi.fn((ciphertext: Buffer) => secrets.get(ciphertext.toString())!),
    },
  };
}

beforeEach(() => { vi.useFakeTimers(); exportMemory.mockReset(); });
afterEach(() => vi.useRealTimers());

it('invalidates an in-flight export and uses the new snapshot after a forget request', async () => {
  const options = fixture();
  const cache = new VoiceOpeningMemory(options);
  let release!: (value: OpeningMemory) => void;
  exportMemory.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
    .mockResolvedValueOnce(forgotten);
  try {
    cache.schedule(0);
    await vi.advanceTimersByTimeAsync(0);
    cache.invalidate();
    release(profile);
    await vi.advanceTimersByTimeAsync(0);
    expect(cache.current()).toBeUndefined();
    expect(options.storage.encryptString).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(cache.current()).toEqual(forgotten);
    expect(exportMemory).toHaveBeenCalledTimes(2);
    expect(options.storage.encryptString).toHaveBeenCalledTimes(1);
  } finally { cache.dispose(); }
});

it('restores the encrypted snapshot only for its account after restart', async () => {
  const options = fixture();
  const original = new VoiceOpeningMemory(options);
  exportMemory.mockResolvedValueOnce(profile);
  original.schedule(0);
  await vi.advanceTimersByTimeAsync(0);
  original.dispose();
  const ciphertext = options.storage.encryptString.mock.results[0].value;
  expect(options.store.get(options.key)).toBe(ciphertext.toString('base64'));
  const restored = new VoiceOpeningMemory(options);
  const other = new VoiceOpeningMemory({ ...options, key: 'account-b' });
  try {
    expect(options.storage.decryptString).toHaveBeenCalledExactlyOnceWith(ciphertext);
    expect(restored.current()).toEqual(profile);
    expect(other.current()).toBeUndefined();
  } finally { restored.dispose(); other.dispose(); }
});

it('discards a late reply when the account has been disposed', async () => {
  const options = fixture();
  const cache = new VoiceOpeningMemory(options);
  let release!: (value: OpeningMemory) => void;
  exportMemory.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  cache.schedule(0);
  await vi.advanceTimersByTimeAsync(0);
  cache.dispose();
  release(profile);
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(cache.current()).toBeUndefined();
  expect(options.store.set).not.toHaveBeenCalled();
  expect(exportMemory).toHaveBeenCalledTimes(1);
});

it('keeps the snapshot in memory when the OS keyring is unavailable', async () => {
  const options = fixture(false);
  const cache = new VoiceOpeningMemory(options);
  exportMemory.mockResolvedValueOnce(profile);
  try {
    cache.schedule(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(cache.current()).toEqual(profile);
    expect(options.store.set).not.toHaveBeenCalled();
    expect(options.storage.encryptString).not.toHaveBeenCalled();
  } finally { cache.dispose(); }
  const next = new VoiceOpeningMemory(options);
  try { expect(next.current()).toBeUndefined(); } finally { next.dispose(); }
});

it('renews a forgotten preference while the app stays open without another dial', async () => {
  const options = fixture();
  const cache = new VoiceOpeningMemory(options);
  exportMemory.mockResolvedValueOnce(profile).mockResolvedValueOnce(forgotten);
  try {
    cache.schedule(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(cache.current()).toEqual(profile);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(cache.current()).toEqual(forgotten);
    expect(exportMemory).toHaveBeenCalledTimes(2);
  } finally { cache.dispose(); }
  const restored = new VoiceOpeningMemory(options);
  try { expect(restored.current()).toEqual(forgotten); } finally { restored.dispose(); }
});

it('recovers after an offline preflight and a busy Heart without another user action', async () => {
  const cache = new VoiceOpeningMemory(fixture());
  exportMemory.mockResolvedValueOnce('unavailable').mockResolvedValueOnce('busy').mockResolvedValueOnce(profile);
  try {
    cache.schedule(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(cache.current()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(cache.current()).toEqual(profile);
    expect(exportMemory).toHaveBeenCalledTimes(3);
  } finally { cache.dispose(); }
});
