import { useEffect, useRef, useState } from 'react';
import {
  DEFAULT_CALL_VOICE, DEFAULT_VOICE_PREFERENCES, VOICE_ADJUSTMENT_MAX, VOICE_ADJUSTMENT_MIN,
  VOICE_PRESETS, voiceSessionRequest, type VoiceAPI, type VoiceSpeakerPreferences,
} from '../../../shared/voice';
import { Icon } from '../../shared/icons/icon';
import { errorText } from '../../shared/models/store';
import styles from './voice-speaker-settings.module.scss';

const adjustments = [
  { key: 'loudness', label: '音量', icon: 'volume', min: '50%', max: '200%' },
  { key: 'speed', label: '语速', icon: 'playback-speed', min: '0.5×', max: '2×' },
] as const;
const presetGroups = [...new Set(VOICE_PRESETS.map(preset => preset.group))];

export function VoiceSpeakerSettings({ api, endpoint }: { api: VoiceAPI; endpoint: string }) {
  const [saved, setSaved] = useState<VoiceSpeakerPreferences>();
  const [draft, setDraft] = useState<VoiceSpeakerPreferences>();
  const [expanded, setExpanded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [playback, setPlayback] = useState<'idle' | 'loading' | 'playing'>('idle');
  const preview = useRef<AbortController | null>(null);
  const player = useRef<HTMLAudioElement>(null);
  const lifetime = useRef<AbortController | null>(null);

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

  async function togglePreview() {
    if (preview.current) {
      preview.current.abort();
      return;
    }
    const audio = player.current;
    if (!audio || !draft || !api.speakerPreviewAccess) return;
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
      const key = await api.speakerPreviewAccess(endpoint);
      const releaseAccess = () => { void api.releaseSpeakerPreview?.(key).catch(() => {}); };
      if (signal.aborted) {
        releaseAccess();
        return;
      }
      signal.addEventListener('abort', releaseAccess, { once: true });
      const being = new URL(endpoint).pathname.slice(1);
      const response = await fetch('beings://desktop/v1/realtime/' + encodeURIComponent(being), {
        method: 'POST', credentials: 'omit', cache: 'no-store', signal,
        headers: { 'Content-Type': 'application/json', 'X-Voice-Access': key, 'X-Portal-Being-Endpoint': endpoint },
        body: JSON.stringify(voiceSessionRequest(draft)),
      });
      if (!response.ok) {
        const message = `音色试听失败（HTTP ${response.status}），请重试。`;
        throw new Error(response.status === 409 ? errorText(await response.text(), message) : message);
      }
      const blob = await response.blob();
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

  async function save() {
    const signal = lifetime.current!.signal;
    setError('');
    setSaving(true);
    try {
      const value = await api.speakerPreferences!(endpoint, draft);
      if (signal.aborted) return;
      setSaved(value);
      setDraft(value);
      setExpanded(false);
      setNotice('已保存，下次通话生效。');
    } catch (reason) {
      if (!signal.aborted) setError(errorText(reason));
    } finally {
      if (!signal.aborted) setSaving(false);
    }
  }

  if (!draft || !saved) return error ? <p className="form-error" role="alert">{error}</p> :
    <p className="field-help" role="status">正在读取通话设置…</p>;

  const selected = VOICE_PRESETS.find(preset => preset.id === draft.selectedId) ?? VOICE_PRESETS[0];
  const dirty = saved.selectedId !== draft.selectedId || saved.loudness !== draft.loudness || saved.speed !== draft.speed;
  const atDefault = draft.selectedId === DEFAULT_CALL_VOICE && draft.loudness === 0 && draft.speed === 0;
  return <div className={styles.root}>
    <div className={styles.picker}>
      <div className={styles.pickerHeader}>
        <button type="button" className={styles.pickerButton} aria-expanded={expanded}
          aria-controls="call-voice-options" aria-label={`更换音色，已选${selected.name}`}
          disabled={saving} onClick={() => setExpanded(!expanded)}>
          <span className={styles.voiceMark}><Icon name="chat-audio" /></span>
          <span className={styles.selection}><small>预设音色</small><strong>{selected.name}</strong></span>
          <span className={styles.toggle}><span>{expanded ? '收起' : '更换音色'}</span><Icon name="chevron-down-16" /></span>
        </button>
        {api.speakerPreviewAccess && <button type="button" className={styles.previewButton} onClick={() => void togglePreview()}>
          <Icon name={playback === 'idle' ? 'play-20' : 'chat-composer-stop'} />
          {playback === 'loading' ? '取消试听' : playback === 'playing' ? '停止试听' : '试听'}
        </button>}
      </div>
      <audio ref={player} hidden />
      <div id="call-voice-options" hidden={!expanded} className={styles.options} role="radiogroup" aria-label="预设音色">
        {presetGroups.map(group => <div key={group}>
          <h3>{group}</h3>
          <div className={styles.optionGrid}>
            {VOICE_PRESETS.filter(preset => preset.group === group).map(preset => <label key={preset.id} className={styles.option}>
              <input type="radio" name="call-voice" value={preset.id} checked={preset.id === selected.id}
                disabled={saving} onChange={() => edit({ ...draft, selectedId: preset.id })} />
              <span>{preset.name}</span>
            </label>)}
          </div>
        </div>)}
      </div>
    </div>
    <div className={styles.controls}>
      {adjustments.map(({ key, label, icon, min, max }) => {
        const value = key === 'speed' ? `${(100 + draft[key]) / 100}×` : `${100 + draft[key]}%`;
        return <div key={key} className={styles.control}>
          <div className={styles.controlHeader}>
            <label htmlFor={`call-voice-${key}`}><Icon name={icon} />{label}</label>
            <span className={styles.readout}>{value}</span>
          </div>
          <input type="range" id={`call-voice-${key}`} min={VOICE_ADJUSTMENT_MIN} max={VOICE_ADJUSTMENT_MAX}
            step={5} value={draft[key]} aria-valuetext={value} disabled={saving}
            onChange={event => edit({ ...draft, [key]: event.currentTarget.valueAsNumber })} />
          <div className={styles.scale} aria-hidden="true"><span>{min}</span><span>标准</span><span>{max}</span></div>
        </div>;
      })}
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className={styles.footer}>
      <p role="status">{playback === 'loading' ? '正在准备试听…' : playback === 'playing' ? '正在试听当前设置。' :
        notice || (dirty ? '有未保存的更改，下次通话前请保存。' : '仅用于当前 Being，保存后下次通话生效。')}</p>
      <div className={styles.actions}>
        <button type="button" className="secondary" disabled={atDefault || saving}
          onClick={() => edit(DEFAULT_VOICE_PREFERENCES)}>恢复默认</button>
        <button type="button" className="primary" disabled={!dirty || saving}
          onClick={() => void save()}>{saving ? '保存中…' : '保存设置'}</button>
      </div>
    </div>
  </div>;
}
