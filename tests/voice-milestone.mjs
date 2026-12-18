// Real Electron capture, local Silero and playback, against loopback Being and voice fixtures.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { builtinModules } from 'node:module';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import path from 'node:path';
import { build } from 'esbuild';
import { createServer as viteServer, build as viteBuild } from 'vite';
import { WebSocketServer } from 'ws';
import { launchDesktop } from './support/electron-lifecycle.mjs';

const root = path.resolve('test-results/voice-milestone');
await mkdir(root, { recursive: true });
const profile = await mkdtemp(path.join(tmpdir(), 'portal-voice-'));
const external = process.argv.includes('--external');
const chatUrl = 'beings://chat/api/chat/stream';
let manual;
async function startManual(port = 0) {
  const gatewayRoot = process.env.PORTAL_DESKTOP_GATEWAY_ROOT || path.resolve('audio-agent-gateway');
  const python = process.env.PORTAL_DESKTOP_GATEWAY_PYTHON || path.join(gatewayRoot, '.venv',
    process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  const child = spawn(python,
    ['-u', '-m', 'gateway', '--dev', '--port', String(port), '--data-dir', path.join(profile, 'gateway')],
    { cwd: gatewayRoot, windowsHide: true, stdio: 'pipe',
      env: { ...process.env, PYTHONUTF8: '1', DOUBAO_API_KEY: 'voice-test-key' } });
  manual = child;
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout });
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Manual Gateway startup timed out')), 60000);
      const fail = error => { clearTimeout(timer); reject(error); };
      child.once('error', fail);
      child.once('exit', code => fail(new Error('Manual Gateway exited: ' + code)));
      lines.on('line', line => {
        try {
          const event = JSON.parse(line);
          if (event.type === 'gateway.ready') { clearTimeout(timer); resolve(event.origin); }
        } catch { /* Non-control output. */ }
      });
    });
  } finally { lines.close(); }
}
async function stopManual() {
  if (manual && manual.exitCode === null && manual.signalCode === null) {
    const exited = once(manual, 'exit'); manual.kill(); await exited;
  }
}
const requests = [], speech = [], cancelledResponses = [], stoppedTasks = [], textUpdates = [];
const ttsByResponse = new Map();
const taskQuestion = '杭州今天天气怎么样？';
const taskReply = external ? '任务已经由 Being 完成。' :
  '杭州今天小雨。\n\n- **气温**：12~17℃\n- 下午带伞。\n\n来源：[气象台](https://example.org/weather)';
const spokenReply = external ? taskReply : '杭州今天小雨。气温：12至17℃。下午带伞。';
let mode = 'hello', needTurn = false, audioInputs = 0, heldResponse = '', lateResponseId = '', lastInputReplyId = '';
const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost');
  assert.equal(url.searchParams.get('token'), 'heart-test-key');
  if (url.pathname.endsWith('/api/status')) { response.setHeader('Content-Type', 'application/json'); response.end('{"being_name":"Fixture"}'); return; }
  if (url.pathname.endsWith('/api/stream/active')) { response.writeHead(204); response.end(); return; }
  if (url.pathname.endsWith('/api/stop')) { stoppedTasks.push(url.pathname); response.writeHead(200).end('{"ok":true}'); return; }
  if (url.pathname.endsWith('/api/chat/stream')) {
    let body = ''; for await (const chunk of request) body += chunk;
    const submission = JSON.parse(body);
    requests.push(submission);
    server.emit('fixture-chat-request', submission);
    if (submission.message.startsWith('拒绝本次发送')) {
      response.writeHead(422, { 'Content-Type': 'text/plain; charset=utf-8' }).end('fixture: 请求未受理');
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    const text = submission.message.startsWith(taskQuestion) ? taskReply : '任务已经由 Being 完成。';
    for (const [event, data] of [['meta', { stream_id: 'fixture-task' }], ['tool_use', { name: 'fixture' }],
      ['content_block_delta', { delta: { text } }], ['message_stop', {}]]) response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    response.end(); return;
  }
  response.writeHead(404); response.end();
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const endpoint = `http://127.0.0.1:${server.address().port}/fixture`;
const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
let holdHandshake = false;
await new Promise(resolve => wss.once('listening', resolve));
wss.on('connection', ws => {
  let current = '', waiting = false;
  const send = value => { if (ws.readyState === 1) ws.send(JSON.stringify(value)); };
  const finish = text => {
    speech.push(text);
    send({ type: 'response.output_text.delta', response_id: current, text });
    send({ type: 'response.output_text.done', response_id: current, text });
    // Deliver a long Being result faster than playback, as real TTS does.
    const long = text === spokenReply || text === '任务已经由 Being 完成。';
    for (let i = 0; i < (long ? 40 : 1); i++)
      send({ type: 'response.output_audio.delta', response_id: current, audio: Buffer.alloc(long ? 48000 : 9600).toString('base64') });
    send({ type: 'response.output_audio.done', response_id: current });
    send({ type: 'response.done', response: { usage: { total_tokens: 1 } } }); current = '';
  };
  ws.on('message', raw => {
    const event = JSON.parse(raw);
    if (event.type === 'conversation.item.create') {
      event.items?.forEach((item, index) => {
        if (item.role === 'user' && item.content[0].text === 'hello') wss.emit('fixture-history');
        if (item.role === 'user' && item.content[0].text === '文字打断') textUpdates.push(event.items.slice(index, index + 2));
      });
    }
    if (!holdHandshake && (event.type === 'session.create' || event.type === 'session.update')) send({ type: event.type === 'session.create' ? 'session.created' : 'session.updated' });
    if (event.type === 'input_audio_buffer.append') {
      audioInputs++;
      if (needTurn) {
        needTurn = false; const text = mode, item = crypto.randomUUID();
        send({ type: 'conversation.item.input_audio_transcription.started', item_id: item });
        setTimeout(() => {
          send({ type: 'conversation.item.input_audio_transcription.completed', item_id: item, text });
          wss.emit('fixture-transcribed', text);
          if (lateResponseId) {
            const tail = { type: 'response.output_audio.delta', audio: Buffer.alloc(9600).toString('base64') };
            send({ ...tail, response_id: lateResponseId });
            send(tail);
            lateResponseId = '';
          }
          current = crypto.randomUUID(); lastInputReplyId = current;
          send({ type: 'response.output_audio.started', response_id: current });
          if (text === taskQuestion) {
            waiting = true;
            send({ type: 'response.function_call_arguments.done', response_id: current, items: [{ name: 'spawn_thinking', call_id: crypto.randomUUID(), arguments: JSON.stringify({ objective: taskQuestion }) }] });
          } else if (text === 'hold') {
            heldResponse = current;
            send({ type: 'response.output_text.delta', response_id: current, text: '正在播报长回复' });
            send({ type: 'response.output_audio.delta', response_id: current, audio: Buffer.alloc(24000 * 2 * 10).toString('base64') });
          } else if (text === '嗯，拜拜。') finish('好呀，回头见！');
          else finish(text === 'hello' ? '你好，实时语音已经连接。' : '收到你的问题：' + text + '。');
        }, 80);
      }
    }
    if (event.type === 'conversation.item.create' && waiting && event.items?.some(item => item.role === 'tool')) { waiting = false; finish('已经交给 Being。'); }
    if (event.type === 'speech_text_buffer.commit') {
      current = crypto.randomUUID();
      ttsByResponse.set(current, event.text);
      send({ type: 'response.output_audio.started', response_id: current });
      finish(event.text);
    }
    if (event.type === 'response.cancel' && current) {
      cancelledResponses.push(current);
      send({ type: 'response.canceled', response_id: current });
      send({ type: 'response.output_audio.delta', response_id: current, audio: Buffer.alloc(9600).toString('base64') });
      current = ''; waiting = false;
    }
  });
});
// Exercise production bundling, including ws's optional-native-module handling.
await viteBuild({ configFile: 'vite.main.config.ts',
  resolve: { conditions: ['node'], mainFields: ['module', 'jsnext:main', 'jsnext'] },
  build: { outDir: root, emptyOutDir: false, copyPublicDir: false,
    rollupOptions: { external: builtinModules.flatMap(name => [name, 'node:' + name]) },
    lib: { entry: 'desktop/main/voice/gateway.ts', formats: ['cjs'], fileName: () => 'gateway.cjs' } } });
await build({ entryPoints: ['desktop/main/app/protocol.ts'], outfile: path.join(root, 'protocol.cjs'), bundle: true, platform: 'node', format: 'cjs', external: ['electron'] });
await build({ entryPoints: ['desktop/main/app/call-window.ts'], outfile: path.join(root, 'call-window.cjs'), bundle: true, platform: 'node', format: 'cjs', external: ['electron'] });
await build({ entryPoints: ['desktop/main/chat/proxy.ts'], outfile: path.join(root, 'proxy.cjs'), bundle: true, platform: 'node', format: 'cjs' });
await build({ entryPoints: ['desktop/preload/preload.ts'],
  outfile: path.join(root, 'text-preload.cjs'), bundle: true, platform: 'node', format: 'cjs', external: ['electron'] });
// The desktop shell hosts the chat directly. Exercise its real cross-origin transport.
await writeFile(path.join(root, 'index.html'), `<!doctype html><html lang="zh-CN"><meta charset="UTF-8"><div id="root"></div><script type="module">
import React from 'react';
import {createRoot} from 'react-dom/client';
import {createChatTransport} from '/desktop/renderer/chat/runtime/transport.ts';
import {createStreamScheduler} from '/desktop/renderer/chat/runtime/scheduler.ts';
import {useVoice} from '/desktop/renderer/voice/use-voice.ts';
import {VoiceActivity,VoiceControl} from '/desktop/renderer/voice/control.tsx';
import {VoiceCall} from '/desktop/renderer/app/components/voice-call.tsx';
import {VoiceCallRecord} from '/desktop/renderer/chat/components/voice-call-record.tsx';
import '/desktop/renderer/app/styles.scss';
import '/desktop/renderer/voice/_control.scss';
const lifetime = new AbortController();
const chat = createChatTransport({
  desktop: true,
  currentScene: { sceneId: 'fixture-scene' },
  params: new URLSearchParams({ history_scope: '${endpoint}' }),
}, {
  beforeSend: ${external} ? undefined : async (text, {sceneId, requestId}) => ({
    prepared: await window.beings.prepareChatScene('${endpoint}', sceneId, requestId, text),
    complete() {},
  }),
}, lifetime.signal, createStreamScheduler(lifetime.signal));
window.sendText = async (text, id) => {
  const response = await chat.fetch(chat.apiUrl('/api/chat/stream'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: text, client_request_id: id }),
  });
  window.textResult = await response.text();
};
function Fixture(){
  const voice=useVoice(window.beings.voice,'fixture',true,'fixture-scene',(text,scene)=>{window.dictated={text,scene}}, !${external});
  const [call, showCall] = React.useState();
  window.showCall = showCall;
  window.voiceState=voice.state;
  return React.createElement('div',{id:'input-area',style:{position:'absolute',bottom:30,left:60,right:60}},
    React.createElement('button',{onClick:()=>window.sendText('文字打断','interrupt-once')},'发送文字打断'),
    call && React.createElement(VoiceCallRecord,{call, endpoint:'${endpoint}',sceneId:'fixture-scene',name:'Alice'}),
    voice.state?.call && React.createElement(VoiceCall,{...voice,name:'Alice',beingId:'fixture',callWindow:window.beings.voice.callWindow}),
    React.createElement(VoiceActivity,voice),
    React.createElement('div',{id:'input-row',style:{display:'grid',position:'relative'}},React.createElement(VoiceControl,voice)));
}
createRoot(document.getElementById('root')).render(React.createElement(Fixture));
</script></html>`);
const vite = await viteServer({ configFile: false, root: process.cwd(), server: { host: '127.0.0.1', port: 0, hmr:false, watch:null },
  optimizeDeps: { entries: [path.join(root, 'index.html')], include: ['react', 'react-dom/client', 'react/jsx-runtime', 'onnxruntime-web/wasm'] }, esbuild: { jsx: 'automatic' } });
await vite.listen();
const url = vite.resolvedUrls.local[0] + 'test-results/voice-milestone/index.html';
await writeFile(path.join(root, 'main.cjs'), `const {app,BrowserWindow,ipcMain,protocol}=require('electron');
app.setPath('userData',process.env.PORTAL_DESKTOP_USER_DATA);
protocol.registerSchemesAsPrivileged([{scheme:'beings',privileges:{standard:true,secure:true,supportFetchAPI:true,corsEnabled:true,stream:true}}]);
const {VoiceGateway}=require('./gateway.cjs'); const {configureLocalSession,registerLocalProtocol}=require('./protocol.cjs'); const {ChatProxy}=require('./proxy.cjs');
app.whenReady().then(async()=>{
 const w=new BrowserWindow({show:false,width:900,height:650,webPreferences:{preload:require('node:path').join(__dirname,'text-preload.cjs'),contextIsolation:true,sandbox:true,additionalArguments:${JSON.stringify(external ? ['--portal-external-voice-gateway'] : [])}}});
 const voice=new VoiceGateway({directory:app.getPath('userData'),resources:${JSON.stringify(path.resolve('resources'))},packaged:false,
 binding:()=>({connection:{endpoint:'${endpoint}',token:'heart-test-key'},scene:{scene_id:'fixture-scene',scene_meta:{client:'desktop',scene_label:'Fixture'}}}),emit:e=>{if(!w.isDestroyed()) w.webContents.send('beings:voice-event',e)}});
 const chat=new ChatProxy(()=>({endpoint:'${endpoint}',token:'heart-test-key'}),(url,init)=>voice.fetchChat(url,init),()=>({scene_id:'fixture-scene',scene_meta:{client:'desktop',scene_label:'Fixture'}}));
 const {floatingCallWindow,requestCallWindow}=require('./call-window.cjs');
 const openCall=floatingCallWindow(w);
 w.webContents.setWindowOpenHandler(details=>openCall(details)??{action:'deny'});
 ipcMain.handle('beings:voice-call-window',(_e,action)=>voice.inCall?requestCallWindow(w,action):undefined);
 chat.localHistory = (route, init) => voice.request(route, init);
 if (!${external}) chat.voiceContext = (endpoint, sceneId) => voice.voiceContext(endpoint, sceneId, { interruptForText: true });
 ipcMain.handle('beings:prepare-chat-scene',(_e,...args)=>chat.prepareChatScene(...args));
 const shellURL = () => ${JSON.stringify(url)};
 registerLocalProtocol(__dirname, chat, {shellURL});
 configureLocalSession(shellURL);
 for(const [name,fn] of Object.entries({'start':mode=>voice.start(mode),'finish-dictation':()=>voice.finishDictation(),'stop':()=>voice.disconnect(),'send':e=>(globalThis.blockMicrophone && e.type==='input_audio_buffer.append') ? false : voice.send(e)})) ipcMain.handle('beings:voice-'+name,(_e,...args)=>fn(...args));
 let quitting=false; app.on('before-quit',e=>{if(!quitting){e.preventDefault();quitting=true;voice.shutdown().finally(()=>app.quit());}});
 await w.loadURL(${JSON.stringify(url)});
});`);
let app;
try {
  const origin = external ? await startManual() : '';
  app = await launchDesktop({ ...(process.env.PORTAL_DESKTOP_ELECTRON_EXECUTABLE ? { executablePath: process.env.PORTAL_DESKTOP_ELECTRON_EXECUTABLE } : {}), args: [path.join(root, 'main.cjs'), '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
    env: { ...process.env, PORTAL_DESKTOP_USER_DATA: profile, PORTAL_DESKTOP_VOICE_PROVIDER_URL: `ws://127.0.0.1:${wss.address().port}`,
      PORTAL_DESKTOP_GATEWAY_URL: origin, DOUBAO_API_KEY: external ? '' : 'voice-test-key' } });
  const page = await app.firstWindow();
  const speechFixture = await readFile('audio-agent-gateway/tests/fixtures/speech-stop.pcm');
  const probe = Buffer.concat([Buffer.alloc(32768), speechFixture, Buffer.alloc(32768)]);
  const frames = await page.evaluate(async audio => {
    const { ActivityDetector } = await import('/desktop/renderer/voice/activity.ts');
    const detector = new ActivityDetector(), pcm = atob(audio), frames = [];
    try {
      for (let i = 0; i + 1024 <= pcm.length; i += 1024) {
        const frame = await detector.analyze(btoa(pcm.slice(i, i + 1024)), i === 0);
        frames.push([frame.started, frame.speaking, frame.barge, frame.quietFrames]);
      }
      return frames;
    } finally { detector.close(); }
  }, probe.toString('base64'));
  // Golden decisions from the original Python Silero detector over the same 88 complete frames.
  assert.equal(frames.length, 88);
  assert.equal(createHash('sha256').update(JSON.stringify(frames)).digest('hex'),
    'a15e0fe772930b4ea10cf6e0d3ab01c28433552b525cbbb762138760340e5b05');
  const waitForReply = (text, timeout) => page.waitForFunction(expected =>
    window.voiceState.presentation?.messages.some(row => row.visible && row.text.includes(expected)), text, { timeout });
  const waitForGreeting = async (eventOffset, speechOffset) => {
    const played = await page.waitForFunction(from => {
      const events = window.voiceEvents.slice(from);
      const ready = events.findIndex(e => e.type === 'voice.ready');
      if (ready < 0) return;
      return events.slice(ready + 1).find(e => e.type === 'playback.ended' &&
        e.origin === 'announcement' && !e.taskIds?.length && e.playedMs > 0 &&
        window.audioStartsByResponse[e.responseId] > 0)?.responseId;
    }, eventOffset, { timeout: 10000 });
    const text = ttsByResponse.get(await played.jsonValue());
    assert.ok(text?.trim() && [...text].length <= 28, 'Play a short greeting through TTS after answering');
    assert.match(text, /^(嗨|哈喽|喂，你好|早上好|下午好|晚上好)/, 'Greet the caller before asking them to speak');
    assert.equal(await page.evaluate(() => window.ringOverlap), false, 'Dialing never overlaps speech');
    assert.deepEqual(speech.slice(speechOffset), [text], 'One greeting before the caller speaks');
    return text;
  };
  await page.evaluate(() => {
    window.audioStops = 0; window.audioStarted = 0; window.activeAudio = new Set();
    window.rings = []; window.ringOverlap = false;
    window.voiceEvents = []; window.audioStartsByResponse = {}; window.startsAtCancel = {};
    window.beings.voice.onEvent(event => {
      window.voiceEvents.push(event);
      const ring = window.rings.at(-1);
      if (ring && event.type === 'desktop.voice' && event.state === 'ready')
        ring.pickupMs ??= performance.now() - ring.dialed;
      if (event.type === 'audio.delta' || event.type === 'audio.done') window.lastAudioResponse = event.responseId;
      if (event.type === 'playback.cancelled' && event.responseId)
        window.startsAtCancel[event.responseId] = window.audioStartsByResponse[event.responseId] || 0;
    });
    const start = AudioBufferSourceNode.prototype.start, stop = AudioBufferSourceNode.prototype.stop;
    AudioBufferSourceNode.prototype.start = function (...args) {
      if (this.loop) {
        this.dialed = performance.now();
        window.rings.push(this);
        return start.apply(this, args);
      }
      const ring = window.rings.at(-1);
      if (ring?.context === this.context && !(ring.stopsAt <= (args[0] ?? this.context.currentTime)))
        window.ringOverlap = true;
      window.audioStarted++;
      this.voiceResponseId = window.lastAudioResponse;
      this.voiceStartTime = args[0] ?? this.context.currentTime;
      window.audioStartsByResponse[this.voiceResponseId] = (window.audioStartsByResponse[this.voiceResponseId] || 0) + 1;
      window.activeAudio.add(this); this.addEventListener('ended', () => window.activeAudio.delete(this));
      return start.apply(this, args);
    };
    AudioBufferSourceNode.prototype.stop = function (...args) {
      if (this.loop) {
        this.stopsAt = args[0] ?? this.context.currentTime;
        return stop.apply(this, args);
      }
      window.audioStops++; window.activeAudio.delete(this); return stop.apply(this, args);
    };
  });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  assert.equal(await page.getByRole('button', { name: '语音设置' }).count(), 0);
  assert.equal(await page.locator('input[type=password]').count(), 0);
  if (!external) {
    assert.equal(wss.clients.size, 0);
    await page.getByRole('button', { name: '开始听写' }).click();
    await page.waitForFunction(() => window.voiceState.dictation === 'recording' && window.voiceState.microphone === 'ready');
    mode = '桌面听写'; needTurn = true;
    await once(wss, 'fixture-transcribed', { signal: AbortSignal.timeout(10000) });
    await page.getByRole('button', { name: '完成听写' }).click();
    await page.waitForFunction(() => window.dictated?.text === '桌面听写');
    assert.equal(await page.evaluate(() => window.dictated.scene), 'fixture-scene');
    assert.equal(await page.evaluate(() => window.audioStarted), 0);
    assert.equal(await page.evaluate(() => window.rings.length), 0);
    assert.equal(requests.length, 0);
    mode = 'hello';
    console.log('PASS: On first launch native dictation returns a transcript without first placing a call.');
    holdHandshake = true;
    const pending = once(wss,'connection',{signal:AbortSignal.timeout(10000)});
    await page.getByRole('button',{name:'开启语音通话'}).click();
    const [dial] = await pending;
    const closed = once(dial,'close',{signal:AbortSignal.timeout(10000)});
    await page.getByText('正在呼叫…',{exact:true}).waitFor();
    const dialing = page.getByRole('dialog', {name:'语音通话'});
    assert.equal(await dialing.locator('time').count(),0);
    await page.waitForFunction(() => {
      const [ring] = window.rings;
      return ring && ring.context.currentTime > ring.buffer.duration && ring.stopsAt === undefined;
    }, undefined, { timeout: 8000 });
    await dialing.screenshot({path:path.join(root,'dialing.png')});
    await page.getByRole('button',{name:'取消连接'}).click();
    await closed;
    await page.waitForFunction(() => window.rings[0].context.state === 'closed');
    assert.equal(await page.evaluate(() => window.rings.length), 1);
    holdHandshake = false;
    assert.equal(await page.evaluate(()=>window.voiceEvents.some(e=>e.type==='call.saved')),false);
    assert.equal(requests.length,0);
    console.log('PASS: Cancelling an unanswered call closes the socket without a timer, record or review.');
  }
  const framesBeforeCall = audioInputs;
  const speechBeforeCall = speech.length;
  const eventsBeforeCall = await page.evaluate(() => window.voiceEvents.length);
  const callReadyBefore = await page.evaluate(() => window.voiceEvents.filter(e => e.type==='voice.ready').length);
  await page.evaluate(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const ring = window.rings.at(-1);
      if (ring) ring.microphoneMs ??= performance.now() - ring.dialed;
      throw new DOMException('Fixture has no microphone', 'NotFoundError');
    };
  });
  await page.getByRole('button', { name: '开启语音通话' }).click();
  await page.getByText('麦克风暂不可用，正在重试…', { exact: true }).waitFor({ timeout: 60000 });
  await page.getByText('麦克风不可用，请检查输入设备', { exact: true }).waitFor();
  assert.equal(audioInputs, framesBeforeCall);
  if (!external) {
    const call = page.getByRole('dialog', { name: '语音通话' });
    await call.getByText('Alice', { exact: true }).waitFor();
    assert.equal(await call.getByRole('button', { name: '实时字幕' }).getAttribute('aria-pressed'), 'false');
    assert.equal(speech.length, speechBeforeCall, 'Wait for a working microphone before greeting');
  }
  await page.evaluate(() => {
    delete navigator.mediaDevices.getUserMedia;
    navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
  });
  await page.getByText('正在聆听', { exact: true }).waitFor({ timeout: 60000 });
  if (!external) {
    const [original] = wss.clients;
    const greeting = await waitForGreeting(eventsBeforeCall, speechBeforeCall);
    assert.equal(await page.evaluate(() => window.rings.length), 2);
    const timing = await page.evaluate(() => {
      const {pickupMs, microphoneMs} = window.rings.at(-1);
      return {pickupMs, microphoneMs};
    });
    assert.ok(timing.pickupMs >= 5000 && timing.microphoneMs >= 5000, JSON.stringify(timing));
    console.log('PASS: Five-second ringback ends before microphone capture and greeting.', timing);
    const call = page.getByRole('dialog', {name:'语音通话'});
    const verifyLayout = () => call.evaluate(dialog => {
      const title = dialog.querySelector('h2');
      const box = dialog.getBoundingClientRect();
      return title.scrollHeight <= title.clientHeight + 1 && box.top >= 0 && box.left >= 0 &&
        box.bottom <= innerHeight && box.right <= innerWidth && dialog.scrollHeight <= dialog.clientHeight+1;
    });
    assert.ok(await verifyLayout(), 'The full name and all controls fit inside the call surface');
    await call.screenshot({ path:path.join(root,'connected.png') });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(320,460));
    await page.waitForFunction(()=>innerWidth===320);
    assert.ok(await verifyLayout(), 'Narrow call view has room for the full name and controls');
    await call.screenshot({path:path.join(root,'narrow.png')});
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(900,720));
    await page.waitForFunction(()=>innerWidth===900);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.getByRole('button', { name: '实时字幕' }).click();
    await call.getByText('Alice ' + greeting, { exact: true }).waitFor();
    // The fixture starts hidden. Deliver the same blur event as an app switch.
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    assert.deepEqual(speech.slice(speechBeforeCall), [greeting]);
    assert.equal(requests.length,0);
    await app.evaluate(() => { globalThis.blockMicrophone = true; });
    await page.getByText('收音暂缓，正在发送已录音频…', { exact: true }).waitFor({ timeout: 20000 });
    await app.evaluate(() => { globalThis.blockMicrophone = false; });
    await page.getByText('正在聆听', { exact: true }).waitFor();
    assert.ok(await call.isVisible(), 'Losing focus keeps the expanded call open');
    assert.ok(await call.getByText('Alice ' + greeting, { exact: true }).isVisible());
    assert.equal(app.windows().length, 1, 'Losing focus must not create a compact window');
    assert.deepEqual([...wss.clients], [original]);
    console.log('PASS: Microphone backpressure clears on the same live connection.');
  }
  needTurn = true;
  await page.getByText('你：hello', { exact: true }).waitFor();
  await waitForReply('你好，实时语音已经连接。');
  if (!external) {
    await page.getByRole('dialog').screenshot({ path:path.join(root,'captions.png') });
    await page.getByRole('button', { name: '实时字幕' }).click();
    assert.equal(await page.getByText('你：hello', {exact:true}).count(),0);
    await page.getByRole('button', { name: '实时字幕' }).click();
  }
  assert.ok(audioInputs > framesBeforeCall, 'AudioWorklet sends microphone PCM');
  await page.waitForFunction(() => window.audioStarted > 0 && window.activeAudio.size === 0);
  const [provider] = wss.clients;
  const draft = { item_id: 'discarded-draft' };
  provider.send(JSON.stringify({ ...draft, type: 'conversation.item.input_audio_transcription.started' }));
  provider.send(JSON.stringify({ ...draft, type: 'conversation.item.input_audio_transcription.delta', delta: '临时转写' }));
  await page.getByText('你：临时转写', { exact: true }).waitFor();
  provider.send(JSON.stringify({ ...draft, type: 'conversation.item.input_audio_transcription.failed' }));
  await page.getByText('你：hello', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.voiceState.userTranscripts.some(row => row.text === '临时转写')), false);
  mode = taskQuestion; needTurn = true;
  await page.waitForFunction(expected => window.voiceState.task.includes(expected), taskReply.split('\n')[0]);
  await waitForReply(taskReply, 55000);
  assert.equal(requests.length, 1); assert.equal(requests[0].scene_id, 'fixture-scene');
  if (!external) {
    const tasks = page.getByRole('region', {name:'通话任务'});
    await tasks.getByText('已完成', {exact:true}).waitFor({timeout: 5000});
    assert.equal(await tasks.getByText('天气', {exact:true}).count(), 1);
    const history = JSON.parse(requests[0].message.split('\n').find(line => line.startsWith('[{')));
    assert.ok(history.some(row => row.source === 'voice-user' && row.content === 'hello'));
    assert.ok(history.some(row => row.source === 'voice-assistant' &&
      row.content === '你好，实时语音已经连接。' && row.provider === 'doubao' &&
      row.playbackStatus === 'ended' && row.playedMs > 0));
    const spoken = JSON.parse(requests[0].message.split('\n').find(line => line.startsWith('{"callSpeech":'))).callSpeech;
    assert.ok(spoken.some(row => row.speechSource === 'client-greeting' &&
      row.spokenText === speech[speechBeforeCall] && row.playbackStatus === 'ended'));
  }
  await page.waitForFunction(() => window.voiceEvents.some(event => event.type === 'task.notification.delivered'), undefined, { timeout: 55000 });
  assert.equal(speech.filter(text => text === spokenReply).length, 1, 'Speak the answer once and preserve the full task reply on screen');
  if (!external) console.log('PASS: TTS received the forecast, temperature range and umbrella advice while chat retained the source.');
  assert.equal(await page.evaluate(() => window.audioStops), 0, 'Long speech reaches playback.ended without being cleared');
  if (!external) {
    mode = '方案代号是青石'; needTurn = true;
    await waitForReply('收到你的问题：方案代号是青石。');
    await page.waitForFunction(id => window.voiceEvents.some(event =>
      event.type === 'playback.ended' && event.responseId === id), lastInputReplyId);
  }
  mode = 'hold'; needTurn = true;
  await waitForReply('正在播报长回复');
  await page.waitForFunction(() => window.activeAudio.size > 0);
  if (!external) await page.waitForFunction(id => [...window.activeAudio].some(source =>
    source.voiceResponseId === id && source.context.currentTime > source.voiceStartTime + 0.1), heldResponse);
  const stops = await page.evaluate(() => window.audioStops);
  const heldStarts = await page.evaluate(id => window.audioStartsByResponse[id], heldResponse);
  assert.ok(heldStarts > 0);
  const chatPost = response => response.url() === chatUrl && response.request().method() === 'POST';
  let compact;
  if (!external) {
    const popup = app.waitForEvent('window', {timeout:10000});
    await page.keyboard.press('Escape');
    compact = await popup;
    await compact.getByRole('button', {name:'返回通话'}).waitFor();
    assert.equal(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().some(w=>w.isAlwaysOnTop())), true);
    await compact.screenshot({path:path.join(root,'compact.png')});
    assert.equal(await page.getByRole('dialog').count(),0);
    assert.equal(wss.clients.size,1);
    console.log('PASS: The call minimizes into a separate, always-on-top Electron surface.');
  }
  const sent = page.waitForResponse(chatPost);
  await page.getByRole('button', { name: '发送文字打断' }).click();
  const receipt = await sent;
  assert.equal(receipt.status(), 200);
  assert.match(receipt.headers()['content-type'], /text\/event-stream/);
  // The text request can start new speech immediately; only the interrupted response must stop.
  await page.waitForFunction(({ stops, id }) => window.audioStops > stops &&
    [...window.activeAudio].every(source => source.voiceResponseId !== id), { stops, id: heldResponse });
  await page.waitForFunction(() => window.textResult?.includes('任务已经由 Being 完成。'));
  assert.ok(cancelledResponses.includes(heldResponse), 'Text cancels provider speech generation');
  assert.deepEqual(stoppedTasks, [], 'Interrupting speech does not stop Being tasks');
  assert.equal(requests.length, 2); assert.ok(requests[1].message.startsWith('文字打断'));
  let forecast;
  if (!external) {
    assert.equal(receipt.request().headers()['x-portal-request-id'], 'interrupt-once');
    assert.deepEqual(receipt.request().postDataJSON(), requests[1]);
    assert.equal(await receipt.text(), await page.evaluate(() => window.textResult));
    assert.ok(requests[1].message.includes('[客户端语音会话背景]'));
    assert.ok(requests[1].message.includes('收到你的问题：方案代号是青石。'));
    assert.ok(!requests[1].message.includes('临时转写'));
    const { messages, playbackEvents } = JSON.parse(requests[1].message.split('\n').at(-2));
    assert.ok(!requests[1].message.includes('正在播报长回复'));
    assert.ok(playbackEvents.some(row => row.replyId === 'voice:' + heldResponse && row.playbackStarted &&
      row.provider === 'doubao' && row.playbackStatus === 'cancelled' && row.playbackReason === 'text_interruption'));
    forecast = messages.find(row => row.source === 'agent-result');
    assert.equal(forecast?.content, taskReply);
    assert.equal(forecast.spokenText, spokenReply);
    assert.equal(forecast.playbackStatus, 'ended');
    assert.ok(forecast.playedMs > 0);
    assert.ok(forecast.replyId);
    await page.waitForFunction(() => window.activeAudio.size > 0 && window.voiceEvents.some(event =>
      event.type === 'response.done' && event.origin === 'text'));
    assert.deepEqual(textUpdates.map(items => items.map(item => [item.role, item.content[0].text])),
      [[['user', '文字打断'], ['assistant', '任务已经由 Being 完成。']]]);
    console.log('PASS: Network matches upstream and both voice and text carry the other turn on the same call.');
  }
  assert.equal(await page.evaluate(id => window.audioStartsByResponse[id], heldResponse), heldStarts, 'Late audio cannot restart interrupted playback');
  await (compact || page).getByRole('button', { name: '暂停收音', exact: true }).click();
  if (compact) {
    await compact.getByRole('button', { name: '恢复收音', exact: true }).waitFor();
    if (process.platform === 'win32') {
      const panel = await app.evaluate(async ({ BrowserWindow }) => {
        const windows = BrowserWindow.getAllWindows();
        const shell = windows.find(w => !w.isAlwaysOnTop());
        const popup = windows.find(w => w.isAlwaysOnTop());
        shell.showInactive();
        popup.focus();
        shell.focus();
        const pinned = !popup.isFocused() && popup.isVisible() && popup.isAlwaysOnTop();
        await new Promise(resolve => {
          shell.once('minimize', () => resolve());
          shell.minimize();
        });
        return { pinned, minimized: shell.isMinimized(), visible: popup.isVisible() && !popup.isMinimized() };
      });
      assert.deepEqual(panel, { pinned: true, minimized: true, visible: true });
      console.log('PASS: The full call survives focus loss and the pinned panel survives minimizing Desktop.');
    }
    await compact.getByRole('button', {name:'返回通话'}).click();
    await page.getByRole('dialog', {name:'语音通话'}).waitFor();
    assert.equal(await page.evaluate(() => window.voiceEvents.filter(e=>e.type==='voice.ready').length),callReadyBefore+1);
  }
  await page.getByRole('button', { name: '恢复收音', exact: true }).waitFor();
  await page.getByRole('button', { name: '打断回复' }).click();
  const screenshot = await app.evaluate(async ({ BrowserWindow }) => {
    const image = await BrowserWindow.getAllWindows()[0].capturePage(undefined, { stayHidden: true, stayAwake: true });
    return image.toPNG().toString('base64');
  });
  await writeFile(path.join(root, 'milestone.png'), Buffer.from(screenshot, 'base64'));
  const callReview = !external && once(server, 'fixture-chat-request', { signal: AbortSignal.timeout(15000) });
  await page.getByRole('button', { name: '结束语音通话', exact: true }).click();
  await page.getByRole('button', { name: '开启语音通话' }).waitFor();
  if (!external) {
    const [review] = await callReview;
    assert.equal(review.scene_id, 'fixture-scene');
    assert.ok(review.message.includes('hello') && review.message.includes('你好，实时语音已经连接。'));
    assert.ok(!review.message.includes('临时转写'));
    const transcript = JSON.parse(review.message.split('\n').at(-1));
    assert.equal(transcript.filter(row => row.source === 'text-user' && row.content === '文字打断').length, 1);
    assert.ok(transcript.some(row => row.source === 'agent-result' && row.replyId === forecast.replyId &&
      row.content === spokenReply && row.playbackStatus === 'ended'));
    assert.ok(transcript.some(row => row.replyId === 'voice:' + heldResponse && row.content === '' &&
      row.playbackReason === 'text_interruption' && row.playedMs > 0 && row.playedMs < 10000));
    assert.ok(transcript.some(row => row.source === 'text-being' && row.playbackReason === 'manual_stop' &&
      row.content === '任务已经由 Being 完成。' && row.playbackStatus === 'cancelled'));
    const historyURL = 'beings://chat/api/local-history?scene=fixture-scene';
    const historyResponse = page.waitForResponse(res => res.url() === historyURL && res.request().method() === 'GET');
    const history = await page.evaluate(async ([url, endpoint]) => {
      const result = await fetch(url, { headers: { 'X-Portal-Being-Endpoint': endpoint } });
      return result.json();
    }, [historyURL, endpoint]);
    const receivedHistory = await historyResponse;
    assert.equal(receivedHistory.status(), 200);
    assert.deepEqual(await receivedHistory.json(), history);
    assert.ok(history.messages.some(row => row.source === 'text-user' && row.content === '文字打断'));
    assert.ok(history.messages.some(row => row.source === 'agent-result' && row.replyId === forecast.replyId));
    assert.ok(!history.messages.some(row => row.replyId === 'voice:' + heldResponse));
    const calls = history.messages.filter(row => row.voiceCall);
    assert.equal(calls.length,1);
    assert.ok(calls[0].voiceCall.durationMs > 0);
    await page.evaluate(call=>window.showCall(call),calls[0].voiceCall);
    const record=page.locator('details[data-voice-call]');
    await record.locator('summary').click();
    await record.getByText('你好，实时语音已经连接。', { exact: true }).waitFor();
    assert.ok(!(await record.innerText()).includes('正在播报长回复'));
    await record.locator('summary').click();
    console.log('PASS: Hangup creates one expandable local record without unconfirmed speech.');
    console.log('PASS: Hanging up sends both sides of the call to the original Being for memory review.');
    const offset = await page.evaluate(() => window.voiceEvents.length);
    const speechBeforeSecondCall = speech.length;
    const restored = once(wss, 'fixture-history', {signal:AbortSignal.timeout(10000)});
    await page.getByRole('button', { name: '开启语音通话' }).click();
    await restored;
    assert.ok(await page.evaluate(() => window.voiceState.state === 'connecting' &&
      !window.voiceState.call?.connectedAt && window.rings.at(-1).stopsAt === undefined));
    assert.equal(speech.length, speechBeforeSecondCall);
    console.log('PASS: The prior conversation reaches the provider while the phone is still ringing.');
    await page.getByText('正在聆听', { exact: true }).waitFor();
    const previousGreeting = await waitForGreeting(offset, speechBeforeSecondCall);
    mode = taskQuestion; needTurn = true;
    const playingTask = await page.waitForFunction(from => {
      const event = window.voiceEvents.slice(from).find(e => e.type === 'response.started' && e.origin === 'announcement' && e.taskIds?.length);
      if (event && [...window.activeAudio].some(source => source.voiceResponseId === event.responseId))
        return { taskId: event.taskIds[0], responseId: event.responseId };
    }, offset);
    const { taskId, responseId } = await playingTask.jsonValue();
    const spokenResults = speech.filter(text => text === spokenReply).length;
    const beforeInterruption = await page.evaluate(() => window.voiceEvents.length);
    lateResponseId = responseId;
    mode = '换个话题'; needTurn = true;
    await page.waitForFunction(({ taskId, responseId }) =>
      window.voiceEvents.some(e => e.task?.id === taskId && e.task.notificationStatus === 'interrupted') &&
      [...window.activeAudio].every(source => source.voiceResponseId !== responseId), { taskId, responseId });
    await waitForReply('收到你的问题：换个话题。');
    await page.waitForFunction(id => window.audioStartsByResponse[id] > 0, lastInputReplyId);
    const forwardedAudio = await page.evaluate(from => {
      const events = window.voiceEvents.slice(from);
      const transcript = events.findIndex(e => e.type === 'transcript.final' && e.role === 'user');
      return events.slice(transcript + 1).filter(e => e.type === 'audio.delta').map(e => e.responseId);
    }, beforeInterruption);
    assert.deepEqual(forwardedAudio, [lastInputReplyId], 'Only the new reply’s single audio packet reached the renderer');
    assert.equal(lateResponseId, '', 'The fixture sent late audio from the interrupted result');
    const startsAtCancel = await page.evaluate(id => window.startsAtCancel[id], responseId);
    assert.ok(startsAtCancel > 0, 'The task was audibly in progress before the new turn');

    const readyCount = await page.evaluate(() => window.voiceEvents.filter(e => e.type === 'voice.ready').length);
    const since = await page.evaluate(() => window.voiceState.call.connectedAt);
    [...wss.clients][0].terminate();
    await page.waitForFunction(count => window.voiceEvents.filter(e => e.type === 'voice.ready').length > count, readyCount);
    assert.equal(await page.evaluate(() => window.voiceState.call.connectedAt), since);
    await page.getByRole('button', { name: '结束语音通话', exact: true }).click();
    const eventsBeforeRedial = await page.evaluate(() => window.voiceEvents.length);
    const speechBeforeRedial = speech.length;
    await page.getByRole('button', { name: '开启语音通话' }).click();
    await page.getByText('正在聆听', { exact: true }).waitFor();
    const newGreeting = await waitForGreeting(eventsBeforeRedial, speechBeforeRedial);
    assert.notEqual(newGreeting, previousGreeting, 'A quick redial gets a different greeting');
    assert.ok(await page.evaluate(previous => window.voiceState.call.connectedAt > previous, since));
    await page.getByRole('button', {name:'实时字幕'}).click();
    await page.getByRole('dialog').getByText('Alice ' + newGreeting, { exact: true }).waitFor();
    const beforeNewTurn = await page.evaluate(() => window.voiceEvents.length);
    mode = '新的问题'; needTurn = true;
    await page.getByText('你：新的问题', { exact: true }).waitFor();
    await waitForReply('收到你的问题：新的问题。');
    await page.waitForFunction(from => window.voiceEvents.slice(from).some(e =>
      e.type === 'audio.delta' && window.audioStartsByResponse[e.responseId] > 0), beforeNewTurn);
    assert.equal(speech.filter(text => text === spokenReply).length, spokenResults);
    assert.equal(await page.evaluate(id => window.audioStartsByResponse[id], responseId), startsAtCancel,
      'No late audio from the interrupted result started playback');
    assert.deepEqual(stoppedTasks, []);
    console.log('PASS: An ordinary new turn interrupts task audio, accepts its own reply, and does not replay the old result on reconnect or redial.');
    await page.waitForFunction(() => window.activeAudio.size === 0);
    // Fixture-only task events exercise the call UI without starting any extra upstream work.
    const progress = page.getByRole('region', {name:'通话任务'});
    assert.equal(await progress.count(), 0, 'A redial does not show finished tasks from the previous call');
    await app.evaluate(({BrowserWindow}) => {
      const client = BrowserWindow.getAllWindows()[0].webContents;
      const tasks = ['天气','查私信里的私人地址','新闻','日程','查明天天气','查未读消息'].map((objective,index) => ({
        id: 'call-panel-' + index, taskNumber:index + 1, objective,
        status: index === 0 ? 'running' : 'queued', createdAt:Date.now(),
      }));
      client.send('beings:voice-event', {type:'task.snapshot', tasks});
      client.send('beings:voice-event', {type:'task.queue_full', limit:6});
    });
    await progress.getByText('排队第 5 位', {exact:true}).waitFor({timeout: 5000});
    await progress.getByText('最多同时接 6 件，刚才这件没排上。', {exact:true}).waitFor({timeout:5000});
    assert.equal(await progress.getByRole('listitem').count(),6);
    assert.equal(await progress.getByText(/私人地址/).count(),0);
    const queueFits = () => progress.evaluate(list => {
      const dialog = list.closest('dialog');
      return list.scrollWidth <= list.clientWidth + 1 && list.scrollHeight <= list.clientHeight + 1 &&
        dialog.scrollHeight <= dialog.clientHeight + 1 &&
        list.getBoundingClientRect().bottom <= dialog.querySelector('footer').getBoundingClientRect().top;
    });
    assert.ok(await queueFits(), 'Six tasks and the notice fit above the controls without scrolling');
    await page.getByRole('dialog').screenshot({path:path.join(root,'call-tasks.png')});
    await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].setContentSize(320,460));
    await page.waitForFunction(()=>innerWidth===320);
    assert.ok(await queueFits(), 'Six tasks and the notice also fit in a narrow call');
    await page.getByRole('dialog').screenshot({path:path.join(root,'narrow-call-tasks.png')});
    await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].setContentSize(900,720));
    await page.waitForFunction(()=>innerWidth===900);
    console.log('PASS: The expanded call shows six numbered tasks, queue positions and a rejection without private text.');
    const sayGoodbye = async () => {
      mode = '嗯，拜拜。'; needTurn = true;
      await page.getByRole('button', { name:'继续通话' }).waitFor({timeout:10000});
      assert.ok(await page.evaluate(() => window.voiceState.call?.ending && window.activeAudio.size === 0));
    };
    await sayGoodbye();
    assert.equal(await page.evaluate(() => window.voiceState.call?.queueLimit), undefined);
    await page.getByRole('button', { name: '继续通话' }).click();
    await page.getByRole('button', { name: '打断回复' }).waitFor();
    assert.equal(wss.clients.size, 1);
    await sayGoodbye();
    await page.getByRole('button', { name:'开启语音通话' }).waitFor({timeout:8000});
    console.log('PASS: A spoken farewell allows staying on the line, then hangs up only after both sides say goodbye.');
    const failed = page.waitForResponse(chatPost);
    await page.evaluate(() => window.sendText('拒绝本次发送', 'rejected-send'));
    const rejected = await failed;
    assert.equal(rejected.status(), 422);
    assert.deepEqual(rejected.request().postDataJSON(), requests.find(row => row.message.startsWith('拒绝本次发送')));
    assert.equal(rejected.headers()['content-type'], 'text/plain; charset=utf-8');
    assert.equal(await rejected.text(), 'fixture: 请求未受理');
    assert.equal(await page.evaluate(() => window.textResult), 'fixture: 请求未受理');
  }
  if (external) {
    await page.getByRole('button', { name: '开启语音通话' }).click();
    await page.getByText('正在聆听', { exact: true }).waitFor();
    await stopManual();
    await page.getByRole('button', { name: '开启语音通话' }).waitFor();
    assert.equal(await startManual(Number(new URL(origin).port)), origin);
    mode = 'hello';
    const previousSpeech = speech.length;
    await page.getByRole('button', { name: '开启语音通话' }).click();
    await page.getByText('正在聆听', { exact: true }).waitFor();
    needTurn = true;
    await page.getByText('你：hello', { exact: true }).waitFor();
    await waitForReply('你好，实时语音已经连接。');
    assert.ok(speech.length > previousSpeech, 'Audio works again after a manual Gateway restart');
    await app.close(); app = undefined;
    assert.equal(manual.exitCode, null); assert.equal(manual.signalCode, null);
    const status = await fetch(origin + '/api/dev/status');
    assert.equal(status.status, 200, 'Closing Desktop leaves the manual Gateway running');
    console.log('PASS: Manual Gateway restart/reconnect and independent process lifetime.');
  }
  assert.deepEqual(errors, []);
  console.log('PASS: Electron microphone, Silero VAD, realtime voice, Being task playback, text interruption, mute and hangup.');
} finally {
  if (app) await app.close();
  await stopManual();
  await vite.close();
  for (const client of wss.clients) client.terminate();
  await new Promise(resolve => wss.close(resolve));
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
}
