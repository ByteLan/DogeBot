import { app, Menu, type BrowserWindow } from 'electron';
import { logDouyin } from './log.js';
import { installDevToolsShortcut, isBlockedDeeplinkUrl, registerBlockedDeeplinkHandlers } from './navigation.js';
import { createTray } from './tray.js';
import { createWindow, registerWindowIpc, showMainWindow } from './main-window.js';
import { registerDouyinIpc } from './douyin/ipc.js';
import { registerSettingsIpc } from './settings.js';
import { startDebugServerIfEnabled, stopDebugServer } from './debug/server.js';
import { state } from './douyin/state.js';

function parseRemoteDebuggingPort(raw: string | undefined): number | undefined {
  if (!raw || !/^\d+$/.test(raw.trim())) return undefined;
  const port = Number(raw.trim());
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
}

app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');
app.commandLine.appendSwitch('lang', 'zh-CN');
const remoteDebuggingPort = parseRemoteDebuggingPort(process.env.DOGEBOT_REMOTE_DEBUGGING_PORT);
if (remoteDebuggingPort) {
  app.commandLine.appendSwitch('remote-debugging-port', String(remoteDebuggingPort));
}

app.on('open-url', (event: any, url: string) => {
  if (!isBlockedDeeplinkUrl(url)) return;
  event.preventDefault();
  logDouyin('swallowed registered deeplink', url);
});

app.on('browser-window-created', (_event: any, win: BrowserWindow) => {
  installDevToolsShortcut(win);
});

registerDouyinIpc();
registerWindowIpc();
registerSettingsIpc();

app.whenReady().then(() => {
  Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate([
    { role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }
  ]) : null);
  registerBlockedDeeplinkHandlers();
  createTray();
  createWindow();
  startDebugServerIfEnabled();
});
app.on('before-quit', () => {
  state.appQuitting = true;
  stopDebugServer();
});
app.on('window-all-closed', () => {
  if (state.appQuitting) app.quit();
});
app.on('activate', () => {
  showMainWindow();
});
