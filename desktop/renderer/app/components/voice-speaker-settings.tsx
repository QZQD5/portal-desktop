import { useEffect, useRef, useState } from 'react';
import {
  DEFAULT_SOPHON_VOICE, DEFAULT_VOICE_PREFERENCES, VOICE_ADJUSTMENT_MAX, VOICE_ADJUSTMENT_MIN,
  SOPHON_VOICE_PRESETS, VOICE_PRESETS, sophonPreviewRequest, voiceSessionRequest,
  type VoiceAPI, type VoiceSpeakerPreferences, type VoiceTone,
} from '../../../shared/voice';
import { SegmentedTabs } from '../../shared/components/segmented-tabs';
import { Icon } from '../../shared/icons/icon';
import { errorText } from '../../shared/models/store';
import { adjustSophonPreview } from '../../voice/sophon-audio';
import styles from './voice-speaker-settings.module.scss';

const adjustments = [
  { key: 'loudness', label: '音量', icon: 'volume', min: '50%', max: '200%' },
  { key: 'speed', label: '语速', icon: 'playback-speed', min: '0.5×', max: '2×' },
] as const;
const sophonKeyError = 'Sophon 验证失败，请检查 API Key 和访问权限。';

function sameTone(a: VoiceTone, b: VoiceTone) {
  return a.selectedId === b.selectedId && a.loudness === b.loudness && a.speed === b.speed;
}

export function VoiceSpeakerSettings({ api, endpoint }: { api: VoiceAPI; endpoint: string }) {
  const [saved, setSaved] = useState<VoiceSpeakerPreferences>();
  const [draft, setDraft] = useState<VoiceSpeakerPreferences>();
  const [apiKey, setApiKey] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [playback, setPlayback] = useState<'idle' | 'loading' | 'playing'>('idle');
  const preview = useRef<AbortController | null>(null);
  const player = useRef<HTMLAudioElement>(null);
  const lifetime = useRef<AbortController | null>(null);
  const provider = draft?.provider ?? 'doubao';
  const sophon = provider === 'sophon';
  const switchingToSophon = sophon && saved?.provider !== 'sophon';
  const pendingKey = sophon ? apiKey.trim() || undefined : undefined;
  const missingKey = sophon && !saved?.sophonKeyConfigured && !pendingKey;
  const verifySophon = switchingToSophon || !!pendingKey;

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    void api.speakerPreferences!(endpoint).then(value => {
      if (!controller.signal.aborted) {
        setSaved(value);
        setDraft(value);
      }
    }).catch(reason => {
      if (!controller.signal.aborted) setError(errorText(reason));
    });
    return () => {
      controller.abort();
      preview.current?.abort();
    };
  }, [api, endpoint]);

  function edit(value: VoiceSpeakerPreferences) {
    preview.current?.abort();
    setDraft(value);
    setError('');
    setNotice('');
  }

  async function togglePreview(tone: VoiceTone) {
    if (preview.current) {
      preview.current.abort();
      return;
    }
    const audio = player.current;
    if (!audio || !api.speakerPreviewAccess) return;
    const controller = new AbortController();
    const { signal } = controller;
    preview.current = controller;
    setPlayback('loading');
    setError('');

    let url: string | undefined;
    const unsubscribe = api.onEvent(event => {
      if (event.type === 'desktop.voice' && (event.state === 'connecting' || event.state === 'ready')) controller.abort();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) controller.abort();
    }, { signal });
    signal.addEventListener('abort', () => {
      unsubscribe();
      audio.pause();
      if (url) {
        audio.removeAttribute('src');
        audio.load();
        URL.revokeObjectURL(url);
      }
      preview.current = null;
      setPlayback('idle');
    }, { once: true });
    try {
      const key = await api.speakerPreviewAccess(endpoint, pendingKey);
      const releaseAccess = () => { void api.releaseSpeakerPreview?.(key).catch(() => {}); };
      if (signal.aborted) {
        releaseAccess();
        return;
      }
      signal.addEventListener('abort', releaseAccess, { once: true });
      const previewURL = sophon ? 'beings://desktop/sophon/v1/audio/speech' :
        'beings://desktop/v1/realtime/' + encodeURIComponent(new URL(endpoint).pathname.slice(1));
      const response = await fetch(previewURL, {
        method: 'POST', credentials: 'omit', cache: 'no-store', signal,
        headers: { 'Content-Type': 'application/json', 'X-Voice-Access': key, 'X-Portal-Being-Endpoint': endpoint },
        body: JSON.stringify(sophon ? sophonPreviewRequest(tone) : voiceSessionRequest(tone)),
      });
      if (!response.ok) {
        const body = await response.text();
        if (sophon && (response.status === 401 || response.status === 403)) throw new Error(sophonKeyError);
        if (sophon && response.status === 409) throw new Error('请先结束通话或语音输入，再试听音色。');
        const message = sophon ? `Sophon 试听失败（HTTP ${response.status}），请检查语音服务。` :
          `音色试听失败（HTTP ${response.status}），请重试。`;
        throw new Error(response.status === 409 ? errorText(body, message) : message);
      }
      let blob = await response.blob();
      if (sophon && !signal.aborted) blob = await adjustSophonPreview(blob, tone);
      if (signal.aborted) return;
      url = URL.createObjectURL(blob);
      audio.addEventListener('ended', () => controller.abort(), { signal });
      audio.addEventListener('error', () => {
        setError('无法播放这段试听音频，请重试。');
        controller.abort();
      }, { signal });
      audio.src = url;
      await audio.play();
      if (!signal.aborted) setPlayback('playing');
    } catch (reason) {
      if (signal.aborted) return;
      setError(errorText(reason, '暂时无法试听，请重试。'));
      controller.abort();
    }
  }

  async function save(preferences: VoiceSpeakerPreferences) {
    const signal = lifetime.current!.signal;
    let access: string | undefined;
    preview.current?.abort();
    setError('');
    setSaving(true);
    try {
      if (verifySophon) {
        access = await api.speakerPreviewAccess!(endpoint, pendingKey);
        const response = await fetch('beings://desktop/sophon/v1/health', {
          credentials: 'omit', cache: 'no-store', signal,
          headers: { 'X-Voice-Access': access, 'X-Portal-Being-Endpoint': endpoint },
        }).catch(() => null);
        await response?.text();
        if (response?.status === 401 || response?.status === 403) throw new Error(sophonKeyError);
        if (response?.status === 409) throw new Error('请先结束通话或语音输入，再保存设置。');
        if (response?.status !== 200)
          throw new Error('无法连接 Sophon，请检查网络和语音服务。当前设置未更改。');
        if (signal.aborted) return;
      }
      const { sophonKeyConfigured: _, ...update } = preferences;
      const value = await api.speakerPreferences!(endpoint, update, access);
      if (signal.aborted) return;
      setApiKey('');
      setSaved(value);
      setDraft(value);
      setExpanded(false);
      setNotice('已保存，下次通话生效。');
    } catch (reason) {
      if (!signal.aborted) setError(errorText(reason));
    } finally {
      if (access) void api.releaseSpeakerPreview?.(access).catch(() => {});
      if (!signal.aborted) setSaving(false);
    }
  }

  if (!draft || !saved) return error ? <p className="form-error" role="alert">{error}</p> :
    <p className="field-help" role="status">正在读取通话设置…</p>;

  const presets = sophon ? SOPHON_VOICE_PRESETS : VOICE_PRESETS;
  const presetGroups = [...new Set(presets.map(preset => preset.group))];
  const inheritDoubao = switchingToSophon && !draft.sophon;
  const sophonTone = draft.sophon ?? (inheritDoubao
    ? { ...DEFAULT_SOPHON_VOICE, speed: draft.speed, loudness: draft.loudness }
    : DEFAULT_SOPHON_VOICE);
  const tone = sophon ? sophonTone : draft;
  const defaultTone = sophon ? DEFAULT_SOPHON_VOICE : DEFAULT_VOICE_PREFERENCES;
  const selected = presets.find(preset => preset.id === tone.selectedId) ?? presets[0];
  const editTone = (value: VoiceTone) => edit(sophon ? { ...draft, sophon: value } : { ...draft, ...value });
  const dirty = !!pendingKey || (saved.provider ?? 'doubao') !== provider || !sameTone(saved, draft) ||
    !sameTone(saved.sophon ?? DEFAULT_SOPHON_VOICE, sophonTone);
  return <div className={styles.root}>
    {api.speakerPreviewAccess && <div className={styles.provider}>
      <span>通话模型</span>
      <SegmentedTabs choice label="通话模型" value={provider}
        options={[
          { value: 'doubao', label: '豆包', disabled: saving },
          { value: 'sophon', label: 'Sophon（自部署）', disabled: saving },
        ]}
        onChange={provider => { setExpanded(false); edit({ ...draft, provider }); }} />
    </div>}
    {sophon && <div className={styles.apiKey}>
      <label htmlFor="sophon-api-key">API Key</label>
      <input type="password" id="sophon-api-key" autoComplete="off" spellCheck={false}
        placeholder={saved.sophonKeyConfigured ? '已配置，留空保留' : '输入 Sophon API Key'}
        value={apiKey} disabled={saving} onChange={event => { setApiKey(event.currentTarget.value); edit(draft); }} />
    </div>}
    <div className={styles.picker}>
      <div className={styles.pickerHeader}>
        <button type="button" className={styles.pickerButton} aria-expanded={expanded}
          aria-controls="call-voice-options" aria-label={`更换音色，已选${selected.name}`}
          disabled={saving} onClick={() => setExpanded(!expanded)}>
          <span className={styles.voiceMark}><Icon name="chat-audio" /></span>
          <span className={styles.selection}><small>预设音色</small><strong>{selected.name}</strong></span>
          <span className={styles.toggle}><span>{expanded ? '收起' : '更换音色'}</span><Icon name="chevron-down-16" /></span>
        </button>
        {api.speakerPreviewAccess && <button type="button" className={styles.previewButton} disabled={saving || missingKey} onClick={() => void togglePreview(tone)}>
          <Icon name={playback === 'idle' ? 'play-20' : 'chat-composer-stop'} />
          {playback === 'loading' ? '取消试听' : playback === 'playing' ? '停止试听' : '试听'}
        </button>}
      </div>
      <audio ref={player} hidden />
      <div id="call-voice-options" hidden={!expanded} className={styles.options} role="radiogroup" aria-label="预设音色">
        {presetGroups.map(group => <div key={group}>
          <h3>{group}</h3>
          <div className={styles.optionGrid}>
            {presets.filter(preset => preset.group === group).map(preset => <label key={preset.id} className={styles.option}>
              <input type="radio" name="call-voice" value={preset.id} checked={preset.id === selected.id}
                disabled={saving} onChange={() => editTone({ ...tone, selectedId: preset.id })} />
              <span>{preset.name}</span>
            </label>)}
          </div>
        </div>)}
      </div>
    </div>
    <div className={styles.controls}>
      {adjustments.map(({ key, label, icon, min, max }) => {
        const value = key === 'speed' ? `${(100 + tone[key]) / 100}×` : `${100 + tone[key]}%`;
        return <div key={key} className={styles.control}>
          <div className={styles.controlHeader}>
            <label htmlFor={`call-voice-${key}`}><Icon name={icon} />{label}</label>
            <span className={styles.readout}>{value}</span>
          </div>
          <input type="range" id={`call-voice-${key}`} min={VOICE_ADJUSTMENT_MIN} max={VOICE_ADJUSTMENT_MAX}
            step={5} value={tone[key]} aria-valuetext={value} disabled={saving}
            onChange={event => editTone({ ...tone, [key]: event.currentTarget.valueAsNumber })} />
          <div className={styles.scale} aria-hidden="true"><span>{min}</span><span>标准</span><span>{max}</span></div>
        </div>;
      })}
    </div>
    {sophon && <p className={styles.sophonHint}>
      {inheritDoubao ? '已带入豆包的音量和语速。' : ''}两个模型的音色设置分别保存。Sophon 在本机调整音量和语速，聊天框语音输入仍使用豆包。
    </p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className={styles.footer}>
      <p role="status">{missingKey ? '输入 Sophon API Key 后即可试听和保存。' :
        saving && verifySophon ? '正在验证 Sophon 连接…' :
        playback === 'loading' ? '正在准备试听…' : playback === 'playing' ? '正在试听当前设置。' :
        notice || (dirty ? '有未保存的更改，下次通话前请保存。' : '仅用于当前 Being，保存后下次通话生效。')}</p>
      <div className={styles.actions}>
        <button type="button" className="secondary" disabled={sameTone(tone, defaultTone) || saving}
          onClick={() => editTone(defaultTone)}>恢复默认</button>
        <button type="button" className="primary" disabled={!dirty || saving || missingKey}
          onClick={() => void save(inheritDoubao ? { ...draft, sophon: sophonTone } : draft)}>{saving ? '保存中…' : '保存设置'}</button>
      </div>
    </div>
  </div>;
}
