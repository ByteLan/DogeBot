// 通过 toString() 注入抖音页面，不能依赖模块外部变量。部分 SDK 把 ID 放在原型上。
export function readImConversationIds(conv: Record<string, unknown> | undefined) {
  if (!conv) return undefined;
  const id = (value: unknown) => {
    if (typeof value === 'string') return value.trim();
    if (typeof value === 'bigint' || Number.isSafeInteger(value)) return String(value);
    return '';
  };
  const shortId = id(conv.conversationShortId) || id(conv.shortId);
  const conversationId = id(conv.conversationId) || id(conv.id) || shortId;
  if (!conversationId) return undefined;
  return { conversationId, conversationShortId: shortId || conversationId };
}
