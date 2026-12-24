import React, { type Dispatch, type SetStateAction } from 'react';
import { Alert, Button, Card, Collapse, Form, Grid, Input, InputNumber, Radio, Select, Space, Switch, Tabs, Tooltip, Typography } from '@arco-design/web-react';
import { JsonView, allExpanded, collapseAllNested, defaultStyles } from 'react-json-view-lite';
import { extractAwemeIds } from '../../shared/aweme';
import { defaultRequestUrlFilter } from '../../shared/constants';
import { buildAccountSourceTaskFields } from '../../shared/douyin-account-sources';
import type {
  DouyinAccountCaptureStrategy,
  DouyinAccountSourcesInfo,
  DouyinEvent,
  DouyinImGroupInfo,
  DouyinImStrategy,
  DouyinPartition,
  DouyinTask,
  DouyinTaskKind,
  DouyinTaskState
} from '../types';
import { HistorySelect } from './HistorySelect';

const { Text } = Typography;
const { Row, Col } = Grid;

function extractDisplayAwemeIds(data: unknown): string[] {
  if (data && typeof data === 'object' && 'awemeIds' in data) {
    const raw = (data as { awemeIds?: unknown }).awemeIds;
    if (Array.isArray(raw)) {
      return raw.map((id) => String(id || '').trim()).filter(Boolean);
    }
  }
  return extractAwemeIds(data);
}

function accountStrategyLabel(strategy: DouyinAccountCaptureStrategy | undefined): string {
  return strategy === 'cdp-network' ? '方案二（CDP 网络层）' : '方案一（页面 Hook）';
}

function strategyLabel(strategy: DouyinImStrategy | undefined): string {
  return strategy === 'dom-fiber' ? '方案 A（DOM + React Fiber）' : '方案 B（网络协议解码）';
}

function TaskStateLine(props: { task: DouyinTask; taskState?: DouyinTaskState }) {
  const { task, taskState } = props;
  if (!taskState) {
    return (
      <div className="task-runtime-meta">
        <span><Text type="secondary">运行状态</Text><Text>未运行</Text></span>
      </div>
    );
  }
  if (task.taskKind === 'im-group' || taskState.taskKind === 'im-group') {
    const runState = taskState.running ? (taskState.imConnected ? '已连接' : '连接中 / 异常') : '未运行';
    return (
      <div className="task-runtime-meta">
        <span><Text type="secondary">运行状态</Text><Text>{runState}</Text></span>
        <span><Text type="secondary">监听方案</Text><Text>{strategyLabel(taskState.imStrategy || task.imStrategy)}</Text></span>
        <span><Text type="secondary">累计捕获</Text><Text>{taskState.imMatchedCount || 0} 条视频</Text></span>
        <span><Text type="secondary">窗口</Text><Text>{taskState.windowOpen ? (taskState.hidden ? '后台隐藏' : '前台显示') : '未打开'}</Text></span>
      </div>
    );
  }
  const runState = taskState.tickRunning ? '刷新中' : taskState.running ? '等待下次刷新' : '未运行';
  return (
    <div className="task-runtime-meta">
      <span><Text type="secondary">运行状态</Text><Text>{runState}</Text></span>
      {task.taskKind === 'account-source' || taskState.taskKind === 'account-source' ? (
        <span><Text type="secondary">采集方案</Text><Text>{accountStrategyLabel(taskState.accountCaptureStrategy || task.accountCaptureStrategy)}</Text></span>
      ) : null}
      <span><Text type="secondary">当前间隔</Text><Text>{taskState.currentIntervalSeconds}s · {taskState.mode === 'short' ? '短间隔' : '长间隔'}</Text></span>
      <span><Text type="secondary">重试</Text><Text>{taskState.sameIdsCount} / {taskState.retryLimit}</Text></span>
      <span><Text type="secondary">窗口</Text><Text>{taskState.windowOpen ? (taskState.hidden ? '后台隐藏' : '前台显示') : '未打开'}</Text></span>
      {taskState.nextRunAt ? <span><Text type="secondary">下次刷新</Text><Text>{new Date(taskState.nextRunAt).toLocaleString()}</Text></span> : null}
    </div>
  );
}

export function DouyinTaskCard(props: {
  task: DouyinTask;
  index: number;
  partitions: DouyinPartition[];
  taskState?: DouyinTaskState;
  favoriteUrlOptions: string[];
  collectListUrlOptions: string[];
  requestUrlFilterOptions: string[];
  accountSources?: DouyinAccountSourcesInfo;
  accountSourcesLoading: boolean;
  onLoadAccountSources: (partitionId: string, refresh: boolean) => void;
  onSwitchAccountStrategy: (task: DouyinTask, nextStrategy: DouyinAccountCaptureStrategy) => void;
  imGroups: DouyinImGroupInfo[];
  imGroupsLoading: boolean;
  onLoadImGroups: (partitionId: string, refresh: boolean) => void;
  onSwitchImStrategy: (task: DouyinTask, nextStrategy: DouyinImStrategy) => void;
  events: DouyinEvent[];
  statusText: string;
  updateDouyinTask: (taskId: string, patch: Partial<DouyinTask>) => void;
  removeDouyinTask: (taskId: string) => void;
  onStartTask: (task: DouyinTask) => void;
  onStopTask: (task: DouyinTask) => void;
  onRefreshTask: (task: DouyinTask) => void;
  onSetTaskHidden: (task: DouyinTask, hidden: boolean) => void;
  onLoginTask: (partitionId: string) => void;
  deleteHistoryValue: (currentValue: string, setHistory: Dispatch<SetStateAction<string[]>>) => void;
  setFavoriteUrlHistory: Dispatch<SetStateAction<string[]>>;
  setCollectListUrlHistory: Dispatch<SetStateAction<string[]>>;
  setRequestUrlFilterHistory: Dispatch<SetStateAction<string[]>>;
}) {
  const {
    task,
    index,
    partitions,
    taskState,
    favoriteUrlOptions,
    collectListUrlOptions,
    requestUrlFilterOptions,
    accountSources,
    accountSourcesLoading,
    onLoadAccountSources,
    onSwitchAccountStrategy,
    imGroups,
    imGroupsLoading,
    onLoadImGroups,
    onSwitchImStrategy,
    events: taskEvents,
    statusText,
    updateDouyinTask,
    removeDouyinTask,
    onStartTask,
    onStopTask,
    onRefreshTask,
    onSetTaskHidden,
    onLoginTask,
    deleteHistoryValue,
    setFavoriteUrlHistory,
    setCollectListUrlHistory,
    setRequestUrlFilterHistory
  } = props;
  const running = Boolean(taskState?.running);
  const tickRunning = Boolean(taskState?.tickRunning);
  const isAccountSource = task.taskKind === 'account-source';
  const isImGroup = task.taskKind === 'im-group';
  const accountDiagnostic = isAccountSource ? taskState?.accountDiagnostic : undefined;
  const showAccountAlert = Boolean(accountDiagnostic && accountDiagnostic.level !== 'info');
  const suggestedAccountStrategy = accountDiagnostic?.suggestedStrategy;
  const diagnostic = isImGroup ? taskState?.imDiagnostic : undefined;
  const showDiagnosticAlert = Boolean(diagnostic && diagnostic.level !== 'info');
  const suggestedStrategy = diagnostic?.suggestedStrategy;

  const accountSelectValue = task.accountSourceType === 'likes'
    ? '__likes__'
    : task.accountSourceType === 'all-collects'
      ? '__all_collects__'
      : task.accountFolderId
        ? `folder:${task.accountFolderId}`
        : undefined;

  const accountPreview = isAccountSource
    ? buildAccountSourceTaskFields({
      sourceType: task.accountSourceType,
      folderId: task.accountFolderId,
      folderName: task.accountFolderName,
      secUid: task.accountSecUid || accountSources?.secUid
    })
    : undefined;

  return (
    <Card
      className="douyin-task-card"
      title={`任务 ${index + 1}`}
      extra={(
        <Space>
          <Switch aria-label={`任务 ${index + 1} 是否启用`} checked={task.enabled} onChange={(enabled) => updateDouyinTask(task.id, { enabled })} />
          <span className={`task-enabled-label ${task.enabled ? 'is-enabled' : ''}`}>{task.enabled ? '已启用' : '已停用'}</span>
          <Button size="mini" status="danger" onClick={() => removeDouyinTask(task.id)}>删除</Button>
        </Space>
      )}
    >
      <Form layout="vertical">
        <Form.Item label="监听来源">
          <Radio.Group
            type="button"
            size="small"
            value={task.taskKind}
            onChange={(value) => updateDouyinTask(task.id, { taskKind: value as DouyinTaskKind })}
          >
            <Radio value="account-source">收藏夹 / 喜欢</Radio>
            <Radio value="im-group">抖音群聊 IM</Radio>
            <Radio value="http-list">自定义链接匹配</Radio>
          </Radio.Group>
        </Form.Item>

        {isAccountSource ? (
          <>
            <Row gutter={12}>
              <Col xs={24} sm={14}>
                <Form.Item label="选择收藏夹或喜欢列表（沿用稳定 HTTP hook 链路）">
                  <Space style={{ width: '100%' }}>
                    <Select
                      aria-label="选择收藏夹或喜欢列表"
                      placeholder="点击右侧读取收藏夹与喜欢"
                      style={{ flex: 1, minWidth: 180 }}
                      allowClear
                      showSearch
                      value={accountSelectValue}
                      onChange={(value) => {
                        const selected = value ? String(value) : '';
                        if (selected === '__likes__') {
                          updateDouyinTask(task.id, {
                            accountSourceType: 'likes',
                            accountFolderId: '',
                            accountFolderName: '',
                            accountSecUid: accountSources?.secUid || '',
                            ...(task.clickText.trim() ? {} : { clickText: '我的喜欢' })
                          });
                          return;
                        }
                        if (selected === '__all_collects__') {
                          updateDouyinTask(task.id, {
                            accountSourceType: 'all-collects',
                            accountFolderId: '',
                            accountFolderName: '',
                            ...(task.clickText.trim() ? {} : { clickText: '全部收藏' })
                          });
                          return;
                        }
                        if (selected.startsWith('folder:')) {
                          const folderId = selected.slice('folder:'.length);
                          const folder = accountSources?.folders.find((f) => f.collectsId === folderId);
                          const folderName = folder?.name || '';
                          updateDouyinTask(task.id, {
                            accountSourceType: 'collect-folder',
                            accountFolderId: folderId,
                            accountFolderName: folderName,
                            ...(task.clickText.trim() ? {} : { clickText: folderName })
                          });
                        } else {
                          updateDouyinTask(task.id, {
                            accountSourceType: 'collect-folder',
                            accountFolderId: '',
                            accountFolderName: ''
                          });
                        }
                      }}
                    >
                      <Select.OptGroup label="账号列表">
                        <Select.Option value="__likes__">
                          我的喜欢{accountSources?.favoritingCount ? ` (${accountSources.favoritingCount})` : ''}
                        </Select.Option>
                        <Select.Option value="__all_collects__">
                          全部收藏{accountSources?.collectCount ? ` (${accountSources.collectCount})` : ''}
                        </Select.Option>
                      </Select.OptGroup>
                      <Select.OptGroup label="我的收藏夹">
                        {(accountSources?.folders || []).map((folder) => (
                          <Select.Option key={folder.collectsId} value={`folder:${folder.collectsId}`}>
                            {folder.name} ({folder.totalNumber})
                          </Select.Option>
                        ))}
                        {task.accountSourceType === 'collect-folder'
                          && task.accountFolderId
                          && !(accountSources?.folders || []).some((f) => f.collectsId === task.accountFolderId) ? (
                            <Select.Option value={`folder:${task.accountFolderId}`}>
                              {task.accountFolderName || task.accountFolderId} ({task.accountFolderId})
                            </Select.Option>
                          ) : null}
                      </Select.OptGroup>
                    </Select>
                    <Button
                      size="small"
                      loading={accountSourcesLoading}
                      onClick={() => onLoadAccountSources(task.partitionId, true)}
                    >
                      读取收藏夹与喜欢
                    </Button>
                  </Space>
                </Form.Item>
              </Col>
              <Col xs={24} sm={10}>
                <Form.Item label="入库分组名（clickText）">
                  <Input
                    aria-label="入库分组名"
                    placeholder="用于服务端去重分组与飞书订阅路由"
                    value={task.clickText}
                    onChange={(value) => updateDouyinTask(task.id, { clickText: value })}
                  />
                </Form.Item>
              </Col>
            </Row>
            {accountPreview ? (
              <div style={{ marginBottom: 12 }}>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  自动映射：{accountPreview.collectListUrl} · 筛选 {accountPreview.requestUrlFilter || '（请先选择收藏夹）'} · {accountPreview.skipClick ? '免点击直抓' : `点击「${accountPreview.clickTargetText || '收藏夹'}」`}
                </Text>
              </div>
            ) : null}
            <Row gutter={12}>
              <Col xs={12} sm={6}>
                <Form.Item label="采集方案">
                  <Select
                    aria-label="收藏喜欢采集方案"
                    value={task.accountCaptureStrategy}
                    onChange={(value) => updateDouyinTask(task.id, { accountCaptureStrategy: value as DouyinAccountCaptureStrategy })}
                  >
                    <Select.Option value="page-hook">方案一：页面 Hook（优先）</Select.Option>
                    <Select.Option value="cdp-network">方案二：CDP 网络层（备选）</Select.Option>
                  </Select>
                </Form.Item>
              </Col>
              <Col xs={12} sm={6}>
                <Form.Item label="浏览器身份">
                  <Select aria-label="浏览器身份" value={task.partitionId} onChange={(value) => updateDouyinTask(task.id, { partitionId: String(value) })}>
                    {partitions.map((partition) => (
                      <Select.Option key={partition.id} value={partition.id}>
                        {partition.name}
                      </Select.Option>
                    ))}
                  </Select>
                </Form.Item>
              </Col>
              <Col xs={8} sm={4}>
                <Form.Item label="短间隔（秒）">
                  <InputNumber aria-label="短间隔秒数" min={1} precision={0} value={task.shortIntervalSeconds} onChange={(value) => updateDouyinTask(task.id, { shortIntervalSeconds: Number(value) > 0 ? Number(value) : 10 })} />
                </Form.Item>
              </Col>
              <Col xs={8} sm={4}>
                <Form.Item label="长间隔（秒）">
                  <InputNumber aria-label="长间隔秒数" min={1} precision={0} value={task.longIntervalSeconds} onChange={(value) => updateDouyinTask(task.id, { longIntervalSeconds: Number(value) > 0 ? Number(value) : 60 })} />
                </Form.Item>
              </Col>
              <Col xs={8} sm={4}>
                <Form.Item label="重试次数">
                  <InputNumber aria-label="重试次数" min={1} precision={0} value={task.retryLimit} onChange={(value) => updateDouyinTask(task.id, { retryLimit: Number(value) > 0 ? Number(value) : 3 })} />
                </Form.Item>
              </Col>
            </Row>
            <Form.Item label="执行与窗口">
              <div className="option-grid">
                <div className="option-row">
                  <Switch aria-label="后台隐藏窗口" checked={task.runHidden} onChange={(hidden) => onSetTaskHidden(task, hidden)} />
                  <div><Text>后台隐藏窗口</Text><Text type="secondary">任务运行时不显示抖音窗口</Text></div>
                </div>
                <div className="option-row">
                  <Switch aria-label="点击失败时显示窗口" checked={task.showOnClickFailure} onChange={(showOnClickFailure) => updateDouyinTask(task.id, { showOnClickFailure })} />
                  <div><Text>点击失败时显示窗口</Text><Text type="secondary">便于立即检查页面状态</Text></div>
                </div>
                <div className="option-row">
                  <Switch aria-label="停止时销毁窗口" checked={task.destroyOnStop} onChange={(destroyOnStop) => updateDouyinTask(task.id, { destroyOnStop })} />
                  <div><Text>停止时销毁窗口</Text><Text type="secondary">释放窗口占用的内存</Text></div>
                </div>
              </div>
            </Form.Item>
          </>
        ) : isImGroup ? (
          <>
            <Row gutter={12}>
              <Col xs={24} sm={12}>
                <Form.Item label="监听方案">
                  <Select
                    aria-label="IM 监听方案"
                    value={task.imStrategy}
                    onChange={(value) => updateDouyinTask(task.id, { imStrategy: value as DouyinImStrategy })}
                  >
                    <Select.Option value="network-proto">方案 B：网络协议解码（优先推荐）</Select.Option>
                    <Select.Option value="dom-fiber">方案 A：页面 DOM + React Fiber（备选）</Select.Option>
                  </Select>
                </Form.Item>
              </Col>
              <Col xs={24} sm={12}>
                <Form.Item label="入库分组名（clickText）">
                  <Input
                    aria-label="入库分组名"
                    placeholder="用于服务端去重分组与飞书订阅路由"
                    value={task.clickText}
                    onChange={(value) => updateDouyinTask(task.id, { clickText: value })}
                  />
                </Form.Item>
              </Col>
            </Row>
            <Row gutter={12}>
              <Col xs={24} sm={12}>
                <Form.Item label="已发现群聊（按 conversation_id 区分同名群）">
                  <Space style={{ width: '100%' }}>
                    <Select
                      aria-label="选择抖音群聊"
                      placeholder="点击右侧读取群列表或直接填写下方 ID"
                      style={{ flex: 1, minWidth: 160 }}
                      allowClear
                      showSearch
                      value={task.imGroupId || undefined}
                      onChange={(value) => {
                        const selectedId = value ? String(value) : '';
                        const matched = imGroups.find((g) => g.conversationId === selectedId);
                        updateDouyinTask(task.id, {
                          imGroupId: selectedId,
                          ...(matched ? { imGroupName: matched.name } : {})
                        });
                      }}
                    >
                      {imGroups.map((group) => (
                        <Select.Option key={group.conversationId} value={group.conversationId}>
                          {group.name} ({group.conversationId})
                        </Select.Option>
                      ))}
                    </Select>
                    <Button
                      size="small"
                      loading={imGroupsLoading}
                      onClick={() => onLoadImGroups(task.partitionId, true)}
                    >
                      读取群列表
                    </Button>
                  </Space>
                </Form.Item>
              </Col>
              <Col xs={12} sm={6}>
                <Form.Item label="群 ID（conversation_id）">
                  <Input
                    aria-label="群 ID"
                    placeholder="例如 7717716404731986491"
                    value={task.imGroupId}
                    onChange={(value) => updateDouyinTask(task.id, { imGroupId: value })}
                  />
                </Form.Item>
              </Col>
              <Col xs={12} sm={6}>
                <Form.Item label="群名称（可选 / 方案 A 辅助）">
                  <Input
                    aria-label="群名称"
                    placeholder="例如 干掉抖音"
                    value={task.imGroupName}
                    onChange={(value) => updateDouyinTask(task.id, { imGroupName: value })}
                  />
                </Form.Item>
              </Col>
            </Row>
            <Row gutter={12}>
              <Col xs={12} sm={6}>
                <Form.Item label="浏览器身份">
                  <Select aria-label="浏览器身份" value={task.partitionId} onChange={(value) => updateDouyinTask(task.id, { partitionId: String(value) })}>
                    {partitions.map((partition) => (
                      <Select.Option key={partition.id} value={partition.id}>
                        {partition.name}
                      </Select.Option>
                    ))}
                  </Select>
                </Form.Item>
              </Col>
            </Row>
            <Form.Item label="执行与窗口">
              <div className="option-grid">
                <div className="option-row">
                  <Switch aria-label="首次拉取历史视频" checked={task.imIncludeHistory} onChange={(imIncludeHistory) => updateDouyinTask(task.id, { imIncludeHistory })} />
                  <div><Text>首次拉取历史视频</Text><Text type="secondary">默认关闭，仅上报启动后的新消息</Text></div>
                </div>
                <div className="option-row">
                  <Switch aria-label="后台隐藏窗口" checked={task.runHidden} onChange={(hidden) => onSetTaskHidden(task, hidden)} />
                  <div><Text>后台隐藏窗口</Text><Text type="secondary">任务运行时不显示抖音窗口</Text></div>
                </div>
                <div className="option-row">
                  <Switch aria-label="定位失败时显示窗口" checked={task.showOnClickFailure} onChange={(showOnClickFailure) => updateDouyinTask(task.id, { showOnClickFailure })} />
                  <div><Text>定位失败时显示窗口</Text><Text type="secondary">方案 A 异常时弹出窗口便于排查</Text></div>
                </div>
                <div className="option-row">
                  <Switch aria-label="停止时销毁窗口" checked={task.destroyOnStop} onChange={(destroyOnStop) => updateDouyinTask(task.id, { destroyOnStop })} />
                  <div><Text>停止时销毁窗口</Text><Text type="secondary">释放窗口占用的内存</Text></div>
                </div>
              </div>
            </Form.Item>
          </>
        ) : (
          <>
            <Row gutter={12}>
              <Col xs={24} sm={12}>
                <Form.Item label="收藏页地址（favoriteUrl）">
                  <HistorySelect
                    value={task.favoriteUrl}
                    ariaLabel="收藏页地址"
                    placeholder="请输入或选择历史收藏页地址"
                    options={favoriteUrlOptions}
                    onChange={(value) => updateDouyinTask(task.id, { favoriteUrl: String(value || '') })}
                    onDeleteHistory={() => deleteHistoryValue(task.favoriteUrl, setFavoriteUrlHistory)}
                  />
                </Form.Item>
              </Col>
              <Col xs={24} sm={12}>
                <Form.Item label="接口地址（collectListUrl）">
                  <HistorySelect
                    value={task.collectListUrl}
                    ariaLabel="接口地址"
                    placeholder="请输入或选择历史接口地址"
                    options={collectListUrlOptions}
                    onChange={(value) => updateDouyinTask(task.id, { collectListUrl: String(value || '') })}
                    onDeleteHistory={() => deleteHistoryValue(task.collectListUrl, setCollectListUrlHistory)}
                  />
                </Form.Item>
              </Col>
            </Row>
            <Row gutter={12}>
              <Col xs={24} sm={12}>
                <Form.Item label="请求 URL 筛选字符串">
                  <HistorySelect
                    value={task.requestUrlFilter}
                    ariaLabel="请求 URL 筛选字符串"
                    placeholder="请输入或选择历史请求 URL 筛选字符串"
                    options={requestUrlFilterOptions}
                    onChange={(value) => updateDouyinTask(task.id, { requestUrlFilter: String(value || defaultRequestUrlFilter) })}
                    onDeleteHistory={() => deleteHistoryValue(task.requestUrlFilter, setRequestUrlFilterHistory)}
                  />
                </Form.Item>
              </Col>
              <Col xs={24} sm={12}>
                <Form.Item label="模拟点击文案（clickText）">
                  <Input aria-label="模拟点击文案" value={task.clickText} onChange={(value) => updateDouyinTask(task.id, { clickText: value })} />
                </Form.Item>
              </Col>
            </Row>
            <Row gutter={12}>
              <Col xs={12} sm={6}>
                <Form.Item label="采集方案">
                  <Select
                    aria-label="收藏喜欢采集方案"
                    value={task.accountCaptureStrategy}
                    onChange={(value) => updateDouyinTask(task.id, { accountCaptureStrategy: value as DouyinAccountCaptureStrategy })}
                  >
                    <Select.Option value="page-hook">方案一：页面 Hook（优先）</Select.Option>
                    <Select.Option value="cdp-network">方案二：CDP 网络层（备选）</Select.Option>
                  </Select>
                </Form.Item>
              </Col>
              <Col xs={12} sm={6}>
                <Form.Item label="浏览器身份">
                  <Select aria-label="浏览器身份" value={task.partitionId} onChange={(value) => updateDouyinTask(task.id, { partitionId: String(value) })}>
                    {partitions.map((partition) => (
                      <Select.Option key={partition.id} value={partition.id}>
                        {partition.name}
                      </Select.Option>
                    ))}
                  </Select>
                </Form.Item>
              </Col>
              <Col xs={8} sm={4}>
                <Form.Item label="短间隔（秒）">
                  <InputNumber aria-label="短间隔秒数" min={1} precision={0} value={task.shortIntervalSeconds} onChange={(value) => updateDouyinTask(task.id, { shortIntervalSeconds: Number(value) > 0 ? Number(value) : 10 })} />
                </Form.Item>
              </Col>
              <Col xs={8} sm={4}>
                <Form.Item label="长间隔（秒）">
                  <InputNumber aria-label="长间隔秒数" min={1} precision={0} value={task.longIntervalSeconds} onChange={(value) => updateDouyinTask(task.id, { longIntervalSeconds: Number(value) > 0 ? Number(value) : 60 })} />
                </Form.Item>
              </Col>
              <Col xs={8} sm={4}>
                <Form.Item label="重试次数">
                  <InputNumber aria-label="重试次数" min={1} precision={0} value={task.retryLimit} onChange={(value) => updateDouyinTask(task.id, { retryLimit: Number(value) > 0 ? Number(value) : 3 })} />
                </Form.Item>
              </Col>
            </Row>
            <Form.Item label="执行与窗口">
              <div className="option-grid">
                <div className="option-row">
                  <Switch aria-label="跳过模拟点击" checked={task.skipClick} onChange={(skipClick) => updateDouyinTask(task.id, { skipClick })} />
                  <div><Text>跳过模拟点击</Text><Text type="secondary">仅刷新页面并监听 API</Text></div>
                </div>
                <div className="option-row">
                  <Switch aria-label="后台隐藏窗口" checked={task.runHidden} onChange={(hidden) => onSetTaskHidden(task, hidden)} />
                  <div><Text>后台隐藏窗口</Text><Text type="secondary">任务运行时不显示抖音窗口</Text></div>
                </div>
                <div className="option-row">
                  <Switch aria-label="点击失败时显示窗口" checked={task.showOnClickFailure} onChange={(showOnClickFailure) => updateDouyinTask(task.id, { showOnClickFailure })} />
                  <div><Text>点击失败时显示窗口</Text><Text type="secondary">便于立即检查页面状态</Text></div>
                </div>
                <div className="option-row">
                  <Switch aria-label="停止时销毁窗口" checked={task.destroyOnStop} onChange={(destroyOnStop) => updateDouyinTask(task.id, { destroyOnStop })} />
                  <div><Text>停止时销毁窗口</Text><Text type="secondary">释放窗口占用的内存</Text></div>
                </div>
              </div>
            </Form.Item>
          </>
        )}
        <Space className="task-actions">
          <Button size="small" onClick={() => onLoginTask(task.partitionId)}>登录</Button>
          <Tooltip content="已经在监听中" disabled={!running}>
            <span style={{ display: 'inline-block' }}>
              <Button size="small" type="primary" disabled={running} onClick={() => onStartTask(task)}>开始监听</Button>
            </span>
          </Tooltip>
          <Button size="small" onClick={() => onRefreshTask(task)} disabled={!running || tickRunning}>立即刷新</Button>
          <Button size="small" onClick={() => onStopTask(task)}>停止监听</Button>
        </Space>
      </Form>

      {showAccountAlert && accountDiagnostic ? (
        <Alert
          type={accountDiagnostic.level === 'error' ? 'error' : 'warning'}
          style={{ marginTop: 12 }}
          title={accountDiagnostic.message}
          content={(
            <Space direction="vertical" size={6}>
              {accountDiagnostic.detail ? <Text type="secondary">{accountDiagnostic.detail}</Text> : null}
              {suggestedAccountStrategy ? (
                <div>
                  <Button
                    size="mini"
                    type="primary"
                    onClick={() => onSwitchAccountStrategy(task, suggestedAccountStrategy)}
                  >
                    {suggestedAccountStrategy === 'cdp-network' ? '切换至 CDP 网络层并重启' : '切换至页面 Hook 并重启'}
                  </Button>
                </div>
              ) : null}
            </Space>
          )}
        />
      ) : null}

      {showDiagnosticAlert && diagnostic ? (
        <Alert
          type={diagnostic.level === 'error' ? 'error' : 'warning'}
          style={{ marginTop: 12 }}
          title={diagnostic.message}
          content={(
            <Space direction="vertical" size={6}>
              {diagnostic.detail ? <Text type="secondary">{diagnostic.detail}</Text> : null}
              {suggestedStrategy ? (
                <div>
                  <Button
                    size="mini"
                    type="primary"
                    onClick={() => onSwitchImStrategy(task, suggestedStrategy)}
                  >
                    {suggestedStrategy === 'dom-fiber' ? '切换至方案 A 并重启' : '切换至方案 B 并重启'}
                  </Button>
                </div>
              ) : null}
            </Space>
          )}
        />
      ) : null}

      <div className="task-status-panel">
        <div className="task-current-status"><span className={`status-dot ${running ? 'is-running' : ''}`} /><Text>当前状态：{diagnostic?.level === 'info' ? diagnostic.message : statusText}</Text></div>
        <TaskStateLine task={task} taskState={taskState} />
      </div>

      <Collapse className="ui-collapse result-collapse" bordered={false} defaultActiveKey={taskEvents.length > 0 ? ['results'] : []}>
        <Collapse.Item name="results" header={`接口返回 · ${taskEvents.length} 条`}>
          {taskEvents.length === 0 ? (
            <div className="json-empty">任务运行并捕获数据后，结果会显示在这里</div>
          ) : (
            <Space direction="vertical" className="json-list">
              {taskEvents.map((event) => (
                <Card key={event.id} className="json-card" title={`${new Date(Number(event.id.split('-')[0])).toLocaleString()} · ${event.title}`}>
                  <Tabs defaultActiveTab="awemeIds">
                    <Tabs.TabPane key="awemeIds" title="aweme_id">
                      <JsonView data={extractDisplayAwemeIds(event.data)} shouldExpandNode={allExpanded} style={defaultStyles} />
                    </Tabs.TabPane>
                    <Tabs.TabPane key="body" title="Body">
                      <JsonView data={event.data as object} shouldExpandNode={collapseAllNested} style={defaultStyles} />
                    </Tabs.TabPane>
                  </Tabs>
                </Card>
              ))}
            </Space>
          )}
        </Collapse.Item>
      </Collapse>
    </Card>
  );
}
