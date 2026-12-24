import type { BrowserWindow, Event } from 'electron';
import { logDouyin } from '../log.js';
import {
  chromeVersion,
  collectListUrl,
  douyinUaMetadata,
  douyinUseCdpPageHookCapture,
  douyinUseFetchDebuggerCapture,
  douyinUserAgent
} from './constants.js';
import { buildStealthScript } from './injected-scripts.js';
import { debugListenerAttached, debuggerDetachListenerAttached } from './state.js';

export type CdpMessageListener = (win: BrowserWindow, method: string, params: Record<string, unknown>) => void;
export type CdpAttachedListener = (win: BrowserWindow) => void;

const cdpMessageListeners = new Set<CdpMessageListener>();
const cdpAttachedListeners = new Set<CdpAttachedListener>();
const messageListenerAttached = new WeakSet<BrowserWindow>();

export function registerCdpMessageListener(listener: CdpMessageListener): () => void {
  cdpMessageListeners.add(listener);
  return () => {
    cdpMessageListeners.delete(listener);
  };
}

export function registerCdpAttachedListener(listener: CdpAttachedListener): () => void {
  cdpAttachedListeners.add(listener);
  return () => {
    cdpAttachedListeners.delete(listener);
  };
}

function attachMessageDispatcher(win: BrowserWindow) {
  if (messageListenerAttached.has(win)) return;
  messageListenerAttached.add(win);
  win.webContents.debugger.on('message', (_event: Event, method: string, params: unknown) => {
    const payload = params && typeof params === 'object' ? (params as Record<string, unknown>) : {};
    for (const listener of cdpMessageListeners) {
      try {
        listener(win, method, payload);
      } catch (error) {
        logDouyin('cdp message listener error', {
          method,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }
  });
}

function notifyCdpAttached(win: BrowserWindow) {
  for (const listener of cdpAttachedListeners) {
    try {
      listener(win);
    } catch (error) {
      logDouyin('cdp attached listener error', error instanceof Error ? error.message : String(error));
    }
  }
}

export function ensureWindowDebuggerAttached(win: BrowserWindow): boolean {
  if (win.isDestroyed()) return false;
  const { debugger: devtools } = win.webContents;
  if (!devtools.isAttached()) {
    try {
      devtools.attach('1.3');
    } catch {
      logDouyin('debugger attach failed');
      return false;
    }
  }
  attachMessageDispatcher(win);
  notifyCdpAttached(win);
  return true;
}

export async function enableNetworkTracking(win: BrowserWindow): Promise<void> {
  if (!ensureWindowDebuggerAttached(win)) return;
  await win.webContents.debugger.sendCommand('Network.enable', {
    maxResourceBufferSize: 1024 * 1024 * 50,
    maxTotalBufferSize: 1024 * 1024 * 100
  });
}

export function attachDouyinDebugger(win: BrowserWindow) {
  if (debugListenerAttached.has(win)) return;
  const { debugger: devtools } = win.webContents;
  if (!devtools.isAttached()) {
    try {
      devtools.attach('1.3');
      if (!debuggerDetachListenerAttached.has(win)) {
        debuggerDetachListenerAttached.add(win);
        devtools.on('detach', (_event: Event, reason: string) => {
          logDouyin('debugger detached', reason);
          debugListenerAttached.delete(win);
          setTimeout(() => {
            if (win.isDestroyed() || win.webContents.isDevToolsOpened()) return;
            attachDouyinDebugger(win);
          }, 1000);
        });
      }
      attachMessageDispatcher(win);
      if (douyinUseFetchDebuggerCapture) {
        devtools.sendCommand('Network.enable', {
          maxResourceBufferSize: 1024 * 1024 * 50,
          maxTotalBufferSize: 1024 * 1024 * 100
        }).catch(() => undefined);
        devtools.sendCommand('Fetch.enable', {
          patterns: [{ requestStage: 'Response' }]
        }).catch((error) => logDouyin('Fetch.enable failed', error));
      }
      devtools
        .sendCommand('Emulation.setUserAgentOverride', {
          userAgent: douyinUserAgent,
          platform: 'macOS',
          userAgentMetadata: douyinUaMetadata
        })
        .catch((error) => logDouyin('user agent override failed', error instanceof Error ? error.message : error));
      devtools
        .sendCommand('Page.addScriptToEvaluateOnNewDocument', {
          source: buildStealthScript({
            userAgent: douyinUserAgent,
            uaMetadata: douyinUaMetadata,
            chromeVersion,
            useCdpPageHookCapture: douyinUseCdpPageHookCapture,
            collectListUrl
          })
        })
        .catch((error) => logDouyin('navigator override failed', error instanceof Error ? error.message : error));
      notifyCdpAttached(win);
      logDouyin('debugger attached');
    } catch {
      logDouyin('debugger attach failed');
      return;
    }
  } else {
    attachMessageDispatcher(win);
    notifyCdpAttached(win);
  }
  debugListenerAttached.add(win);
}
