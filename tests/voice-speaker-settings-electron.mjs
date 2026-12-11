// Run the settings, preload and local Being store across two actual Electron launches.
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import electronPath from 'electron';
import { WebSocketServer } from 'ws';
import { build as rendererBuild } from '../scripts/renderer-build.mjs';
import { launchDesktop } from './support/electron-lifecycle.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'portal-voice-speaker-'));
const assets = path.join(root, 'assets');
const endpoint = 'https://fixture.invalid/alice';
const realtimeURL = 'beings://desktop/v1/realtime/alice';
const upstream = new WebSocketServer({ host: '127.0.0.1', port: 0 });
const samples = new EventEmitter();
upstream.on('connection', peer => {
  const events = [];
  peer.on('message', raw => {
    const event = JSON.parse(raw.toString());
    events.push(event);
    if (event.type === 'session.create') peer.send('{"type":"session.created"}');
    if (event.type === 'speech_text_buffer.commit') samples.emit('sample', peer, events);
  });
});
let app;
async function openSettings() {
  app = await launchDesktop({ executablePath: electronPath, args: [path.join(root, 'main.cjs')],
    env: { ...process.env, PORTAL_DESKTOP_USER_DATA: root, PORTAL_DESKTOP_TEST_MOCK_KEYCHAIN: '1' } });
  const page = await app.firstWindow();
  const picker = page.getByRole('button', { name: /更换音色/ });
  await picker.waitFor();
  return {
    page, picker,
    volume: page.getByRole('slider', { name: '音量', exact: true }),
    speed: page.getByRole('slider', { name: '语速', exact: true }),
    save: page.getByRole('button', { name: '保存设置', exact: true }),
    stored: () => page.evaluate(endpoint => window.beings.voice.speakerPreferences(endpoint), endpoint),
  };
}
try {
  await once(upstream, 'listening');
  await mkdir(assets);
  const csp = (await readFile('desktop/renderer/index.html', 'utf8')).match(/<meta http-equiv="Content-Security-Policy"[^>]+>/)[0];
  await writeFile(path.join(assets, 'index.html'), `<!doctype html><meta charset="utf-8">${csp}<link rel="stylesheet" href="/ui.css"><div id="root"></div><script type="module" src="/ui.js"></script>`);
  await rendererBuild({ stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client';
    import { VoiceSpeakerSettings } from './desktop/renderer/app/components/voice-speaker-settings';
    import './desktop/renderer/app/styles.scss';
    createRoot(document.querySelector('#root')).render(
      <dialog id="client-settings-dialog" open>
        <section className="settings-page">
          <div className="settings-page-heading"><h2 className="settings-page-title">通话音色</h2></div>
          <div className="dialog-body settings-home-body settings-inline-body" id="voice-pane">
            <VoiceSpeakerSettings endpoint=${JSON.stringify(endpoint)} api={window.beings.voice}/>
          </div>
        </section>
      </dialog>);
  ` }, bundle: true, format: 'esm', jsx: 'automatic', outfile: path.join(assets, 'ui.js') });
  const nodeBundle = { bundle: true, platform: 'node', format: 'cjs', external: ['electron'] };
  await build({ ...nodeBundle, entryPoints: ['desktop/preload/preload.ts'], outfile: path.join(root, 'preload.cjs') });
  await build({ ...nodeBundle, stdin: { resolveDir: process.cwd(), loader: 'ts', contents: `
    import { app, BrowserWindow, ipcMain, protocol } from 'electron';
    import { registerLocalProtocol, configureLocalSession } from './desktop/main/app/protocol';
    import { VoiceGateway } from './desktop/main/voice/gateway';
    import { VoicePreviewNetwork } from './desktop/main/voice/preview-network';
    import { NativeHistory } from './desktop/main/chat/native-history';
    const root = ${JSON.stringify(root)}, endpoint = ${JSON.stringify(endpoint)};
    app.setPath('userData', root);
    protocol.registerSchemesAsPrivileged([{ scheme: 'beings', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);
    app.whenReady().then(async () => {
      const history = new NativeHistory(root, endpoint, []);
      if (!history.get('voice-speaker')) history.set('voice-speaker', { selectedId: 'S_deletedVoice', customId: 'S_deletedVoice' });
      history.db.close();
      const query = new VoiceGateway({ directory: root, resources: root, packaged: false,
        binding: () => ({ connection: { endpoint, being: 'alice', token: 'fixture' }, scene: { scene_id: 'scene', scene_meta: {} } }),
        env: { PORTAL_DESKTOP_VOICE_PROVIDER_URL: 'ws://127.0.0.1:${upstream.address().port}', DOUBAO_API_KEY: 'fixture' },
        emit: () => {} });
      const shellURL = () => 'beings://desktop/';
      const preview = new VoicePreviewNetwork(shellURL, () => endpoint, request => query.previewSpeaker(request));
      ipcMain.handle('beings:voice-speaker-preview-access', (_e, current) => preview.access(current));
      ipcMain.handle('beings:voice-speaker-preview-release', (_e, key) => preview.release(key));
      ipcMain.handle('beings:voice-speaker-preferences', (_e, endpoint, update) => query.speakerPreferences(endpoint, update));
      registerLocalProtocol(${JSON.stringify(assets)}, {}, undefined, undefined, undefined, undefined, undefined, undefined, shellURL, preview);
      configureLocalSession();
      const window = new BrowserWindow({ show: false, webPreferences: { preload: ${JSON.stringify(path.join(root, 'preload.cjs'))}, sandbox: true, contextIsolation: true } });
      await window.loadURL('beings://desktop/');
    });
    app.on('window-all-closed', () => app.quit());
  ` }, outfile: path.join(root, 'main.cjs') });
  const defaults = { selectedId: 'zh_female_vv_jupiter_bigtts', speed: 0, loudness: 0 };
  const adjusted = { selectedId: 'ICL_uranus_zh_male_jijiazhineng_tob', speed: -25, loudness: 35 };
  const first = await openSettings();
  await first.page.setViewportSize({ width: 360, height: 740 });
  assert.deepEqual(await first.stored(), defaults);
  assert.equal(await first.save.isDisabled(), true);
  await first.picker.click();
  assert.equal(await first.page.getByRole('radio').count(), 20);
  const optionLayouts = await first.page.getByRole('radio').evaluateAll(radios => radios.map(radio => {
    const name = document.createRange();
    name.selectNodeContents(radio.labels[0].querySelector('span'));
    return { radioWidth: radio.getBoundingClientRect().width, labelLines: name.getClientRects().length };
  }));
  assert.ok(optionLayouts.every(({ radioWidth, labelLines }) => radioWidth <= 24 && labelLines === 1),
    'preset names should fit on a single line beside a compact radio');
  assert.doesNotMatch(await first.page.locator('body').innerText(), /我的音色|个人音色|复刻|录入/);
  assert.equal(await first.page.getByRole('radio', { name: '灵动女声', exact: true }).isChecked(), true);
  const pane = first.page.locator('#voice-pane');
  const size = await pane.evaluate(el => ({ width: el.clientWidth, content: el.scrollWidth }));
  assert.ok(size.width > 0 && size.width <= 360, `narrow settings pane was ${size.width}px`);
  assert.ok(size.content <= size.width + 1, `voice settings overflow: ${size.content} > ${size.width}px`);
  await first.page.getByRole('radio', { name: '机甲电子音', exact: true }).check();
  await first.volume.fill('35');
  await first.speed.fill('-25');
  assert.equal(await first.volume.getAttribute('aria-valuetext'), '135%');
  assert.equal(await first.speed.getAttribute('aria-valuetext'), '0.75×');
  assert.deepEqual(await first.stored(), defaults, 'the draft should only apply after saving');
  const listen = first.page.getByRole('button', { name: '试听', exact: true });
  const waiting = once(samples, 'sample', { signal: AbortSignal.timeout(15000) });
  await listen.click();
  const [pending] = await waiting;
  const closed = once(pending, 'close', { signal: AbortSignal.timeout(5000) });
  await first.page.getByRole('button', { name: '取消试听', exact: true }).click();
  await closed;

  const sample = once(samples, 'sample', { signal: AbortSignal.timeout(15000) });
  await first.page.evaluate(() => {
    const create = URL.createObjectURL.bind(URL);
    URL.createObjectURL = blob => {
      const url = create(blob);
      window.testPreview = { url, blob };
      return url;
    };
  });
  const response = first.page.waitForResponse(res => res.url() === realtimeURL && res.request().method() === 'POST');
  await listen.click();
  const [peer, events] = await sample;
  const pcm = Buffer.alloc(24000 * 4 * 2); // two seconds of Float32 little-endian PCM
  pcm.writeFloatLE(0.5, 0);
  peer.send(JSON.stringify({ type: 'response.output_audio.delta', response_id: 'sample', delta: pcm.toString('base64') }));
  peer.send('{"type":"response.output_audio.done","response_id":"sample"}');
  const wav = await response;
  assert.equal(wav.status(), 200);
  assert.equal(wav.headers()['content-type'], 'audio/wav');
  const payload = wav.request().postDataJSON();
  assert.deepEqual(events[0], payload, 'Network body must be the actual provider session');
  assert.deepEqual(payload.session.audio.output, { format: { type: 'pcm', rate: 24000 }, voice: adjusted.selectedId, speed: -25, loudness: 35 });
  assert.deepEqual(events.slice(0, 3).map(event => event.type), ['session.create', 'input_audio_mute.commit', 'speech_text_buffer.commit']);
  const stop = first.page.getByRole('button', { name: '停止试听', exact: true });
  await stop.waitFor();
  const media = await first.page.locator('audio').evaluate(async audio => {
    const buffer = await window.testPreview.blob.arrayBuffer();
    return { header: [...new Uint8Array(buffer, 0, 46)], duration: audio.duration, paused: audio.paused,
      usesResponse: audio.currentSrc === window.testPreview.url };
  });
  assert.equal(media.paused, false);
  assert.equal(media.usesResponse, true);
  assert.equal(media.duration, 2);
  const bytes = Buffer.from(media.header);
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
  assert.equal(bytes.readUInt32LE(24), 24000);
  assert.equal(bytes.readInt16LE(44), 16384);
  await stop.click();
  await listen.waitFor();
  assert.deepEqual(await first.stored(), defaults, 'preview must leave the saved preferences alone');
  await first.save.click();
  await first.page.getByText(/已保存/).waitFor();
  assert.deepEqual(await first.stored(), adjusted);

  await app.close();
  app = undefined;
  const next = await openSettings();
  await next.picker.click();
  assert.equal(await next.page.getByRole('radio', { name: '机甲电子音', exact: true }).isChecked(), true);
  assert.equal(await next.volume.inputValue(), '35');
  assert.equal(await next.speed.inputValue(), '-25');
  assert.deepEqual(await next.stored(), adjusted);
  await next.page.getByRole('button', { name: '恢复默认', exact: true }).click();
  assert.equal(await next.volume.inputValue(), '0');
  assert.equal(await next.speed.inputValue(), '0');
  assert.deepEqual(await next.stored(), adjusted);
  await next.save.click();
  await next.page.getByText(/已保存/).waitFor();
  assert.deepEqual(await next.stored(), defaults);
  assert.equal(await next.page.getByRole('alert').count(), 0);
  console.log('PASS: preview plays the unsaved draft, cancels upstream and stops playback; saved settings survive restart and reset.');
} finally {
  if (app) await app.close();
  for (const peer of upstream.clients) peer.terminate();
  await new Promise(resolve => upstream.close(resolve));
  await rm(root, { recursive: true, force: true });
}
