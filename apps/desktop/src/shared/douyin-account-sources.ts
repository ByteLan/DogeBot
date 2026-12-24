// 抖音账号来源（具体收藏夹 / 全部收藏 / 我的喜欢）的纯 ES2022 解析与配置映射工具。
import type {
  DouyinAccountCaptureStrategy,
  DouyinAccountDiagnostic,
  DouyinAccountSourceType,
  DouyinCollectFolderInfo
} from './types.js';

export const DOUYIN_COLLECT_FOLDER_PAGE_URL =
  'https://www.douyin.com/user/self?from_tab_name=main&showSubTab=favorite_folder&showTab=favorite_collection';
export const DOUYIN_ALL_COLLECTS_PAGE_URL =
  'https://www.douyin.com/user/self?from_tab_name=main&showSubTab=video&showTab=favorite_collection';
export const DOUYIN_LIKES_PAGE_URL =
  'https://www.douyin.com/user/self?from_tab_name=main&showTab=like';

export const DOUYIN_COLLECT_VIDEO_LIST_API = 'https://www.douyin.com/aweme/v1/web/collects/video/list/';
export const DOUYIN_ALL_COLLECTS_API = 'https://www.douyin.com/aweme/v1/web/aweme/listcollection/';
export const DOUYIN_LIKES_API = 'https://www.douyin.com/aweme/v1/web/aweme/favorite/';

export type ParsedDouyinProfileSelf = {
  secUid: string;
  nickname: string;
  favoritingCount: number;
  collectCount: number;
};

export type ParsedDouyinCollectsList = {
  folders: DouyinCollectFolderInfo[];
  hasMore: boolean;
  cursor: number;
};

function toNonNegativeInt(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.floor(num) : 0;
}

export function parseDouyinProfileSelf(body: string): ParsedDouyinProfileSelf | undefined {
  if (!body) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const record = parsed as Record<string, unknown>;
  const user = record.user && typeof record.user === 'object'
    ? (record.user as Record<string, unknown>)
    : undefined;
  if (!user) return undefined;
  const secUid = typeof user.sec_uid === 'string' ? user.sec_uid.trim() : '';
  if (!secUid) return undefined;
  const nickname = typeof user.nickname === 'string' ? user.nickname.trim() : '';
  const favoritingCount = toNonNegativeInt(user.favoriting_count);
  const collectCount = toNonNegativeInt(record.user_collect_count);
  return { secUid, nickname, favoritingCount, collectCount };
}

export function parseDouyinCollectsList(body: string): ParsedDouyinCollectsList | undefined {
  if (!body) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const record = parsed as Record<string, unknown>;
  if (!Array.isArray(record.collects_list)) return undefined;

  const nowIso = new Date().toISOString();
  const seen = new Set<string>();
  const folders: DouyinCollectFolderInfo[] = [];

  for (const item of record.collects_list) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    // 严格优先使用 collects_id_str：抖音收藏夹 ID 为 19 位整数，JS Number 会丢失末位精度。
    const rawStr = typeof entry.collects_id_str === 'string' ? entry.collects_id_str.trim() : '';
    const collectsId = rawStr || (entry.collects_id !== undefined ? String(entry.collects_id).trim() : '');
    const name = typeof entry.collects_name === 'string' ? entry.collects_name.trim() : '';
    if (!collectsId || !/^\d+$/.test(collectsId) || seen.has(collectsId)) continue;
    seen.add(collectsId);
    folders.push({
      collectsId,
      name: name || collectsId,
      totalNumber: toNonNegativeInt(entry.total_number),
      ...(typeof entry.status === 'number' ? { status: entry.status } : {}),
      updatedAt: nowIso
    });
  }

  return {
    folders,
    hasMore: Boolean(record.has_more),
    cursor: toNonNegativeInt(record.cursor)
  };
}

export function buildAccountSourceTaskFields(params: {
  sourceType: DouyinAccountSourceType;
  folderId?: string;
  folderName?: string;
  secUid?: string;
}): {
  favoriteUrl: string;
  collectListUrl: string;
  requestUrlFilter: string;
  skipClick: boolean;
  clickTargetText?: string;
  suggestedClickText: string;
} {
  if (params.sourceType === 'all-collects') {
    return {
      favoriteUrl: DOUYIN_ALL_COLLECTS_PAGE_URL,
      collectListUrl: DOUYIN_ALL_COLLECTS_API,
      requestUrlFilter: 'listcollection',
      skipClick: true,
      suggestedClickText: '全部收藏'
    };
  }
  if (params.sourceType === 'likes') {
    const secUid = (params.secUid || '').trim();
    return {
      favoriteUrl: DOUYIN_LIKES_PAGE_URL,
      collectListUrl: DOUYIN_LIKES_API,
      requestUrlFilter: secUid ? `sec_user_id=${secUid}` : 'max_cursor=0',
      skipClick: true,
      suggestedClickText: '我的喜欢'
    };
  }
  const folderId = (params.folderId || '').trim();
  const folderName = (params.folderName || '').trim();
  return {
    favoriteUrl: DOUYIN_COLLECT_FOLDER_PAGE_URL,
    collectListUrl: DOUYIN_COLLECT_VIDEO_LIST_API,
    requestUrlFilter: folderId ? `collects_id=${folderId}` : '',
    skipClick: false,
    ...(folderName ? { clickTargetText: folderName } : {}),
    suggestedClickText: folderName || '收藏夹'
  };
}

export function evaluateAccountTickDiagnostic(input: {
  strategy: DouyinAccountCaptureStrategy;
  captured: boolean;
  awemeCount: number;
  consecutiveTimeouts: number;
  loginRequired: boolean;
  clickFailed: boolean;
  clickTargetText?: string;
  nowIso?: string;
}): DouyinAccountDiagnostic {
  const { strategy, captured, awemeCount, consecutiveTimeouts, loginRequired, clickFailed } = input;
  const altStrategy: DouyinAccountCaptureStrategy = strategy === 'page-hook' ? 'cdp-network' : 'page-hook';
  const currentName = strategy === 'page-hook' ? '页面 Hook' : 'CDP 网络层';
  const altName = altStrategy === 'page-hook' ? '页面 Hook' : 'CDP 网络层';
  const updatedAt = input.nowIso || new Date().toISOString();

  if (captured && awemeCount > 0) {
    return {
      strategy,
      level: 'info',
      code: 'ok',
      message: `${currentName}采集正常（本轮捕获 ${awemeCount} 条）`,
      updatedAt
    };
  }

  if (loginRequired) {
    return {
      strategy,
      level: 'warning',
      code: 'login_required',
      message: '检测到抖音未登录，请在浏览器窗口完成扫码登录',
      updatedAt
    };
  }

  if (clickFailed) {
    return {
      strategy,
      level: 'warning',
      code: 'click_failed',
      message: `未能在页面找到并点击「${input.clickTargetText || '目标收藏夹'}」`,
      detail: `请确认收藏夹名称或滚动可见性，也可尝试切换至${altName}排查。`,
      suggestedStrategy: altStrategy,
      updatedAt
    };
  }

  if (captured && awemeCount === 0) {
    return {
      strategy,
      level: 'warning',
      code: 'empty_aweme_list',
      message: `${currentName}已捕获响应，但未提取到 aweme_id`,
      detail: `可能接口响应结构异常或列表为空，可尝试切换至${altName}并重启。`,
      suggestedStrategy: altStrategy,
      updatedAt
    };
  }

  if (!captured && consecutiveTimeouts >= 2) {
    return {
      strategy,
      level: 'error',
      code: 'capture_timeout',
      message: `${currentName}已连续 ${consecutiveTimeouts} 轮捕获超时，未命中目标接口`,
      detail: strategy === 'page-hook'
        ? '可能是 preload 注入时机或页面 Hook 被绕过；建议切换至 CDP 网络层并重启。'
        : '可能是 CDP 捕获未命中目标请求；建议切换至页面 Hook 并重启。',
      suggestedStrategy: altStrategy,
      updatedAt
    };
  }

  return {
    strategy,
    level: 'info',
    code: 'running',
    message: `${currentName}等待下一轮采集...`,
    updatedAt
  };
}
