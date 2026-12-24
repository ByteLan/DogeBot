import { describe, expect, it } from 'vitest';
import {
  DOUYIN_ALL_COLLECTS_API,
  DOUYIN_COLLECT_VIDEO_LIST_API,
  DOUYIN_LIKES_API,
  buildAccountSourceTaskFields,
  evaluateAccountTickDiagnostic,
  parseDouyinCollectsList,
  parseDouyinProfileSelf
} from '../src/shared/douyin-account-sources.ts';

describe('douyin-account-sources', () => {
  it('parses user/profile/self metadata cleanly', () => {
    const body = JSON.stringify({
      user: {
        sec_uid: 'MS4wLjABAAAA-test-sec-uid',
        nickname: '测试号',
        favoriting_count: 1234
      },
      user_collect_count: 567
    });

    expect(parseDouyinProfileSelf(body)).toEqual({
      secUid: 'MS4wLjABAAAA-test-sec-uid',
      nickname: '测试号',
      favoritingCount: 1234,
      collectCount: 567
    });
    expect(parseDouyinProfileSelf('not-json')).toBeUndefined();
    expect(parseDouyinProfileSelf('{}')).toBeUndefined();
  });

  it('preserves exact 19-digit collects_id_str instead of lossy JS number collects_id', () => {
    const body = JSON.stringify({
      collects_list: [
        {
          collects_id: 7648523880352618000,
          collects_id_str: '7648523880352618283',
          collects_name: '甜妹',
          total_number: 5007,
          status: 0
        },
        {
          collects_id: 7661321549395417000,
          collects_id_str: '7661321549395416838',
          collects_name: '稍后观看',
          total_number: 50,
          status: 0
        }
      ],
      has_more: true,
      cursor: 10
    });

    const parsed = parseDouyinCollectsList(body);
    expect(parsed?.hasMore).toBe(true);
    expect(parsed?.cursor).toBe(10);
    expect(parsed?.folders.map((f) => ({ id: f.collectsId, name: f.name, count: f.totalNumber }))).toEqual([
      { id: '7648523880352618283', name: '甜妹', count: 5007 },
      { id: '7661321549395416838', name: '稍后观看', count: 50 }
    ]);
  });

  it('maps collect-folder, all-collects, and likes to standard HTTP hook task fields', () => {
    const folder = buildAccountSourceTaskFields({
      sourceType: 'collect-folder',
      folderId: '7661321549395416838',
      folderName: '稍后观看'
    });
    expect(folder.collectListUrl).toBe(DOUYIN_COLLECT_VIDEO_LIST_API);
    expect(folder.requestUrlFilter).toBe('collects_id=7661321549395416838');
    expect(folder.skipClick).toBe(false);
    expect(folder.clickTargetText).toBe('稍后观看');

    const allCollects = buildAccountSourceTaskFields({ sourceType: 'all-collects' });
    expect(allCollects.collectListUrl).toBe(DOUYIN_ALL_COLLECTS_API);
    expect(allCollects.requestUrlFilter).toBe('listcollection');
    expect(allCollects.skipClick).toBe(true);

    const likes = buildAccountSourceTaskFields({
      sourceType: 'likes',
      secUid: 'MS4wLjABAAAA-abc'
    });
    expect(likes.collectListUrl).toBe(DOUYIN_LIKES_API);
    expect(likes.requestUrlFilter).toBe('sec_user_id=MS4wLjABAAAA-abc');
    expect(likes.skipClick).toBe(true);
  });

  it('evaluates account-source diagnostics with bidirectional fallback suggestions', () => {
    expect(evaluateAccountTickDiagnostic({
      strategy: 'page-hook',
      captured: true,
      awemeCount: 18,
      consecutiveTimeouts: 0,
      loginRequired: false,
      clickFailed: false
    }).code).toBe('ok');

    // 未登录不误导切栈
    const loginDiag = evaluateAccountTickDiagnostic({
      strategy: 'page-hook',
      captured: false,
      awemeCount: 0,
      consecutiveTimeouts: 3,
      loginRequired: true,
      clickFailed: false
    });
    expect(loginDiag.code).toBe('login_required');
    expect(loginDiag.suggestedStrategy).toBeUndefined();

    // 点击失败提示切另一方案
    const clickDiag = evaluateAccountTickDiagnostic({
      strategy: 'page-hook',
      captured: false,
      awemeCount: 0,
      consecutiveTimeouts: 1,
      loginRequired: false,
      clickFailed: true,
      clickTargetText: '稍后观看'
    });
    expect(clickDiag.code).toBe('click_failed');
    expect(clickDiag.suggestedStrategy).toBe('cdp-network');

    // 响应为空提示切另一方案
    const emptyDiag = evaluateAccountTickDiagnostic({
      strategy: 'cdp-network',
      captured: true,
      awemeCount: 0,
      consecutiveTimeouts: 0,
      loginRequired: false,
      clickFailed: false
    });
    expect(emptyDiag.code).toBe('empty_aweme_list');
    expect(emptyDiag.suggestedStrategy).toBe('page-hook');

    // 单次超时不误报，连续 2 次超时给出双向切换建议
    expect(evaluateAccountTickDiagnostic({
      strategy: 'page-hook',
      captured: false,
      awemeCount: 0,
      consecutiveTimeouts: 1,
      loginRequired: false,
      clickFailed: false
    }).code).toBe('running');

    const timeoutPageHook = evaluateAccountTickDiagnostic({
      strategy: 'page-hook',
      captured: false,
      awemeCount: 0,
      consecutiveTimeouts: 2,
      loginRequired: false,
      clickFailed: false
    });
    expect(timeoutPageHook.code).toBe('capture_timeout');
    expect(timeoutPageHook.level).toBe('error');
    expect(timeoutPageHook.suggestedStrategy).toBe('cdp-network');

    const timeoutCdp = evaluateAccountTickDiagnostic({
      strategy: 'cdp-network',
      captured: false,
      awemeCount: 0,
      consecutiveTimeouts: 2,
      loginRequired: false,
      clickFailed: false
    });
    expect(timeoutCdp.code).toBe('capture_timeout');
    expect(timeoutCdp.suggestedStrategy).toBe('page-hook');
  });
});
