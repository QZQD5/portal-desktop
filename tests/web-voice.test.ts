import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { installVoiceProxy } from "../web/voice-proxy.mjs";
import { createWebVoice } from "../web/voice";

it("reports an upstream rate limit through the browser relay without redialling", async () => {
  let attempts = 0;
  const upstream = createServer((_request, response) => {
    attempts++;
    response.writeHead(429).end();
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const server = createServer();
  installVoiceProxy(server, `ws://127.0.0.1:${(upstream.address() as AddressInfo).port}/`);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.stubGlobal("location", new URL(origin));
  vi.stubGlobal("WebSocket", class extends WebSocket {
    constructor(url: URL) { super(url, { origin }); }
  });
  const voice = createWebVoice({ endpoint: "https://being.example/willow", api: origin, name: "Willow",
    token: "fixture.voice-token-0001", relaySecret: "" }, "account",
    { scene_id: "scene", scene_meta: { client: "town-web", scene_label: "Scene" } }, () => [], () => undefined);
  try {
    await expect(voice.start("dictation")).rejects.toThrow("HTTP 429");
    expect(attempts).toBe(1);
  } finally {
    voice.dispose();
    vi.unstubAllGlobals();
    await Promise.all([new Promise<void>(resolve => server.close(() => resolve())),
      new Promise<void>(resolve => upstream.close(() => resolve()))]);
  }
});

it("keeps two simultaneous callers' audio and credentials on their own upstream sockets", async () => {
  const provider = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(provider, "listening");
  provider.on("connection", (socket, request) => {
    const being = request.url?.split("/").pop();
    socket.on("message", audio => {
      socket.send(JSON.stringify({ being, token: request.headers.authorization, audio: audio.toString() }));
    });
  });
  const server = createServer();
  installVoiceProxy(server, `ws://127.0.0.1:${(provider.address() as AddressInfo).port}/v1/realtime/`);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const callers = ["willow", "birch"].map(being => ({
    being, token: "fixture.voice-token-" + being,
    socket: new WebSocket(origin.replace("http:", "ws:") + "/v1/realtime/" + being, { origin }),
  }));
  try {
    await Promise.all(callers.map(async ({ token, socket }) => {
      await once(socket, "open");
      const ready = once(socket, "message");
      socket.send(token);
      expect(JSON.parse(String((await ready)[0])).type).toBe("web.voice.ready");
    }));
    for (let frame = 0; frame < 2; frame++) {
      await Promise.all(callers.map(async ({ being, token, socket }) => {
        const reply = once(socket, "message");
        const audio = being + "-pcm-" + frame;
        socket.send(audio);
        expect(JSON.parse(String((await reply)[0]))).toEqual({ being, token: "Bearer " + token, audio });
      }));
    }
  } finally {
    for (const { socket } of callers) socket.terminate();
    for (const socket of provider.clients) socket.terminate();
    await Promise.all([new Promise<void>(resolve => provider.close(() => resolve())),
      new Promise<void>(resolve => server.close(() => resolve()))]);
  }
});

it("authenticates a browser voice connection via its first frame and forwards realtime messages in both directions", async () => {
  const upstream = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(upstream, "listening");
  const server = createServer();
  installVoiceProxy(server, `ws://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1/realtime/`);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const url = origin.replace("http:", "ws:") + "/v1/realtime/willow";
  const client = new WebSocket(url, { origin });
  try {
    const accepted = once(upstream, "connection");
    const ready = once(client, "message");
    await once(client, "open");
    client.send("test.voice-token-0001");
    const [peer, request] = await accepted;
    expect(request.url).toBe("/v1/realtime/willow");
    expect(request.headers.authorization).toBe("Bearer test.voice-token-0001");
    expect(JSON.parse((await ready)[0].toString())).toEqual({ type: "web.voice.ready" });
    const frame = once(peer, "message");
    client.send('{"type":"session.create"}');
    expect((await frame)[0].toString()).toBe('{"type":"session.create"}');
    const response = once(client, "message");
    peer.send('{"type":"session.created"}');
    expect((await response)[0].toString()).toBe('{"type":"session.created"}');
    const closed = once(peer, "close");
    client.close();
    await closed;
    const wrongOrigin = new WebSocket(url, { origin: "https://other.invalid" });
    expect(String((await once(wrongOrigin, "error"))[0])).toContain("403");
    const invalid = new WebSocket(url, { origin });
    await once(invalid, "open");
    const denied = once(invalid, "close");
    invalid.send("bad");
    expect((await denied)[0]).toBe(1008);
  } finally {
    client.terminate();
    for (const peer of upstream.clients) peer.terminate();
    await Promise.all([new Promise<void>(resolve => server.close(() => resolve())),
      new Promise<void>(resolve => upstream.close(() => resolve()))]);
  }
});

function stubBrowserVoice(onPacket: (event: { type: string; items?: { role: string; content: { text: string }[] }[] }) => void) {
  let deliver!: (event: object) => void;
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) });
  vi.stubGlobal("location", new URL("http://localhost:4174"));
  vi.stubGlobal("WebSocket", class {
    bufferedAmount = 0;
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor() {
      deliver = event => this.onmessage?.({ data: JSON.stringify(event) });
      queueMicrotask(() => this.onopen?.());
    }
    send(text: string) {
      if (text.startsWith("fixture.voice-token")) { deliver({ type: "web.voice.ready" }); return; }
      const event = JSON.parse(text);
      if (event.type === "session.create") queueMicrotask(() => deliver({ type: "session.created" }));
      onPacket(event);
    }
    close() {}
  });
  return (event: object) => deliver(event);
}

it("keeps a dictated draft out of conversation history and only allows one microphone session", async () => {
  const packets: string[] = [], events: string[] = [];
  const deliver = stubBrowserVoice(event => packets.push(event.type));
  const history = vi.fn(() => []);
  const voice = createWebVoice({ endpoint: "https://example.test/willow", api: "http://localhost:4174/loom-api",
    token: "fixture.voice-token", name: "willow", relaySecret: "" }, "account", {
    scene_id: "scene-a", scene_meta: { client: "town-web", scene_label: "Scene" },
  }, history, () => undefined);
  voice.onEvent(event => events.push(event.type));
  try {
    await voice.start("dictation");
    await expect(voice.start()).rejects.toThrow("请先结束");
    const text = voice.finishDictation();
    deliver({ type: "conversation.item.input_audio_transcription.completed", item_id: "turn", transcript: "待编辑的草稿" });
    expect(await text).toBe("待编辑的草稿");
    expect(history).not.toHaveBeenCalled();
    expect(voice.historyRows()).toEqual([]);
    expect(events).not.toContain("task.snapshot");
    expect(packets).not.toContain("response.create");

    await voice.stop();
    await voice.start();
    expect(history).toHaveBeenCalledTimes(1);
    expect(events).toContain("task.snapshot");
    await expect(voice.start("dictation")).rejects.toThrow("请先结束");
  } finally {
    voice.dispose();
    vi.unstubAllGlobals();
  }
});

it("keeps a delayed voice stop bound to the original typed stream and submission", async () => {
  let result: { status: string } | undefined;
  const deliver = stubBrowserVoice(event => {
    if (event.items?.[0].role === "tool") result = JSON.parse(event.items[0].content[0].text);
  });
  let resolveActive!: (response: Response) => void, order = 1;
  const requests = vi.fn(() => new Promise<Response>(resolve => { resolveActive = resolve; }));
  vi.stubGlobal("fetch", requests);
  const voice = createWebVoice({ endpoint: "https://example.test/willow", api: "http://localhost:4174/loom-api",
    token: "fixture.voice-token", name: "willow", relaySecret: "" }, "account", {
    scene_id: "scene-a", scene_meta: { client: "town-web", scene_label: "Scene" },
  }, () => [], () => ({ stream_id: "original", scene_id: "scene-a", status: "running", order }));
  try {
    await voice.start();
    deliver({ type: "conversation.item.input_audio_transcription.completed", item_id: "turn", transcript: "停止" });
    deliver({ type: "response.function_call_arguments.done", call_id: "stop", name: "cancel_agent_task", arguments: {} });
    await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(1));
    order++;
    resolveActive(Response.json({ stream_id: "original", scene_id: "scene-a" }));
    await vi.waitFor(() => expect(result?.status).toBe("error"));
    expect(requests).toHaveBeenCalledTimes(1);
  } finally {
    voice.dispose();
    vi.unstubAllGlobals();
  }
});

it("restores an unsent call only when its original Being and scene reopen", async () => {
  const deliver = stubBrowserVoice(() => {});
  const calls: { url: string; authorization: string | null; scene: string; message: string }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/api/stream/active")) return new Response(null, { status: 204 });
    const body = JSON.parse(String(init.body));
    calls.push({ url, authorization: new Headers(init.headers).get("Authorization"), scene: body.scene_id, message: body.message });
    return new Response('event: content_block_delta\ndata: {"delta":{"text":"已处理"}}\n\nevent: message_stop\ndata: {}\n\n',
      { headers: { "Content-Type": "text/event-stream" } });
  });
  const open = (being: string, scene: string) => createWebVoice({ endpoint: "https://example.test/" + being,
    api: "http://localhost:4174/" + being, token: "fixture.voice-token-" + being, name: being, relaySecret: "" }, being,
    { scene_id: scene, scene_meta: { client: "town-web", scene_label: scene } },
    () => [{ role: "user", content: "上次聊过" }, { role: "assistant", content: "之前的回答" }], () => undefined);
  const original = open("willow", "scene-a");
  let switched: ReturnType<typeof createWebVoice> | undefined, reopened: ReturnType<typeof createWebVoice> | undefined;
  try {
    await original.start();
    deliver({ type: "conversation.item.input_audio_transcription.completed", item_id: "t", transcript: "晚餐吃什么？" });
    deliver({ type: "response.created", response: { id: "r" } });
    deliver({ type: "response.output_text.done", response_id: "r", text: "今晚可以吃面。" });
    deliver({ type: "response.done", response_id: "r" });
    expect(calls).toEqual([]);
    original.dispose();
    switched = open("birch", "scene-a");
    await switched.start();
    expect(calls).toEqual([]);
    switched.dispose();
    switched = open("willow", "scene-b");
    await switched.start();
    expect(calls).toEqual([]);
    switched.dispose();
    reopened = open("willow", "scene-a");
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatchObject({ url: "http://localhost:4174/willow/api/chat/stream",
      authorization: "Bearer fixture.voice-token-willow", scene: "scene-a" });
    expect(calls[0].message).toContain("晚餐吃什么？");
    expect(calls[0].message).toContain("今晚可以吃面。");
    expect(calls[0].message).not.toContain("上次聊过");
  } finally {
    original.dispose();
    switched?.dispose();
    reopened?.dispose();
    vi.unstubAllGlobals();
  }
});
