// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DouyinTaskCard } from '../src/renderer/components/DouyinTaskCard.tsx';
import { createDefaultTask } from '../src/renderer/storage.ts';
import type { DouyinAccountCaptureStrategy, DouyinImStrategy, DouyinTask, DouyinTaskState } from '../src/renderer/types.ts';

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))
  });
});

afterEach(cleanup);

function renderCard(params: {
  taskOverrides?: Partial<DouyinTask>;
  taskState?: DouyinTaskState;
  onStartTask?: (task: DouyinTask) => void;
  onSwitchImStrategy?: (task: DouyinTask, nextStrategy: DouyinImStrategy) => void;
  onSwitchAccountStrategy?: (task: DouyinTask, nextStrategy: DouyinAccountCaptureStrategy) => void;
}) {
  const task = createDefaultTask({
    id: 'im-test-1',
    taskKind: 'im-group',
    imStrategy: 'network-proto',
    imGroupId: '7717716404731986491',
    imGroupName: '干掉抖音',
    clickText: '测试分组',
    ...params.taskOverrides
  });
  const onStartTask = params.onStartTask ?? vi.fn();
  const onSwitchImStrategy = params.onSwitchImStrategy ?? vi.fn();
  const onSwitchAccountStrategy = params.onSwitchAccountStrategy ?? vi.fn();

  render(
    <DouyinTaskCard
      task={task}
      index={0}
      partitions={[{ id: 'default', name: '默认' }]}
      taskState={params.taskState}
      favoriteUrlOptions={[]}
      collectListUrlOptions={[]}
      requestUrlFilterOptions={[]}
      accountSources={{
        partition: 'persist:dogebot-douyin',
        secUid: 'MS4wLjABAAAA-test',
        nickname: '测试号',
        favoritingCount: 88,
        collectCount: 120,
        folders: [
          { collectsId: '7648523880352618283', name: '甜妹', totalNumber: 5007, updatedAt: '2026-12-25T00:00:00.000Z' }
        ],
        hasMoreFolders: false,
        updatedAt: '2026-12-25T00:00:00.000Z'
      }}
      accountSourcesLoading={false}
      onLoadAccountSources={vi.fn()}
      onSwitchAccountStrategy={onSwitchAccountStrategy}
      imGroups={[{ conversationId: '7717716404731986491', conversationShortId: '7717716404731986491', name: '干掉抖音', updatedAt: '2026-12-25T00:00:00.000Z' }]}
      imGroupsLoading={false}
      onLoadImGroups={vi.fn()}
      onSwitchImStrategy={onSwitchImStrategy}
      events={[]}
      statusText="等待执行"
      updateDouyinTask={vi.fn()}
      removeDouyinTask={vi.fn()}
      onStartTask={onStartTask}
      onStopTask={vi.fn()}
      onRefreshTask={vi.fn()}
      onSetTaskHidden={vi.fn()}
      onLoginTask={vi.fn()}
      deleteHistoryValue={vi.fn()}
      setFavoriteUrlHistory={vi.fn()}
      setCollectListUrlHistory={vi.fn()}
      setRequestUrlFilterHistory={vi.fn()}
    />
  );

  return { task, onStartTask, onSwitchImStrategy, onSwitchAccountStrategy };
}

describe('DouyinTaskCard IM dual-stack diagnostics', () => {
  it('shows switch-to-Plan-A button when Plan B reports an error', () => {
    const onSwitchImStrategy = vi.fn();
    const { task } = renderCard({
      taskState: {
        taskId: 'im-test-1',
        running: true,
        mode: 'short',
        currentIntervalSeconds: 10,
        shortIntervalSeconds: 10,
        longIntervalSeconds: 60,
        sameIdsCount: 0,
        retryLimit: 3,
        nextRunAt: '',
        tickRunning: false,
        windowOpen: true,
        hidden: false,
        activeTaskLabel: '',
        taskKind: 'im-group',
        imStrategy: 'network-proto',
        imConnected: false,
        imMatchedCount: 0,
        imDiagnostic: {
          strategy: 'network-proto',
          level: 'error',
          code: 'proto_decode_failed',
          message: '方案 B Protobuf 协议连续解码失败，可能协议结构已变更',
          detail: 'WS Response Protobuf 解码失败',
          suggestedStrategy: 'dom-fiber',
          updatedAt: '2026-12-25T00:00:00.000Z'
        }
      },
      onSwitchImStrategy
    });

    expect(screen.getByText('方案 B Protobuf 协议连续解码失败，可能协议结构已变更')).toBeTruthy();
    const btn = screen.getByRole('button', { name: '切换至方案 A 并重启' });
    fireEvent.click(btn);
    expect(onSwitchImStrategy).toHaveBeenCalledWith(task, 'dom-fiber');
  });

  it('shows switch-to-Plan-B button when Plan A reports an error', () => {
    const onSwitchImStrategy = vi.fn();
    const { task } = renderCard({
      taskOverrides: { imStrategy: 'dom-fiber' },
      taskState: {
        taskId: 'im-test-1',
        running: true,
        mode: 'short',
        currentIntervalSeconds: 10,
        shortIntervalSeconds: 10,
        longIntervalSeconds: 60,
        sameIdsCount: 0,
        retryLimit: 3,
        nextRunAt: '',
        tickRunning: false,
        windowOpen: true,
        hidden: false,
        activeTaskLabel: '',
        taskKind: 'im-group',
        imStrategy: 'dom-fiber',
        imConnected: false,
        imMatchedCount: 0,
        imDiagnostic: {
          strategy: 'dom-fiber',
          level: 'error',
          code: 'group_not_found',
          message: '方案 A 未在消息列表中找到目标群「干掉抖音」',
          suggestedStrategy: 'network-proto',
          updatedAt: '2026-12-25T00:00:00.000Z'
        }
      },
      onSwitchImStrategy
    });

    expect(screen.getByText('方案 A 未在消息列表中找到目标群「干掉抖音」')).toBeTruthy();
    const btn = screen.getByRole('button', { name: '切换至方案 B 并重启' });
    fireEvent.click(btn);
    expect(onSwitchImStrategy).toHaveBeenCalledWith(task, 'network-proto');
  });

  it('renders three source options and account-source mapping preview', () => {
    renderCard({
      taskOverrides: {
        taskKind: 'account-source',
        accountSourceType: 'collect-folder',
        accountFolderId: '7648523880352618283',
        accountFolderName: '甜妹',
        clickText: '甜妹分组'
      }
    });

    expect(screen.getByText('收藏夹 / 喜欢')).toBeTruthy();
    expect(screen.getByText('抖音群聊 IM')).toBeTruthy();
    expect(screen.getByText('自定义链接匹配')).toBeTruthy();
    expect(screen.getByText(/collects_id=7648523880352618283/)).toBeTruthy();
    expect(screen.getByText(/点击「甜妹」/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '读取收藏夹与喜欢' })).toBeTruthy();
  });

  it('shows bidirectional switch buttons for account-source page-hook and cdp-network errors', () => {
    const onSwitchToCdp = vi.fn();
    const { task: taskHook } = renderCard({
      taskOverrides: {
        taskKind: 'account-source',
        accountCaptureStrategy: 'page-hook',
        accountSourceType: 'likes',
        clickText: '我的喜欢'
      },
      taskState: {
        taskId: 'im-test-1',
        running: true,
        mode: 'short',
        currentIntervalSeconds: 10,
        shortIntervalSeconds: 10,
        longIntervalSeconds: 60,
        sameIdsCount: 0,
        retryLimit: 3,
        nextRunAt: '',
        tickRunning: false,
        windowOpen: true,
        hidden: false,
        activeTaskLabel: '',
        taskKind: 'account-source',
        accountCaptureStrategy: 'page-hook',
        accountDiagnostic: {
          strategy: 'page-hook',
          level: 'error',
          code: 'capture_timeout',
          message: '页面 Hook 已连续 2 轮捕获超时，未命中目标接口',
          suggestedStrategy: 'cdp-network',
          updatedAt: '2026-12-25T00:00:00.000Z'
        }
      },
      onSwitchAccountStrategy: onSwitchToCdp
    });

    expect(screen.getByText('页面 Hook 已连续 2 轮捕获超时，未命中目标接口')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '切换至 CDP 网络层并重启' }));
    expect(onSwitchToCdp).toHaveBeenCalledWith(taskHook, 'cdp-network');

    cleanup();

    const onSwitchToHook = vi.fn();
    const { task: taskCdp } = renderCard({
      taskOverrides: {
        taskKind: 'account-source',
        accountCaptureStrategy: 'cdp-network',
        accountSourceType: 'likes',
        clickText: '我的喜欢'
      },
      taskState: {
        taskId: 'im-test-1',
        running: true,
        mode: 'short',
        currentIntervalSeconds: 10,
        shortIntervalSeconds: 10,
        longIntervalSeconds: 60,
        sameIdsCount: 0,
        retryLimit: 3,
        nextRunAt: '',
        tickRunning: false,
        windowOpen: true,
        hidden: false,
        activeTaskLabel: '',
        taskKind: 'account-source',
        accountCaptureStrategy: 'cdp-network',
        accountDiagnostic: {
          strategy: 'cdp-network',
          level: 'error',
          code: 'cdp_body_failed',
          message: 'CDP 网络层连续 2 次读取响应体失败',
          suggestedStrategy: 'page-hook',
          updatedAt: '2026-12-25T00:00:00.000Z'
        }
      },
      onSwitchAccountStrategy: onSwitchToHook
    });

    expect(screen.getByText('CDP 网络层连续 2 次读取响应体失败')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '切换至页面 Hook 并重启' }));
    expect(onSwitchToHook).toHaveBeenCalledWith(taskCdp, 'page-hook');
  });

  it('disables start button with tooltip when running and enables it when stopped', async () => {
    const onStartRunning = vi.fn();
    renderCard({
      onStartTask: onStartRunning,
      taskState: {
        taskId: 'im-test-1',
        running: true,
        mode: 'short',
        currentIntervalSeconds: 10,
        shortIntervalSeconds: 10,
        longIntervalSeconds: 60,
        sameIdsCount: 0,
        retryLimit: 3,
        nextRunAt: '',
        tickRunning: false,
        windowOpen: true,
        hidden: false,
        activeTaskLabel: '',
        taskKind: 'im-group',
        imStrategy: 'network-proto',
        imConnected: true,
        imMatchedCount: 0
      }
    });

    const startBtnRunning = screen.getByRole('button', { name: '开始监听' });
    expect(startBtnRunning.hasAttribute('disabled')).toBe(true);
    fireEvent.click(startBtnRunning);
    expect(onStartRunning).not.toHaveBeenCalled();

    if (startBtnRunning.parentElement) {
      fireEvent.mouseEnter(startBtnRunning.parentElement);
    }
    expect(await screen.findByText('已经在监听中')).toBeTruthy();

    cleanup();

    const onStartStopped = vi.fn();
    const { task: stoppedTask } = renderCard({ onStartTask: onStartStopped });
    const startBtnStopped = screen.getByRole('button', { name: '开始监听' });
    expect(startBtnStopped.hasAttribute('disabled')).toBe(false);
    fireEvent.click(startBtnStopped);
    expect(onStartStopped).toHaveBeenCalledWith(stoppedTask);
  });
});
