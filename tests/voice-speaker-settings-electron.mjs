// Run the settings, preload and local Being store across two actual Electron launches.
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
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
const healthURL = 'beings://desktop/sophon/v1/health';
const speechURL = 'beings://desktop/sophon/v1/audio/speech';
const validKey = 'fixtureSophon' + 'A'.repeat(32);
const invalidKey = 'fixtureSophon' + 'B'.repeat(32);
const newKey = 'fixtureSophon' + 'C'.repeat(32);
let acceptedKey = validKey;
let online = false;
let previewWav;
const speechRequests = [];
const probes = [];
const sophon = createServer(async (req, res) => {
  if (req.headers.authorization !== 'Bearer ' + acceptedKey) {
    res.writeHead(req.method === 'POST' ? 403 : 401, { 'Content-Type': 'text/plain' });
    res.end('access denied');
    return;
  }
  if (req.url === '/sophon/v1/audio/speech') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    speechRequests.push({ method: req.method, body: JSON.parse(Buffer.concat(chunks).toString()),
      ticket: req.headers['x-voice-access'], endpoint: req.headers['x-portal-being-endpoint'] });
    res.writeHead(200, { 'Content-Type': 'audio/wav' });
    res.end(previewWav);
    return;
  }
  probes.push({ path: req.url, method: req.method, ticket: req.headers['x-voice-access'], endpoint: req.headers['x-portal-being-endpoint'] });
  res.writeHead(online ? 200 : 503, { 'Content-Type': 'text/plain' });
  res.end(online ? 'ok\n' : 'not ready');
});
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
  const exposed = [];
  page.on('request', request => {
    if (JSON.stringify([request.url(), request.headers(), request.postData()]).includes('fixtureSophon'))
      exposed.push('Network');
  });
  page.on('console', message => {
    if (message.text().includes('fixtureSophon')) exposed.push('console');
  });
  const picker = page.getByRole('button', { name: /更换音色/ });
  const providers = page.getByRole('radiogroup', { name: '通话模型' });
  await providers.waitFor();
  return {
    page, picker, exposed,
    key: page.getByLabel('API Key', { exact: true }),
    doubao: providers.getByRole('radio', { name: '豆包' }),
    sophon: providers.getByRole('radio', { name: /Sophon/ }),
    volume: page.getByRole('slider', { name: '音量', exact: true }),
    speed: page.getByRole('slider', { name: '语速', exact: true }),
    save: page.getByRole('button', { name: '保存设置', exact: true }),
    stored: () => page.evaluate(endpoint => window.beings.voice.speakerPreferences(endpoint), endpoint),
  };
}
try {
  await once(upstream, 'listening');
  sophon.listen(0, '127.0.0.1');
  await once(sophon, 'listening');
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
        secretStorage: {
          isEncryptionAvailable: () => true,
          encryptString: value => Buffer.from(value).reverse(),
          decryptString: value => Buffer.from(value).reverse().toString(),
        },
        binding: () => ({ connection: { endpoint, being: 'alice', token: 'fixture' }, scene: { scene_id: 'scene', scene_meta: {} } }),
        env: { PORTAL_DESKTOP_VOICE_PROVIDER_URL: 'ws://127.0.0.1:${upstream.address().port}', DOUBAO_API_KEY: 'fixture',
          PORTAL_DESKTOP_SOPHON_URL: 'ws://127.0.0.1:${sophon.address().port}/v1/realtime' },
        emit: () => {} });
      const shellURL = () => 'beings://desktop/';
      const preview = new VoicePreviewNetwork(shellURL, () => endpoint, (request, apiKey) => query.previewSpeaker(request, apiKey));
      ipcMain.handle('beings:voice-speaker-preview-access', (_e, current, apiKey) => preview.access(current, apiKey));
      ipcMain.handle('beings:voice-speaker-preview-release', (_e, key) => preview.release(key));
      ipcMain.handle('beings:voice-speaker-preferences', (_e, endpoint, update, access) => {
        if (JSON.stringify([update, access]).includes('fixtureSophon') || update?.sophonKeyConfigured !== undefined)
          throw new Error('Only preferences and the local ticket may reach the save handler.');
        return query.speakerPreferences(endpoint, update, access);
      });
      registerLocalProtocol(${JSON.stringify(assets)}, {}, undefined, undefined, undefined, undefined, undefined, undefined,
        shellURL, undefined, undefined, undefined, undefined, preview);
      configureLocalSession();
      const window = new BrowserWindow({ show: false, webPreferences: { preload: ${JSON.stringify(path.join(root, 'preload.cjs'))}, sandbox: true, contextIsolation: true } });
      await window.loadURL('beings://desktop/');
    });
    app.on('window-all-closed', () => app.quit());
  ` }, outfile: path.join(root, 'main.cjs') });
  const defaults = { selectedId: 'zh_female_vv_uranus_bigtts', speed: 0, loudness: 0 };
  const adjusted = { selectedId: 'zh_male_sunwukong_uranus_bigtts', speed: -25, loudness: 35 };
  const sophonDefaults = { selectedId: 'v_zh_female_peiqi_uranus_bigtts', speed: 0, loudness: 0 };
  const sophonAdjusted = { selectedId: 'v_icl_uranus_zh_male_jijiazhineng_tob', speed: 15, loudness: -10 };
  const first = await openSettings();
  await first.page.setViewportSize({ width: 360, height: 740 });
  assert.deepEqual(await first.stored(), defaults);
  assert.equal(await first.doubao.isChecked(), true);
  assert.match(await first.picker.getAttribute('aria-label'), /灵动女声/);
  assert.equal(await first.key.count(), 0);
  assert.equal(await first.save.isDisabled(), true);
  await first.sophon.click();
  assert.equal(await first.key.getAttribute('type'), 'password');
  assert.equal(await first.key.getAttribute('placeholder'), '输入 Sophon API Key');
  assert.equal(await first.save.isDisabled(), true);
  assert.equal(await first.page.getByRole('button', { name: '试听', exact: true }).isDisabled(), true);
  assert.match(await first.picker.getAttribute('aria-label'), /童趣卡通女声/);
  await first.doubao.click();
  assert.equal(await first.save.isDisabled(), true, 'a round trip without editing must not create Sophon preferences');
  await first.picker.click();
  const presets = first.page.getByRole('radiogroup', { name: '预设音色' });
  const readOptions = () => presets.getByRole('radio').evaluateAll(radios => radios.map(radio => {
    const name = document.createRange();
    name.selectNodeContents(radio.labels[0].querySelector('span'));
    const group = radio.labels[0].parentElement.previousElementSibling.textContent;
    return { id: radio.value, name: name.toString(), group, radioWidth: radio.getBoundingClientRect().width, labelLines: name.getClientRects().length };
  }));
  const optionLayouts = await readOptions();
  assert.equal(optionLayouts.length, 40);
  assert.equal(new Set(optionLayouts.map(option => option.id)).size, 40, 'each preset should select a distinct provider voice');
  assert.equal(new Set(optionLayouts.map(option => option.name)).size, 40, 'each preset should have a distinct display name');
  assert.ok(optionLayouts.every(({ radioWidth, labelLines }) => radioWidth <= 24 && labelLines === 1),
    'preset names should fit on a single line beside a compact radio');
  assert.doesNotMatch(await first.page.locator('body').innerText(), /我的音色|个人音色|复刻|录入/);
  assert.equal(await first.page.getByRole('radio', { name: '灵动女声', exact: true }).isChecked(), true);
  const pane = first.page.locator('#voice-pane');
  const size = await pane.evaluate(el => ({ width: el.clientWidth, content: el.scrollWidth }));
  assert.ok(size.width > 0 && size.width <= 360, `narrow settings pane was ${size.width}px`);
  assert.ok(size.content <= size.width + 1, `voice settings overflow: ${size.content} > ${size.width}px`);
  await first.page.getByRole('radio', { name: '顽皮灵猴男声', exact: true }).check();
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
  // The hidden window can take two animation frames longer than the sample to settle a pointer click.
  await stop.press('Enter');
  await listen.waitFor();
  previewWav = Buffer.alloc(44 + bytes.readUInt32LE(40));
  bytes.copy(previewWav);
  assert.deepEqual(await first.stored(), defaults, 'preview must leave the saved preferences alone');
  await first.save.click();
  await first.page.getByText(/已保存/).waitFor();
  assert.deepEqual(await first.stored(), adjusted);
  assert.equal(probes.length, 0);

  const playing = once(samples, 'sample', { signal: AbortSignal.timeout(15000) });
  await listen.click();
  const [preview] = await playing;
  const cancelled = once(preview, 'close', { signal: AbortSignal.timeout(5000) });
  await first.sophon.click();
  await cancelled;
  assert.equal(await first.volume.inputValue(), '35');
  assert.equal(await first.speed.inputValue(), '-25');
  await first.picker.click();
  const sophonOptions = await readOptions();
  assert.equal(sophonOptions.length, 42);
  assert.deepEqual(sophonOptions.slice(0, 40).map(({ id, group, name }) => ({ id, group, name })),
    optionLayouts.map(({ id, group, name }) => ({ id: 'v_' + id.toLowerCase(), group, name })));
  assert.deepEqual(sophonOptions.slice(40).map(({ id, group }) => [id, group]),
    [['chelsie', 'Sophon 原生'], ['chelsie_zh', 'Sophon 原生']]);
  assert.equal(await presets.getByRole('radio', { name: '童趣卡通女声' }).isChecked(), true);
  assert.deepEqual(await first.stored(), adjusted);
  await first.key.fill(invalidKey);
  const rejectedPreview = first.page.waitForResponse(speechURL);
  await listen.click();
  const denied = await rejectedPreview;
  assert.equal(denied.request().postDataJSON().voice, sophonDefaults.selectedId);
  assert.equal(denied.status(), 403);
  assert.equal(await denied.text(), 'access denied');
  await first.page.getByRole('alert').filter({ hasText: /API Key/ }).waitFor();
  const rejectedCheck = first.page.waitForResponse(healthURL);
  await first.save.click();
  const unauthorized = await rejectedCheck;
  assert.equal(unauthorized.status(), 401);
  assert.equal(await unauthorized.text(), 'access denied');
  await first.page.getByRole('alert').filter({ hasText: /API Key/ }).waitFor();
  assert.deepEqual(await first.stored(), adjusted);
  await first.key.fill(validKey);
  const failedCheck = first.page.waitForResponse(healthURL);
  await first.save.click();
  const unavailable = await failedCheck;
  assert.equal(unavailable.status(), 503);
  assert.equal(await unavailable.text(), 'not ready');
  await first.page.getByRole('alert').filter({ hasText: /无法连接 Sophon/ }).waitFor();
  assert.deepEqual(await first.stored(), adjusted, 'an unavailable model must leave the saved provider unchanged');
  online = true;
  await presets.locator('input[value="chelsie_zh"]').check();
  await first.volume.fill('-10');
  await first.speed.fill('15');
  const speech = first.page.waitForResponse(speechURL);
  await listen.click();
  const voiceResponse = await speech;
  assert.equal(voiceResponse.status(), 200);
  assert.equal(voiceResponse.headers()['content-type'], 'audio/wav');
  const body = voiceResponse.request().postDataJSON();
  assert.deepEqual(body, { input: '你好，很高兴和你聊天。今天想从哪里开始？', voice: 'chelsie_zh', response_format: 'wav' });
  assert.deepEqual(speechRequests, [{ method: 'POST', body, ticket: undefined, endpoint: undefined }]);
  await stop.or(first.page.getByRole('alert')).waitFor();
  assert.deepEqual(await first.page.getByRole('alert').allTextContents(), []);
  assert.equal(await first.page.locator('audio').evaluate(audio => audio.paused), false);
  assert.ok(Math.abs(await first.page.locator('audio').evaluate(audio => audio.duration) - 2 / 1.15) < 0.001);
  await stop.press('Enter');
  await listen.waitFor();
  assert.deepEqual(await first.stored(), adjusted, 'previewing Sophon must not switch the active model');
  await presets.getByRole('radio', { name: '机甲电子音' }).check();
  const clonedPreview = first.page.waitForResponse(speechURL);
  await listen.click();
  const clonedWav = await clonedPreview;
  assert.equal(clonedWav.status(), 200);
  const clonedRequest = { ...body, voice: sophonAdjusted.selectedId };
  assert.deepEqual(clonedWav.request().postDataJSON(), clonedRequest);
  assert.deepEqual(speechRequests.slice(1), [{ method: 'POST', body: clonedRequest, ticket: undefined, endpoint: undefined }]);
  await stop.waitFor();
  await stop.press('Enter');
  await listen.waitFor();
  await first.doubao.click();
  assert.equal(await first.volume.inputValue(), '35');
  assert.equal(await first.speed.inputValue(), '-25');
  await first.sophon.click();
  assert.equal(await first.volume.getAttribute('aria-valuetext'), '90%');
  assert.equal(await first.speed.getAttribute('aria-valuetext'), '1.15×');
  const check = first.page.waitForResponse(healthURL);
  await first.save.click();
  const healthy = await check;
  assert.equal(healthy.status(), 200);
  assert.equal(await healthy.text(), 'ok\n');
  assert.ok(healthy.request().headers()['x-voice-access']);
  assert.equal(healthy.request().headers().authorization, undefined);
  await first.page.getByText(/已保存/).waitFor();
  const configured = { ...adjusted, provider: 'sophon', sophon: sophonAdjusted, sophonKeyConfigured: true };
  assert.deepEqual(await first.stored(), configured);
  assert.equal(await first.key.inputValue(), '');
  assert.equal(await first.key.getAttribute('placeholder'), '已配置，留空保留');
  assert.deepEqual(first.exposed, []);

  await app.close();
  app = undefined;
  const next = await openSettings();
  assert.equal(await next.sophon.isChecked(), true);
  assert.match(await next.picker.getAttribute('aria-label'), /机甲电子音/);
  assert.equal(await next.volume.inputValue(), '-10');
  assert.equal(await next.speed.inputValue(), '15');
  assert.equal(await next.key.inputValue(), '');
  assert.equal(await next.key.getAttribute('placeholder'), '已配置，留空保留');
  assert.deepEqual(await next.stored(), configured);
  await next.key.fill(invalidKey);
  const rejectedUpdate = next.page.waitForResponse(healthURL);
  await next.save.click();
  assert.equal((await rejectedUpdate).status(), 401);
  await next.page.getByRole('alert').filter({ hasText: /API Key/ }).waitFor();
  await next.key.fill('');
  assert.equal(await next.save.isDisabled(), true);
  const retainedPreview = next.page.waitForResponse(speechURL);
  await next.page.getByRole('button', { name: '试听', exact: true }).click();
  assert.equal((await retainedPreview).status(), 200, 'a rejected update must retain the key stored before restart');
  await next.page.getByRole('button', { name: '停止试听', exact: true }).press('Enter');
  acceptedKey = newKey;
  await next.key.fill(newKey);
  const updatedCheck = next.page.waitForResponse(healthURL);
  await next.save.click();
  assert.equal((await updatedCheck).status(), 200);
  await next.page.getByText(/已保存/).waitFor();
  assert.equal(await next.key.inputValue(), '');
  assert.deepEqual(await next.stored(), configured);
  await next.page.getByRole('button', { name: '恢复默认', exact: true }).click();
  assert.equal(await next.sophon.isChecked(), true);
  assert.match(await next.picker.getAttribute('aria-label'), /童趣卡通女声/);
  assert.equal(await next.volume.inputValue(), '0');
  assert.equal(await next.speed.inputValue(), '0');
  await next.doubao.click();
  await next.save.click();
  await next.page.getByText(/已保存/).waitFor();
  assert.deepEqual(probes, Array(3).fill({ path: '/sophon/v1/health', method: 'GET', ticket: undefined, endpoint: undefined }));
  await next.picker.click();
  assert.equal(await next.page.getByRole('radio', { name: '顽皮灵猴男声', exact: true }).isChecked(), true);
  assert.equal(await next.volume.inputValue(), '35');
  assert.equal(await next.speed.inputValue(), '-25');
  assert.deepEqual(await next.stored(), { ...adjusted, sophon: sophonDefaults, sophonKeyConfigured: true });
  await next.page.getByRole('button', { name: '恢复默认', exact: true }).click();
  assert.match(await next.picker.getAttribute('aria-label'), /灵动女声/);
  assert.equal(await next.volume.inputValue(), '0');
  assert.equal(await next.speed.inputValue(), '0');
  assert.deepEqual(await next.stored(), { ...adjusted, sophon: sophonDefaults, sophonKeyConfigured: true });
  await next.save.click();
  await next.page.getByText(/已保存/).waitFor();
  assert.deepEqual(await next.stored(), { ...defaults, sophon: sophonDefaults, sophonKeyConfigured: true });
  await next.sophon.click();
  assert.match(await next.picker.getAttribute('aria-label'), /童趣卡通女声/, 'saved Sophon defaults take precedence over Doubao');
  const reuse = next.page.waitForResponse(healthURL);
  await next.save.click();
  assert.equal((await reuse).status(), 200, 'the replacement key must survive switching to Doubao and back');
  await next.page.getByText(/已保存/).waitFor();
  assert.deepEqual(next.exposed, []);
  assert.equal(await next.page.getByRole('alert').count(), 0);
  console.log('PASS: voice settings and Sophon credentials survive restart, rejected keys preserve the previous settings and Network uses local tickets.');
} finally {
  if (app) await app.close();
  for (const peer of upstream.clients) peer.terminate();
  await new Promise(resolve => upstream.close(resolve));
  sophon.close();
  await rm(root, { recursive: true, force: true });
}
