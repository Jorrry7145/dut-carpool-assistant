import { naturalClocks } from './natural-language.js';
import { getDb, recordOrderMessage } from './db.js';
import { withCarpoolSafetyReminder } from './message-format.js';

const SOURCE_GROUP_ID = '1000000005';
const ADMIN_QQ = '1000000002';
const notified = new Map();

export function hasCarpoolDemandIntent(text) {
  const source = String(text || '')
    .replace(/\[CQ:at[^\]]*\]/g, ' ')
    .replace(/\[引用[\s\S]*?\]\s*/, '')
    .trim();
  if (!source) return false;
  if (/取消|退单|退出|我的拼车|查询|查拼车|修改|改成|改到|推迟|提前|人数|上限|报修|故障|隐私|群公告|怎么用|帮助/.test(source)) return false;
  if (/^收(?!到|费|款|音|藏|起)/.test(source) || /拼车|求带|搭车|顺路|捎[我人带]|带[我人](?:\d|个|位|$)|加[我人](?:\d|个|位|$)/.test(source)) return true;
  const hasTime = naturalClocks(source).length > 0
    || /今天|明天|后天|大后天|早上|上午|中午|下午|晚上|凌晨|周[一二三四五六日天]|星期[一二三四五六日天]|\d{1,2}\s*[月./-]\s*\d{1,2}/.test(source);
  const hasPlace = /学校|校区|大工|万达|营口|盘锦|兰旗|机场|医院|超市|客运站|火车站|鲅鱼圈|大石桥|沈阳|大连|鞍山/.test(source);
  return hasTime && hasPlace && /去|到|回|从/.test(source);
}

export function carpoolPublishSnapshot(ctx, owner) {
  const entry = [...(ctx.session?.trigger || [])].reverse()
    .find((item) => String(item?.senderId) === String(owner));
  if (!entry) return null;
  const mid = String(entry.mid ?? entry.messageId ?? entry.id ?? `${entry.ts || Date.now()}-${owner}`);
  const text = String(entry.text || '');
  const count = mid
    ? getDb().prepare('SELECT COUNT(*) AS n FROM trips WHERE owner_qq=? AND source_text=? AND msg_mid=?').get(String(owner), text, mid).n
    : getDb().prepare('SELECT COUNT(*) AS n FROM trips WHERE owner_qq=? AND source_text=?').get(String(owner), text).n;
  return { entry, mid, text, count: Number(count) || 0 };
}

async function sendAdminText(ctx, text, dedupeKey) {
  text = withCarpoolSafetyReminder(text);
  const segments = [{ type: 'text', data: { text } }];
  try {
    if (typeof ctx.sender?.sendMedia === 'function') {
      const result = await ctx.sender.sendMedia(`private:${ADMIN_QQ}`, segments, { label: text, dedupeKey });
      return result !== false && result !== null && result !== undefined;
    }
    if (typeof ctx.onebot?.sendSegments === 'function') {
      const result = await ctx.onebot.sendSegments('private', Number(ADMIN_QQ), segments);
      const sent = result !== false && result !== null && result !== undefined;
      if (sent) {
        try { ctx.store?.appendSelf?.(`private:${ADMIN_QQ}`, { text, ts: Date.now() }); } catch { /* 不影响通知 */ }
      }
      return sent;
    }
  } catch (error) {
    console.warn(`[carpool] 管理员通知失败：${dedupeKey} ${error?.message || error}`);
  }
  return false;
}

function unhandledReason(ctx, entry, result) {
  const calls = result ? [result] : (ctx.session?.messages || []).filter((message) => {
    const tool = message.toolCall;
    if (!/carpool_(?:publish|batch)$/.test(String(tool?.name || ''))) return false;
    const userQq = tool?.args?.user_qq;
    return !userQq || String(userQq) === String(entry.senderId || '');
  }).map((message) => message.toolCall);
  const latest = calls.at(-1);
  const text = String(latest?.content ?? latest?.result ?? '').replace(/^[（(]系统：/, '').replace(/[）)]$/, '').trim();
  const duplicate = /最早来源群\s*(\d+).*?订单\s*([0-9]{4}-[0-9]+)/s.exec(text);
  if (duplicate) return `跨群去重：已在最早来源群 ${duplicate[1]} 登记，订单 ${duplicate[2]} 保持有效，本群不重复建单。`;
  if (/已经过去了|已经过期|出发时间已过/.test(text)) return '出发时间已过，按规则拒绝建单。';
  if (/暂不在支持范围|路线.*不支持/.test(text)) return '出发地或目的地不在支持范围。';
  if (/不能补齐|信息不足|不完整|无法确定.*地点/.test(text)) return '时间或地点不完整，本人最近 5 条上下文仍无法补齐。';
  if (/敏感|违规/.test(text)) return '消息触发内容安全限制。';
  if (/车主之间|车主.*互拼/.test(text)) return '车主之间不能互相拼车。';
  if (/容量|满员/.test(text)) return '可加入订单的人数或容量不满足要求。';
  if (/没有出现在这次要处理的消息里|原文.*重新提取/.test(text)) return '工具参数与本人原文不一致，已被校验拒绝。';
  if (text) return text.slice(0, 300);
  if (ctx.session?.error) return `模型或工具执行失败：${String(ctx.session.error).slice(0, 200)}`;
  return calls.length
    ? '建单工具已调用，但未生成订单，未获得更具体的原因。'
    : '本轮未调用建单工具，未生成订单。';
}

export async function forwardUnhandledCarpoolDemand(ctx, entry, result = null) {
  if (String(ctx?.chatId) !== SOURCE_GROUP_ID || !hasCarpoolDemandIntent(entry?.text)) return false;
  const mid = String(entry.mid ?? entry.messageId ?? entry.id ?? `${entry.ts || Date.now()}-${entry.senderId || ''}`);
  const key = `${SOURCE_GROUP_ID}:${mid}`;
  if (notified.has(key)) return false;
  try {
    if (getDb().prepare('SELECT 1 AS found FROM trips WHERE msg_mid=? LIMIT 1').get(mid)) return false;
  } catch { return false; }

  const reason = unhandledReason(ctx, entry, result);
  if (reason.startsWith('跨群去重：')) return false;
  const when = new Date(Number(entry.ts) || Date.now()).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai', hour12: false
  });
  const text = [
    '【拼车需求未能及时建单】',
    `群聊：示例车主甲大工请同学们提前30分钟（${SOURCE_GROUP_ID}）`,
    `用户：${entry.senderName || '未知群友'}（QQ:${entry.senderId || '未知'}）`,
    `时间：${when}`,
    `原因：${reason}`,
    `原文：${String(entry.text || '').slice(0, 1000)}`
  ].join('\n');
  const sent = await sendAdminText(ctx, text, `carpool-unhandled:${key}`);
  if (!sent) return false;
  notified.set(key, Date.now());
  if (notified.size > 1000) {
    const cutoff = Date.now() - 86400e3;
    for (const [id, ts] of notified) if (ts < cutoff) notified.delete(id);
  }
  return true;
}

function withParticipantQqs(receipt, fallbackOrderNo) {
  if (!receipt.includes('🎉 拼车成功') || receipt.includes('参与人 QQ：')) return receipt;
  const orderNo = /单号[：:]\s*(\d{4}-\d{1,5})/.exec(receipt)?.[1] || String(fallbackOrderNo || '');
  if (!orderNo) return receipt;
  try {
    const participants = [...new Set(getDb().prepare("SELECT owner_qq FROM trips WHERE order_no=? AND status='open' ORDER BY id")
      .all(orderNo).map((row) => String(row.owner_qq)))];
    return participants.length > 1 ? `${receipt}\n参与人 QQ：${participants.join('、')}` : receipt;
  } catch {
    return receipt;
  }
}

export async function forwardRegisteredCarpoolDemand(ctx, entry, processing = {}) {
  if (!entry || !hasCarpoolDemandIntent(entry.text)) return false;
  const mid = String(entry.mid ?? entry.messageId ?? entry.id ?? `${entry.ts || Date.now()}-${entry.senderId || ''}`);
  const marker = `carpool-registered:${ctx.chatId}:${mid}`;
  if (notified.has(marker)) return false;
  let trip;
  try {
    if (getDb().prepare('SELECT 1 AS found FROM order_messages WHERE mid=?').get(marker)) return false;
    trip = getDb().prepare('SELECT * FROM trips WHERE msg_mid=? ORDER BY id LIMIT 1').get(mid);
  } catch { return false; }
  if (!trip) return false;
  const when = new Date(Number(entry.ts) || Date.now()).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai', hour12: false
  });
  const items = Array.isArray(processing.items) && processing.items.length
    ? processing.items
    : [{ outcome: processing.outcome, receipt: processing.receipt }];
  const outcomeBlock = items.length > 1
    ? ['处理结果：', ...items.map((item, index) => `${index + 1}. ${String(item.outcome || '未成功建单').trim()}`)]
    : [`处理结果：${String(items[0].outcome || `已登记订单 ${trip.order_no}。`).trim()}`];
  const receiptBlock = items.map((item, index) => {
    const receipt = withParticipantQqs(String(item.receipt || '（未生成订单回执）').trim(), trip.order_no);
    return items.length > 1 ? `【需求 ${index + 1}】\n${receipt}` : receipt;
  });
  const text = [
    '【新拼车申请已登记】',
    `群聊：${ctx.chatId}`,
    `用户：${entry.senderName || '未知群友'}（QQ:${entry.senderId || '未知'}）`,
    `原消息：${String(entry.text || '').slice(0, 1000)}`,
    `发送时间：${when}`,
    ...outcomeBlock,
    '原回执模板：',
    ...receiptBlock
  ].join('\n');
  const sent = await sendAdminText(ctx, text, marker);
  if (!sent) return false;
  notified.set(marker, Date.now());
  recordOrderMessage({ mid: marker, chat_id: String(ctx.chatId), order_no: trip.order_no, trip_id: trip.id, ts: Date.now() });
  return true;
}

function duplicateText(value) {
  return String(value || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
}

export function isDuplicateCarpoolResult(result) {
  const text = String(result?.content || '');
  return /最早来源群\s*\d+[\s\S]*?保持有效|这条行程刚刚已经登记过了|5 分钟内重复/.test(text);
}

export async function forwardDuplicateCarpoolDemand(ctx, entry, result) {
  if (ctx?.kind !== 'group' || !entry || !hasCarpoolDemandIntent(entry.text) || !isDuplicateCarpoolResult(result)) return false;
  const mid = String(entry.mid ?? entry.messageId ?? entry.id ?? `${entry.ts || Date.now()}-${entry.senderId || ''}`);
  const marker = `carpool-duplicate:${ctx.chatId}:${mid}`;
  if (notified.has(marker)) return false;
  try {
    if (getDb().prepare('SELECT 1 AS found FROM order_messages WHERE mid=?').get(marker)) return false;
  } catch { return false; }

  const content = String(result?.content || '');
  const crossGroup = /最早来源群\s*(\d+)[\s\S]*?订单\s*(\d{4}-\d{1,5})/.exec(content);
  let trip = null;
  if (!crossGroup) {
    trip = getDb().prepare("SELECT * FROM trips WHERE owner_qq=? AND status='open' ORDER BY id DESC")
      .all(String(entry.senderId || ''))
      .find((row) => duplicateText(row.source_text) === duplicateText(entry.text)) || null;
  }
  const orderNo = crossGroup?.[2] || trip?.order_no;
  const sourceGroup = crossGroup?.[1] || trip?.chat_id || ctx.chatId;
  if (!orderNo) return false;
  const when = new Date(Number(entry.ts) || Date.now()).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai', hour12: false
  });
  const text = [
    '【重复拼车消息已读】',
    `群聊：${ctx.chatId}`,
    `用户：${entry.senderName || '未知群友'}（QQ:${entry.senderId || '未知'}）`,
    `原消息：${String(entry.text || '').slice(0, 1000)}`,
    `发送时间：${when}`,
    `处理结果：此前已在群 ${sourceGroup} 登记，订单 ${orderNo} 仍有效；本次未重复建单，也未在群内回复。`
  ].join('\n');
  const sent = await sendAdminText(ctx, text, marker);
  if (!sent) return false;
  notified.set(marker, Date.now());
  recordOrderMessage({ mid: marker, chat_id: `private:${ADMIN_QQ}`, order_no: orderNo, trip_id: trip?.id ?? null, ts: Date.now() });
  return true;
}

export async function reportUnhandledCarpoolPublish(ctx, snapshot, result) {
  if (!snapshot || !hasCarpoolDemandIntent(snapshot.text)) return false;
  const count = snapshot.mid
    ? getDb().prepare('SELECT COUNT(*) AS n FROM trips WHERE owner_qq=? AND source_text=? AND msg_mid=?')
      .get(String(snapshot.entry.senderId), snapshot.text, snapshot.mid).n
    : getDb().prepare('SELECT COUNT(*) AS n FROM trips WHERE owner_qq=? AND source_text=?')
      .get(String(snapshot.entry.senderId), snapshot.text).n;
  if (Number(count) > snapshot.count) return false;
  if (/已修改|已登记|拼车成功|已经登记|保留有效|不需要重复加入|相同拼车请求/.test(String(result?.content || ''))) return false;
  return forwardUnhandledCarpoolDemand(ctx, snapshot.entry, result);
}
