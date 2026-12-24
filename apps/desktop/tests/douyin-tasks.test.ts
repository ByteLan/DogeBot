import { describe, expect, it } from 'vitest';
import { isCollectListUrl, normalizeDouyinTask } from '../src/main/douyin/tasks.js';
import { douyinUrl } from '../src/main/douyin/constants.js';

describe('douyin tasks normalization and isolation', () => {
  it('strips stale favoriteUrl, collectListUrl, and requestUrlFilter from im-group tasks', () => {
    const normalized = normalizeDouyinTask({
      id: 'im-legacy-fields',
      taskKind: 'im-group',
      imGroupId: '7717716404731986491',
      imGroupName: '干掉抖音',
      clickText: '群视频',
      favoriteUrl: 'https://www.douyin.com/user/self?from_tab_name=main&showSubTab=favorite_folder&showTab=favorite_collection',
      collectListUrl: 'https://www.douyin.com/aweme/v1/web/collects/video/list/',
      requestUrlFilter: 'collects_id=7648523880352618283'
    });

    expect(normalized).toBeDefined();
    expect(normalized?.taskKind).toBe('im-group');
    expect(normalized?.favoriteUrl).toBe(douyinUrl);
    expect(normalized?.collectListUrl).toBe('');
    expect(normalized?.requestUrlFilter).toBe('');
  });

  it('rejects collect list URLs for im-group tasks and empty filters', () => {
    const sampleUrl = 'https://www.douyin.com/aweme/v1/web/collects/video/list/?collects_id=7648523880352618283&cursor=0';
    const imTask = normalizeDouyinTask({
      id: 'im-1',
      taskKind: 'im-group',
      imGroupId: '7717716404731986491',
      clickText: '群视频',
      collectListUrl: 'https://www.douyin.com/aweme/v1/web/collects/video/list/',
      requestUrlFilter: 'collects_id=7648523880352618283'
    });
    expect(imTask).toBeDefined();
    expect(isCollectListUrl(sampleUrl, imTask!)).toBe(false);

    const httpTaskEmptyFilter = {
      ...imTask!,
      taskKind: 'http-list' as const,
      collectListUrl: 'https://www.douyin.com/aweme/v1/web/collects/video/list/',
      requestUrlFilter: ''
    };
    expect(isCollectListUrl(sampleUrl, httpTaskEmptyFilter)).toBe(false);

    const httpTaskValid = {
      ...httpTaskEmptyFilter,
      requestUrlFilter: 'collects_id=7648523880352618283'
    };
    expect(isCollectListUrl(sampleUrl, httpTaskValid)).toBe(true);
  });
});
