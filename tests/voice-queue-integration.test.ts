import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { parseConnection } from '../desktop/main/chat/connection';
import { NativeHistory } from '../desktop/main/chat/native-history';
import { VoiceGateway } from '../desktop/main/voice/gateway';
import { pendingCallMemoryKey } from '../desktop/shared/voice-tasks';

const first = { scene_id: 'a', scene_meta: { scene_label: 'First', client: 'desktop' } };
const second = { ...first, scene_id: 'b' };
const scenes = [first, second];
const idle = () => new Response(null, { status: 204 });
const headers = { 'Content-Type': 'text/event-stream' };
const answer = (text: string) =>
  new TextEncoder().encode(
    'event: content_block_delta\ndata: ' +
      JSON.stringify({ delta: { text } }) +
      '\n\nevent: message_stop\ndata: {}\n\n',
  );

// Simulate a restart with durable pending work, without exposing the gateway's private queue.
function fixture(request: typeof fetch, other?: 'job' | 'review') {
  const directory = mkdtempSync(path.join(tmpdir(), 'voice-stream-'));
  const connections = ['original', 'other'].map((name) =>
    parseConnection(`http://127.0.0.1/${name}/?token=fixture-${name}`),
  );
  for (const connection of connections) {
    const db = new NativeHistory(directory, connection.endpoint, scenes);
    const scope = createHash('sha256').update(connection.token).digest('hex') + ':';
    const key = 'native-voice-tasks:';
    try {
      for (const scene of other === 'job' ? scenes : [first]) {
        const id = scene.scene_id;
        db.set(key + scope + id, [
          {
            id,
            turnId: 'turn-' + id,
            scene,
            objective: id,
            message: id,
            createdAt: 100,
            status: 'queued',
            activity: [],
            result: '',
          },
        ]);
      }
      if (other === 'review') {
        db.set(key + JSON.stringify([scope + second.scene_id, pendingCallMemoryKey]), [
          { id: 'review', transcript: [{ role: 'user', content: '你好' }] },
        ]);
      }
    } finally {
      db.db.close();
    }
  }
  let connection = connections[0];
  vi.useFakeTimers();
  vi.stubGlobal('fetch', request);
  const gateway = new VoiceGateway({
    directory,
    resources: directory,
    packaged: false,
    env: {},
    binding: () => ({ connection, scene: second }),
    scenes: () => scenes,
    canPrepareOpeningMemory: () => false,
    emit() {},
  });
  return {
    gateway,
    endpoint: connection.endpoint,
    switchBeing() {
      connection = connections[1];
    },
    async close() {
      await gateway.shutdown();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(['job', 'review'] as const)(
  'submits the next scene’s %s only after the voice stream releases this Being',
  async (kind) => {
    const posts: string[] = [];
    let finish!: () => void;
    const f = fixture(async (_url, init) => {
      if (init?.method !== 'POST') return idle();
      const { scene_id } = JSON.parse(String(init.body));
      posts.push(scene_id);
      if (scene_id === 'b') return new Response(answer('second result'), { headers });
      return new Response(
        new ReadableStream({
          start(controller) {
            finish = () => {
              controller.enqueue(answer('first result'));
              controller.close();
            };
          },
        }),
        { headers },
      );
    }, kind);
    try {
      await f.gateway.ensure();
      await vi.advanceTimersByTimeAsync(100);
      expect(posts).toEqual(['a']);
      finish();
      await vi.advanceTimersByTimeAsync(100);
      expect(posts).toEqual(['a', 'b']);
    } finally {
      await f.close();
    }
  },
);

it('holds a voice submission when a typed turn in another scene starts during the upstream idle probe', async () => {
  const posts: string[] = [];
  let finishText!: () => void, releaseProbe!: () => void, releaseHeaders!: () => void;
  const probe = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });
  const opening = new Promise<void>((resolve) => {
    releaseHeaders = resolve;
  });
  const f = fixture(async (_url, init) => {
    if (init?.method !== 'POST') {
      await probe;
      return idle();
    }
    const { scene_id } = JSON.parse(String(init.body));
    posts.push(scene_id);
    if (scene_id === 'a') return new Response(answer('spoken'), { headers });
    await opening;
    return new Response(
      new ReadableStream({
        start(controller) {
          finishText = () => {
            controller.enqueue(answer('typed'));
            controller.close();
          };
        },
      }),
      { headers },
    );
  });
  try {
    await f.gateway.ensure();
    await vi.advanceTimersByTimeAsync(0);
    const sending = f.gateway.fetchChat(f.endpoint + '/api/chat/stream', {
      method: 'POST',
      body: JSON.stringify({ ...second, message: '文字问题' }),
    });
    await vi.advanceTimersByTimeAsync(0);
    releaseProbe();
    await vi.advanceTimersByTimeAsync(1100);
    expect(posts).toEqual(['b']);
    releaseHeaders();
    const text = await sending;
    await vi.advanceTimersByTimeAsync(1100);
    expect(posts).toEqual(['b']);
    finishText();
    expect(await text.text()).toContain('typed');
    await vi.advanceTimersByTimeAsync(1500);
    expect(posts).toEqual(['b', 'a']);
  } finally {
    await f.close();
  }
});

it('does not block a new Being or submit old pending work if the original idle probe returns late', async () => {
  const posts: string[] = [];
  let releaseOld!: () => void;
  const old = new Promise<void>((resolve) => {
    releaseOld = resolve;
  });
  const f = fixture(async (url, init) => {
    const route = new URL(String(url)).pathname;
    if (init?.method !== 'POST') {
      if (route.startsWith('/original/')) await old;
      return idle();
    }
    posts.push(route);
    return new Response(answer('done'), { headers });
  }, 'job');
  try {
    await f.gateway.ensure();
    await vi.advanceTimersByTimeAsync(0);
    f.switchBeing();
    await f.gateway.ensure();
    await vi.advanceTimersByTimeAsync(100);
    expect(posts).toEqual(['/other/api/chat/stream', '/other/api/chat/stream']);
    releaseOld();
    await vi.advanceTimersByTimeAsync(100);
    expect(posts).toHaveLength(2);
  } finally {
    await f.close();
  }
});
