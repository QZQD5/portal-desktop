import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { afterTextChat, changesBeingName, VoiceOpeningMemory } from '../desktop/main/voice/opening-memory-cache';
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

it('keeps the confirmed profile while switching from ordinary chat and refreshes only when idle', async () => {
  const options = fixture();
  const onChange = vi.fn();
  let calling = false;
  const cache = new VoiceOpeningMemory({ ...options, onChange, busy: () => calling });
  exportMemory.mockResolvedValueOnce(profile).mockResolvedValueOnce(forgotten);
  try {
    cache.schedule(0);
    await vi.advanceTimersByTimeAsync(0);
    const encrypted = options.store.get(options.key);
    for (const text of [
      '选第二个，周五交。', '你叫什么名字？', '你记得我叫什么吗？', '你的名字是什么？',
      '你叫清河吗', '给文件改名。', '名字好难记，我差点忘掉了。', 'What do you call me?',
    ]) {
      cache.textSent(text);
      cache.schedule(afterTextChat);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(cache.current()).toBe(profile);
    }
    calling = true;
    await vi.advanceTimersByTimeAsync(afterTextChat);
    expect(cache.current()).toBe(profile);
    expect(options.store.get(options.key)).toBe(encrypted);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(exportMemory).toHaveBeenCalledOnce();
    calling = false;
    await vi.advanceTimersByTimeAsync(afterTextChat);
    expect(cache.current()).toBe(forgotten);
    expect(onChange).toHaveBeenCalledTimes(2);
  } finally { cache.dispose(); }
});

it.each([
  '别再叫我旧称呼了。', '以后叫我小陈。', '请忘记我的旧昵称', '删除语音资料里的约定',
  '把我们的关系改成同事', 'Remember that my name is Chen.', 'Stop calling me Joe.',
])('suppresses a withdrawn profile without renaming the Being: %s', async text => {
  const options = fixture();
  const onChange = vi.fn();
  const cache = new VoiceOpeningMemory({ ...options, onChange });
  exportMemory.mockResolvedValueOnce(profile);
  try {
    cache.schedule(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(changesBeingName(text)).toBe(false);
    cache.textSent(text);
    expect(cache.current()).toBeUndefined();
    expect(options.store.get(options.key)).toBeNull();
    expect(onChange).toHaveBeenLastCalledWith(false);
    expect(options.storage.encryptString).toHaveBeenCalledOnce();
  } finally { cache.dispose(); }
});

it.each([
  '以后你叫清河。', '给你换个新名字。', '你不叫阿远', '忘掉你的名字',
  '别再自称小张。', '把你的名字改成清河', 'Your new name is Alice.',
])('withdraws an old self-introduction even without a saved profile: %s', text => {
  const onChange = vi.fn();
  const cache = new VoiceOpeningMemory({ ...fixture(), onChange });
  try {
    cache.textSent(text);
    expect(onChange).toHaveBeenCalledExactlyOnceWith(true);
    expect(cache.current()).toBeUndefined();
  } finally { cache.dispose(); }
});

it('rejects an export started before a correction and coalesces the follow-up refresh', async () => {
  const options = fixture();
  const onChange = vi.fn();
  const cache = new VoiceOpeningMemory({ ...options, onChange });
  let release!: (value: OpeningMemory) => void;
  exportMemory.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
    .mockResolvedValueOnce(forgotten);
  try {
    cache.schedule(0);
    await vi.advanceTimersByTimeAsync(0);
    cache.textSent('请忘记我的名字。');
    release(profile);
    await vi.advanceTimersByTimeAsync(afterTextChat - 1);
    expect(cache.current()).toBeUndefined();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(options.storage.encryptString).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(cache.current()).toBe(forgotten);
    expect(onChange).toHaveBeenCalledTimes(2);
  } finally { cache.dispose(); }
});

it('clears an expired snapshot during a call and still accepts a confirmed renewal for this account', async () => {
  const options = fixture();
  const observed: (OpeningMemory | undefined)[] = [];
  let busy = false;
  const cache: VoiceOpeningMemory = new VoiceOpeningMemory({
    ...options, busy: () => busy, onChange: () => observed.push(cache.current()),
  });
  let release!: (value: OpeningMemory) => void;
  exportMemory.mockResolvedValueOnce(profile)
    .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  try {
    cache.schedule(0);
    await vi.advanceTimersByTimeAsync(0);
    busy = true;
    await vi.advanceTimersByTimeAsync(58 * 60_000);
    busy = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cache.current()).toBe(profile);
    expect(exportMemory).toHaveBeenCalledTimes(2);
    busy = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(observed).toEqual([profile, undefined]);
    expect(options.store.get(options.key)).toBeNull();
    release(forgotten);
    await vi.advanceTimersByTimeAsync(0);
    expect(observed).toEqual([profile, undefined, forgotten]);
    cache.dispose();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(observed).toHaveLength(3);
    expect(cache.current()).toBeUndefined();
  } finally { cache.dispose(); }
});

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
