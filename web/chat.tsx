import './language';
import { useEffect, useMemo, useSyncExternalStore, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { IntelligentUIExamples } from '../desktop/renderer/chat/components/intelligent-ui-examples';
import type { Message } from '../desktop/renderer/chat/models/chat';
import { withVoiceHistory } from '../desktop/renderer/chat/models/voice-messages';
import { ChatApp, ChatView } from '../desktop/renderer/chat/page';
import { useLocale } from '../desktop/renderer/shared/hooks/use-locale';
import { useModel } from '../desktop/renderer/shared/hooks/use-model';
import { useVoice } from '../desktop/renderer/voice/use-voice';
import { readChatConnection, deploymentConnection, type WebConnection } from './connection';
import { loadDeployment } from './deployment';
import { t } from './locales';
import { createWebVoice } from './voice';
import '../desktop/renderer/chat/document.scss';
import 'highlight.js/styles/github-dark.min.css';
import './chat.scss';

const root = createRoot(document.getElementById('root')!);
const saved = readChatConnection();
const connection = saved && (await deploymentConnection(saved));

const noRows: Message[] = [];
const emptyHistory = () => noRows;
const inactive = () => () => {};

function ForegroundChat({
  connection,
  account,
  ...props
}: ComponentProps<typeof ChatView> & { connection: WebConnection; account: string }) {
  const state = useModel(props.state);
  const { sceneId = '', sceneLabel = '' } = state.currentScene;
  const api = useMemo(() => {
    if (!sceneId) return undefined;
    const scene = {
      scene_id: sceneId,
      scene_meta: { client: 'town-web', scene_label: sceneLabel || sceneId },
    };
    const history = (rows: readonly Message[]) =>
      withVoiceHistory(state.items, rows)
        .flatMap((item) => {
          if (
            item.kind !== 'message' ||
            item.sceneId !== sceneId ||
            item.role === 'system' ||
            item.queued ||
            item.streaming ||
            !item.text
          )
            return [];
          const source = item.voiceKey?.startsWith('voice:')
            ? 'voice-assistant'
            : item.voiceKey?.startsWith('user:')
              ? 'voice-user'
              : item.voiceKey?.startsWith('agent:')
                ? 'agent-result'
                : item.role === 'user'
                  ? 'text-user'
                  : 'text-being';
          return [
            { role: item.role === 'user' ? 'user' : 'assistant', content: item.text, source },
          ];
        })
        .slice(-20);
    return createWebVoice(connection, account, scene, history, () =>
      props.runtime.activeTypedWork?.(),
    );
  }, [connection, account, sceneId, sceneLabel, state, props.runtime]);
  const revision = state.params.get('revision');
  const { state: voice, command } = useVoice(
    api,
    sceneId,
    Boolean(api),
    sceneId,
    state.appendDictation,
  );
  const history = useSyncExternalStore(api?.onEvent ?? inactive, api?.historyRows ?? emptyHistory);
  useEffect(() => () => api?.dispose(), [api]);
  useEffect(() => {
    const stop = () => command('stop');
    const visibility = () => {
      if (document.hidden) stop();
    };
    const leftChat = (event: MessageEvent) => {
      const data = event.data;
      if (
        event.source === parent &&
        event.origin === location.origin &&
        revision &&
        data &&
        typeof data === 'object' &&
        data.revision === revision &&
        data.type === 'beings:web-voice-stop'
      )
        stop();
    };
    window.addEventListener('pagehide', stop);
    window.addEventListener('message', leftChat);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener('pagehide', stop);
      window.removeEventListener('message', leftChat);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [revision, command]);
  return <ChatView {...props} webVoice={{ state: voice, command, history }} />;
}

// Only the same-origin WebSocket relay supports authenticated voice calls.
const identity =
  connection &&
  (await loadDeployment()).mode === 'server' &&
  window.isSecureContext &&
  !!navigator.mediaDevices?.getUserMedia &&
  (await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(connection.endpoint + '\0' + connection.token),
  ));
const account = identity
  ? Array.from(new Uint8Array(identity), (byte) => byte.toString(16).padStart(2, '0')).join('')
  : '';
const View: typeof ChatView =
  connection && account
    ? (props) => <ForegroundChat {...props} connection={connection} account={account} />
    : ChatView;

function WebChat() {
  const language = useLocale();
  useEffect(() => {
    document.title = t('beingChat');
  }, [language]);
  return connection ? (
    <ChatApp
      inlineExamples={IntelligentUIExamples}
      connection={connection}
      keywordNavigation={false}
      mobileWeb
      View={View}
    />
  ) : (
    <p role="status">{t('connectYourBeingInTheWeb')}</p>
  );
}
root.render(<WebChat />);
