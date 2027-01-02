export const PUBLIC_GROUP_ID = '1000000004';
export const PUBLIC_GROUP_HISTORY_DENIED = '公测群不提供原始消息、处理结果、转发记录或相关文件。';
export const PUBLIC_GROUP_DISCLOSURE_DENIED = '公测群禁止发送原始拼车消息或管理员处理结果；管理员通知只能私发 项目组管理员。';

export function isPublicGroupChat(chatKey) {
  return String(chatKey || '') === `group:${PUBLIC_GROUP_ID}`;
}

function normalized(value) {
  return String(value || '').normalize('NFKC').replace(/[\s\u200b-\u200d\ufeff]+/g, '');
}

export function publicGroupDisclosureReason(chatKey, value, store = null) {
  if (!isPublicGroupChat(chatKey)) return '';
  const text = String(value || '');
  if (/【(?:新拼车申请已登记|重复拼车消息已读|拼车需求未能及时建单)】/.test(text)
    || /(?:^|\n)\s*(?:原消息|原文|原回执模板|处理结果|发送时间)\s*[：:]/.test(text)) {
    return PUBLIC_GROUP_DISCLOSURE_DENIED;
  }
  if (typeof store?.recent !== 'function') return '';
  const candidate = normalized(text);
  if (!candidate) return '';
  let entries;
  try { entries = store.recent(chatKey, { limit: 500 }) || []; } catch { return ''; }
  for (const entry of entries) {
    if (entry?.self) continue;
    const source = normalized(entry?.text);
    if (source.length >= 2 && (candidate === source || (source.length >= 6 && candidate.includes(source)))) {
      return PUBLIC_GROUP_DISCLOSURE_DENIED;
    }
  }
  return '';
}
