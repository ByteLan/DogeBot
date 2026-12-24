// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { normalizeStoredTask, readStoredTasks } from '../src/renderer/storage.ts';

beforeEach(() => {
  localStorage.clear();
});

describe('douyin storage backward compatibility', () => {
  it('preserves legacy multi-task records without taskKind as http-list', () => {
    localStorage.setItem('dogebot.douyinTasks', JSON.stringify([
      {
        id: 'legacy-1',
        enabled: true,
        partitionId: 'p-work',
        favoriteUrl: 'https://www.douyin.com/user/self?showTab=favorite_collection',
        collectListUrl: 'https://www.douyin.com/aweme/v1/web/collects/video/list/',
        collectsId: 'collects_id=7648523880352618283',
        clickText: '甜妹',
        skipClick: false,
        runHidden: true,
        showOnClickFailure: true,
        shortIntervalSeconds: 15,
        longIntervalSeconds: 90,
        retryLimit: 5,
        destroyOnStop: false
      }
    ]));

    const tasks = readStoredTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      id: 'legacy-1',
      enabled: true,
      partitionId: 'p-work',
      taskKind: 'http-list',
      favoriteUrl: 'https://www.douyin.com/user/self?showTab=favorite_collection',
      collectListUrl: 'https://www.douyin.com/aweme/v1/web/collects/video/list/',
      requestUrlFilter: 'collects_id=7648523880352618283',
      clickText: '甜妹',
      skipClick: false,
      runHidden: true,
      showOnClickFailure: true,
      shortIntervalSeconds: 15,
      longIntervalSeconds: 90,
      retryLimit: 5,
      destroyOnStop: false
    });
  });

  it('migrates earliest single-task localStorage keys as http-list instead of account-source', () => {
    localStorage.setItem('dogebot.douyinClickText', '老收藏夹');
    localStorage.setItem('dogebot.douyinCollectsId', 'collects_id=1234567890');
    localStorage.setItem('dogebot.douyinSkipClick', '1');

    const tasks = readStoredTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      taskKind: 'http-list',
      clickText: '老收藏夹',
      requestUrlFilter: 'collects_id=1234567890',
      skipClick: true
    });
  });

  it('keeps explicit account-source and im-group task kinds intact', () => {
    const accountTask = normalizeStoredTask({
      id: 'acc-1',
      taskKind: 'account-source',
      accountSourceType: 'likes',
      accountCaptureStrategy: 'cdp-network',
      clickText: '我的喜欢'
    });
    expect(accountTask?.taskKind).toBe('account-source');
    expect(accountTask?.accountSourceType).toBe('likes');
    expect(accountTask?.accountCaptureStrategy).toBe('cdp-network');

    const imTask = normalizeStoredTask({
      id: 'im-1',
      taskKind: 'im-group',
      imStrategy: 'dom-fiber',
      imGroupId: '7717716404731986491',
      imGroupName: '干掉抖音',
      clickText: '群视频'
    });
    expect(imTask?.taskKind).toBe('im-group');
    expect(imTask?.imStrategy).toBe('dom-fiber');
    expect(imTask?.imGroupId).toBe('7717716404731986491');
  });
});
