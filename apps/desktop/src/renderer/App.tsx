import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, Button, Menu, Tooltip, Typography } from '@arco-design/web-react';
import { IconExport, IconMessage, IconRobot, IconSettings, IconVideoCamera } from '@arco-design/web-react/icon';
import { defaultFavoriteUrl, defaultCollectListUrl, defaultRequestUrlFilter } from '../shared/constants';
import { buildAccountSourceTaskFields } from '../shared/douyin-account-sources';
import { isValidHttpUrl } from '../shared/url';
import { useApi } from './api';
import { useDouyinBridge } from './douyin/hooks';
import { buildUrlHistory, mergeHistoryValues } from './douyin/utils';
import { useQrRegistration } from './feishu/hooks';
import { FeishuChatPanel } from './feishu/chat/FeishuChatPanel';
import {
  DEFAULT_PARTITION_ID,
  createDefaultTask,
  createPartitionId,
  initialServerUrl,
  partitionElectronId,
  readPositiveNumber,
  readOwnMessageAlignment,
  readChatReceiveMode,
  readStoredPartitions,
  readStoredStringList,
  readStoredTasks,
  usePersistentState
} from './storage';
import type {
  Bot,
  BotForm,
  Connection,
  DouyinAccountCaptureStrategy,
  DouyinAccountSourcesInfo,
  DouyinEvent,
  DouyinImGroupInfo,
  DouyinImStrategy,
  DouyinMonitorTaskPayload,
  DouyinPartition,
  DouyinTask,
  DouyinTaskState,
  LoginForm,
  QrBegin
} from './types';
import { LoginCard } from './components/LoginCard';
import { FeishuBotsCard } from './components/FeishuBotsCard';
import { DouyinMonitorCard } from './components/DouyinMonitorCard';
import { SettingsPanel } from './components/SettingsPanel';
import { useWindowVisibility } from './use-window-visibility';
import './workspace.css';

const { Title, Text } = Typography;

export function App() {
  const windowVisible = useWindowVisibility();
  const [workspaceView, setWorkspaceView] = useState<'bots' | 'chats' | 'douyin' | 'settings'>('bots');
  const [ownMessageAlignment, setOwnMessageAlignment] = usePersistentState(
    readOwnMessageAlignment,
    (value) => localStorage.setItem('dogebot.ownMessageAlignment', value)
  );
  const [receiveMode, setReceiveMode] = usePersistentState(
    readChatReceiveMode,
    (value) => localStorage.setItem('dogebot.chatReceiveMode', value)
  );
  const [token, setToken] = useState(() => localStorage.getItem('dogebot.token') || '');
  const [serverUrl, setServerUrl] = useState(initialServerUrl);
  const [message, setMessage] = useState('');
  const [loginForm, setLoginForm] = useState<LoginForm>({ username: '', password: '' });
  const [botForm, setBotForm] = useState<BotForm>({
    name: '',
    domain: 'feishu',
    appId: '',
    appSecret: '',
    verificationToken: '',
    encryptKey: ''
  });
  const [bots, setBots] = useState<Bot[]>([]);
  const [connections, setConnections] = useState<Connection[]>([]);
  const [qrRegistration, setQrRegistration] = useState<QrBegin | undefined>();
  const [douyinTasks, setDouyinTasks] = usePersistentState<DouyinTask[]>(
    readStoredTasks,
    (value) => localStorage.setItem('dogebot.douyinTasks', JSON.stringify(value))
  );
  const [douyinPartitions, setDouyinPartitions] = usePersistentState<DouyinPartition[]>(
    readStoredPartitions,
    (value) => localStorage.setItem('dogebot.douyinPartitions', JSON.stringify(value))
  );
  const [favoriteUrlHistory, setFavoriteUrlHistory] = usePersistentState<string[]>(
    () => readStoredStringList('dogebot.douyinFavoriteUrlHistory'),
    (value) => localStorage.setItem('dogebot.douyinFavoriteUrlHistory', JSON.stringify(value))
  );
  const [collectListUrlHistory, setCollectListUrlHistory] = usePersistentState<string[]>(
    () => readStoredStringList('dogebot.douyinCollectListUrlHistory'),
    (value) => localStorage.setItem('dogebot.douyinCollectListUrlHistory', JSON.stringify(value))
  );
  const [requestUrlFilterHistory, setRequestUrlFilterHistory] = usePersistentState<string[]>(
    () => readStoredStringList('dogebot.douyinRequestUrlFilterHistory'),
    (value) => localStorage.setItem('dogebot.douyinRequestUrlFilterHistory', JSON.stringify(value))
  );
  const [douyinRunHidden, setDouyinRunHidden] = usePersistentState<boolean>(
    () => localStorage.getItem('dogebot.douyinRunHidden') === '1',
    (value) => localStorage.setItem('dogebot.douyinRunHidden', value ? '1' : '0')
  );
  const [douyinShowOnClickFailure, setDouyinShowOnClickFailure] = usePersistentState<boolean>(
    () => localStorage.getItem('dogebot.douyinShowOnClickFailure') === '1',
    (value) => localStorage.setItem('dogebot.douyinShowOnClickFailure', value ? '1' : '0')
  );
  const [douyinShortIntervalSeconds, setDouyinShortIntervalSeconds] = usePersistentState<number>(
    () => readPositiveNumber('dogebot.douyinShortIntervalSeconds', 10),
    (value) => localStorage.setItem('dogebot.douyinShortIntervalSeconds', String(value))
  );
  const [douyinLongIntervalSeconds, setDouyinLongIntervalSeconds] = usePersistentState<number>(
    () => readPositiveNumber('dogebot.douyinLongIntervalSeconds', 60),
    (value) => localStorage.setItem('dogebot.douyinLongIntervalSeconds', String(value))
  );
  const [douyinRetryLimit, setDouyinRetryLimit] = usePersistentState<number>(
    () => readPositiveNumber('dogebot.douyinRetryLimit', 3),
    (value) => localStorage.setItem('dogebot.douyinRetryLimit', String(value))
  );
  const [douyinStatus, setDouyinStatus] = useState(window.douyin ? '未开始' : 'Douyin preload 未加载，请检查终端日志');
  const [douyinTaskStates, setDouyinTaskStates] = useState<Record<string, DouyinTaskState>>({});
  const [douyinTaskStatusMap, setDouyinTaskStatusMap] = useState<Record<string, string>>({});
  const [douyinTaskEvents, setDouyinTaskEvents] = useState<Record<string, DouyinEvent[]>>({});
  const [imGroupsByPartition, setImGroupsByPartition] = useState<Record<string, DouyinImGroupInfo[]>>({});
  const [imGroupsLoadingPartition, setImGroupsLoadingPartition] = useState('');
  const [accountSourcesByPartition, setAccountSourcesByPartition] = useState<Record<string, DouyinAccountSourcesInfo>>({});
  const [accountSourcesLoadingPartition, setAccountSourcesLoadingPartition] = useState('');

  const loggedIn = Boolean(token);
  const viewingChat = workspaceView === 'chats' && windowVisible;
  const receiveEnabled = loggedIn && (receiveMode === 'always' || receiveMode === 'when-viewing' && viewingChat);
  const connectionMap = useMemo(() => new Map(connections.map((connection) => [connection.botId, connection])), [connections]);
  const activeDouyinTasks = useMemo(() => douyinTasks.filter((task) => task.enabled), [douyinTasks]);
  const favoriteUrlOptions = useMemo(
    () => buildUrlHistory(defaultFavoriteUrl, favoriteUrlHistory),
    [favoriteUrlHistory]
  );
  const collectListUrlOptions = useMemo(
    () => buildUrlHistory(defaultCollectListUrl, collectListUrlHistory),
    [collectListUrlHistory]
  );
  const requestUrlFilterOptions = useMemo(
    () => buildUrlHistory(defaultRequestUrlFilter, requestUrlFilterHistory),
    [requestUrlFilterHistory]
  );

  const { apiUrl, api } = useApi(serverUrl, token);

  const loadBots = useCallback(async (signal?: AbortSignal) => {
    const [botData, connectionData] = await Promise.all([
      api<{ bots: Bot[] }>('/api/feishu/bots', { signal }),
      api<{ connections: Connection[] }>('/api/feishu/connections', { signal })
    ]);
    if (!signal?.aborted) { setBots(botData.bots); setConnections(connectionData.connections); }
    return botData.bots;
  }, [api]);

  useEffect(() => {
    if (!token) return;
    loadBots().catch((error) => {
      console.error('[desktop renderer] load bots failed', error);
      setToken('');
      localStorage.removeItem('dogebot.token');
    });
  }, [loadBots, token]);

  useDouyinBridge({
    api,
    setDouyinTaskStates,
    setDouyinStatus,
    setDouyinTaskStatusMap,
    setDouyinTaskEvents
  });

  const requireDouyinBridge = () => {
    if (window.douyin) return window.douyin;
    const error = 'Douyin preload 未加载，请看终端是否有 preload 路径或脚本报错';
    console.error(`[douyin renderer] ${error}`);
    setDouyinStatus(error);
    throw new Error(error);
  };

  const login = async () => {
    try {
      const data = await api<{ token: string }>('/api/login', {
        method: 'POST',
        body: JSON.stringify(loginForm)
      });
      setToken(data.token);
      localStorage.setItem('dogebot.token', data.token);
      localStorage.setItem('dogebot.serverUrl', serverUrl);
      setMessage('登录成功');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '登录失败');
    }
  };

  const logout = () => {
    setToken('');
    localStorage.removeItem('dogebot.token');
    setMessage('已退出');
  };

  const createBot = async () => {
    try {
      await api('/api/feishu/bots', {
        method: 'POST',
        body: JSON.stringify(botForm)
      });
      setMessage('绑定成功');
      await loadBots();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '绑定失败');
    }
  };

  const probeBot = async (bot: Bot) => {
    await api(`/api/feishu/bots/${bot.id}/probe`, { method: 'POST' });
    setMessage('探测成功');
    await loadBots();
  };

  const deleteBot = async (bot: Bot) => {
    await api(`/api/feishu/bots/${bot.id}`, { method: 'DELETE' });
    setMessage('已删除');
    await loadBots();
  };

  const clearAdmin = async (bot: Bot) => {
    await api(`/api/feishu/bots/${bot.id}/clear-admin`, { method: 'POST' });
    setMessage('已清除管理员，下一个执行 /set-default 的用户将成为新管理员');
    await loadBots();
  };

  const beginQrRegistration = async () => {
    try {
      const registration = await api<QrBegin>('/api/feishu/qr-registration/begin', {
        method: 'POST',
        body: JSON.stringify({ domain: botForm.domain })
      });
      setQrRegistration(registration);
      setMessage('请打开扫码链接并完成飞书授权');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '发起扫码失败');
    }
  };

  useQrRegistration({
    qrRegistration,
    api,
    loadBots,
    setMessage,
    setQrRegistration
  });

  const updateDouyinTask = (taskId: string, patch: Partial<DouyinTask>) => {
    setDouyinTasks((tasks) => tasks.map((task) => (task.id === taskId ? { ...task, ...patch } : task)));
  };

  const addDouyinTask = () => {
    setDouyinTasks((tasks) => [...tasks, createDefaultTask()]);
  };

  const removeDouyinTask = (taskId: string) => {
    // 删除任务时强制销毁其窗口并回收 runner，不受 destroyOnStop 影响。
    window.douyin?.stopTask(taskId, true).catch((error) => console.error('[douyin renderer] stop task on remove failed', error));
    setDouyinTasks((tasks) => tasks.filter((task) => task.id !== taskId));
    setDouyinTaskStatusMap((records) => {
      const next = { ...records };
      delete next[taskId];
      return next;
    });
    setDouyinTaskEvents((records) => {
      const next = { ...records };
      delete next[taskId];
      return next;
    });
  };

  const deleteHistoryValue = (
    currentValue: string,
    setHistory: React.Dispatch<React.SetStateAction<string[]>>
  ) => {
    const target = currentValue.trim();
    if (!target) return;
    setHistory((items) => items.filter((item) => item !== target));
  };

  const rememberHistories = (payloads: DouyinMonitorTaskPayload[]) => {
    const httpPayloads = payloads.filter((task) => task.taskKind === 'http-list' || !task.taskKind);
    if (httpPayloads.length === 0) return;
    setFavoriteUrlHistory((current) => mergeHistoryValues(defaultFavoriteUrl, current, httpPayloads.map((task) => task.favoriteUrl)));
    setCollectListUrlHistory((current) => mergeHistoryValues(defaultCollectListUrl, current, httpPayloads.map((task) => task.collectListUrl)));
    setRequestUrlFilterHistory((current) => mergeHistoryValues(defaultRequestUrlFilter, current, httpPayloads.map((task) => task.requestUrlFilter)));
  };

  const buildTaskPayload = (task: DouyinTask, index?: number): DouyinMonitorTaskPayload => {
    const label = index != null ? `任务 ${index + 1}` : '任务';
    const clickText = task.clickText.trim();
    if (!clickText) throw new Error(`${label} 缺少 clickText（入库分组名）`);
    if (task.taskKind === 'account-source') {
      const sourceInfo = accountSourcesByPartition[task.partitionId];
      if (task.accountSourceType === 'collect-folder' && !task.accountFolderId.trim()) {
        throw new Error(`${label} 请先读取并选择具体收藏夹`);
      }
      const mapped = buildAccountSourceTaskFields({
        sourceType: task.accountSourceType,
        folderId: task.accountFolderId,
        folderName: task.accountFolderName,
        secUid: task.accountSecUid || sourceInfo?.secUid
      });
      if (!mapped.requestUrlFilter) {
        throw new Error(`${label} 缺少收藏夹 ID（collects_id）`);
      }
      return {
        id: task.id,
        partition: partitionElectronId(task.partitionId),
        taskKind: 'account-source',
        accountSourceType: task.accountSourceType,
        accountCaptureStrategy: task.accountCaptureStrategy,
        accountFolderId: task.accountFolderId.trim(),
        accountFolderName: task.accountFolderName.trim(),
        ...(mapped.clickTargetText ? { clickTargetText: mapped.clickTargetText } : {}),
        favoriteUrl: mapped.favoriteUrl,
        collectListUrl: mapped.collectListUrl,
        requestUrlFilter: mapped.requestUrlFilter,
        clickText,
        skipClick: mapped.skipClick,
        runHidden: task.runHidden,
        showOnClickFailure: task.showOnClickFailure,
        shortIntervalSeconds: task.shortIntervalSeconds,
        longIntervalSeconds: task.longIntervalSeconds,
        retryLimit: task.retryLimit,
        destroyOnStop: task.destroyOnStop
      };
    }
    if (task.taskKind === 'im-group') {
      const imGroupId = task.imGroupId.trim();
      const imGroupName = task.imGroupName.trim();
      if (!imGroupId && !imGroupName) throw new Error(`${label} 请选择或填写目标群 ID / 群名称`);
      return {
        id: task.id,
        partition: partitionElectronId(task.partitionId),
        taskKind: 'im-group',
        imStrategy: task.imStrategy,
        imGroupId,
        imGroupName,
        imIncludeHistory: task.imIncludeHistory,
        favoriteUrl: task.favoriteUrl.trim() || 'https://www.douyin.com',
        collectListUrl: task.collectListUrl.trim(),
        requestUrlFilter: task.requestUrlFilter.trim(),
        clickText,
        skipClick: true,
        runHidden: task.runHidden,
        showOnClickFailure: task.showOnClickFailure,
        shortIntervalSeconds: task.shortIntervalSeconds,
        longIntervalSeconds: task.longIntervalSeconds,
        retryLimit: task.retryLimit,
        destroyOnStop: task.destroyOnStop
      };
    }
    const favoriteUrl = task.favoriteUrl.trim();
    const collectListUrl = task.collectListUrl.trim();
    const requestUrlFilter = task.requestUrlFilter.trim();
    if (!favoriteUrl) throw new Error(`${label} 缺少 favoriteUrl`);
    if (!collectListUrl) throw new Error(`${label} 缺少 collectListUrl`);
    if (!requestUrlFilter) throw new Error(`${label} 缺少 URL 筛选字符串`);
    if (!isValidHttpUrl(favoriteUrl)) throw new Error(`${label} 的 favoriteUrl 不是有效 URL`);
    if (!isValidHttpUrl(collectListUrl)) throw new Error(`${label} 的 collectListUrl 不是有效 URL`);
    return {
      id: task.id,
      partition: partitionElectronId(task.partitionId),
      taskKind: 'http-list',
      favoriteUrl,
      collectListUrl,
      requestUrlFilter,
      clickText,
      skipClick: task.skipClick,
      runHidden: task.runHidden,
      showOnClickFailure: task.showOnClickFailure,
      shortIntervalSeconds: task.shortIntervalSeconds,
      longIntervalSeconds: task.longIntervalSeconds,
      retryLimit: task.retryLimit,
      destroyOnStop: task.destroyOnStop
    };
  };

  const loadAccountSources = async (partitionId: string, refresh: boolean) => {
    try {
      setAccountSourcesLoadingPartition(partitionId);
      const partition = partitionElectronId(partitionId);
      const bridge = requireDouyinBridge();
      const info = refresh
        ? await bridge.refreshAccountSources(partition)
        : await bridge.listAccountSources(partition);
      setAccountSourcesByPartition((prev) => ({ ...prev, [partitionId]: info }));
      setDouyinStatus(
        info.folders.length > 0 || info.secUid
          ? `已读取 ${info.folders.length} 个收藏夹${info.favoritingCount ? `、喜欢 ${info.favoritingCount} 条` : ''}`
          : '暂未捕获到收藏夹列表，请确认已登录并重试'
      );
    } catch (error) {
      setDouyinStatus(error instanceof Error ? error.message : '读取收藏夹与喜欢失败');
    } finally {
      setAccountSourcesLoadingPartition('');
    }
  };

  const loadImGroups = async (partitionId: string, refresh: boolean) => {
    try {
      setImGroupsLoadingPartition(partitionId);
      const partition = partitionElectronId(partitionId);
      const bridge = requireDouyinBridge();
      const groups = refresh
        ? await bridge.refreshImGroups(partition)
        : await bridge.listImGroups(partition);
      setImGroupsByPartition((prev) => ({ ...prev, [partitionId]: groups }));
      setDouyinStatus(groups.length > 0 ? `已读取 ${groups.length} 个抖音群聊` : '暂未捕获到群聊列表，请确认已登录并刷新抖音页面');
    } catch (error) {
      setDouyinStatus(error instanceof Error ? error.message : '读取抖音群列表失败');
    } finally {
      setImGroupsLoadingPartition('');
    }
  };

  const switchDouyinAccountStrategy = (task: DouyinTask, nextStrategy: DouyinAccountCaptureStrategy) => {
    const updated: DouyinTask = { ...task, accountCaptureStrategy: nextStrategy };
    updateDouyinTask(task.id, { accountCaptureStrategy: nextStrategy });
    void startDouyinTask(updated);
  };

  const switchDouyinImStrategy = (task: DouyinTask, nextStrategy: DouyinImStrategy) => {
    const updated: DouyinTask = { ...task, imStrategy: nextStrategy };
    updateDouyinTask(task.id, { imStrategy: nextStrategy });
    void startDouyinTask(updated);
  };

  const openDouyinLogin = async (partitionId: string) => {
    try {
      console.log('[douyin renderer] click login', partitionId);
      setDouyinStatus('正在打开 douyin.com...');
      await requireDouyinBridge().openLogin(partitionElectronId(partitionId));
      setDouyinStatus('已打开 douyin.com，请在弹出的浏览器窗口完成登录');
    } catch (error) {
      setDouyinStatus(error instanceof Error ? error.message : '打开抖音登录失败');
    }
  };

  const startDouyinTask = async (task: DouyinTask) => {
    try {
      const payload = buildTaskPayload(task);
      rememberHistories([payload]);
      setDouyinTaskStatusMap((records) => ({ ...records, [task.id]: '等待执行' }));
      setDouyinStatus(`任务「${task.clickText.trim() || task.id}」监听中`);
      await requireDouyinBridge().startTask(payload);
    } catch (error) {
      setDouyinStatus(error instanceof Error ? error.message : '开始监听失败');
    }
  };

  const stopDouyinTask = async (task: DouyinTask) => {
    try {
      await requireDouyinBridge().stopTask(task.id);
      setDouyinStatus(`任务「${task.clickText.trim() || task.id}」已停止监听`);
    } catch (error) {
      setDouyinStatus(error instanceof Error ? error.message : '停止监听失败');
    }
  };

  const refreshDouyinTask = async (task: DouyinTask) => {
    try {
      setDouyinStatus('正在立即刷新...');
      await requireDouyinBridge().refreshTask(task.id);
    } catch (error) {
      setDouyinStatus(error instanceof Error ? error.message : '立即刷新失败');
    }
  };

  const setDouyinTaskHidden = (task: DouyinTask, hidden: boolean) => {
    updateDouyinTask(task.id, { runHidden: hidden });
    window.douyin?.setTaskHidden(task.id, hidden).catch((error) => {
      console.error('[douyin renderer] set task hidden failed', error);
      setDouyinStatus(error instanceof Error ? error.message : '切换 Douyin 窗口显示状态失败');
    });
  };

  const startAllDouyinTasks = async () => {
    try {
      const payloads = activeDouyinTasks.map((task, index) => buildTaskPayload(task, index));
      if (payloads.length === 0) {
        setDouyinStatus('请至少启用一个任务');
        return;
      }
      rememberHistories(payloads);
      setDouyinTaskStatusMap((records) => {
        const next = { ...records };
        for (const payload of payloads) next[payload.id] = '等待执行';
        return next;
      });
      setDouyinStatus(`监听中：共 ${payloads.length} 个活跃任务，各自独立执行`);
      await requireDouyinBridge().startAll(payloads);
    } catch (error) {
      setDouyinStatus(error instanceof Error ? error.message : '开始监听失败');
    }
  };

  const stopAllDouyinTasks = async () => {
    try {
      await requireDouyinBridge().stopAll();
      setDouyinStatus('已停止全部监听');
    } catch (error) {
      setDouyinStatus(error instanceof Error ? error.message : '停止监听失败');
    }
  };

  const addDouyinPartition = (name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    setDouyinPartitions((list) => [...list, { id: createPartitionId(), name: trimmed }]);
  };

  const removeDouyinPartition = (partitionId: string) => {
    if (partitionId === DEFAULT_PARTITION_ID) return;
    setDouyinTasks((tasks) => tasks.map((task) => (task.partitionId === partitionId ? { ...task, partitionId: DEFAULT_PARTITION_ID } : task)));
    setDouyinPartitions((list) => list.filter((partition) => partition.id !== partitionId));
  };

  return (
    <main className={`app-shell ${loggedIn ? 'app-shell-workspace' : 'app-shell-login'}`}>
      {loggedIn ? <aside className="app-sidebar" aria-label="工作区导航">
        <Tooltip content="DogeBot"><div className="app-sidebar-brand" aria-label="DogeBot">DB</div></Tooltip>
        <Menu className="app-workspace-nav" selectedKeys={[workspaceView]} onClickMenuItem={(key) => {
          if (key === 'bots' || key === 'chats' || key === 'douyin' || key === 'settings') setWorkspaceView(key);
        }}>
          <Menu.Item key="bots"><IconRobot /><span>机器人</span></Menu.Item>
          <Menu.Item key="chats"><IconMessage /><span>群聊</span></Menu.Item>
          <Menu.Item key="douyin"><IconVideoCamera /><span>抖音监控</span></Menu.Item>
          <Menu.Item key="settings"><IconSettings /><span>设置</span></Menu.Item>
        </Menu>
        <Tooltip content="退出登录" position="right"><Button className="app-sidebar-logout" type="text" icon={<IconExport />} aria-label="退出登录" onClick={logout} /></Tooltip>
      </aside> : <header className="app-header">
        <div className="app-brand">
          <div className="app-logo" aria-hidden="true">DB</div>
          <div>
            <Title heading={2}>DogeBot</Title>
            <Text className="app-subtitle" type="secondary">桌面自动化控制台</Text>
          </div>
        </div>
      </header>}
      <div className={loggedIn ? 'app-main-content' : 'app-login-content'}>
      {message ? (
        <Alert
          className="app-message"
          type={/失败|错误|未加载/.test(message) ? 'error' : /成功|已/.test(message) ? 'success' : 'info'}
          content={message}
        />
      ) : null}

      {!loggedIn ? (
        <LoginCard
          serverUrl={serverUrl}
          setServerUrl={setServerUrl}
          loginForm={loginForm}
          setLoginForm={setLoginForm}
          onLogin={login}
        />
      ) : (
        <>
          <div className="app-workspace-panel" hidden={workspaceView !== 'bots'}>
          <FeishuBotsCard
            botForm={botForm}
            setBotForm={setBotForm}
            onCreateBot={createBot}
            onBeginQrRegistration={beginQrRegistration}
            qrRegistration={qrRegistration}
            bots={bots}
            connectionMap={connectionMap}
            apiUrl={apiUrl}
            onProbe={probeBot}
            onDelete={deleteBot}
            onClearAdmin={clearAdmin}
          />

          </div>
          <div className="app-chat-panel" hidden={workspaceView !== 'chats'}>
            <FeishuChatPanel key={`${serverUrl}:${token}`} serverUrl={serverUrl} token={token} bots={bots} onUnauthorized={logout} onManageBots={() => setWorkspaceView('bots')} ownMessageAlignment={ownMessageAlignment}
              receiveEnabled={receiveEnabled} manualOnly={receiveMode === 'manual'} viewing={viewingChat} onRefreshBots={loadBots} />
          </div>
          <div className="app-workspace-panel" hidden={workspaceView !== 'douyin'}>
          <DouyinMonitorCard
            douyinShortIntervalSeconds={douyinShortIntervalSeconds}
            setDouyinShortIntervalSeconds={setDouyinShortIntervalSeconds}
            douyinLongIntervalSeconds={douyinLongIntervalSeconds}
            setDouyinLongIntervalSeconds={setDouyinLongIntervalSeconds}
            douyinRetryLimit={douyinRetryLimit}
            setDouyinRetryLimit={setDouyinRetryLimit}
            douyinRunHidden={douyinRunHidden}
            setDouyinRunHidden={setDouyinRunHidden}
            douyinShowOnClickFailure={douyinShowOnClickFailure}
            setDouyinShowOnClickFailure={setDouyinShowOnClickFailure}
            douyinStatus={douyinStatus}
            partitions={douyinPartitions}
            onAddPartition={addDouyinPartition}
            onRemovePartition={removeDouyinPartition}
            onLoginPartition={openDouyinLogin}
            onAddTask={addDouyinTask}
            onStartAll={startAllDouyinTasks}
            onStopAll={stopAllDouyinTasks}
            douyinTasks={douyinTasks}
            taskStates={douyinTaskStates}
            favoriteUrlOptions={favoriteUrlOptions}
            collectListUrlOptions={collectListUrlOptions}
            requestUrlFilterOptions={requestUrlFilterOptions}
            accountSourcesByPartition={accountSourcesByPartition}
            accountSourcesLoadingPartition={accountSourcesLoadingPartition}
            onLoadAccountSources={loadAccountSources}
            onSwitchAccountStrategy={switchDouyinAccountStrategy}
            imGroupsByPartition={imGroupsByPartition}
            imGroupsLoadingPartition={imGroupsLoadingPartition}
            onLoadImGroups={loadImGroups}
            onSwitchImStrategy={switchDouyinImStrategy}
            douyinTaskStatusMap={douyinTaskStatusMap}
            douyinTaskEvents={douyinTaskEvents}
            updateDouyinTask={updateDouyinTask}
            removeDouyinTask={removeDouyinTask}
            onStartTask={startDouyinTask}
            onStopTask={stopDouyinTask}
            onRefreshTask={refreshDouyinTask}
            onSetTaskHidden={setDouyinTaskHidden}
            onLoginTask={openDouyinLogin}
            deleteHistoryValue={deleteHistoryValue}
            setFavoriteUrlHistory={setFavoriteUrlHistory}
            setCollectListUrlHistory={setCollectListUrlHistory}
            setRequestUrlFilterHistory={setRequestUrlFilterHistory}
          />
          </div>
          <div className="app-workspace-panel" hidden={workspaceView !== 'settings'}>
            <SettingsPanel active={workspaceView === 'settings'} ownMessageAlignment={ownMessageAlignment}
              onOwnMessageAlignmentChange={setOwnMessageAlignment} receiveMode={receiveMode} onReceiveModeChange={setReceiveMode} />
          </div>
        </>
      )}
      </div>
    </main>
  );
}
