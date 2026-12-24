import type { BrowserWindow } from 'electron';
import { evaluateAccountTickDiagnostic } from '../../shared/douyin-account-sources.js';
import { DouyinIpc } from '../../shared/ipc-channels.js';
import type { DouyinAccountCaptureStrategy, DouyinTaskConfig, DouyinTaskState } from '../../shared/types.js';
import { logDouyin } from '../log.js';
import { updateTrayMenu } from '../tray.js';
import { douyinPageReadyWaitMs, douyinPostTaskPauseMs, douyinUserAgent } from './constants.js';
import { clearPendingCapture, createPendingCapture, handleCapturedCollectsVideoList } from './capture.js';
import { enableNetworkTracking, ensureWindowDebuggerAttached, registerCdpMessageListener } from './debugger.js';
import { refreshImRunner, setImStatePublisher, startImTask, stopImRunner } from './im-monitor.js';
import { state } from './state.js';
import { isCollectListUrl, taskLabel, wait } from './tasks.js';
import { applyRunnerVisibility, ensureRunnerWindow, showDouyinWindowNow, syncRunnerCaptureConfig } from './window.js';
import type { DouyinRunner } from './types.js';

function currentRunnerIntervalMs(runner: DouyinRunner) {
  const seconds = runner.intervalMode === 'long' ? runner.task.longIntervalSeconds : runner.task.shortIntervalSeconds;
  return seconds * 1000;
}

export function currentTaskState(runner: DouyinRunner): DouyinTaskState {
  const isIm = runner.task.taskKind === 'im-group';
  const isAccount = runner.task.taskKind === 'account-source';
  return {
    taskId: runner.taskId,
    running: runner.running,
    mode: runner.intervalMode,
    currentIntervalSeconds: Math.round(currentRunnerIntervalMs(runner) / 1000),
    shortIntervalSeconds: runner.task.shortIntervalSeconds,
    longIntervalSeconds: runner.task.longIntervalSeconds,
    sameIdsCount: runner.sameIdsCount,
    retryLimit: runner.task.retryLimit,
    nextRunAt: runner.nextRunAt,
    tickRunning: runner.tickRunning,
    windowOpen: Boolean(runner.window && !runner.window.isDestroyed()),
    hidden: runner.runHidden,
    activeTaskLabel: runner.tickRunning ? taskLabel(runner.task) : '',
    taskKind: runner.task.taskKind || 'http-list',
    ...(isAccount ? {
      accountCaptureStrategy: runner.task.accountCaptureStrategy || 'page-hook',
      ...(runner.accountDiagnostic ? { accountDiagnostic: runner.accountDiagnostic } : {})
    } : {}),
    ...(isIm ? {
      imStrategy: runner.task.imStrategy || 'network-proto',
      imConnected: Boolean(runner.imConnected),
      ...(runner.imDiagnostic ? { imDiagnostic: runner.imDiagnostic } : {}),
      imMatchedCount: runner.imMatchedCount || 0
    } : {})
  };
}

export function collectTasksState() {
  const states: Record<string, DouyinTaskState> = {};
  for (const runner of state.runners.values()) {
    states[runner.taskId] = currentTaskState(runner);
  }
  return states;
}

export function sendTasksState() {
  state.mainWindow?.webContents.send(DouyinIpc.tasksState, collectTasksState());
  updateTrayMenu();
}

setImStatePublisher(sendTasksState);

function resetRunnerIntervalState(runner: DouyinRunner) {
  runner.intervalMode = 'short';
  runner.sameIdsCount = 0;
}

function cleanupAccountCdpCapture(runner: DouyinRunner) {
  if (runner.accountCdpCleanup) {
    try {
      runner.accountCdpCleanup();
    } catch {
      // ignore cleanup error
    }
    runner.accountCdpCleanup = undefined;
  }
}

function setupAccountCdpCapture(runner: DouyinRunner, win: BrowserWindow) {
  if (runner.task.taskKind !== 'account-source' || runner.task.accountCaptureStrategy !== 'cdp-network') {
    cleanupAccountCdpCapture(runner);
    return;
  }
  if (runner.accountCdpCleanup) {
    void enableNetworkTracking(win).catch(() => undefined);
    return;
  }
  if (!ensureWindowDebuggerAttached(win)) {
    runner.accountDiagnostic = {
      strategy: 'cdp-network',
      level: 'error',
      code: 'cdp_attach_failed',
      message: 'CDP 调试器挂载失败，无法启用网络层采集',
      detail: '可能被 F12 DevTools 占用或窗口异常；可关闭 DevTools 后重试，或切换至页面 Hook。',
      suggestedStrategy: 'page-hook',
      updatedAt: new Date().toISOString()
    };
    sendTasksState();
    return;
  }

  const pendingRequests = new Map<string, { url: string; status: number }>();
  const offMessage = registerCdpMessageListener((eventWin, method, params) => {
    if (!runner.running || eventWin !== win || win.isDestroyed()) return;
    if (method === 'Network.responseReceived') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      const response = params.response && typeof params.response === 'object'
        ? (params.response as { url?: unknown; status?: unknown })
        : undefined;
      const url = typeof response?.url === 'string' ? response.url : '';
      if (!requestId || !url || !isCollectListUrl(url, runner.task)) return;
      pendingRequests.set(requestId, {
        url,
        status: typeof response?.status === 'number' ? response.status : 0
      });
      return;
    }

    if (method === 'Network.loadingFinished') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      if (!requestId) return;
      const meta = pendingRequests.get(requestId);
      if (!meta) return;
      pendingRequests.delete(requestId);
      void win.webContents.debugger
        .sendCommand('Network.getResponseBody', { requestId })
        .then((res) => {
          const result = res as { body?: unknown; base64Encoded?: unknown };
          if (typeof result.body !== 'string') return;
          const body = result.base64Encoded
            ? Buffer.from(result.body, 'base64').toString('utf8')
            : result.body;
          runner.accountConsecutiveBodyErrors = 0;
          handleCapturedCollectsVideoList(runner, {
            url: meta.url,
            status: meta.status,
            body,
            source: 'cdp-network',
            receivedAt: new Date().toISOString()
          });
        })
        .catch((error) => {
          const nextErrors = (runner.accountConsecutiveBodyErrors || 0) + 1;
          runner.accountConsecutiveBodyErrors = nextErrors;
          logDouyin('cdp-network getResponseBody failed', {
            taskId: runner.taskId,
            url: meta.url,
            errors: nextErrors,
            error: error instanceof Error ? error.message : String(error)
          });
          if (nextErrors >= 2) {
            runner.accountDiagnostic = {
              strategy: 'cdp-network',
              level: 'error',
              code: 'cdp_body_failed',
              message: `CDP 网络层连续 ${nextErrors} 次读取响应体失败`,
              detail: '响应缓冲区可能被浏览器回收或被 DevTools 干扰；建议切换至页面 Hook 并重启。',
              suggestedStrategy: 'page-hook',
              updatedAt: new Date().toISOString()
            };
            sendTasksState();
          }
        });
    }
  });

  runner.accountCdpCleanup = () => {
    pendingRequests.clear();
    offMessage();
  };
  void enableNetworkTracking(win).catch(() => undefined);
}

async function checkDouyinPageLoginRequired(win: BrowserWindow | undefined): Promise<boolean> {
  if (!win || win.isDestroyed()) return false;
  try {
    return Boolean(await win.webContents.executeJavaScript(`(() => {
      const loginButtons = Array.from(document.querySelectorAll('button')).filter((btn) => {
        const text = (btn.textContent || '').trim();
        const r = btn.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && text === '登录';
      });
      const bodyText = document.body?.innerText || '';
      return bodyText.includes('登录后免费畅享高清视频') || bodyText.includes('扫码登录') || loginButtons.length > 0;
    })()`, true));
  } catch {
    return false;
  }
}

async function clickTextOnPage(win: BrowserWindow, runner: DouyinRunner) {
  const task = runner.task;
  const targetText = (task.clickTargetText || task.clickText).trim();
  if (!targetText) {
    logDouyin('skip click: empty text', { taskId: task.id });
    return;
  }
  logDouyin('click text on page', { taskId: task.id, clickText: targetText });
  const result = await win.webContents.executeJavaScript(
    `
      (() => {
        const keyword = ${JSON.stringify(targetText)};
        const candidates = Array.from(document.querySelectorAll('p'));
        const target = candidates.find((element) => {
          const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && (element.textContent || '').includes(keyword);
        });
        if (!target) return { clicked: false, reason: '未找到匹配 p 标签' };
        target.scrollIntoView({ block: 'center', inline: 'center' });
        const rect = target.getBoundingClientRect();
        const chain = [];
        let current = target;
        while (current && chain.length < 5) {
          chain.push({
            tag: current.tagName.toLowerCase(),
            role: current.getAttribute('role'),
            className: typeof current.className === 'string' ? current.className : '',
            text: (current.textContent || '').trim().slice(0, 80)
          });
          current = current.parentElement;
        }
        return {
          clicked: true,
          text: (target.textContent || '').trim().slice(0, 120),
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          chain
        };
      })()
    `
  ) as { clicked?: boolean; reason?: string; text?: string; x?: number; y?: number };
  if (result.clicked && typeof result.x === 'number' && typeof result.y === 'number') {
    runner.accountClickFailedLastTick = false;
    win.webContents.sendInputEvent({ type: 'mouseMove', x: result.x, y: result.y });
    win.webContents.sendInputEvent({ type: 'mouseDown', x: result.x, y: result.y, button: 'left', clickCount: 1 });
    win.webContents.sendInputEvent({ type: 'mouseUp', x: result.x, y: result.y, button: 'left', clickCount: 1 });
  } else {
    runner.accountClickFailedLastTick = true;
    if (task.showOnClickFailure) showDouyinWindowNow(win);
  }
  logDouyin('click result', { taskId: task.id, ...result });
  state.mainWindow?.webContents.send(DouyinIpc.clickResult, {
    taskId: task.id,
    taskClickText: task.clickText,
    ...result,
    clickedAt: new Date().toISOString()
  });
}

async function runSingleTask(runner: DouyinRunner) {
  const task = runner.task;
  runner.accountClickFailedLastTick = false;
  const win = ensureRunnerWindow(runner);
  setupAccountCdpCapture(runner, win);
  const capturePromise = createPendingCapture(runner);
  await win.loadURL(task.favoriteUrl, { userAgent: douyinUserAgent });
  await wait(douyinPageReadyWaitMs);
  if (task.skipClick) {
    state.mainWindow?.webContents.send(DouyinIpc.clickResult, {
      taskId: task.id,
      taskClickText: task.clickText,
      clicked: true,
      text: task.clickText,
      skipped: true,
      clickedAt: new Date().toISOString()
    });
  } else {
    await clickTextOnPage(win, runner).catch((error) => {
      runner.accountClickFailedLastTick = true;
      if (task.showOnClickFailure && runner.window && !runner.window.isDestroyed()) showDouyinWindowNow(runner.window);
      state.mainWindow?.webContents.send(DouyinIpc.clickResult, {
        taskId: task.id,
        taskClickText: task.clickText,
        clicked: false,
        reason: error instanceof Error ? error.message : '模拟点击失败',
        clickedAt: new Date().toISOString()
      });
    });
  }
  const result = await capturePromise;
  await wait(douyinPostTaskPauseMs);
  return result;
}

function scheduleRunnerTick(runner: DouyinRunner) {
  if (!runner.running) return;
  if (runner.timer) clearTimeout(runner.timer);
  const delayMs = currentRunnerIntervalMs(runner);
  runner.nextRunAt = new Date(Date.now() + delayMs).toISOString();
  runner.timer = setTimeout(() => void runRunnerTick(runner), delayMs);
  sendTasksState();
  logDouyin('monitor next tick scheduled', {
    taskId: runner.taskId,
    mode: runner.intervalMode,
    delayMs,
    sameIdsCount: runner.sameIdsCount,
    retryLimit: runner.task.retryLimit
  });
}

async function runRunnerTick(runner: DouyinRunner) {
  if (!runner.running) return;
  if (runner.tickRunning) {
    logDouyin('monitor tick skipped: already running', { taskId: runner.taskId });
    return;
  }
  runner.tickRunning = true;
  runner.nextRunAt = '';
  sendTasksState();
  logDouyin('monitor tick start', { taskId: runner.taskId });
  try {
    if (!runner.running) return;
    // 单任务执行期间窗口可能被停止/销毁（destroyOnStop），loadURL/executeJavaScript
    // 可能因窗口销毁而 reject；捕获后按「本轮无变化」处理，避免未处理拒绝。
    let result;
    try {
      result = await runSingleTask(runner);
    } catch (error) {
      logDouyin('monitor tick run failed', { taskId: runner.taskId, error: error instanceof Error ? error.message : String(error) });
      result = { captured: false, changed: false, awemeIds: [] };
    }
    if (result.changed) {
      runner.intervalMode = 'short';
      runner.sameIdsCount = 0;
    } else {
      runner.sameIdsCount = Math.min(runner.sameIdsCount + 1, runner.task.retryLimit);
      if (runner.sameIdsCount >= runner.task.retryLimit) runner.intervalMode = 'long';
    }
    if (runner.task.taskKind === 'account-source') {
      const strategy: DouyinAccountCaptureStrategy = runner.task.accountCaptureStrategy === 'cdp-network' ? 'cdp-network' : 'page-hook';
      const nextTimeouts = result.captured ? 0 : (runner.accountConsecutiveTimeouts || 0) + 1;
      runner.accountConsecutiveTimeouts = nextTimeouts;
      const keepCdpError = runner.accountDiagnostic?.code === 'cdp_attach_failed'
        || runner.accountDiagnostic?.code === 'cdp_body_failed';
      if (!keepCdpError || (result.captured && result.awemeIds.length > 0)) {
        const needsLoginCheck = !result.captured || result.awemeIds.length === 0 || Boolean(runner.accountClickFailedLastTick);
        const loginRequired = needsLoginCheck ? await checkDouyinPageLoginRequired(runner.window) : false;
        runner.accountDiagnostic = evaluateAccountTickDiagnostic({
          strategy,
          captured: result.captured,
          awemeCount: result.awemeIds.length,
          consecutiveTimeouts: nextTimeouts,
          loginRequired,
          clickFailed: Boolean(runner.accountClickFailedLastTick),
          clickTargetText: runner.task.clickTargetText || runner.task.clickText
        });
      }
    }
    logDouyin('monitor tick done', {
      taskId: runner.taskId,
      hasChanged: result.changed,
      mode: runner.intervalMode,
      sameIdsCount: runner.sameIdsCount
    });
  } finally {
    clearPendingCapture(runner);
    runner.tickRunning = false;
    if (runner.running) scheduleRunnerTick(runner);
    else sendTasksState();
  }
}

export function stopRunner(runner: DouyinRunner, opts: { destroyWindow: boolean }) {
  runner.running = false;
  if (runner.timer) clearTimeout(runner.timer);
  runner.timer = undefined;
  runner.nextRunAt = '';
  clearPendingCapture(runner);
  stopImRunner(runner);
  cleanupAccountCdpCapture(runner);
  if (opts.destroyWindow) {
    if (runner.window && !runner.window.isDestroyed()) runner.window.destroy();
    runner.window = undefined;
    runner.seenIds = [];
    state.runners.delete(runner.taskId);
  }
  sendTasksState();
  logDouyin('monitor stopped', { taskId: runner.taskId, destroyWindow: opts.destroyWindow });
}

export function startTask(cfg: DouyinTaskConfig) {
  let runner = state.runners.get(cfg.id);
  if (runner) {
    if (runner.timer) clearTimeout(runner.timer);
    runner.timer = undefined;
    clearPendingCapture(runner);
    stopImRunner(runner);
    cleanupAccountCdpCapture(runner);
    runner.task = cfg;
    runner.runHidden = cfg.runHidden;
    runner.seenIds = [];
    runner.imMatchedCount = 0;
    runner.imDiagnostic = undefined;
    runner.accountDiagnostic = undefined;
    runner.accountConsecutiveTimeouts = 0;
    runner.accountConsecutiveBodyErrors = 0;
    runner.accountClickFailedLastTick = false;
  } else {
    runner = {
      taskId: cfg.id,
      task: cfg,
      intervalMode: 'short',
      sameIdsCount: 0,
      running: false,
      tickRunning: false,
      nextRunAt: '',
      runHidden: cfg.runHidden,
      seenIds: [],
      imMatchedCount: 0
    };
    state.runners.set(cfg.id, runner);
  }
  resetRunnerIntervalState(runner);
  runner.running = true;
  runner.nextRunAt = '';
  sendTasksState();
  logDouyin('start task', {
    taskId: cfg.id,
    taskKind: cfg.taskKind || 'http-list',
    imStrategy: cfg.imStrategy,
    partition: cfg.partition,
    hidden: cfg.runHidden,
    showOnClickFailure: cfg.showOnClickFailure,
    shortIntervalSeconds: cfg.shortIntervalSeconds,
    longIntervalSeconds: cfg.longIntervalSeconds,
    retryLimit: cfg.retryLimit,
    destroyOnStop: cfg.destroyOnStop
  });
  if (cfg.taskKind === 'im-group') {
    startImTask(runner);
    return;
  }
  void runRunnerTick(runner);
}

export function startAll(cfgs: DouyinTaskConfig[]) {
  for (const cfg of cfgs) startTask(cfg);
}

export function stopTask(taskId: string, destroyWindowOverride?: boolean) {
  const runner = state.runners.get(taskId);
  if (!runner) return;
  const destroyWindow = destroyWindowOverride ?? runner.task.destroyOnStop;
  stopRunner(runner, { destroyWindow });
}

export function stopAll(destroyWindowOverride?: boolean) {
  for (const runner of [...state.runners.values()]) {
    const destroyWindow = destroyWindowOverride ?? runner.task.destroyOnStop;
    stopRunner(runner, { destroyWindow });
  }
}

export function refreshTask(taskId: string) {
  const runner = state.runners.get(taskId);
  if (!runner || !runner.running) throw new Error('监听未启动');
  if (runner.task.taskKind === 'im-group') {
    void refreshImRunner(runner);
    return;
  }
  if (runner.timer) clearTimeout(runner.timer);
  runner.timer = undefined;
  runner.nextRunAt = '';
  void runRunnerTick(runner);
}

export function setRunnerHidden(taskId: string, hidden: boolean) {
  const runner = state.runners.get(taskId);
  if (!runner) return;
  runner.runHidden = hidden;
  applyRunnerVisibility(runner);
  sendTasksState();
}
