import { isValidHttpUrl, normalizeCollectListBaseUrl } from '../../shared/url.js';
import type { DouyinAccountCaptureStrategy, DouyinAccountSourceType, DouyinImStrategy, DouyinTaskConfig, DouyinTaskKind } from '../../shared/types.js';
import { douyinPartition, douyinUrl } from './constants.js';

export function normalizeUrl(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

export function taskLabel(task: DouyinTaskConfig) {
  return task.clickText || task.accountFolderName || task.imGroupName || task.imGroupId || task.requestUrlFilter || task.id;
}

export function toPositiveInteger(value: unknown, fallback: number) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export function normalizeDouyinTask(task: unknown): DouyinTaskConfig | undefined {
  if (!task || typeof task !== 'object') return undefined;
  const record = task as Record<string, unknown>;
  const taskKind: DouyinTaskKind = record.taskKind === 'im-group'
    ? 'im-group'
    : record.taskKind === 'account-source'
      ? 'account-source'
      : 'http-list';
  const accountSourceType: DouyinAccountSourceType = record.accountSourceType === 'likes'
    ? 'likes'
    : record.accountSourceType === 'all-collects'
      ? 'all-collects'
      : 'collect-folder';
  const accountCaptureStrategy: DouyinAccountCaptureStrategy = record.accountCaptureStrategy === 'cdp-network'
    ? 'cdp-network'
    : 'page-hook';
  const accountFolderId = typeof record.accountFolderId === 'string' ? record.accountFolderId.trim() : '';
  const accountFolderName = typeof record.accountFolderName === 'string' ? record.accountFolderName.trim() : '';
  const clickTargetText = typeof record.clickTargetText === 'string' ? record.clickTargetText.trim() : '';
  const imStrategy: DouyinImStrategy = record.imStrategy === 'dom-fiber' ? 'dom-fiber' : 'network-proto';
  const imGroupId = typeof record.imGroupId === 'string' ? record.imGroupId.trim() : '';
  const imGroupName = typeof record.imGroupName === 'string' ? record.imGroupName.trim() : '';
  const rawFavoriteUrl = normalizeUrl(record.favoriteUrl);
  const normalized: DouyinTaskConfig = {
    id: typeof record.id === 'string' && record.id.trim() ? record.id.trim() : `task-${Date.now()}`,
    partition: typeof record.partition === 'string' && record.partition.trim() ? record.partition.trim() : douyinPartition,
    taskKind,
    ...(taskKind === 'account-source' ? {
      accountSourceType,
      accountCaptureStrategy,
      ...(accountFolderId ? { accountFolderId } : {}),
      ...(accountFolderName ? { accountFolderName } : {}),
      ...(clickTargetText ? { clickTargetText } : {})
    } : {}),
    imStrategy,
    ...(imGroupId ? { imGroupId } : {}),
    ...(imGroupName ? { imGroupName } : {}),
    imIncludeHistory: Boolean(record.imIncludeHistory),
    favoriteUrl: rawFavoriteUrl || (taskKind === 'im-group' ? douyinUrl : ''),
    collectListUrl: normalizeUrl(record.collectListUrl),
    requestUrlFilter: typeof record.requestUrlFilter === 'string'
      ? record.requestUrlFilter.trim()
      : typeof record.collectsId === 'string'
        ? record.collectsId.trim()
        : '',
    clickText: typeof record.clickText === 'string' ? record.clickText.trim() : '',
    skipClick: Boolean(record.skipClick),
    runHidden: Boolean(record.runHidden),
    showOnClickFailure: Boolean(record.showOnClickFailure),
    shortIntervalSeconds: toPositiveInteger(record.shortIntervalSeconds, 10),
    longIntervalSeconds: toPositiveInteger(record.longIntervalSeconds, 60),
    retryLimit: toPositiveInteger(record.retryLimit, 3),
    destroyOnStop: record.destroyOnStop === undefined ? true : Boolean(record.destroyOnStop)
  };
  if (taskKind === 'im-group') {
    if (!normalized.clickText || (!imGroupId && !imGroupName)) return undefined;
    // IM 群聊任务与收藏/喜欢列表采集彻底隔离，清理可能残留的旧字段。
    normalized.favoriteUrl = douyinUrl;
    normalized.collectListUrl = '';
    normalized.requestUrlFilter = '';
    return normalized;
  }
  if (!normalized.favoriteUrl || !normalized.collectListUrl || !normalized.requestUrlFilter || !normalized.clickText) return undefined;
  if (!isValidHttpUrl(normalized.favoriteUrl) || !isValidHttpUrl(normalized.collectListUrl)) return undefined;
  return normalized;
}

export function isCollectListUrl(url: string, task: DouyinTaskConfig) {
  if (task.taskKind === 'im-group') return false;
  if (!task.collectListUrl || !task.requestUrlFilter) return false;
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}` === normalizeCollectListBaseUrl(task.collectListUrl)
      && url.includes(task.requestUrlFilter);
  } catch {
    return false;
  }
}

export function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
