import { randomUUID } from 'node:crypto';
import {
  BrowserWindow,
  screen,
  type HandlerDetails,
  type WindowOpenHandlerResponse,
} from 'electron';
import { windowPresentation } from './window-presentation';

interface CallWindow {
  name?: string;
  expires: number;
  panel?: BrowserWindow;
}

const calls = new WeakMap<BrowserWindow, CallWindow>();

export function requestCallWindow(shell: BrowserWindow | null, action: 'request' | 'restore') {
  const call = shell && calls.get(shell);
  if (!call || shell.isDestroyed()) return;
  if (action === 'restore') {
    windowPresentation(shell).show();
  } else if (action === 'request' && !call.panel) {
    call.expires = Date.now() + 5000;
    call.name = 'call-' + randomUUID();
    return call.name;
  }
}

/** A single native surface for the shell's React portal. Audio stays in the original window. */
export function floatingCallWindow(shell: BrowserWindow) {
  const call: CallWindow = { expires: 0 };
  calls.set(shell, call);
  const close = () => call.panel?.destroy();
  shell.on('closed', close);
  shell.webContents.on('render-process-gone', close);
  return (details: HandlerDetails): WindowOpenHandlerResponse | undefined => {
    if (
      details.url !== 'about:blank' ||
      !call.name ||
      details.frameName !== call.name ||
      call.expires < Date.now() ||
      call.panel
    )
      return;
    call.name = undefined;
    const area = screen.getDisplayMatching(shell.getBounds()).workArea;
    const width = 286,
      height = 78;
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        width,
        height,
        x: area.x + area.width - width - 16,
        y: area.y + 48,
        frame: false,
        show: false,
        backgroundColor: '#00000000',
        transparent: true,
        hasShadow: false,
        alwaysOnTop: true,
        skipTaskbar: true,
        acceptFirstMouse: true,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
      },
      createWindow: (options) => {
        const panel = new BrowserWindow(options);
        call.panel = panel;
        panel.once('closed', () => {
          call.panel = undefined;
        });
        panel.once('ready-to-show', () => panel.showInactive());
        const contents = panel.webContents;
        contents.setWindowOpenHandler(() => ({ action: 'deny' }));
        contents.on('will-navigate', (event) => event.preventDefault());
        contents.on('will-frame-navigate', (event) => event.preventDefault());
        contents.on('content-bounds-updated', (event) => event.preventDefault());
        return contents;
      },
    };
  };
}
