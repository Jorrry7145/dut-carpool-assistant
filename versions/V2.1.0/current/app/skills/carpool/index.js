





import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDb, ensureUser, createTrip, listOpenTrips, listMyTrips, cancelTrip, getRouteClusters, getOrderMembers, PERIOD_RULES, ALIVE_TRIP_SQL, findOpenTripByMsgMid, logMessage, getMessageByMid, setTripOrderNo, allocateOrderNo, joinTripToOrder, splitTripToNewOrder, getTripWindows, replaceTripWindows, recordOrderMessage, findOrderByMessageMid, findOpenTripsByOrderNo, withCarpoolRequestDatabase, privateCarpoolDbDir, syncCarpoolMirror, isTripExcludedFromOrder } from './lib/db.js';
import { normalizePlace, isOutOfLiaoning, SCHOOL, PLACE_LIST_TEXT } from './lib/places.js';
import { hasFaultIntent, isFaultSummaryOnly } from './lib/fault-intent.js';
import { messageClocks, naturalClocks, parseChineseNumber, explicitCalendarDate } from './lib/natural-language.js';
import { DATA_DIR, getConfig as getAppConfig } from '../../src/config.js';
import { isCollectorSilentGroup } from '../../src/collector-onebot.js';
import { carpoolPublishSnapshot, reportUnhandledCarpoolPublish, forwardRegisteredCarpoolDemand, isDuplicateCarpoolResult, forwardDuplicateCarpoolDemand } from './lib/missed-demand.js';
import { parseTimeFacts, timeRangeMatch, hasExplicitTimeRange, periodKeyOfText } from './lib/time-facts.js';
import { withCarpoolSafetyReminder, withCarpoolSafetyReminderSegments } from './lib/message-format.js';
import { PUBLIC_GROUP_ID, publicGroupDisclosureReason } from '../../src/public-group-privacy.js';
export { PUBLIC_GROUP_ID };

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const SENSITIVE_WORDS = fs.readFileSync(path.join(__dirname, 'sensitive-words.txt'), 'utf-8')
  .split('\n').map(w => w.trim()).filter(Boolean);


function checkSensitive(text) {
  if (!text) return null;
  const t = String(text);
  for (const w of SENSITIVE_WORDS) {
    if (t.includes(w)) return w;
  }
  return null;
}




function fmtTime(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return iso;
  const mm = (x) => String(x).padStart(2, '0');
  return `${d.getMonth() + 1}月${d.getDate()}日 ${mm(d.getHours())}:${mm(d.getMinutes())}`;
}






function orderNo(trip) {
  if (!trip) return '';




  if (trip.order_no) return String(trip.order_no);
  const dt = String(trip.created_at || '').slice(0, 10).replace(/-/g, '');
  const mmdd = dt.length >= 8 ? dt.slice(4, 8) : '';
  let seq = 1;
  try {
    const d = getDb();
    const row = d.prepare(`
      SELECT COUNT(*) AS n FROM trips
      WHERE date(created_at) = date(?) AND id <= ?
    `).get(trip.created_at, trip.id);
    seq = Number(row?.n) || 1;
  } catch {  seq = Number(trip.id) || 1; }
  return `${mmdd || '0000'}-${String(seq).padStart(2, '0')}`;
}











const TZ_NAME_MAP = [
  [/(日本|东京)/, 'Asia/Tokyo', '日本时间'],
  [/(韩国|首尔)/, 'Asia/Seoul', '韩国时间'],
  [/(新加坡)/, 'Asia/Singapore', '新加坡时间'],
  [/(美东|美国东部|东部时间|纽约|华盛顿|波士顿|EDT|EST)/i, 'America/New_York', '美东时间'],
  [/(美西|美国西部|太平洋时间|洛杉矶|旧金山|硅谷|西雅图|PDT|PST)/i, 'America/Los_Angeles', '美西时间'],
  [/(伦敦|英国)/, 'Europe/London', '伦敦时间'],
  [/(悉尼|澳洲|澳大利亚)/, 'Australia/Sydney', '悉尼时间'],
  [/(香港)/, 'Asia/Hong_Kong', '香港时间'],
  [/(澳门)/, 'Asia/Macau', '澳门时间'],
  [/(台北|台湾)/, 'Asia/Taipei', '台北时间']
];
const TZ_CN_NUM = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 十二: 12 };

function detectTimeZone(text) {
  const s = String(text || '');
  if (!s) return null;
  const m = /(?:UTC|GMT)\s*([+-])\s*(\d{1,2})/i.exec(s);
  if (m) return { kind: 'offset', minutes: (m[1] === '-' ? -1 : 1) * Number(m[2]) * 60, label: `UTC${m[1]}${m[2]}` };
  const z = /东\s*([一二三四五六七八九十]{1,3}|\d{1,2})\s*区/.exec(s);
  if (z) { const n = TZ_CN_NUM[z[1]] ?? Number(z[1]); if (Number.isFinite(n)) return { kind: 'offset', minutes: n * 60, label: `东${z[1]}区` }; }
  const w = /西\s*([一二三四五六七八九十]{1,3}|\d{1,2})\s*区/.exec(s);
  if (w) { const n = TZ_CN_NUM[w[1]] ?? Number(w[1]); if (Number.isFinite(n)) return { kind: 'offset', minutes: -n * 60, label: `西${w[1]}区` }; }
  for (const [re, zone, label] of TZ_NAME_MAP) {
    if (re.test(s)) return { kind: 'zone', zone, label };
  }
  return null;
}


function zoneOffsetMinutes(zone, atDate) {
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit'
    });
    const parts = dtf.formatToParts(atDate).reduce((a, x) => { a[x.type] = x.value; a; return a; }, {});
    const asUTC = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day),
      Number(parts.hour) % 24, Number(parts.minute), Number(parts.second));
    return Math.round((asUTC - atDate.getTime()) / 60000);
  } catch { return 480; }
}





function convertToBeijing(depart, tz) {
  if (!depart || !tz) return depart;
  const wall = Date.parse(`${depart}Z`);
  if (!Number.isFinite(wall)) return depart;
  const offMin = tz.kind === 'offset' ? tz.minutes : zoneOffsetMinutes(tz.zone, new Date(wall));
  const utcMs = wall - offMin * 60000;
  const bj = new Date(utcMs + 8 * 3600000);
  const p2 = (n) => String(n).padStart(2, '0');


  return `${bj.getUTCFullYear()}-${p2(bj.getUTCMonth() + 1)}-${p2(bj.getUTCDate())}T${p2(bj.getUTCHours())}:${p2(bj.getUTCMinutes())}:00`;
}











function orderNoOf(trip) {
  if (!trip) return '';

  if (trip.order_no) return String(trip.order_no);

  let no = '';
  try {
    const members = getOrderMembers(trip);
    no = orderNo(members[0] || trip);
  } catch {
    no = orderNo(trip);
  }
  try { setTripOrderNo(trip.id, no); trip.order_no = no; } catch {  }
  return no;
}


function findTripByAnyRef(ref) {
  const raw = String(ref || '').trim();
  if (!raw) return null;
  try {
    const d = getDb();

    const m = /^(\d{4})\s*[-—]\s*(\d{1,5})$/.exec(raw);
    if (m) {
      const [, mmdd, seq] = m;
      const want = `${mmdd}-${String(Number(seq)).padStart(2, '0')}`;


      const hit = d.prepare(`SELECT * FROM trips WHERE order_no = ? ORDER BY id LIMIT 1`).get(want);
      if (hit) return hit;

      const rows = d.prepare(`
        SELECT * FROM trips WHERE strftime('%m%d', created_at) = ? ORDER BY id
      `).all(mmdd);
      return rows[Number(seq) - 1] || null;
    }

    if (/^\d+$/.test(raw)) {
      const byId = d.prepare('SELECT * FROM trips WHERE id=?').get(Number(raw));
      if (byId) return byId;
    }
    return null;
  } catch { return null; }
}

function parseTime(s, now = new Date(), sourceText = '') {
  const m = String(s || '').trim().match(/^(\d{4}-)?(\d{1,2})-(\d{1,2})\s+(\d{1,2})[:：](\d{2})$/);
  if (!m) return null;
  const month = Number(m[2]);
  const day = Number(m[3]);
  const sourceYear = /((?:19|20)\d{2})(?=\s*年|\s*[-/.]\s*\d{1,2}\s*[-/.]\s*\d{1,2})/.exec(sourceText)?.[1];
  const sourceHasYear = Boolean(sourceYear || (m[1] && !sourceText));
  const year = sourceHasYear ? Number(sourceYear || m[1].slice(0, 4)) : now.getFullYear();
  const iso = `${year}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}T${String(m[4]).padStart(2, '0')}:${m[5]}:00`;
  const d = new Date(iso);
  return isNaN(d) ? null : iso;
}

function parseNaturalTime(value, baseTs, sourceText) {
  let parsed = parseTime(value, new Date(baseTs), sourceText);
  if (!parsed) return null;
  const facts = parseTimeFacts(sourceText, baseTs);
  if (facts.calendar) parsed = departOnCalendarDate(parsed, facts.calendar) || parsed;
  const clocks = facts.clocks.length ? facts.clocks : messageClocks(sourceText);
  if (clocks.length === 1) {
    const corrected = new Date(parsed);
    corrected.setHours(clocks[0].hour, clocks[0].minute, 0, 0);
    corrected.setDate(corrected.getDate() + (Number(clocks[0].dayOffset) || 0));
    parsed = toLocalIso(corrected);
  }
  return parsed;
}




let __lastCtx = null;











const ADMIN_TOKEN_ENV = 'CARPOOL_ADMIN_TOKEN';

function isBotSide(ctx) {
  const kind = String(ctx?.kind || '').trim();
  return kind !== '' && kind !== 'group' && kind !== 'private';
}





function checkBotSide(ctx, token) {
  if (!isBotSide(ctx)) {
    return {
      ok: false, reason: 'chat',
      msg: '（系统：这是机器人管理操作，来自群聊/私聊的调用一律拒绝，未做任何改动。'
        + '请调用 carpool_noperm 回复「您暂无权限进行该操作」并结束本轮，不要再用其它工具尝试。'
        + '工具已直接告知请求者，你不需要再发消息。）'
    };
  }
  const expect = String(process.env[ADMIN_TOKEN_ENV] || '').trim();
  if (!expect) {
    return { ok: false, reason: 'no-token', msg: `（系统：机器人端未配置管理令牌（环境变量 ${ADMIN_TOKEN_ENV}），管理操作已禁用，未做任何改动。）` };
  }
  if (String(token || '') !== expect) {
    return { ok: false, reason: 'bad-token', msg: '（系统：管理令牌不正确，已拒绝，未做任何改动。）' };
  }
  return { ok: true };
}


const DENY_TEXT = '「取消所有人的订单」属于机器人管理操作，你没有权限。你只能取消自己的订单——发「我的拼车」可以查看自己的单号和状态；如果确实需要处理他人订单，请联系群管理员。';




const META_CMD_RE = /^(取消|不要|算了|查|看看|我的拼车|群公告|隐私|帮助|怎么用|注销|安静)/;













function isVirtualPrivate(ctx) {
  return ctx?.kind === 'private' && String(ctx.chatId) === '1000000002';
}

function resolveOwner(ctx, hint) {
  __lastCtx = ctx;
  if (ctx.kind === 'private') {
    if (!isVirtualPrivate(ctx)) return String(ctx.chatId);
    const h = String(hint ?? '').trim();
    if (h.startsWith('virtual-')) return h;
    const entries = (ctx.session?.trigger || []).filter((entry) => String(entry?.senderId || '').startsWith('virtual-'));
    return String(entries.at(-1)?.senderId || ctx.chatId);
  }
  const trig = Array.isArray(ctx.session?.trigger) ? ctx.session.trigger : [];
  const isHuman = (e) => {
    const sid = String(e?.senderId || '');
    return sid && sid !== 'self' && sid !== String(ctx.selfId);
  };

  const h = String(hint ?? '').trim();
  if (h && trig.some((e) => String(e?.senderId || '') === h)) return h;

  for (let i = trig.length - 1; i >= 0; i--) {
    const e = trig[i];
    if (!isHuman(e)) continue;
    if (META_CMD_RE.test(String(e?.text || '').trim())) continue;
    return String(e.senderId);
  }

  for (let i = trig.length - 1; i >= 0; i--) {
    if (isHuman(trig[i])) return String(trig[i].senderId);
  }
  return String(ctx.selfId);
}


function resolveTriggerMid(ctx, owner) {
  const trig = Array.isArray(ctx.session?.trigger) ? ctx.session.trigger : [];
  const human = trig.filter((e) => {
    const sid = String(e?.senderId || '');
    return sid && sid !== 'self' && sid !== String(ctx.selfId) && e?.mid != null;
  });
  const mine = owner == null ? human : human.filter((e) => String(e.senderId) === String(owner));

  const use = owner == null ? human : mine;
  return use.length ? String(use[use.length - 1].mid) : null;
}





function ownerTriggerText(ctx, owner) {
  const trig = Array.isArray(ctx.session?.trigger) ? ctx.session.trigger : [];
  const mine = trig.filter((e) => String(e?.senderId || '') === String(owner || ''));
  const use = mine.length ? mine : trig;
  return use.map((e) => String(e?.text || '')).join('\n');
}



function withoutReplyBlocks(text) {
  let out = String(text || '');
  for (;;) {
    const start = out.indexOf('[引用');
    if (start < 0) break;
    let depth = 0;
    let end = -1;
    for (let i = start; i < out.length; i++) {
      if (out[i] === '[') depth += 1;
      else if (out[i] === ']') {
        depth -= 1;
        if (depth === 0) { end = i; break; }
      }
    }
    if (end < 0) break;
    out = `${out.slice(0, start)} ${out.slice(end + 1)}`;
  }
  return out.replace(/\[CQ:at[^\]]*\]/g, ' ')
    .replace(/@[^\s]{1,24}/g, ' ').replace(/\s+/g, ' ').trim();
}

function ownerOwnText(ctx, owner) {
  const trig = Array.isArray(ctx.session?.trigger) ? ctx.session.trigger : [];
  const mine = trig.filter((e) => String(e?.senderId || '') === String(owner || ''));
  const use = mine.length ? mine : trig;
  return use.map((e) => withoutReplyBlocks(e?.text)).filter(Boolean).join('\n');
}


function ownerTriggerTs(ctx, owner) {
  const trig = Array.isArray(ctx.session?.trigger) ? ctx.session.trigger : [];
  const valid = trig.filter((e) => Number(e?.ts) > 0);
  const mine = valid.filter((e) => String(e?.senderId || '') === String(owner || ''));
  const use = mine.length ? mine : valid;
  return use.reduce((max, e) => Math.max(max, Number(e.ts) || 0), 0) || Date.now();
}

function hasTripTime(text, baseTs = Date.now()) {
  const source = String(text || '');
  return messageClocks(source).length > 0 || hasBareTime(source)
    || Boolean(explicitCalendarDate(source, baseTs) || periodKeyOfText(source))
    || /现在|马上|立刻|一会儿|一会|时间可议|时间未定|可商议|待定/.test(source);
}

function hasTripPlace(text) {
  const source = String(text || '');
  return Boolean(schoolRouteOrigin(source) || normalizePlace(source))
    || /学校|校区|大工|万达|营口|盘锦|兰旗|机场|医院|超市|客运站|火车站|鲅鱼圈|大石桥|沈阳|大连|鞍山/.test(source);
}

function completeFromSameSender(ctx, owner, args, ownText, messageTs) {
  if (ctx.kind !== 'group' || !ownText) return null;
  const current = (ctx.session?.trigger || []).find((entry) => String(entry.senderId) === String(owner));
  if (current?.reply?.mid != null) return null;
  if (/取消|退单|退出|我的拼车|查询|修改|改成|推迟|提前|更正|识别错|报修|故障|带我|带我们|捎我|捎我们|加我|加我们|算我|也算我|我也去|我也要去|我要去|带上我|一块走|一起走|加入|加一个|\+\s*1/.test(ownText)) return null;

  let routeKnown = Boolean(args.to_place || schoolRouteOrigin(ownText) || normalizePlace(ownText));
  let timeKnown = hasTripTime(ownText, messageTs);
  if (routeKnown && timeKnown) return null;
  let recent = [];
  try { recent = ctx.store?.recent?.(ctx.chatKey, { limit: 200 }) || []; } catch { return { incomplete: true }; }
  const sameSender = recent.filter((entry) => !entry.self && !entry.recalled
    && String(entry.senderId) === String(owner)
    && Number(entry.ts) <= messageTs
    && String(entry.mid ?? '') !== String(current?.mid ?? '')
    && !/取消|退单|退出|我的拼车|查询|修改|改成|推迟|提前|更正|识别错|报修|故障/.test(String(entry.text || ''))
  ).slice(-5).reverse();

  let timeEntry = null;
  const selected = [];
  for (const entry of sameSender) {
    const text = withoutReplyBlocks(entry.text);
    if (!text || entry.reply?.mid != null) continue;
    let used = false;
    if (!routeKnown && hasTripPlace(text)) { routeKnown = true; used = true; }
    if (!timeKnown && hasTripTime(text, Number(entry.ts) || messageTs)) {
      timeKnown = true;
      timeEntry = entry;
      used = true;
    }
    if (used) selected.unshift(text);
    if (routeKnown && timeKnown) break;
  }
  if (!routeKnown || !timeKnown || !selected.length) return { incomplete: true };
  console.log(`[carpool] 本人最近上下文补全：${selected.length} 条，基准=${new Date(!explicitCalendarDate(ownText, messageTs) && timeEntry ? Number(timeEntry.ts) || messageTs : messageTs).toISOString()}`);
  const hasCurrentDate = Boolean(explicitCalendarDate(ownText, messageTs));
  return {
    text: [...selected, ownText].join('\n'),
    ts: !hasCurrentDate && timeEntry ? Number(timeEntry.ts) || messageTs : messageTs,
    dateText: !hasCurrentDate && timeEntry ? withoutReplyBlocks(timeEntry.text) : ownText
  };
}















function hasBareTime(text) {
  const s = String(text || '');
  if (naturalClocks(s).length || hasExplicitTimeRange(s)) return true;
  const re = /(?:^|[^0-9])([01]?\d|2[0-3])([0-5]\d)(?![0-9])/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const after = s.slice(m.index + m[0].length, m.index + m[0].length + 1);
    if (/[年月日]/.test(after)) continue;
    return true;
  }
  return false;
}



const GENERIC_PLACE_WORDS = new Set([
  '机场', '火车站', '客运站', '车站', '医院', '超市', '广场', '酒店', '公园',
  '大学', '学院', '附近', '周边'
]);

function placeMentioned(rawPlace, text) {
  const s = String(rawPlace || '').trim();
  const t = String(text || '');
  if (!s || !t) return true;
  if (s === SCHOOL || s === '学校') return SCHOOL_ALIAS_RE.test(t);
  if (t.includes(s)) return true;
  for (let len = s.length - 1; len >= 2; len--) {
    for (let i = 0; i + len <= s.length; i++) {
      const piece = s.slice(i, i + len);

      if (GENERIC_PLACE_WORDS.has(piece)) continue;
      if (t.includes(piece)) return true;
    }
  }
  return false;
}






const CN_NUM = { 一: 1, 二: 2, 两: 2, 俩: 2, 仨: 3, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
function mentionedSeats(text) {
  const t = String(text || '');
  const nums = new Set();
  for (const m of t.matchAll(/(\d{1,2})\s*(?:个\s*人|个人|人|位)/g)) nums.add(Number(m[1]));
  for (const m of t.matchAll(/([一二两俩仨三四五六七八九十])\s*(?:个\s*人|个人|人|位)/g)) {
    const v = CN_NUM[m[1]];
    if (v) nums.add(v);
  }


  for (const m of t.matchAll(/([一二两俩仨三四五六七八九十])\s*个(?!\s*(?:小时|钟头|钟|多?月|星期|礼拜|月))/g)) {
    const v = CN_NUM[m[1]];
    if (v) nums.add(v);
  }
  for (const m of t.matchAll(/(\d{1,2})\s*个(?!\s*(?:小时|钟头|月|星期|礼拜))/g)) nums.add(Number(m[1]));


  if (/带我一个|捎我一个|加我一个|算我一个|捎一个|加一个|\+\s*1(?!\d)/.test(t)) nums.add(1);
  return nums;
}


const SCHOOL_ALIAS_RE = /学校|校区|大连理工|盘锦校区|回校|回大工|回来|回去/;


























const PENDING = (globalThis.__carpoolPending || (globalThis.__carpoolPending = new Map()));
const PENDING_TTL_MS = 10 * 60 * 1000;
const pendingKey = (ctx, qq) => `${String(ctx.chatKey || '')}:${String(qq)}`;
const savePending = (ctx, state) => PENDING.set(pendingKey(ctx, state.qq), state);

const RECENT_SENT = (globalThis.__carpoolRecentSent || (globalThis.__carpoolRecentSent = new Map()));
const RECENT_SENT_MS = 60 * 1000;
const RECENT_KEEP = 6;

function wasSentRecently(chatKey, text) {
  const arr = RECENT_SENT.get(chatKey);
  if (!Array.isArray(arr) || !arr.length) return false;
  const now = Date.now();
  const alive = arr.filter((x) => now - x.ts < RECENT_SENT_MS);
  RECENT_SENT.set(chatKey, alive);
  return alive.some((x) => x.text === text);
}

function rememberSent(chatKey, text) {
  const now = Date.now();
  const arr = (RECENT_SENT.get(chatKey) || []).filter((x) => now - x.ts < RECENT_SENT_MS);
  arr.push({ text, ts: now });
  while (arr.length > RECENT_KEEP) arr.shift();
  RECENT_SENT.set(chatKey, arr);
}







function sanitizeOutgoing(input) {
  let s = String(input || '');
  s = s.replace(/^\s*<\/?\s*[｜|]?\s*DSML\s*[｜|]?[^\n]*$/gim, '');
  s = s.replace(/[｜|]\s*DSML\s*[｜|][^\n>]*>?/gi, '');
  s = s.replace(/<\/?\s*(?:invoke|parameter|tool_calls?)\s*>/gi, '');
  s = s.replace(/\n{3,}/g, '\n\n').trim();
  if (!s) return '';

  if (/(^|\n)\s*(The user|Let me|I need to|I'll |I should|Looking at|The image|Here is|I can see|Let's )/.test(s)) return '';
  if (/(与拼车无关|需要简短回应|需要回应一下|这是闲聊|不回复|不需要回复|没有明确.{0,6}意图|应该引导|建议引导)/.test(s)) return '';
  if (/^[（(]?\s*(?:已处理|已完成处理|处理完成|已处理完成)(?:\s*[,，;；]?\s*(?:无需|不需要|不用|不要再)(?:再)?(?:发|发送|回复)(?:任何)?(?:消息)?)?\s*[）)]?[。！!.…]*$/.test(s)) return '';
  return s;
}


function stripFakeAt(text) {
  return String(text || '').replace(/(^|\s)@(?!\d{4,12}(?:\s|$))[\w\u4e00-\u9fa5_\-]{1,20}(\s|$)/g, '$1$2');
}

function oneBotMessageId(result) {
  const candidates = [
    result?.message_id, result?.messageId,
    result?.data?.message_id, result?.data?.messageId,
    (typeof result === 'number' || typeof result === 'string') ? result : null
  ];
  const hit = candidates.find((v) => v !== null && v !== undefined && String(v) !== '');
  return hit === undefined ? null : String(hit);
}

function orderNoInText(text) {
  const m = /单号\s*[：:]\s*(\d{4})\s*[-—]\s*(\d{1,5})/.exec(String(text || ''));
  return m ? `${m[1]}-${String(Number(m[2])).padStart(2, '0')}` : '';
}

let legacySendSequence = 0;

async function sendSegmentsSafe(ctx, segs, archiveText, orderRef = null, { safetyReminder = true } = {}) {
  if (ctx.kind === 'group' && isCollectorSilentGroup(getAppConfig(), ctx.chatId)) return true;
  const disclosure = publicGroupDisclosureReason(ctx.chatKey, [
    String(archiveText || ''),
    ...(segs || []).filter((seg) => seg?.type === 'text').map((seg) => String(seg?.data?.text || ''))
  ].join('\n'), ctx.store);
  if (disclosure) {
    console.warn('[carpool] 已拦截公测群原始消息或管理员处理结果');
    return false;
  }
  const apology = '抱歉，识别有误，现更正如下：';
  if (isRecognitionCorrection(ownerOwnText(ctx, resolveOwner(ctx)))
    && !String(archiveText || '').includes(apology)
    && /已修改|已登记|拼车成功/.test(String(archiveText || ''))) {
    let inserted = false;
    segs = (segs || []).map((seg) => {
      if (!inserted && seg?.type === 'text' && typeof seg.data?.text === 'string') {
        inserted = true;
        return { ...seg, data: { ...seg.data, text: `${apology}\n${seg.data.text.trimStart()}` } };
      }
      return seg;
    });
    archiveText = `${apology}\n${String(archiveText || '').trimStart()}`;
  }

  segs = (segs || []).map((s) => (s && s.type === 'text' && s.data && typeof s.data.text === 'string')
    ? { ...s, data: { ...s.data, text: stripFakeAt(s.data.text) } } : s);
  if (typeof archiveText === 'string') archiveText = stripFakeAt(archiveText);


  {
    const hasAt = segs.some((s) => s && s.type === 'at');
    const plain = segs.filter((s) => s && s.type === 'text').map((s) => s.data.text).join('');
    if (!hasAt) {
      console.warn('[carpool] 拦下无 @ 消息:', plain.slice(0, 60).replace(/\n/g, ' '));
      return false;
    }
  }

  if (String(archiveText ?? '').trim()) {
    const cleaned = sanitizeOutgoing(archiveText);
    if (!cleaned) { console.log('[carpool] 已拦截：DSML残片/内心独白'); return true; }
    archiveText = cleaned;
    const lastText = segs && segs.length ? segs.map((x) => (x.type === 'text' ? x.data?.text || '' : '')).join('') : '';
    if (lastText && sanitizeOutgoing(lastText) === '' ) { console.log('[carpool] 已拦截：segments 文本为空'); return true; }
  }
  if (safetyReminder) {
    archiveText = withCarpoolSafetyReminder(archiveText);
    segs = withCarpoolSafetyReminderSegments(segs);
  }
  if (ctx.kind !== 'group' && !isVirtualPrivate(ctx)) return false;

  const trigger = Array.isArray(ctx?.session?.trigger) ? ctx.session.trigger : [];
  const batchKey = trigger.length
    ? trigger.map((e) => `${String(e?.senderId || '')}:${String(e?.mid ?? e?.messageId ?? '')}:${Number(e?.ts) || 0}`).join('|')
    : '';
  const canBatchDedup = Boolean(batchKey && /:\d+(?:\||$)/.test(batchKey));
  if (canBatchDedup && ctx.session.__replyBatchKey !== batchKey) {
    ctx.session.__replyBatchKey = batchKey;
    ctx.session.__repliedQQs = new Set();
    ctx.session.__replyBatchSent = false;
  }
  if (ctx?.session?.__batchQuiet) return true;
  const _atQq = (segs || []).filter((s) => s && s.type === 'at' && s.data && s.data.qq && String(s.data.qq) !== 'all')
    .map((s) => String(s.data.qq));
  const _repliedQQs = ctx?.session?.__repliedQQs instanceof Set ? ctx.session.__repliedQQs : new Set();
  const _hasNewPerson = _atQq.some((q) => !_repliedQQs.has(q));
  if (canBatchDedup && ctx.session.__replyBatchSent && !_hasNewPerson) {
    console.warn(`[carpool] 已拦截：同批同接收人的重复回复 → ${String(archiveText || '').slice(0, 40)}`);
    return true;
  }
  const chatKeyNow = String(ctx.chatKey || '');







  const dedupable = !canBatchDedup && String(archiveText || '').length >= 80 && !_hasNewPerson;
  if (dedupable && wasSentRecently(chatKeyNow, String(archiveText || ''))) {
    console.warn(`[carpool] 跨会话去重：${RECENT_SENT_MS / 1000}s 内已发过相同内容，跳过：${String(archiveText || '').slice(0, 40)}`);
    return true;
  }
  let sendResult;
  let archivedByQueue = false;
  try {
    if (typeof ctx.sender?.sendMedia === 'function') {


      const legacyKey = batchKey || `legacy-${++legacySendSequence}`;
      const dedupeKey = ['carpool', legacyKey, [..._atQq].sort().join(','), String(archiveText || '')].join('|');
      sendResult = await ctx.sender.sendMedia(ctx.chatKey, segs, {
        label: String(archiveText || '[拼车通知]'),
        dedupeKey
      });
      archivedByQueue = true;
    } else {

      sendResult = await ctx.onebot.sendSegments(ctx.kind, Number(ctx.chatId), segs);
    }
  } catch { return false; }
  const sentMid = oneBotMessageId(sendResult);
  if (!archivedByQueue) {
    try { ctx.store?.appendSelf(ctx.chatKey, { text: archiveText, ts: Date.now(), mid: sentMid }); } catch {  }
  }


  try {
    const orderNo = String(orderRef?.orderNo || orderRef?.trip?.order_no || orderNoInText(archiveText) || '');
    if (sentMid && orderNo) {
      const tripId = orderRef?.tripId ?? orderRef?.trip?.id
        ?? findOpenTripsByOrderNo(orderNo)[0]?.id ?? null;
      recordOrderMessage({
        mid: sentMid, chat_id: String(ctx.chatId || ''), order_no: orderNo,
        trip_id: tripId, ts: Date.now()
      });
    }
  } catch {  }
  try {
    if (ctx.session) {
      ctx.session.__repliedAt = Date.now();
      ctx.session.__replyBatchSent = true;
      if (!(ctx.session.__repliedQQs instanceof Set)) ctx.session.__repliedQQs = new Set();
      for (const q of _atQq) ctx.session.__repliedQQs.add(q);


      if (!Array.isArray(ctx.session.sent)) ctx.session.sent = [];
      ctx.session.sent.push({
        type: 'text', text: String(archiveText || ''), at: [..._atQq], mid: sentMid
      });
      ctx.emit?.('session-update', ctx.session.id);
    }
  } catch {  }
  rememberSent(chatKeyNow, String(archiveText || ''));
  return true;
}



export const hooks = {
  'before-context': async ({ chatKey, triggerEntries }) => {
    const ctx = {
      kind: String(chatKey).startsWith('private:') ? 'private' : 'group',
      chatId: String(chatKey).split(':').slice(1).join(':')
    };
    return withCarpoolRequestDatabase(ctx, () => {
      try {
        for (const e of (triggerEntries || [])) {
          if (e?.mid) logMessage({ mid: e.mid, chat_id: chatKey, sender_qq: e.senderId, sender_name: e.senderName, text: e.text, ts: e.ts });
        }
      } catch { /* 日志失败不影响主流程 */ }
    });
  }
};



























const LEDGER_RETENTION_DAYS = 7;
const LEDGER_STALE_MS = 60 * 1000;
const ledgerReady = new WeakSet();
let ledgerLastReconcile = 0;

function ledgerArchiveDir() {
  return path.resolve(process.env.CARPOOL_MESSAGE_ARCHIVE_DIR || path.join(DATA_DIR, 'messages'));
}

function ledgerEnsure() {
  const db = getDb();
  if (ledgerReady.has(db)) return true;
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS msg_ledger (
      mid TEXT PRIMARY KEY,
      chat TEXT,
      sender TEXT,
      nickname TEXT,
      text TEXT,
      ts INTEGER,
      state TEXT DEFAULT 'pending',
      created_at TEXT DEFAULT (datetime('now','localtime')),
      updated_at TEXT DEFAULT (datetime('now','localtime'))
    )`);
    ledgerReady.add(db);
    return true;
  } catch { return false; }
}


function ledgerSync(ctx) {
  if (!ledgerEnsure()) return null;
  const d = getDb();
  const chatId = String(ctx?.chatId || '');
  const kind = ctx?.kind === 'private' ? 'private' : 'group';
  const chatKey = `${kind}:${chatId}`;
  let added = 0;

  try {
    const file = path.join(ledgerArchiveDir(), `${kind}_${chatId}.json`);
    const raw = fs.readFileSync(file, 'utf-8');
    const arr = JSON.parse(raw)?.messages || [];
    const ins = d.prepare(`INSERT OR IGNORE INTO msg_ledger (mid, chat, sender, nickname, text, ts, state)
      VALUES (?,?,?,?,?,?,'pending')`);
    for (const m of arr.slice(-800)) {


      const mid = String(m?.mid || `${Number(m?.ts) || 0}-${m?.senderId || ''}-${String(m?.text || '').slice(0, 24)}`);
      if (!mid) continue;
      const r = ins.run(mid, chatKey, String(m.senderId || ''), String(m.senderName || ''), String(m.text || '').slice(0, 200), Number(m.ts) || 0);
      if (r.changes > 0) added++;
    }
  } catch {  }


  let batched = 0;
  try {
    const trig = ctx?.session?.trigger || [];
    const upd = d.prepare(`UPDATE msg_ledger SET state='processing', updated_at=datetime('now','localtime') WHERE mid=? AND state<>'done'`);
    for (const m of trig) {
      const mid = m?.mid || m?.messageId || m?.id;
      if (mid) { if (upd.run(String(mid)).changes > 0) batched++; }
    }

    for (const m of trig) {
      if (m?.mid || !m?.text) continue;
      const row = d.prepare(`SELECT mid FROM msg_ledger WHERE chat=? AND state='pending' AND sender=? AND text LIKE ? ORDER BY ts DESC LIMIT 1`)
        .get(chatKey, String(m.senderId || ''), String(m.text).slice(0, 20) + '%');
      if (row?.mid) { d.prepare(`UPDATE msg_ledger SET state='processing', updated_at=datetime('now','localtime') WHERE mid=?`).run(row.mid); batched++; }
    }
  } catch {  }


  let stale = 0;
  try {
    const cut = Date.now() - LEDGER_STALE_MS;
    stale = d.prepare(`UPDATE msg_ledger SET state='done', updated_at=datetime('now','localtime')
      WHERE state IN ('pending','processing') AND ts < ? AND ts > 0`).run(cut).changes || 0;
  } catch {  }

  return { added, batched, stale };
}


function ledgerFinish(ctx) {
  if (!ledgerEnsure()) return;
  const d = getDb();
  try {
    const chatKey = `${ctx?.kind === 'private' ? 'private' : 'group'}:${String(ctx?.chatId || '')}`;

    d.prepare(`UPDATE msg_ledger SET state='done', updated_at=datetime('now','localtime') WHERE chat=? AND state='processing'`).run(chatKey);
    const cut = Date.now() - LEDGER_STALE_MS;
    d.prepare(`UPDATE msg_ledger SET state='done', updated_at=datetime('now','localtime')
      WHERE state IN ('pending','processing') AND ts < ? AND ts > 0`).run(cut);
    const { n: pend } = d.prepare(`SELECT COUNT(*) AS n FROM msg_ledger WHERE state<>'done'`).get();
    const { n: done } = d.prepare(`SELECT COUNT(*) AS n FROM msg_ledger WHERE state='done'`).get();
    console.log(`[ledger] 对账：已完成 ${done} 条，未完成 ${pend} 条${pend ? ' ⚠️' : ' ✓'}`);
  } catch {  }
}


let ledgerPurgeDay = '';
function ledgerPurgeDaily() {
  if (!ledgerEnsure()) return;
  const today = new Date().toISOString().slice(0, 10);
  if (ledgerPurgeDay === today) return;
  ledgerPurgeDay = today;
  try {
    const cut = Date.now() - LEDGER_RETENTION_DAYS * 86400e3;
    const r = getDb().prepare(`DELETE FROM msg_ledger WHERE ts > 0 AND ts < ?`).run(cut);
    console.log(`[ledger] 7 天清理：删除 ${r.changes || 0} 条（保留 ${LEDGER_RETENTION_DAYS} 天内）`);
  } catch {  }
}



function ledgerSyncAll() {
  if (!ledgerEnsure()) return;
  let files = [];
  try {
    const dir = path.join(ledgerArchiveDir());
    files = fs.readdirSync(dir).filter((f) => /^group_\d+\.json$/.test(f));
  } catch { return; }
  const d = getDb();
  const ins = d.prepare(`INSERT OR IGNORE INTO msg_ledger (mid, chat, sender, nickname, text, ts, state)
    VALUES (?,?,?,?,?,?,'pending')`);
  for (const f of files) {
    const chatId = f.replace(/^group_|\.json$/g, '');
    let arr = [];
    try { arr = JSON.parse(fs.readFileSync(path.join(ledgerArchiveDir(), f), 'utf-8'))?.messages || []; } catch { continue; }
    for (const m of arr.slice(-800)) {
      const mid = String(m?.mid || `${Number(m?.ts) || 0}-${m?.senderId || ''}-${String(m?.text || '').slice(0, 24)}`);
      try { ins.run(mid, `group:${chatId}`, String(m.senderId || ''), String(m.senderName || ''), String(m.text || '').slice(0, 200), Number(m.ts) || 0); } catch {  }
    }
  }

  const cut = Date.now() - LEDGER_STALE_MS;
  try {
    d.prepare(`UPDATE msg_ledger SET state='done', updated_at=datetime('now','localtime')
      WHERE state IN ('pending','processing') AND ts > 0 AND ts < ?`).run(cut);
  } catch {  }
}

function ledgerStartWatcher() {
  if (globalThis.__carpoolLedgerTimer) return;
  globalThis.__carpoolLedgerTimer = setInterval(() => {
    try {
      ledgerPurgeDaily();


      try { ledgerSyncAll(); } catch {  }

      const d0 = getDb();
      const cut0 = Date.now() - LEDGER_STALE_MS;
      d0.prepare(`UPDATE msg_ledger SET state='done', updated_at=datetime('now','localtime')
        WHERE state IN ('pending','processing') AND ts > 0 AND ts < ?`).run(cut0);
    } catch {  }
  }, 60 * 1000);
  if (globalThis.__carpoolLedgerTimer.unref) globalThis.__carpoolLedgerTimer.unref();
}

async function cancelWithNotice(ctx, trip, cancellerQq) {
  if (trip && String(trip.owner_qq) !== String(cancellerQq)) {
    return replyToUser(ctx, '只能操作你本人参与的订单。', cancellerQq);
  }
  if (!trip) return replyToUser(ctx, '没有找到这条订单，可能已经被取消了。发「我的拼车」可以查看你当前的订单。', cancellerQq);

  try {
    const orderTrip = (() => {
      try { return getOrderMembers(trip)[0] || trip; } catch { return trip; }
    })();
    const _ms = (() => { try { return getOrderMembers(trip) || [trip]; } catch { return [trip]; } })();

    const dep = Math.max(latestTripMs(orderTrip), ..._ms.map((m) => latestTripMs(m)));

    const _lateOk = Number.isFinite(dep) && Date.now() >= dep
      && (Date.now() - dep) <= 30 * 60000 && _ms.length <= 1;
    if (Number.isFinite(dep) && Date.now() >= dep && !_lateOk) {
      const msg = `这条行程已经在 ${fmtTime(orderTrip.depart_at)} 出发了，不能取消。\n`
        + `订单会在行程开始满 7 天后自动删除，不会一直占着你的记录～`;
      const sent = await replyToUser(ctx, msg, cancellerQq);
      return { content: sent
        ? '（系统：行程已到出发时间，已拒绝取消并说明"满 7 天自动删除"。本轮到此结束。）'
        : `${msg}（请把这段文字作为一条消息原样发给用户）` };
    }
  } catch {  }
  if (trip.status !== 'open') {
    return replyToUser(ctx, `单号 ${orderNo(trip)} 已经取消或结束了，不需要再取消。发「我的拼车」可以查看你的订单。`, cancellerQq);
  }





  const members = (() => {
    try {
      const rows = getOrderMembers(trip).filter((m) => m.status === 'open');
      if (rows.length) return rows;
    } catch {  }
    return [trip];
  })();
  const others = members.filter(m => m.id !== trip.id);
  const orderTime = orderWindowsText(members) || fmtTime(members[0].depart_at);
  const no = orderNoOf(trip);
  const route = `单号 ${no}，${trip.from_place} → ${trip.to_place}，${orderTime}`;

  if (!cancelTrip(trip.id, String(cancellerQq))) {
    return replyToUser(ctx, '只能操作你本人参与且仍有效的订单。', cancellerQq);
  }

  if (others.length > 0) {
    const remainingTime = orderWindowsText(others) || fmtTime(others[0].depart_at);
    const agg = orderAgg(others);
    const lines = [
      '📢 已退出拼车',
      `地点：${trip.from_place} → ${trip.to_place}`,
      `时间：${remainingTime}`,
      `单号：${no}`,
      agg.wait > 0 ? `本单已拼 ${agg.total} 人，还可拼 ${agg.wait} 人` : `本单已拼 ${agg.total} 人，已满员`
    ];
    const result = await sendOrderUpdate(ctx, members, lines.join('\n'), [String(cancellerQq)], others.map((member) => member.owner_qq));
    return { content: result.sent
      ? '（系统：退出成功，已通知订单相关群及剩余同行人。你不需要再发任何消息，本轮到此结束。）'
      : `✅ 你已退出拼车（${route}）。` };
  }
  const text = `✅ 你的拼车订单（${route}）已取消。`;
  const result = await sendOrderUpdate(ctx, members, text, [String(cancellerQq)]);
  return { content: result.sent
    ? '（系统：取消成功并已@本人确认。你不需要再发任何消息，本轮到此结束。）'
    : text };
}




function registerRecallHandler() {
  globalThis.__qqAgentRecallHandlers = globalThis.__qqAgentRecallHandlers || [];
  if (globalThis.__qqAgentRecallHandlers.__carpool) return;
  const handler = async ({ chatKey, mid, userId }) => {
    try {
      if (!chatKey?.startsWith('group:') || !__lastCtx) return;
      const trip = findOpenTripByMsgMid(mid);
      console.log(`[撤回处理器] mid=${mid} → ${trip ? '匹配到 ' + orderNoOf(trip) : '未匹配到订单'}`);
      if (!trip) return;
      const fakeCtx = { ...__lastCtx, chatKey, kind: 'group', chatId: chatKey.split(':')[1] };



      fakeCtx.session = { trigger: [], __batchQuiet: false };
      await cancelWithNotice(fakeCtx, trip, trip.owner_qq);
    } catch {  }
  };
  globalThis.__qqAgentRecallHandlers.push(handler);
  globalThis.__qqAgentRecallHandlers.__carpool = true;
}



const HINT_TEMP_CHAT = '请自行联系同行车友安排行程';

function conflictNote(members) {
  const times = [...new Set((members || []).map(m => fmtTime(m.depart_at)))];
  if (times.length < 2) return '';
  return '你们提交的出发时间不一致，请自行协商后安排出行。';
}


async function sendGroupAt(ctx, qqList, text, { safetyReminder = true } = {}) {
  if (ctx.kind !== 'group' && !isVirtualPrivate(ctx)) return false;
  const segs = [];
  const targets = isVirtualPrivate(ctx) ? [String(ctx.chatId)] : qqList.map(String);
  for (const q of [...new Set(targets)]) {
    if (q && q !== String(ctx.selfId) && !q.startsWith('virtual-')) segs.push({ type: 'at', data: { qq: q } });
  }
  segs.push({ type: 'text', data: { text: ' ' + text } });
  return sendSegmentsSafe(ctx, segs, text, null, { safetyReminder });
}















async function replyToUser(ctx, text, who, { safetyReminder = true } = {}) {
  text = stripFakeAt(text);

  if (ctx?.session?.__batchQuiet) return { content: '（系统：批量处理中，本条不单独发送。）' };
  const target = String(who || resolveOwner(ctx) || '');
  if ((ctx.kind === 'group' || isVirtualPrivate(ctx)) && target) {
    const ok = await sendGroupAt(ctx, [target], text, { safetyReminder });
    if (ok) return { content: '（系统：已直接回复用户，本轮到此结束，你不需要再发任何消息。）' };
  }

  return { content: `${text}（请把这段文字作为一条消息原样发给用户，然后结束本轮）` };
}


async function replyWithOwnTrips(ctx, owner, rows = null) {
  const ownRows = rows ?? (isVirtualPrivate(ctx)
    ? getDb().prepare('SELECT * FROM trips ORDER BY id DESC').all()
    : listMyTrips(String(owner)));
  if (!ownRows.length) {
    const empty = rows === null
      ? '你还没有发布过拼车。直接告诉我出发地、目的地和时间就行。'
      : '没有找到符合条件的本人订单。';
    const ok = await sendGroupAt(ctx, [owner], empty);
    return { content: ok ? '（系统：已直接回复，本轮到此结束。）' : empty };
  }
  const label = { open: '待拼', matched: '已成行', done: '已完成', cancelled: '已取消' };
  let out = `你的拼车（${ownRows.length} 条）：`;
  for (const trip of ownRows) {
    let members = [trip];
    if (trip.status === 'open') {
      try { members = getOrderMembers(trip) || [trip]; } catch { members = [trip]; }
    }
    const showTime = orderWindowsText(members) || fmtTime(trip.depart_at);
    out += `\n· 单号 ${orderNoOf(trip)}｜${trip.from_place} → ${trip.to_place}，${showTime}，${trip.seats} 人 — ${label[trip.status] || trip.status}（取消就说「取消拼车 ${orderNoOf(trip)}」）`;
  }
  out += `\n\n${HINT_TEMP_CHAT}`;
  const ok = await sendGroupAt(ctx, [owner], out);
  return { content: ok ? '（系统：已直接发送，本轮到此结束。）' : out };
}

async function renderNames(ctx, qqList) {
  const out = [];
  for (const q of qqList) {
    let name = '';
    try {
      const info = await ctx.onebot.getGroupMemberInfo(Number(ctx.chatId), Number(q));
      name = info?.card || info?.nickname || '';
    } catch {  }
    out.push(name ? `@${name}` : `@…${String(q).slice(-4)}`);
  }
  return out.join('、');
}






function purgeExpired() {
  const d = getDb();



  const _c = new Date(Date.now() - 7 * 86400 * 1000);
  const _p2 = (n) => String(n).padStart(2, '0');
  const sevenDaysAgo = `${_c.getFullYear()}-${_p2(_c.getMonth() + 1)}-${_p2(_c.getDate())}`
    + `T${_p2(_c.getHours())}:${_p2(_c.getMinutes())}:${_p2(_c.getSeconds())}`;
  try {

    const oldTripSql = `(trips.depart_at < ? AND NOT EXISTS (
      SELECT 1 FROM trip_windows tw WHERE tw.trip_id=trips.id AND tw.depart_at >= ?
    ))`;
    const r1 = d.prepare(`
      DELETE FROM matches WHERE trip_id IN (SELECT id FROM trips WHERE ${oldTripSql})
         OR partner_trip_id IN (SELECT id FROM trips WHERE ${oldTripSql})
    `).run(sevenDaysAgo, sevenDaysAgo, sevenDaysAgo, sevenDaysAgo);
    const r2 = d.prepare(`DELETE FROM trips WHERE ${oldTripSql}`).run(sevenDaysAgo, sevenDaysAgo);
    d.prepare(`DELETE FROM trip_windows WHERE NOT EXISTS (
      SELECT 1 FROM trips WHERE trips.id=trip_windows.trip_id
    )`).run();

    const r3 = d.prepare(`DELETE FROM matches WHERE matched_at < ?`).run(sevenDaysAgo);
    const r4 = d.prepare(`UPDATE users SET contact=NULL WHERE status='revoked'`).run();

    const r5 = d.prepare(`DELETE FROM messages WHERE ts < ?`).run(Date.now() - 7 * 86400 * 1000);
    d.prepare(`DELETE FROM order_messages WHERE ts < ?`).run(Date.now() - 7 * 86400 * 1000);
    d.prepare(`DELETE FROM msg_ledger WHERE ts > 0 AND ts < ?`).run(Date.now() - 7 * 86400 * 1000);
    return { trips: r2.changes, matches: r1.changes + r3.changes, users: r4.changes, messages: r5.changes };
  } catch { return { trips: 0, matches: 0, users: 0 }; }
}

function purgePrivateExpired() {
  let files = [];
  try { files = fs.readdirSync(privateCarpoolDbDir()).filter((name) => name.endsWith('.db')); } catch { return; }
  for (const name of files) {
    const chatId = name.slice(0, -3);
    withCarpoolRequestDatabase({ kind: 'private', chatId }, purgeExpired);
  }
}

const MAX_PER_ORDER = 4;


function placeExamples(exclude, n = 2) {

  const fallback = ['营口万达', '营口东站', '营口站', '盘锦站', '鲅鱼圈站', '营口中心医院'];
  const bad = new Set([exclude, SCHOOL].filter(Boolean));
  let picked = [];
  try {
    const rows = getDb().prepare(`
      SELECT to_place AS p, COUNT(*) AS c FROM trips
      WHERE created_at >= datetime('now','localtime','-7 days')
        AND to_place IS NOT NULL AND to_place != ''
      GROUP BY to_place ORDER BY c DESC LIMIT 12
    `).all();
    picked = rows.map((r) => r.p).filter((p) => !bad.has(p) && !/学校|盘锦校区/.test(p));
  } catch {  }
  for (const p of fallback) {
    if (picked.length >= n) break;
    if (!bad.has(p) && !picked.includes(p)) picked.push(p);
  }
  return picked.slice(0, n).map((p) => `「${p}」`).join('');
}


function explicitRelativeDay(text) {
  const s = String(text || '');
  if (/大后天/.test(s)) return 3;
  if (/后天/.test(s)) return 2;
  if (/(明儿|明天|明日|明早|明晚)/.test(s)) return 1;
  if (/(今儿|今天|今日|今早|今晚)/.test(s)) return 0;
  return null;
}
function pendDay(text) { return explicitRelativeDay(text) ?? 0; }


function departOnRelativeDay(depart, dayOffset, baseTs) {
  const d = new Date(depart);
  const target = new Date(Number(baseTs));
  if (Number.isNaN(d.getTime()) || Number.isNaN(target.getTime()) || !Number.isInteger(dayOffset)) return null;
  target.setDate(target.getDate() + dayOffset);
  d.setFullYear(target.getFullYear(), target.getMonth(), target.getDate());
  return toLocalIso(d);
}

function departOnCalendarDate(depart, parts) {
  const d = new Date(depart);
  if (!parts || Number.isNaN(d.getTime())) return null;
  d.setFullYear(parts.year, parts.month - 1, parts.day);
  return toLocalIso(d);
}

function pendPeriod(text) {
  const s = String(text || '');
  if (/(\d{1,2}|[一二两三四五六七八九十]{1,3})\s*[点時时]|\d{1,2}\s*[:：]\s*\d{2}/.test(s)) return '';
  return periodKeyOfText(s) || '';
}







function orderWindowsText(members) {
  const ms = [...(members || [])].sort((a, b) => Number(a.id) - Number(b.id));
  const seen = new Set(); const out = [];
  let lastDate = '';
  for (const m of ms) {

    let windows = [];
    try { windows = getTripWindows(m); } catch { windows = []; }
    if (!windows.length) windows = [m];
    windows = windows.slice().sort((a, b) =>
      (Number(a.seq) || 0) - (Number(b.seq) || 0)
      || String(a.depart_at).localeCompare(String(b.depart_at)));
    for (const w of windows) {
      const full = fmtTime(w.depart_at);
      const label = w.time_label || (full.split(' ')[1] || full);
      const date = full.split(' ')[0] || '';
      const key = `${date} ${label}`;
      if (!label || seen.has(key)) continue;
      seen.add(key);

      if (date && date !== lastDate) { out.push(`${date} ${label}`); lastDate = date; }
      else out.push(label);
    }
  }
  return out.join(' / ');
}

function orderAgg(members) {
  const ms = (members && members.length) ? members : [];
  const total = ms.reduce((s, m) => {
    const seats = Number(m.seats);
    return s + (Number.isFinite(seats) ? Math.max(0, seats) : 1);
  }, 0);
  const cap = ms.length ? Math.min(...ms.map((m) => Number(m.capacity) || MAX_PER_ORDER)) : MAX_PER_ORDER;
  return { total, cap, wait: Math.max(0, cap - total) };
}

function toLocalIso(d) {
  const p2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}:00`;
}

function buildTimeWindow(depart, sourceText, periodTag, flexMin = 15, referenceTs = Date.now()) {
  const base = new Date(depart);
  if (Number.isNaN(base.getTime())) return { start: null, end: null, label: null };
  const txt = String(sourceText || '');
  const withNegotiable = (label) => /时间可(?:再)?议/.test(txt) ? `${label}（时间可议）` : label;
  const p2 = (n) => String(n).padStart(2, '0');
  const mk = (h, mi) => { const d = new Date(base); d.setHours(Number(h), Number(mi) || 0, 0, 0); return d; };
  if (/一会儿|一会/.test(txt) && naturalClocks(txt).length === 0 && !hasExplicitTimeRange(txt)) {
    const end = new Date(base);
    const start = new Date(end.getTime() - 3600000);
    return {
      start: start.toISOString(), end: end.toISOString(),
      label: `${p2(start.getHours())}:${p2(start.getMinutes())}-${p2(end.getHours())}:${p2(end.getMinutes())}`
    };
  }
  const range = timeRangeMatch(txt);
  if (range) {
    const rng = range.match;
    let h1 = Number(rng[1]);
    const m1 = Number(rng[2]);
    let h2 = Number(rng[3]);
    const m2 = Number(rng[4]);
    const startPeriod = periodKeyOfText(txt.slice(0, range.index));
    const endPeriod = periodKeyOfText(rng[0]);
    const startPM = ['下午', '傍晚', '晚上', '今晚', '明晚'].includes(startPeriod);
    const endPM = endPeriod ? ['下午', '傍晚', '晚上', '今晚', '明晚'].includes(endPeriod) : startPM;
    let s;
    let e;
    if (!startPeriod && !endPeriod && h1 < 12 && h2 < 12) {
      const earlyStart = mk(h1, m1);
      const earlyEnd = mk(h2, m2);
      const lateStart = mk(h1 + 12, m1);
      const lateEnd = mk(h2 + 12, m2);
      const useLate = earlyEnd.getTime() <= referenceTs && lateEnd.getTime() > referenceTs;
      s = useLate ? lateStart : earlyStart;
      e = useLate ? lateEnd : earlyEnd;
    } else {
      if (startPM && h1 < 12) h1 += 12;
      if (endPM && h2 < 12) h2 += 12;
      s = mk(h1, m1);
      e = mk(h2, m2);
    }
    if (e.getTime() > s.getTime()) {
      return {
        start: s.toISOString(), end: e.toISOString(),
        label: withNegotiable(`${p2(s.getHours())}:${p2(s.getMinutes())}-${p2(e.getHours())}:${p2(e.getMinutes())}`)
      };
    }
  }
  const afterExact = /(?:(?:\d{1,2}|[一二两三四五六七八九十]{1,3})\s*[点時时]\s*(?:(?:半|\d{1,2}|[一二两三四五六七八九十]{1,3})\s*分?)?|\d{1,2}\s*[:：]\s*\d{2})\s*(?:之后|以后|起)/.test(txt);
  if (afterExact) {
    let endHour = 23;
    const period = periodKeyOfText(txt);
    if (['上午', '早上', '早晨'].includes(period)) endHour = 11;
    else if (period === '中午') endHour = 12;
    else if (['下午', '傍晚'].includes(period)) endHour = 17;
    const s = new Date(base);
    const e = mk(endHour, 59);
    if (e.getTime() > s.getTime()) {
      return {
        start: s.toISOString(), end: e.toISOString(),
        label: withNegotiable(`${p2(s.getHours())}:${p2(s.getMinutes())}-${p2(endHour)}:59`)
      };
    }
  }
  if (periodTag && PERIOD_RULES[periodTag]) {
    const w = PERIOD_RULES[periodTag];
    const s = mk(w.startHour, 0);
    const endHour = w.endHour === 24 ? 23 : w.endHour;
    const e = mk(endHour, 59);
    const label = /时间可议/.test(txt)
      ? withNegotiable(`${p2(w.startHour)}:00-${p2(endHour)}:59`)
      : periodTag;
    return { start: s.toISOString(), end: e.toISOString(), label };
  }
  const flex = Math.max(Number(flexMin) || 15, 0);
  const s = new Date(base.getTime() - flex * 60000);
  const e = new Date(base.getTime() + flex * 60000);
  const label = withNegotiable(`${p2(base.getHours())}:${p2(base.getMinutes())}`);
  return { start: s.toISOString(), end: e.toISOString(), label };
}

function parseFlexMinutes(text, modelValue) {
  const source = String(text || '');
  const CN = { 十五: 15, 二十: 20, 三十: 30, 四十: 40, 五十: 50, 六十: 60, 九十: 90, 一百: 100 };
  const match = /(?:±|\+-|-\+|加减|前后|左右|上下(?:浮动)?|浮动|弹性|提前\s*(?:或|和|与|\/)?\s*延后|延后\s*(?:或|和|与|\/)?\s*提前)\s*(\d{1,3}|十五|二十|三十|四十|五十|六十|九十|一百)\s*分钟/.exec(source);
  if (match) {
    const value = /^\d+$/.test(match[1]) ? Number(match[1]) : CN[match[1]];
    if (Number.isFinite(value) && value > 0 && value <= 240) return value;
  }
  const facts = parseTimeFacts(source);
  if (facts.negotiable && facts.hasPreciseTime && !facts.range) return 30;
  const modeled = Number(modelValue);
  return Number.isFinite(modeled) && modeled > 0 && modeled <= 240 ? Math.round(modeled) : 15;
}



const ALT_CLOCK_SOURCE = String.raw`(?:(?:大后天|后天|明天|明日|明儿|今天|今日|今儿|今早|今晚|明早|明晚)\s*)?(?:(?:上午|早上|早晨|凌晨|中午|下午|傍晚|晚上|夜里|夜间)\s*)?(?:\d{1,2}\s*[:：]\s*\d{2}|(?:\d{1,2}|[零〇一二两俩仨三四五六七八九十]{1,3})\s*[点時时]\s*(?:(?:半|\d{1,2}|[零〇一二两俩仨三四五六七八九十]{1,3})\s*分?)?)`;

function parseAlternativeClock(token) {
  const clock = naturalClocks(token)[0];
  return clock ? { hour: clock.hour, minute: clock.minute, dayOffset: clock.dayOffset } : null;
}

function alternativeTimeWindows(sourceText, primaryDepart, baseTs, flexMin = 15) {
  const text = String(sourceText || '');
  if (!/(?:或者|还是|或)/.test(text) || !primaryDepart) return [];
  const sequenceRe = new RegExp(`${ALT_CLOCK_SOURCE}(?:\\s*(?:或者|还是|或)\\s*${ALT_CLOCK_SOURCE})+`);
  const sequence = sequenceRe.exec(text)?.[0];
  if (!sequence) return [];
  const tokens = sequence.match(new RegExp(ALT_CLOCK_SOURCE, 'g')) || [];
  if (tokens.length < 2) return [];
  const primary = new Date(primaryDepart);
  if (Number.isNaN(primary.getTime())) return [];
  const tz = detectTimeZone(text);
  const out = [];
  const seen = new Set();
  let previousLocalIso = null;
  for (let i = 0; i < tokens.length; i++) {
    const clock = parseAlternativeClock(tokens[i]);
    if (!clock) return [];


    const d = new Date(i === 0 ? primary : (previousLocalIso || primaryDepart));
    d.setHours(clock.hour, clock.minute, 0, 0);
    let iso = toLocalIso(d);
    const day = explicitRelativeDay(tokens[i]);
    if (day !== null) iso = departOnRelativeDay(iso, day, baseTs) || iso;
    if (clock.dayOffset) {
      const shifted = new Date(iso);
      shifted.setDate(shifted.getDate() + Number(clock.dayOffset));
      iso = toLocalIso(shifted);
    }
    if (i === 0) {



      const parsed = new Date(iso);
      const sameDate = parsed.getFullYear() === primary.getFullYear()
        && parsed.getMonth() === primary.getMonth() && parsed.getDate() === primary.getDate();
      const hourDelta = (primary.getHours() - parsed.getHours() + 24) % 24;
      const explicitMeridiem = /上午|早上|早晨|凌晨|中午|下午|傍晚|晚上|夜里|夜间/.test(tokens[i]);
      if (sameDate && primary.getMinutes() === parsed.getMinutes()
        && (hourDelta === 0 || (hourDelta === 12 && !explicitMeridiem))) {
        iso = primaryDepart;
      }
    }
    previousLocalIso = iso;
    if (tz) iso = convertToBeijing(iso, tz) || iso;
    const win = buildTimeWindow(iso, tokens[i], null, flexMin);
    const row = {
      depart_at: iso, time_period: null,
      time_start: win.start, time_end: win.end, time_label: win.label
    };
    const key = `${row.depart_at}|${row.time_label}`;
    if (!seen.has(key)) { seen.add(key); out.push(row); }
  }
  return out.length > 1 ? out : [];
}







function gateToSchool(name) {
  if (/^大盘$/.test(String(name || '').trim())) return '学校';
  return normalizePlace(name) === SCHOOL ? '学校' : name;
}

function schoolRouteOrigin(text) {
  const source = withoutReplyBlocks(text);
  const match = /(?:回校|回大工|回来|回去|回\s*(?:学校|校区|大工(?:盘锦校区)?|大连理工(?:大学)?(?:[（(]盘锦校区[）)]|盘锦校区)?)|到\s*(?:学校|校区|大工(?:盘锦校区)?|大连理工(?:大学)?(?:[（(]盘锦校区[）)]|盘锦校区)?)|去\s*(?:学校|校区|大工(?:盘锦校区)?|大连理工(?:大学)?(?:[（(]盘锦校区[）)]|盘锦校区)?))/.exec(source);
  if (!match) return null;
  const before = source.slice(0, match.index);
  for (let i = 0; i < before.length; i++) {
    const place = normalizePlace(gateToSchool(before.slice(i)));
    if (place && place !== SCHOOL) return place;
  }
  return null;
}

const DRIVER_GROUP_NAMES = new Set(['示例车主甲', '示例车主乙']);
async function publisherRole(ctx, qq) {
  if (ctx.kind !== 'group') return 'rider';
  const mine = (ctx.session?.trigger || []).filter((entry) => String(entry?.senderId || '') === String(qq));
  const entry = mine[mine.length - 1];
  let info = null;
  try { info = await ctx.onebot.getGroupMemberInfo(Number(ctx.chatId), Number(qq)); } catch {  }
  if (String(ctx.chatId) !== PUBLIC_GROUP_ID && String(info?.role || '') === 'owner') return 'driver';
  const names = [info?.card, info?.nickname, entry?.senderName];
  return names.some((name) => DRIVER_GROUP_NAMES.has(String(name || '').trim())) ? 'driver' : 'rider';
}

function isRecognitionCorrection(text) {
  return /(?:识别|理解|判断|解析|弄|写).{0,4}(?:错|有误|不对)/.test(String(text || ''));
}

function routeCorrection(text) {
  const source = withoutReplyBlocks(text);
  const extract = (field) => {
    const re = new RegExp(`(?:${field})\\s*(?:(?:识别|理解|判断|写|弄|说)?\\s*(?:错了|错误|不对|错)\\s*[，,]?\\s*)?(?:应该是|应是|应该|改成|改为|是|为)\\s*([^，。；\\n]+)`);
    const value = re.exec(source)?.[1]?.trim();
    return value || null;
  };
  return { fromPlace: extract('出发地|起点'), toPlace: extract('目的地|终点') };
}









function parseSeatsExpr(text) {
  const s = String(text || '');
  const CN = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  const num = (x) => (CN[x] != null ? CN[x] : Number(x));
  const m = /(\d{1,2}|[一二两俩仨三四五六七八九十])\s*(?:个?人)?\s*(?:=|＝|🟰|等)\s*(\d{1,2}|[一二两俩仨三四五六七八九十])\s*(?:个?人)?/.exec(s)
    || /(\d{1,2}|[一二两俩仨三四五六七八九十])\s*(?:个?人)?\s*(?:=|＝|🟰|等)\s*(?=$|[，,。；;！!、])/.exec(s);
  if (!m) return null;
  const self = num(m[1]);
  const waiting = m[2] == null ? Math.max(0, MAX_PER_ORDER - self) : num(m[2]);


  if (!Number.isFinite(self) || !Number.isFinite(waiting) || self < 1 || waiting < 0) return null;
  if (self > 4) return null;
  return { self, waiting, capacity: Math.min(MAX_PER_ORDER, self + waiting) };
}






function tripWindow(row, flexMin = 15) {
  const s = row && row.time_start ? Date.parse(row.time_start) : NaN;
  const e = row && row.time_end ? Date.parse(row.time_end) : NaN;
  if (Number.isFinite(s) && Number.isFinite(e)) return [s, e];
  const d = Date.parse(row && row.depart_at);
  if (!Number.isFinite(d)) return null;
  const f = Math.max(Number(flexMin) || 15, 0) * 60000;
  return [d - f, d + f];
}

function orderWindow(members, displayDepart) {
  const ws = (members || []).map((m) => tripWindow(m)).filter(Boolean);
  if (!ws.length) return tripWindow({ depart_at: displayDepart });
  const s = Math.max(...ws.map((w) => w[0]));
  const e = Math.min(...ws.map((w) => w[1]));
  return e >= s ? [s, e] : null;
}
function overlapMin(a, b) {
  if (!a || !b) return 0;
  return Math.max(0, Math.min(a[1], b[1]) - Math.max(a[0], b[0])) / 60000;
}

function tripWindows(row, flexMin = 15) {
  let windows = [];
  try { windows = getTripWindows(row); } catch { windows = []; }
  if (!windows.length) windows = [row];
  return windows.map((w) => ({ ...w, range: tripWindow({ ...row, ...w }, flexMin) }))
    .filter((w) => Array.isArray(w.range));
}

function hasFutureTripWindow(row, now = Date.now()) {
  return tripWindows(row).some((window) => window.range[1] > now);
}

function latestTripMs(row) {
  const times = tripWindows(row).map((window) => window.range[1]).filter(Number.isFinite);
  return times.length ? Math.max(...times) : Date.parse(row?.depart_at);
}

function bestJoinTime(trip, others, { useStoredWindows = true, enforceExactFlex = true } = {}) {


  const incoming = useStoredWindows
    ? tripWindows(trip)
    : [{ ...trip, range: tripWindow(trip) }].filter((w) => Array.isArray(w.range));
  let allowed = false;
  let best = 0;
  const now = Date.now();
  for (const a of incoming) {
    if (a.range[1] <= now) continue;
    for (const member of others || []) {
      for (const b of tripWindows(member)) {
        if (b.range[1] <= now) continue;
        const overlap = overlapMin(a.range, b.range);
        const aExact = !a.time_period && !/-/.test(String(a.time_label || ''));
        const bExact = !b.time_period && !/-/.test(String(b.time_label || ''));
        let timeOk = overlap > 0;
        if (enforceExactFlex && aExact && bExact) {

          const flex = Math.max(Number(trip.flex_min) || 15, Number(b.flex_min ?? member.flex_min) || 15, 15);
          const dt = Math.abs(Date.parse(a.depart_at) - Date.parse(b.depart_at)) / 60000;
          timeOk = timeOk && Number.isFinite(dt) && dt <= flex;
        }
        if (!timeOk) continue;
        allowed = true;
        best = Math.max(best, overlap);
      }
    }
  }
  return { allowed, overlapMin: best };
}

function orderCandidateFromTrip(trip) {
  if (!trip) return null;
  let members = [];
  try { members = getOrderMembers(trip).filter((m) => m.status === 'open'); } catch { members = []; }
  if (!members.length && trip.status === 'open') members = [trip];
  members = members.filter((m) => hasFutureTripWindow(m));
  if (!members.length) return null;
  members.sort((a, b) => Number(a.id) - Number(b.id));
  return {
    others: members,
    head: members[0],
    key: members.map((m) => Number(m.id)).join('-')
  };
}

function orderCandidateByNo(orderNo) {
  const no = String(orderNo || '').trim();
  if (!no) return null;
  const rows = findOpenTripsByOrderNo(no);
  for (const row of rows) {
    const candidate = orderCandidateFromTrip(row);
    if (candidate) return candidate;
  }
  return null;
}

function endpointMentioned(place, text) {
  const p = String(place || '');
  const t = String(text || '');
  if (!p || !t) return false;
  if (p === SCHOOL) return SCHOOL_ALIAS_RE.test(t) || t.includes(p);
  return t.includes(p) || placeMentioned(p, t);
}

function textMatchesWindow(text, window) {
  const d = new Date(window?.depart_at);
  if (Number.isNaN(d.getTime())) return false;
  const tokens = String(text || '').match(new RegExp(ALT_CLOCK_SOURCE, 'g')) || [];
  return tokens.some((token) => {
    const clock = parseAlternativeClock(token);
    return clock && d.getHours() === clock.hour && d.getMinutes() === clock.minute;
  });
}



function resolveQuotedOrder(ctx, owner) {
  const trig = Array.isArray(ctx.session?.trigger) ? ctx.session.trigger : [];
  const mine = trig.filter((e) => String(e?.senderId || '') === String(owner));
  const use = mine.length ? mine : trig;
  const entry = [...use].reverse().find((e) => e?.reply?.mid !== null
    && e?.reply?.mid !== undefined && String(e.reply.mid) !== '');
  if (!entry) return { target: null, ambiguous: false, mid: null };
  const reply = entry.reply;
  const mid = String(reply.mid);

  const direct = findOpenTripByMsgMid(mid);
  const directTarget = orderCandidateFromTrip(direct);
  if (directTarget) return { target: directTarget, ambiguous: false, mid };

  const linked = findOrderByMessageMid(mid);
  const linkedTarget = linked ? orderCandidateByNo(linked.order_no) : null;
  if (linkedTarget) return { target: linkedTarget, ambiguous: false, mid };

  let archived = null;
  try { archived = ctx.store?.findByMid?.(ctx.chatKey, mid) || null; } catch { archived = null; }
  if (!archived) {
    try { archived = getMessageByMid(mid) || null; } catch { archived = null; }
  }
  const text = String(reply.text || archived?.text || '');
  const senderId = String(reply.senderId || archived?.senderId || archived?.sender_qq || '');
  const explicitNo = orderNoInText(text) || (() => {
    if (!/单号|订单|拼车/.test(text)) return '';
    const m = /(\d{4})\s*[-—]\s*(\d{1,5})/.exec(text);
    return m ? `${m[1]}-${String(Number(m[2])).padStart(2, '0')}` : '';
  })();
  const byNo = orderCandidateByNo(explicitNo);
  if (byNo) return { target: byNo, ambiguous: false, mid };

  if (!senderId || senderId === 'self' || senderId === String(ctx.selfId)) {
    return { target: null, ambiguous: false, mid };
  }
  const senderTrips = listMyTrips(senderId)
    .filter((t) => t.status === 'open' && hasFutureTripWindow(t));
  const byKey = new Map();
  for (const row of senderTrips) {
    const candidate = orderCandidateFromTrip(row);
    if (candidate && !byKey.has(candidate.key)) byKey.set(candidate.key, candidate);
  }
  let candidates = [...byKey.values()];
  if (!candidates.length) return { target: null, ambiguous: false, mid };
  if (!/拼车|订单|本单|这单|求带|同行|出发|时间|司机|车主|几点|路线|学校|校区|万达|站|机场|医院/.test(text)) {
    return { target: null, ambiguous: candidates.length > 1, mid };
  }

  const routeMatched = candidates.filter((c) => {
    const head = c.head;
    return endpointMentioned(head.to_place, text)
      || (endpointMentioned(head.from_place, text) && /从|→|到|去/.test(text));
  });
  if (routeMatched.length) candidates = routeMatched;
  const timeMatched = candidates.filter((c) => c.others.some((m) => tripWindows(m).some((w) => textMatchesWindow(text, w))));
  if (timeMatched.length) candidates = timeMatched;
  if (candidates.length === 1) return { target: candidates[0], ambiguous: false, mid };
  return { target: null, ambiguous: candidates.length > 1, mid };
}

async function isPublicGroupMember(ctx, qq) {
  const id = String(qq || '');
  if (!/^\d+$/.test(id)) return false;
  const cache = ctx.session ? (ctx.session.__publicMemberCache ||= new Map()) : new Map();
  if (cache.has(id)) return cache.get(id);
  let member = false;
  try {
    const info = await ctx.onebot.getGroupMemberInfo(Number(PUBLIC_GROUP_ID), Number(id));
    member = String(info?.user_id || '') === id;
  } catch {  }
  cache.set(id, member);
  return member;
}

async function hasPublicGroupMember(ctx, members) {
  for (const member of members || []) {
    if (String(member.chat_id || '') === PUBLIC_GROUP_ID || await isPublicGroupMember(ctx, member.owner_qq)) return true;
  }
  return false;
}

async function publicFullOrderReassignment(ctx, trip, clusters) {
  const alternatives = [];
  for (const cluster of clusters) {
    const members = cluster.members.filter((member) => member.status === 'open');
    if (!members.length || members.some((member) => member.id === trip.id)) continue;
    if (members.some((member) => String(member.owner_qq) === String(trip.owner_qq))) continue;
    if (trip.role === 'driver' && members.some((member) => member.role === 'driver')) continue;
    if (isTripExcludedFromOrder(trip, orderNoOf(members[0]))) continue;
    const current = orderAgg(members);
    if (current.total < current.cap || await hasPublicGroupMember(ctx, members)) continue;
    for (let count = 1; count <= members.length; count++) {
      const displaced = members.slice(-count);
      if (displaced.some((member) => member.role === 'driver')) break;
      const others = members.slice(0, members.length - count);
      if (!bestJoinTime(trip, others).allowed) continue;
      const agg = orderAgg([...others, trip]);
      if (agg.total > agg.cap) continue;
      const displacedSeats = displaced.reduce((sum, member) => sum + (Number(member.seats) || 1), 0);
      alternatives.push({
        cluster, others, displaced, displacedSeats,
        inheritedNo: orderNoOf(members[0]),
        chatId: String(members[0]?.chat_id || trip.chat_id || ''),
        reassignment: true
      });
      break;
    }
  }
  alternatives.sort((a, b) => a.displacedSeats - b.displacedSeats || a.others.length - b.others.length);
  return alternatives[0] || null;
}

async function pickJoinTarget(ctx, trip) {
  if (!trip || trip.status !== 'open' || !hasFutureTripWindow(trip)
    || (String(trip.chat_id || '').startsWith('private:') && String(trip.chat_id) !== 'private:1000000002')) return null;
  const publicRequest = await isPublicGroupMember(ctx, trip.owner_qq);
  const clusters = getRouteClusters(trip.from_place, trip.to_place);
  const candidates = [];
  for (const c of clusters) {
    if (c.members.some((m) => m.id === trip.id)) continue;
    if (isTripExcludedFromOrder(trip, orderNoOf(c.members[0]))) continue;

    if (c.members.some((m) => String(m.owner_qq) === String(trip.owner_qq))) continue;
    if (trip.role === 'driver' && c.members.some((m) => m.role === 'driver')) continue;
    const others = c.members.filter((m) => m.status === 'open');
    if (!others.length) continue;
    const hypothetical = [...others, trip];
    const agg = orderAgg(hypothetical);
    if (agg.total > agg.cap) continue;

    const timeMatch = bestJoinTime(trip, others);
    if (!timeMatch.allowed) continue;
    const otherSeats = others.reduce((s, m) => s + (Number(m.seats) || 1), 0);
    const initiator = others[0];
    candidates.push({
      cluster: c, others, otherSeats,
      chatId: String(initiator?.chat_id || trip.chat_id || ''),
      hasPublicMember: publicRequest && (c.members.some((m) => String(m.chat_id || '') === PUBLIC_GROUP_ID)
        || await hasPublicGroupMember(ctx, c.members))
    });
  }
  const preferred = publicRequest ? candidates.filter((candidate) => candidate.hasPublicMember) : [];
  const available = preferred.length ? preferred : candidates;
  const local = available.filter((candidate) => candidate.chatId === String(trip.chat_id || ''));
  const allowedGroups = (getAppConfig().allow?.groups || []).map(String);
  const pool = local.length ? local
    : allowedGroups.length ? available.filter((candidate) => allowedGroups.includes(candidate.chatId))
      : available;
  if (pool.length) {
    const minSeats = Math.min(...pool.map((candidate) => candidate.otherSeats));
    const balanced = pool.filter((candidate) => candidate.otherSeats === minSeats);
    return balanced[Math.min(balanced.length - 1, Math.floor(Math.random() * balanced.length))];
  }
  return publicRequest ? publicFullOrderReassignment(ctx, trip, clusters) : null;
}

async function memberMentionSegments(ctx, groupId, qq) {
  const id = String(qq);
  try {
    const info = await ctx.onebot.getGroupMemberInfo(Number(groupId), Number(id));
    if (info && (info.user_id == null || String(info.user_id) === id)) {
      return [{ type: 'at', data: { qq: id } }];
    }
  } catch {  }
  return [{ type: 'text', data: { text: `@${id} ` } }];
}

function groupSendContext(ctx, groupId) {
  return {
    ...ctx,
    chatId: String(groupId),
    chatKey: `group:${groupId}`,
    session: {
      ...ctx.session,
      __replyBatchKey: null,
      __replyBatchSent: false,
      __repliedQQs: new Set(),
      sent: Array.isArray(ctx.session?.sent) ? ctx.session.sent : []
    }
  };
}

function orderGroupIds(ctx, members) {
  const current = String(ctx.chatId || '');
  const ids = [...new Set((members || []).map((member) => String(member.chat_id || current)).filter(Boolean))];
  if (current && !ids.includes(current)) ids.push(current);
  const allowed = (getAppConfig().allow?.groups || []).map(String);
  const permitted = allowed.length ? ids.filter((id) => allowed.includes(id)) : ids;
  return permitted.filter((id) => !isCollectorSilentGroup(getAppConfig(), id));
}

async function matchOrderGroupIds(ctx, members) {
  const publicGroupId = PUBLIC_GROUP_ID;
  const ids = orderGroupIds(ctx, members);
  if (ids.includes(publicGroupId) || isCollectorSilentGroup(getAppConfig(), publicGroupId)) return ids;
  const allowed = (getAppConfig().allow?.groups || []).map(String);
  if (allowed.length && !allowed.includes(publicGroupId)) return ids;
  for (const member of members || []) {
    const qq = String(member.owner_qq || '');
    if (!/^\d+$/.test(qq)) continue;
    try {
      const info = await ctx.onebot.getGroupMemberInfo(Number(publicGroupId), Number(qq));
      if (String(info?.user_id || '') === qq) {
        ids.push(publicGroupId);
        break;
      }
    } catch {  }
  }
  return ids;
}

async function sendOrderUpdate(ctx, members, text, atQqs = null, remainingQqs = []) {
  if (isVirtualPrivate(ctx)) {
    return { sent: await sendGroupAt(ctx, [ctx.chatId], text), failedGroups: [] };
  }
  const groupIds = orderGroupIds(ctx, members);
  if (!groupIds.length) return { sent: true, failedGroups: [], suppressed: true };
  const orderedQqs = await orderMentionQqs(ctx, members, ctx.selfId);
  const targets = atQqs == null
    ? orderedQqs
    : [...new Set(atQqs.map(String))].filter((qq) => qq && qq !== String(ctx.selfId));
  const remainingSet = new Set(remainingQqs.map(String));
  const remainingTargets = orderedQqs.filter((qq) => remainingSet.has(qq));
  const archiveText = remainingTargets.length
    ? `${text}\n剩余同行人：${remainingTargets.map((qq) => `@${qq}`).join(' ')}`
    : text;
  let sentGroups = 0;
  const failedGroups = [];
  for (const groupId of groupIds) {
    const targetCtx = groupSendContext(ctx, groupId);
    targetCtx.session.__batchQuiet = Boolean(ctx.session?.__batchQuiet && groupIds.length === 1);
    const segs = [];
    for (const qq of targets) segs.push(...await memberMentionSegments(targetCtx, groupId, qq));
    segs.push({ type: 'text', data: { text: `\n${text}` } });
    if (remainingTargets.length) {
      segs.push({ type: 'text', data: { text: '\n剩余同行人：' } });
      for (const qq of remainingTargets) {
        segs.push(...await memberMentionSegments(targetCtx, groupId, qq));
        segs.push({ type: 'text', data: { text: ' ' } });
      }
    }
    const sent = await sendSegmentsSafe(targetCtx, segs, archiveText);
    if (sent) sentGroups++;
    else failedGroups.push(groupId);
  }
  return { sent: sentGroups > 0, failedGroups };
}

function buildJoinReceipt(members, trip, { publicGroup = false } = {}) {
  if (!(members || []).some((member) => hasFutureTripWindow(member))) return null;
  const orderTime = orderWindowsText(members) || fmtTime(trip.depart_at);
  const tNote = conflictNote(members);
  const agg = orderAgg(members);
  const tempHint = publicGroup && tNote ? '' : HINT_TEMP_CHAT;
  const joinHead = [
    '\n🎉 拼车成功',
    `地点：${trip.from_place} → ${trip.to_place}`,
    `时间：${orderTime}`,
    `单号：${orderNoOf(trip)}`,
    agg.wait > 0 ? `本单已拼 ${agg.total} 人，还可拼 ${agg.wait} 人` : `本单已拼 ${agg.total} 人，已满员`
  ];
  if (tNote) joinHead.push(publicGroup ? tNote.replace(/。+$/, '') : tNote);
  if (tempHint) joinHead.push(tempHint);
  return { plainText: joinHead.join('\n') };
}

async function orderMentionQqs(ctx, members, selfId = '') {
  const ordered = [...(members || [])].sort((a, b) => Number(a.id) - Number(b.id));
  const seen = new Set();
  const publicMembers = [];
  const otherMembers = [];
  for (const member of ordered) {
    const qq = String(member.owner_qq || '');
    if (!qq || seen.has(qq) || qq === String(selfId)) continue;
    seen.add(qq);
    if (await isPublicGroupMember(ctx, qq)) publicMembers.push(qq);
    else otherMembers.push(qq);
  }
  return [...publicMembers, ...otherMembers];
}

async function applyJoin(ctx, trip, joined) {
  const others = (joined?.others || []).filter((m) =>
    m.status === 'open' && String(m.owner_qq) !== String(trip.owner_qq));
  if (!others.length && !joined?.displaced?.length) return { sent: false, error: 'NO_TARGET', total: Number(trip.seats) || 1 };
  if (!hasFutureTripWindow(trip) || others.some((member) => !hasFutureTripWindow(member))) {
    return { sent: false, error: 'TRIP_DEPARTED', total: Number(trip.seats) || 1 };
  }
  if (trip.role === 'driver' && others.some((m) => m.role === 'driver')) {
    return { sent: false, error: 'DRIVER_DRIVER_FORBIDDEN', total: Number(trip.seats) || 1 };
  }
  const members = [...others, trip];
  const agg = orderAgg(members);
  if (agg.total > agg.cap) return { sent: false, error: 'CAPACITY', total: agg.total };
  const displaced = [];
  try {
    for (const member of joined.displaced || []) {
      const moved = splitTripToNewOrder(member, {});
      if (displaced.length) joinTripToOrder(moved, [displaced[0]], displaced[0].order_no);
      displaced.push(moved);
    }
    const inheritedNo = joined.inheritedNo || orderNoOf(others[0]);
    const saved = joinTripToOrder(trip, others, inheritedNo);
    Object.assign(trip, saved);
  } catch (e) {
    console.warn('[carpool] 加入订单失败:', e?.message || e);
    return { sent: false, error: String(e?.message || e), total: agg.total };
  }

  const receipt = buildJoinReceipt(members, trip);
  if (!receipt) return { sent: false, error: 'TRIP_DEPARTED', total: agg.total };
  let { plainText } = receipt;
  if (isVirtualPrivate(ctx)) {
    const participants = [...new Set(members.map((member) => String(member.owner_qq)))].join('、');
    const privatePlainText = `${plainText}\n参与人 QQ：${participants}`;
    const sent = await sendGroupAt(ctx, [ctx.chatId], privatePlainText);
    return { sent, plainText: privatePlainText, total: agg.total, failedGroups: sent ? [] : [String(ctx.chatId)] };
  }
  const atList = await orderMentionQqs(ctx, members, ctx.selfId);
  const groupIds = await matchOrderGroupIds(ctx, members);
  if (!groupIds.length) return { sent: true, plainText, total: agg.total, failedGroups: [], suppressed: true };
  if (groupIds.includes(PUBLIC_GROUP_ID)) {
    plainText = buildJoinReceipt(members, trip, { publicGroup: true }).plainText;
  }
  let sentGroups = 0;
  const failedGroups = [];
  for (const groupId of groupIds) {
    const targetCtx = groupSendContext(ctx, groupId);
    const groupPlainText = buildJoinReceipt(members, trip, { publicGroup: groupId === PUBLIC_GROUP_ID }).plainText;
    const segs = [];
    for (const qq of atList) segs.push(...await memberMentionSegments(targetCtx, groupId, qq));
    segs.push({ type: 'text', data: { text: groupPlainText } });
    const sent = await sendSegmentsSafe(targetCtx, segs, groupPlainText);
    if (sent) sentGroups++;
    else {
      failedGroups.push(groupId);
      console.warn(`[carpool] 跨群成行通知发送失败：group=${groupId}, order=${orderNoOf(trip)}`);
    }
  }
  return { sent: sentGroups > 0, plainText, total: agg.total, failedGroups, ...(displaced.length ? { displaced } : {}) };
}

export async function rematchAllCarpoolOrders(ctx) {
  const trips = listOpenTrips();
  const visited = new Set();
  let candidates = 0;
  let joined = 0;
  let failures = 0;
  let reassignments = 0;
  for (const trip of trips) {
    if (visited.has(trip.id)) continue;
    const members = getOrderMembers(trip) || [trip];
    for (const member of members) visited.add(member.id);
    if (members.length > 1) continue;
    candidates++;
    const target = await pickJoinTarget(ctx, trip);
    if (!target) continue;
    const result = await applyJoin(ctx, trip, target);
    if (result.error) {
      failures++;
      continue;
    }
    joined++;
    if (Array.isArray(result.displaced)) reassignments += result.displaced.length;
    for (const member of getOrderMembers(trip) || []) visited.add(member.id);
  }
  return { total: trips.length, candidates, joined, failures, ...(reassignments ? { reassignments } : {}) };
}

function carpoolOrderStateSnapshot() {
  return JSON.stringify({
    trips: getDb().prepare('SELECT * FROM trips ORDER BY id').all(),
    windows: getDb().prepare('SELECT * FROM trip_windows ORDER BY id').all()
  });
}

export async function notifyPublicGroupAboutMatchedOrder(ctx, members) {
  const trip = members.at(-1);
  if (!trip) return false;
  const receipt = buildJoinReceipt(members, trip, { publicGroup: true });
  if (!receipt) return false;
  const { plainText } = receipt;
  const atList = await orderMentionQqs(ctx, members, ctx.selfId);
  const targetCtx = groupSendContext(ctx, PUBLIC_GROUP_ID);
  const segs = [];
  for (const qq of atList) segs.push(...await memberMentionSegments(targetCtx, PUBLIC_GROUP_ID, qq));
  segs.push({ type: 'text', data: { text: plainText } });
  const sent = await sendSegmentsSafe(targetCtx, segs, plainText, {
    orderNo: orderNoOf(trip), tripId: trip.id
  });
  if (sent) {
    recordOrderMessage({
      mid: `public-member-join:${orderNoOf(trip)}`,
      chat_id: PUBLIC_GROUP_ID, order_no: orderNoOf(trip), trip_id: trip.id, ts: Date.now()
    });
  }
  return Boolean(sent);
}

export function setup(api) {
  const mirrorEnabled = getAppConfig().collectorOnebot?.mirrorRealOrdersForPrivate === true;
  process.env.CARPOOL_MIRROR_REAL_ORDERS = mirrorEnabled ? '1' : '';
  const toolImplementations = new Map();
  const registerTool = api.registerTool.bind(api);
  api.registerTool = (tool) => {
    const execute = tool.execute;
    const isolated = {
      ...tool,
      execute: (ctx, args) => withCarpoolRequestDatabase(ctx, async () => {
        if (ctx?.kind === 'private') {
          if (mirrorEnabled) syncCarpoolMirror(ctx);
          purgeExpired();
        }
        const shouldRematch = tool.id === 'carpool_reschedule'
          && isRecognitionCorrection(ownerOwnText(ctx, resolveOwner(ctx, args?.user_qq)));
        const before = shouldRematch ? carpoolOrderStateSnapshot() : null;
        const result = await execute(ctx, args);
        if (shouldRematch && !result?.isError && before !== carpoolOrderStateSnapshot()) {
          await rematchAllCarpoolOrders(ctx);
        }
        return result;
      })
    };
    toolImplementations.set(tool.id, isolated);
    return registerTool(isolated);
  };
  getDb();


  purgeExpired();
  purgePrivateExpired();
  if (globalThis.__carpoolPurgeTimer) clearInterval(globalThis.__carpoolPurgeTimer);
  globalThis.__carpoolPurgeTimer = setInterval(() => { purgeExpired(); purgePrivateExpired(); }, 6 * 3600 * 1000);
  globalThis.__carpoolPurgeTimer.unref?.();
  if (mirrorEnabled) {
    const mirrorCtx = { kind: 'private', chatId: '1000000002' };
    syncCarpoolMirror(mirrorCtx);
    if (globalThis.__carpoolMirrorTimer) clearInterval(globalThis.__carpoolMirrorTimer);
    globalThis.__carpoolMirrorTimer = setInterval(() => {
      try { syncCarpoolMirror(mirrorCtx); } catch (error) { console.warn('[carpool] 镜像同步失败:', error?.message || error); }
    }, 5000);
    globalThis.__carpoolMirrorTimer.unref?.();
  } else if (globalThis.__carpoolMirrorTimer) {
    clearInterval(globalThis.__carpoolMirrorTimer);
    globalThis.__carpoolMirrorTimer = null;
  }


  registerRecallHandler();
  try { ledgerEnsure(); ledgerSyncAll(); ledgerStartWatcher(); } catch {  }


  api.registerTool({
    id: 'carpool_policy',
    name: '隐私政策与数据状态',
    description: '查询本人数据状态或回应隐私政策、/注销、删除本人数据等请求。隐私政策咨询优先调用 carpool_help 并填 topic=privacy。当前不提供手动删除本人数据功能，不得执行删除或解除禁言；相关数据按规则自动清理。',
    category: 'utility',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'show=查看政策 / status=查询我的数据状态；revoke 仅用于兼容旧请求并提示不支持删除' }
      },
      required: ['action']
    },
    async execute(ctx, args) {
      const owner = resolveOwner(ctx);
      const qq = String(owner);
      const action = String(args.action || 'show').toLowerCase();
      if (action === 'revoke') {
        return replyToUser(ctx, '当前不提供手动删除本人数据功能，拼车数据按规则自动清理。', qq);
      }
      if (action === 'status') {
        const rows = listMyTrips(qq);
        const txt = rows.length
          ? `你当前有 ${rows.length} 条拼车记录，相关数据按规则自动清理。`
          : '你当前没有拼车数据。数据管理规则见群文件第五章。';
        const okS = await sendGroupAt(ctx, [qq], txt);
        return { content: okS ? '（系统：已发送，本轮到此结束。）' : txt };
      }
      const showTxt = '隐私政策及信息使用范围请查阅群文件《大工同行拼车助手使用说明与规则汇总——V2.1.0》第五章（一）。';
      const okShow = await sendGroupAt(ctx, [qq], showTxt);
      return { content: okShow
        ? '（系统：已回复隐私政策所在章节，本轮到此结束，不要再复述。）'
        : showTxt };
    }
  });


  const publishTool = {
    id: 'carpool_publish',
    name: '发布拼车',
    description: '当用户要发布拼车/搭车/求带需求时使用。订单记录来源 chat_id，优先匹配同群需求，同群没有可加入订单时才匹配其他白名单群；成行通知同步到所有成员所在群，并按 QQ 号决定真实 @ 或文本 @QQ号。群昵称为「示例车主甲」或「示例车主乙」时按车主（driver）登记，其他用户均为车友（rider），工具自动识别身份且不改变撮合规则。车主未写人数时默认 seats=0、capacity=4，明确写出人数或「1=3」等表达式时按原文计算；车友未写人数仍默认 1 人。单条需求直接填 from_place、to_place、time、seats、note；同一人一条消息里有多条独立需求时，必须填 requests 数组，每项对应一条需求并逐字摘录 source_text，系统会分别建单，申请通知只私发管理员并附原消息和发送时间，拼成时按原成功格式通知。「学校」默认大连理工大学盘锦校区。',
    category: 'utility',
    parameters: {
      type: 'object',
      properties: {
        from_place: { type: 'string', description: '出发地（可空，默认学校=大连理工大学盘锦校区；「学校」也指它）' },
        to_place: { type: 'string', description: '目的地' },
        time: { type: 'string', description: '出发时间，如 10-16 15:00' },
        seats: { type: 'number', description: '同行人数（默认 1）' },
        flex_min: { type: 'number', description: '时间弹性分钟数（默认 15；从原文理解「可±30」「前后／左右／浮动／弹性30分钟」等自然表述并填写，例如可+-30分钟→30；工具会按原文复核）' },
        note: { type: 'string', description: '备注（可空）' },
        requests: {
          type: 'array',
          description: '同一人本条消息中的多个独立拼车需求，按原文顺序逐项填写；不要把不同路线或不同行程合并成一项',
          items: {
            type: 'object',
            properties: {
              source_text: { type: 'string', description: '这一条需求在本人消息中的逐字原文片段，不能概括或抄其他消息' },
              from_place: { type: 'string', description: '这一条需求的出发地（可空，默认学校）' },
              to_place: { type: 'string', description: '这一条需求的目的地' },
              time: { type: 'string', description: '这一条需求的出发时间，如 10-16 15:00' },
              seats: { type: 'number', description: '这一条需求的同行人数（默认 1）' },
              flex_min: { type: 'number', description: '这一条需求的时间弹性分钟数（默认 15；从对应原文理解±、前后、左右、浮动、弹性等表述并填写）' },
              note: { type: 'string', description: '这一条需求的备注（可空）' }
            },
            required: ['source_text', 'to_place', 'time']
          }
        },
        user_qq: { type: 'string', description: '发布者 QQ（触发你要处理的这条拼车消息的 senderId）。多人同批或多需求批量发布时必填，用于把单子准确记到本人名下' }
      },
      anyOf: [{ required: ['to_place', 'time'] }, { required: ['requests', 'user_qq'] }]
    },
    async execute(ctx, args) {
      const owner = resolveOwner(ctx, args.user_qq);

      try { ledgerSync(ctx); ledgerFinish(ctx); } catch {  }

      const qq = String(owner);



      {
        const srcTxt0 = ownerTriggerText(ctx, qq);
        if (/(^|[^0-9])0\s*(?:=|＝|等)\s*[0-9一二两三四五六七八九十]/.test(srcTxt0)) {
          const quoted0 = resolveQuotedOrder(ctx, qq);
          if (quoted0.mid) {
            const own0 = quoted0.target?.others?.find((member) => String(member.owner_qq) === qq) || null;
            if (own0) return cancelWithNotice(ctx, own0, qq);
            if (!isVirtualPrivate(ctx)) return replyToUser(ctx, '只能操作你本人参与的订单。', qq);
            const target0 = quoted0.target?.others?.find((member) => String(member.msg_mid) === String(quoted0.mid))
              || quoted0.target?.head || null;
            if (target0) return cancelWithNotice(ctx, target0, target0.owner_qq);
          }
          const myOpen0 = listMyTrips(qq).filter((x) => x.status === 'open');
          if (!myOpen0.length) {
            const s0 = await replyToUser(ctx, '你当前没有待拼的订单，没有需要取消的。', qq);
            return { content: s0 ? '（系统：已直接回复，本轮结束。）' : '你当前没有待拼的订单，没有需要取消的。' };
          }
          if (myOpen0.length === 1) return cancelWithNotice(ctx, myOpen0[0], qq);
          const lines0 = myOpen0.map((x) => `· 单号 ${orderNoOf(x)}｜${x.from_place} → ${x.to_place}，${fmtTime(x.depart_at)}`).join('\n');
          const ask00 = `你发的「0=${'x'}」是要取消订单吧？你有 ${myOpen0.length} 条待拼单，要取消哪一条？\n${lines0}\n直接说「取消拼车 单号」就行。`;
          const ok00 = await replyToUser(ctx, ask00, qq);
          return { content: ok00 ? '（系统：已追问要取消哪一单，本轮结束。）' : ask00 };
        }
      }










      const TIME_EXPR_RE = /(?:\d{1,2}|[一二两俩仨三四五六七八九十]{1,3})\s*[点時时]|\d{1,2}\s*[:：]\s*\d{2}|\d{1,2}\s*[-~～—–]\s*\d{1,2}|上午|下午|晚上|中午|凌晨|早上|早晨|傍晚|夜里|现在|马上|立刻|一会/;






      try {
        const sig = JSON.stringify([args.from_place, args.to_place, args.time, args.seats]);
        const S = ctx?.session;
        if (S) {
          S.__pubSigs = S.__pubSigs || {};
          S.__pubSigs[sig] = (S.__pubSigs[sig] || 0) + 1;
          if (S.__pubSigs[sig] >= 3) {
            await replyToUser(ctx, '这条我没完全听懂，能再说清楚点吗？例如「明天下午3点 学校→营口万达 2人」这样就行～', qq);
            return { content: '（系统：同一份参数已连续失败 3 次，已直接向用户追问示例格式。**不要再调用本工具**，本轮到此结束。）' };
          }
        }
      } catch {  }


      const hit = checkSensitive(args.note);
      if (hit) return replyToUser(ctx, `备注里有不允许出现的内容，请修改后重新发一次。`, owner);



      const rawFrom = String(args.from_place || '').trim();





      const ownText = ownerOwnText(ctx, owner);
      if (isRecognitionCorrection(ownText)) {
        const existing = listMyTrips(qq).filter((trip) => trip.status === 'open');
        if (existing.length) {
          const correctionArgs = { ...args, ref: args.ref || orderNoOf(existing[0]), user_qq: qq };
          if (args.time && !parseSeatsExpr(ownText) && !/人数|上限/.test(ownText)) {
            delete correctionArgs.seats;
            delete correctionArgs.capacity;
          }
          return toolImplementations.get('carpool_reschedule').execute(ctx, correctionArgs);
        }
      }
      const role = await publisherRole(ctx, qq);
      if (role === 'driver' && !mentionedSeats(ownText).size && !parseSeatsExpr(ownText)) args.seats = 0;
      const defaultSeats = role === 'driver' ? 0 : 1;
      const requestedSeats = () => Math.max(defaultSeats, Math.min(9, Math.round(Number(args.seats) || defaultSeats)));
      const flexMinutes = parseFlexMinutes(ownText, args.flex_min);






      const quotedText = (() => {
        const trig = Array.isArray(ctx.session?.trigger) ? ctx.session.trigger : [];
        const mine = trig.filter((e) => String(e?.senderId || '') === String(owner));
        const use = mine.length ? mine : trig;
        return use.map((e) => String(e?.reply?.text || '')).filter(Boolean).join('\n');
      })();
      let messageTs = ownerTriggerTs(ctx, owner);
      const pendingBeforeContext = PENDING.get(pendingKey(ctx, qq));
      const hasPending = pendingBeforeContext && Date.now() - Number(pendingBeforeContext.ts) < PENDING_TTL_MS;
      const completion = hasPending ? null : completeFromSameSender(ctx, owner, args, ownText, messageTs);
      if (completion?.incomplete) {
        return { content: '（系统：本人最近 5 条上下文仍不能补齐路线和时间。本条不建单、不追问、不回复，直接结束本轮。）', silent: true };
      }
      const sourceText = quotedText ? `${ownText}\n${quotedText}` : (completion?.text || ownText);
      if (completion) messageTs = completion.ts;
      const dateText = completion?.dateText || ownText;

      const ownRelativeDay = explicitRelativeDay(dateText);
      const ownRelativeDayBaseTs = ownRelativeDay === null ? null : messageTs;
      const ownCalendar = explicitCalendarDate(dateText, messageTs);
      const ownTimeFacts = parseTimeFacts(ownText, messageTs);
      const sourceTimeFacts = parseTimeFacts(sourceText, messageTs);







      const JOIN_INTENT_RE = /带我|带我们|捎我|捎我们|加我|加我们|算我|也算我|我也去|我也要去|我要去|带上我|一块走|一起走|加入|加一个|\+\s*1(?!\d)/;
      const joinIntent = JOIN_INTENT_RE.test(ownText);
      const QUOTED_SHORT_JOIN_RE = /^(?:\+\s*1|加(?:我|我们)?一(?:个|位)|加(?:我|我们)|带(?:我|我们)(?:\d{1,2}|[一二两三四五六七八九十])?(?:个|位)?|捎(?:我|我们)(?:一(?:个|位))?|算(?:我|我们)(?:一(?:个|位))?|我也去|我也要去|我要去|带上我|一块走|一起走|加入)[！!。～~，,]*$/;
      const shortQuotedJoin = QUOTED_SHORT_JOIN_RE.test(String(ownText || '').trim());
      if (quotedText) {
        const selfComplete = mentionedSeats(ownText).size > 0 && TIME_EXPR_RE.test(ownText);
        if (!joinIntent && !selfComplete) {
          return {
            content: `（系统：用户是在**引用那条消息做说明/讨论/提醒**，不是要加入拼车——本次**绝不要建单、不要改任何订单**。把用户那句话当成普通对话：用一句简短的话回应他说的内容即可。只有用户明确说「带我1个」「我也去」「加我」这类话时，才算要加入。）`,
            isError: true
          };
        }
      }
      const quotedResolution = joinIntent
        ? resolveQuotedOrder(ctx, owner)
        : { target: null, ambiguous: false, mid: null };
      const quotedTarget = quotedResolution.target;
      const quotedJoinPick = Boolean(quotedTarget);
      if (joinIntent && quotedResolution.mid && !quotedTarget && shortQuotedJoin) {
        const ask = quotedResolution.ambiguous
          ? '你在引用的这位成员有多张待拼订单，仅凭这条消息无法确定要加入哪一单。请引用该订单的原始拼车消息或机器人订单回执，再发「加我一个」。'
          : '这条引用暂时没有定位到可加入的订单。请引用该订单的原始拼车消息、订单成员的拼车消息或机器人订单回执，再发「加我一个」。';
        return replyToUser(ctx, ask, qq);
      }
      if (quotedTarget?.others?.some((m) => String(m.owner_qq) === qq)) {
        return replyToUser(ctx, `你已经在单号 ${orderNoOf(quotedTarget.head)} 里了，不需要重复加入。`, qq);
      }




      const pend = PENDING.get(pendingKey(ctx, qq));
      const pendAlive = pend && String(pend.qq) === String(qq) && Date.now() - Number(pend.ts) < PENDING_TTL_MS;
      const ownLooksTimeOnly = (TIME_EXPR_RE.test(ownText) || messageClocks(ownText).length > 0 || hasBareTime(ownText))
        && !/(学校|万达|站|机场|医院|超市|路口|门|楼)/.test(ownText)
        && ownText.replace(/\s/g, '').length <= 16;
      const isConfirmOnly = /^(?:✅|✔|☑|√|对|是的?|好的?|确认|嗯|嗯嗯|行|可以|没问题|ok|OK|✓|👍)$/.test(ownText.replace(/\s/g, ''));

      const ownLooksPlaceOnly = (() => {
        const s = String(ownText || '').trim();
        if (!s || s.length > 12) return false;
        return SCHOOL_ALIAS_RE.test(s) || Boolean(normalizePlace(s));
      })();
      const ownLooksDateOnly = Boolean(ownCalendar) && naturalClocks(ownText).length === 0
        && !ownLooksPlaceOnly && String(ownText || '').trim().length <= 16;
      const usePending = !quotedJoinPick && Boolean(pendAlive && (ownLooksTimeOnly || isConfirmOnly || ownLooksPlaceOnly
        || ((pend.askDate || pend.askExact) && ownLooksDateOnly)));

      let rawTo = String(args.to_place || '').trim();
      let rawFromEff = rawFrom;
      let pendSeats = 0;
      if (usePending) {
        rawFromEff = String(pend.from || '') || rawFrom;
        rawTo = String(pend.to || '') || rawTo;
        pendSeats = Number(pend.seats) || 0;
        console.log(`[carpool] 多轮补充：用 PENDING 的行程 ${rawFromEff} → ${rawTo}，${pendSeats} 人，时段=${pend.period || '(无)'}`);
      }

      let quotedJoinTemplate = null;
      if (quotedJoinPick) {
        const head = quotedTarget.head;
        const futureWindows = tripWindows(head)
          .filter((w) => Date.parse(w.depart_at) > messageTs)
          .sort((a, b) => Date.parse(a.depart_at) - Date.parse(b.depart_at));
        quotedJoinTemplate = futureWindows.length ? { ...head, ...futureWindows[0] } : head;
        rawTo = head.to_place;
        rawFromEff = head.from_place;
        args.time = String(quotedJoinTemplate.depart_at).slice(0, 16).replace('T', ' ');
        console.log(`[carpool] 引用 MID=${quotedResolution.mid} → 精准加入 ${orderNoOf(head)}`);
      }


      {
        const JOIN_ONLY = /^(?:\+\s*1|加一个|加我一个|加我|带我|带我1个|带我1个吧|捎我|捎我一个|算我一个|我也去|我也要去|都加入|全加|加个)[！!。～~，,]*$/;
        const _noPlace = !rawTo || !placeMentioned(rawTo, sourceText);
        if (!usePending && !quotedText && _noPlace && JOIN_ONLY.test(String(ownText || '').trim())) {
          var autoJoinPick = true;
          var autoJoinTemplate = null;
          const wantSeats = Math.max(defaultSeats, Math.min(MAX_PER_ORDER, Math.round(Number(args.seats) || defaultSeats)));
          const orderMap = new Map();
          for (const row of listOpenTrips()) {
            const members = getOrderMembers(row).filter((m) => m.status === 'open' && new Date(m.depart_at).getTime() > Date.now());
            if (!members.length || members.some((m) => String(m.owner_qq) === qq)) continue;
            if (role === 'driver' && members.some((m) => m.role === 'driver')) continue;
            const key = members.map((m) => Number(m.id)).sort((a, b) => a - b).join('-');
            if (orderMap.has(key)) continue;
            const agg = orderAgg([...members, { seats: wantSeats, capacity: MAX_PER_ORDER }]);
            if (agg.total > agg.cap) continue;
            orderMap.set(key, { head: members[0], members });
          }
          const allOpenOrders = [...orderMap.values()];
          const localOpenOrders = allOpenOrders.filter(({ head }) => String(head.chat_id || ctx.chatId) === String(ctx.chatId));
          const allowedGroups = (getAppConfig().allow?.groups || []).map(String);
          const allowedOpenOrders = allowedGroups.length
            ? allOpenOrders.filter(({ head }) => allowedGroups.includes(String(head.chat_id || ctx.chatId)))
            : allOpenOrders;
          const openOrders = localOpenOrders.length ? localOpenOrders : allowedOpenOrders;
          if (openOrders.length === 1) {
            const o = openOrders[0].head;
            autoJoinTemplate = o;
            rawTo = o.to_place;
            rawFromEff = o.from_place;
            args.time = String(o.depart_at).slice(0, 16).replace('T', ' ');
            console.log(`[carpool] 纯求带 → 自动并入唯一可加入订单 ${orderNoOf(o)}`);
          } else if (openOrders.length === 0) {
            return replyToUser(ctx, '现在群里没有你可加入的待拼订单，你可以直接说一句需求（比如「明天下午3点学校到万达，2个人」），我来登记～', qq);
          } else {
            const lines = openOrders.slice(0, 6).map(({ head, members }) =>
              `· ${orderNoOf(head)}｜${head.from_place} → ${head.to_place}｜${orderWindowsText(members) || fmtTime(head.depart_at)}`);
            return replyToUser(ctx, `现在有 ${openOrders.length} 单可拼：\n${lines.join('\n')}\n引用想加入的那一条，回「带我1个」就行～`, qq);
          }
        }
      }

      if (!usePending && !quotedJoinPick && !autoJoinPick) {
        const schoolOrigin = schoolRouteOrigin(ownText) || schoolRouteOrigin(sourceText);
        if (schoolOrigin) {
          rawFromEff = schoolOrigin;
          rawTo = '学校';
        }
      }


      if (!rawTo) {
        savePending(ctx, {
          qq, from: rawFromEff ? normalizePlace(gateToSchool(rawFromEff)) : SCHOOL, to: null,
          seats: requestedSeats(),
          period: pendPeriod(sourceText), dayOffset: ownRelativeDay ?? 0, dayBaseTs: ownRelativeDayBaseTs, calendar: ownCalendar, time: args.time || null, ts: Date.now()
        });
        const askTo = `从${rawFromEff ? normalizePlace(gateToSchool(rawFromEff)) : SCHOOL}出发，目的地是哪儿？回一句地名就行（比如${placeExamples(rawFromEff ? normalizePlace(gateToSchool(rawFromEff)) : SCHOOL)}）～`;
        const sentTo = await replyToUser(ctx, askTo, qq);
        return { content: sentTo
          ? '（系统：已由工具直接追问目的地，并记下了出发地/人数。你不需要再发消息，本轮到此结束。）'
          : `（系统：追问发送失败，请把这句话原样发给用户：${askTo}）`, isError: true };
      }
      if (!rawTo || (!placeMentioned(rawTo, sourceText) && !usePending && !autoJoinPick && !quotedJoinPick)) {
        return { content: `（系统：目的地「${rawTo}」没有出现在这次要处理的消息里（原文：${ownText.slice(0, 60)}），说明你是从聊天记录里抄的——这是禁止的。请**只看这一条消息**重新提取：消息里说「到X」X 就是目的地；如果消息是「从A到B」，A 是出发地、B 是目的地。重新调用本工具。）`, isError: true };
      }
      if (rawFromEff && !SCHOOL_ALIAS_RE.test(rawFromEff) && !placeMentioned(rawFromEff, sourceText) && !usePending && !autoJoinPick && !quotedJoinPick) {
        return { content: `（系统：出发地「${rawFromEff}」没有出现在这次要处理的消息里（原文：${ownText.slice(0, 60)}），说明你是从聊天记录里抄的——这是禁止的。本条消息**没有说出发地**，出发地必须用默认的「学校」（大连理工大学盘锦校区），不要把历史里的地名当起点。请重新调用本工具。）`, isError: true };
      }

      if ((rawFromEff && isOutOfLiaoning(rawFromEff)) || isOutOfLiaoning(rawTo)) {
        return replyToUser(ctx, `目前只支持辽宁省内的线路，省外行程请自行联系司机。`, owner);
      }

      let fromP = rawFromEff ? normalizePlace(gateToSchool(rawFromEff)) : SCHOOL;
      const toP = normalizePlace(gateToSchool(rawTo));

      if (fromP && toP && fromP === toP && !usePending) {
        if (!schoolRouteOrigin(ownText) && !/(?:从|出发)/.test(ownText)) {
          return { content: '（系统：本人最近 5 条上下文仍不能补齐出发地。本条不建单、不追问、不回复，直接结束本轮。）', silent: true };
        }
        savePending(ctx, {
          qq, from: null, to: toP,
          seats: requestedSeats(),
          period: pendPeriod(sourceText), dayOffset: ownRelativeDay ?? 0, dayBaseTs: ownRelativeDayBaseTs, calendar: ownCalendar, time: args.time || null, ts: Date.now()
        });
        const askFrom = `去${toP}，从哪儿出发？回一句地名就行（比如${placeExamples(toP)}）～`;
        const sentFrom = await replyToUser(ctx, askFrom, qq);
        return { content: sentFrom
          ? '（系统：起终点相同，已由工具追问出发地并记下目的地/人数。你不需要再发消息，本轮到此结束。）'
          : `（系统：追问发送失败，请把这句话原样发给用户：${askFrom}）`, isError: true };
      }
      if (!fromP || !toP) {
        const bad = !fromP ? rawFromEff : String(rawTo);
        return {
          content: `「${bad}」暂不在支持范围。目前支持：学校（大连理工大学盘锦校区）与 ${PLACE_LIST_TEXT} 之间的线路。这条路线请自行联系司机。`,
          isError: true
        };
      }
      if (fromP === toP) {


        if (usePending && pend && pend.to) {
          const guess = normalizePlace(String(ownText || '').trim());
          if (guess && guess !== toP) fromP = guess;
        }
        if (fromP === toP) {
          return replyToUser(ctx, '出发地和目的地不能一样，请重新说一次～', owner);
        }
      }






      let fuzzyTimeFlag = false;
      if (!usePending && !autoJoinPick && !quotedJoinPick && sourceText && !TIME_EXPR_RE.test(sourceText) && !hasBareTime(sourceText)) {
        const nowD = new Date(messageTs);
        const p2n = (n) => String(n).padStart(2, '0');
        const txt = String(sourceText || '');

        const hasOtherDate = /(明天|明日|后天|明早|明晚|\d{1,2}\s*[月./-]\s*\d{1,2}|周[一二三四五六日天])/.test(txt);
        if (!hasOtherDate) {
          const t0 = new Date(nowD.getTime());
          t0.setSeconds(0, 0);
          let add = (30 - (t0.getMinutes() % 30)) % 30;
          if (add === 0) add = 30;
          const t1 = new Date(t0.getTime() + add * 60000);
          args.time = `${t1.getFullYear()}-${p2n(t1.getMonth() + 1)}-${p2n(t1.getDate())} ${p2n(t1.getHours())}:${p2n(t1.getMinutes())}`;
        } else {

          const dm = /(\d{1,2})\s*[月./-]\s*(\d{1,2})/.exec(txt);
          const targetDay = new Date(nowD);
          if (!dm) targetDay.setDate(targetDay.getDate() + pendDay(txt));
          const mo = dm ? Number(dm[1]) : targetDay.getMonth() + 1;
          const dd = dm ? Number(dm[2]) : targetDay.getDate();
          args.time = `${targetDay.getFullYear()}-${p2n(mo)}-${p2n(dd)} 08:00`;
        }
        fuzzyTimeFlag = true;
        console.log(`[carpool] 缺时间 → 按待定建单（${args.time}）`);
      }


      if (usePending && pend && pend.time && !messageClocks(ownText).length
        && !hasBareTime(sourceText) && !parseTime(args.time, new Date(messageTs), sourceText)) {
        args.time = pend.time;
        console.log(`[carpool] 沿用原时间 → ${args.time}`);
      }

      const savedRelativeDay = usePending && Number(pend?.dayBaseTs) > 0 && Number.isInteger(Number(pend?.dayOffset))
        ? Number(pend.dayOffset)
        : null;
      const effectiveRelativeDay = ownRelativeDay ?? savedRelativeDay;
      const effectiveRelativeDayBaseTs = ownRelativeDay !== null
        ? ownRelativeDayBaseTs
        : (savedRelativeDay !== null ? Number(pend.dayBaseTs) : null);
      const effectiveCalendar = ownCalendar || (usePending ? pend?.calendar : null);


      let periodTag = null;
      {


        const joinHasOwnTime = TIME_EXPR_RE.test(ownText) || hasBareTime(ownText);
        const _txt = (quotedJoinPick || autoJoinPick) && !joinHasOwnTime ? '' : String(sourceText || '');
        const _hasHour = sourceTimeFacts.hasPreciseTime;
        if (!_hasHour) {
          const _key = periodKeyOfText(_txt);
          if (_key) {
            const rule = PERIOD_RULES[_key];
            const _off = pendDay(_txt);
            const _d0 = new Date(messageTs);
            if (effectiveCalendar) _d0.setFullYear(effectiveCalendar.year, effectiveCalendar.month - 1, effectiveCalendar.day);
            else _d0.setDate(_d0.getDate() + _off);
            const _p2 = (n) => String(n).padStart(2, '0');
            args.time = `${_d0.getFullYear()}-${_p2(_d0.getMonth() + 1)}-${_p2(_d0.getDate())} ${_p2(rule.anchorHour)}:00`;
            periodTag = _key;
            fuzzyTimeFlag = true;
          }
        }
      }


      if (pendAlive && pend && pend.askDate && /(今天|今日)/.test(String(ownText || ''))) {
        savePending(ctx, { ...pend, askDate: false, askExact: true, ts: Date.now() });
        const askExactMsg = `今天「${pend.period}」这个时段已经过去了，请给个具体时间或时间段（比如「15:30」或「15:00-16:00」）～`;
        const saidExact = await replyToUser(ctx, askExactMsg, qq);
        return { content: saidExact
          ? '（系统：已追问具体时间，等用户给出时间后再建单。本轮到此结束。）'
          : `（系统：追问发送失败，请把这句话原样发给用户：${askExactMsg}）`, isError: true };
      }


      const _hasExplicit = sourceTimeFacts.hasPreciseTime;
      if (!periodTag && !_hasExplicit && pendAlive && pend && pend.period) {
        const rule = PERIOD_RULES[pend.period];
        if (rule) {
          const base = new Date(args.time || Date.now());
          const p2b = (n) => String(n).padStart(2, '0');
          if (!Number.isNaN(base.getTime())) {
            args.time = `${base.getFullYear()}-${p2b(base.getMonth() + 1)}-${p2b(base.getDate())} ${p2b(rule.anchorHour)}:00`;
            periodTag = pend.period;
            fuzzyTimeFlag = true;
          }
        }
      }















      const HOUR_RE = /(\d{1,2}|[一二两俩仨三四五六七八九十]{1,3})\s*[点時时]|\d{1,2}\s*[:：]\s*\d{2}/;


      const FLEX_TIME_RE = /(时间未定|未定|可商议|待定|再议|另行商定|不确定|一会儿|一会|现在)/;
      if (!usePending && !autoJoinPick && !quotedJoinPick && !fuzzyTimeFlag && !FLEX_TIME_RE.test(sourceText) && !HOUR_RE.test(sourceText) && !hasBareTime(sourceText)) {
        savePending(ctx, { qq, from: fromP, to: toP, seats: requestedSeats(), period: pendPeriod(sourceText), dayOffset: ownRelativeDay ?? 0, dayBaseTs: ownRelativeDayBaseTs, calendar: ownCalendar, time: args.time || null, ts: Date.now() });
        const ask = `${fromP} → ${toP}，几点出发？用 24 小时制告诉我就行（比如 15:00）～`;
        const said = await replyToUser(ctx, ask, qq);
        return { content: said
          ? '（系统：已直接追问出发时间，并记下了这条行程（用户下一条只补时间也能接上）。你不需要再发任何消息，本轮到此结束。）'
          : `（系统：追问发送失败。请把这句话作为一条消息原样发给用户：${ask}）`, isError: true };
      }

      if (!usePending && !autoJoinPick && !quotedJoinPick && /现在/.test(ownText) && !naturalClocks(ownText).length) {
        args.time = toLocalIso(new Date(messageTs + 30 * 60000)).slice(0, 16).replace('T', ' ');
      }
      let depart = parseTime(args.time, new Date(effectiveRelativeDayBaseTs || messageTs), sourceText);
      if (!depart && !String(args.time || '').trim() && sourceTimeFacts.clocks.length === 1) {
        const clock = sourceTimeFacts.clocks[0];
        const recovered = new Date(messageTs);
        if (effectiveCalendar) recovered.setFullYear(effectiveCalendar.year, effectiveCalendar.month - 1, effectiveCalendar.day);
        recovered.setHours(clock.hour, clock.minute, 0, 0);
        recovered.setDate(recovered.getDate() + (Number(clock.dayOffset) || 0));
        depart = toLocalIso(recovered);
        args.time = depart.slice(0, 16).replace('T', ' ');
      }
      depart ||= hasExplicitTimeRange(sourceText) ? toLocalIso(new Date(messageTs)) : null;



      if (depart && effectiveRelativeDay !== null) {
        const corrected = departOnRelativeDay(depart, effectiveRelativeDay, effectiveRelativeDayBaseTs);
        if (corrected) {
          if (corrected !== depart) {
            console.log(`[carpool] 原文相对日期校正：${depart} → ${corrected}（dayOffset=${effectiveRelativeDay}）`);
          }
          depart = corrected;
          args.time = corrected.slice(0, 16).replace('T', ' ');
        }
      }
      if (depart && !periodTag && effectiveCalendar && (ownRelativeDay === null || effectiveCalendar.kind !== 'relative')) {
        const corrected = departOnCalendarDate(depart, effectiveCalendar);
        if (corrected) {
          depart = corrected;
          args.time = corrected.slice(0, 16).replace('T', ' ');
        }
      }


      let tWinStart = null, tWinEnd = null, tWinLabel = null;
      if (!depart) {
        savePending(ctx, { qq, from: fromP, to: toP, seats: requestedSeats(), period: pendPeriod(sourceText), dayOffset: ownRelativeDay ?? 0, dayBaseTs: ownRelativeDayBaseTs, calendar: ownCalendar, time: args.time || null, ts: Date.now() });
        return replyToUser(ctx, '出发时间没识别准，请补一个时间，例如「明天15:00」～', qq);
      }




      if (usePending && pendAlive && pend.period && !pend.askExact) {
        try {
          const d = new Date(depart);
          const hh = d.getHours();
          const pm = /下午|晚上|傍晚|夜里|夜间|今晚|明晚/.test(pend.period);
          const am = /上午|早上|早晨|凌晨|今早|明早/.test(pend.period);
          let to = hh;
          if (pm && hh < 12) to = hh + 12;
          if (am && hh >= 12) to = hh - 12;
          if (to !== hh) {
            d.setHours(to);
            const p2 = (n) => String(n).padStart(2, '0');
            depart = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}:00`;
            console.log(`[carpool] 按原消息时段(${pend.period})把 ${hh} 点校正为 ${to} 点 → ${depart}`);
          }
        } catch {  }
      }

      const originalClocks = ownTimeFacts.clocks.length ? ownTimeFacts.clocks : messageClocks(ownText);
      if (originalClocks.length === 1) {
        const clock = originalClocks[0];
        const hasPeriodContext = Boolean(periodKeyOfText(ownText) || (usePending && pend?.period));
        const naked12 = !hasPeriodContext && clock.style === 'point' && clock.rawHour >= 1 && clock.rawHour <= 12;
        if (!naked12) {
          let hour = clock.hour;
          if (usePending && pend?.period && !clock.hasPeriod) {
            if (/下午|晚上|傍晚|夜里|夜间|今晚|明晚/.test(pend.period) && hour < 12) hour += 12;
            if (/上午|早上|早晨|凌晨|今早|明早/.test(pend.period) && hour >= 12) hour -= 12;
          }
          const corrected = new Date(depart);
          corrected.setHours(hour, clock.minute, 0, 0);
          corrected.setDate(corrected.getDate() + (Number(clock.dayOffset) || 0));
          depart = toLocalIso(corrected);
          args.time = depart.slice(0, 16).replace('T', ' ');
        }
      }




      let tzNote = '';
      try {


        const tz = detectTimeZone(ownText || sourceText);
        if (tz) {
          const before = depart;
          const after = convertToBeijing(depart, tz);
          if (after && after !== before) {
            depart = after;


            tzNote = `（按${tz.label}理解，相当于 ${fmtTime(depart)}）`;
            console.log(`[carpool] 时区换算 ${tz.label}: ${before} → ${after}`);
          }
        }
      } catch {  }


      {
        const ambiguityText = usePending && pend?.askDate && pend?.bareText ? pend.bareText : String(sourceText || '');
        const shouldCheck = !quotedJoinPick && !periodKeyOfText(ambiguityText) && !FLEX_TIME_RE.test(ambiguityText)
          && !hasExplicitTimeRange(ambiguityText)
          && (!usePending || Boolean(pend?.askDate && pend?.bareText));
        const hours = shouldCheck
          ? naturalClocks(ambiguityText).filter((clock) => !clock.hasPeriod)
          : [];
        if (hours.length === 1) {
          const clock = hours[0];
          const h = clock.rawHour;
          const minute = clock.minute;
          if (h >= 1 && h <= 12) {
            const original = parseTime(args.time) || depart;
            const base = new Date(original);
            if (!effectiveCalendar) {
              const baseTs = usePending && Number(pend?.ts) > 0 ? Number(pend.ts) : messageTs;
              const sentDay = new Date(baseTs);
              base.setFullYear(sentDay.getFullYear(), sentDay.getMonth(), sentDay.getDate());
            }
            const candidate = (hour) => {
              const d = new Date(base); d.setHours(hour, minute, 0, 0);
              return toLocalIso(d);
            };
            const earlyIso = candidate(h);
            const lateIso = candidate(h + 12);
            const earlyMs = new Date(earlyIso).getTime();
            const lateMs = new Date(lateIso).getTime();
            if (earlyMs + flexMinutes * 60000 > messageTs) {
              depart = earlyIso;
            } else if (lateMs > messageTs) {
              depart = lateIso;
            } else {
              depart = earlyIso;
              args.time = depart.slice(0, 16).replace('T', ' ');
            }
          }
        }
      }



      const joinTimeTemplate = quotedJoinPick ? quotedJoinTemplate : (autoJoinPick ? autoJoinTemplate : null);
      const joinHasOwnTime = TIME_EXPR_RE.test(ownText) || hasBareTime(ownText);
      if (joinTimeTemplate && !joinHasOwnTime) {
        depart = String(joinTimeTemplate.depart_at);
        periodTag = joinTimeTemplate.time_period || null;
        fuzzyTimeFlag = Boolean(periodTag);
        args.time = depart.slice(0, 16).replace('T', ' ');
      }
      if (/一会儿|一会/.test(ownText) && originalClocks.length === 0) {
        depart = toLocalIso(new Date(messageTs + 3600000));
        args.time = depart.slice(0, 16).replace('T', ' ');
      }
      const effectivePeriod = periodTag || (fuzzyTimeFlag ? '全天' : null);
      let tripWindowsToSave = [];
      {

        const inheritJoinTime = Boolean(joinTimeTemplate && !joinHasOwnTime);
        const explicitRange = !inheritJoinTime && hasExplicitTimeRange(sourceText);
        const rangeBase = explicitRange && effectiveRelativeDay === null && !effectiveCalendar
          ? toLocalIso(new Date(messageTs)) : depart;
        const win = buildTimeWindow(rangeBase, inheritJoinTime ? '' : sourceText, effectivePeriod, flexMinutes, messageTs);
        if (explicitRange && win.end) {
          depart = toLocalIso(new Date(win.end));
          args.time = depart.slice(0, 16).replace('T', ' ');
        }
        tWinStart = win.start; tWinEnd = win.end; tWinLabel = win.label;
        if (inheritJoinTime) {
          tWinStart = joinTimeTemplate.time_start || tWinStart;
          tWinEnd = joinTimeTemplate.time_end || tWinEnd;
          tWinLabel = joinTimeTemplate.time_label || tWinLabel;
        }
        tripWindowsToSave = [{
          depart_at: depart, time_period: effectivePeriod,
          time_start: tWinStart, time_end: tWinEnd, time_label: tWinLabel
        }];

        if (!quotedJoinPick && !autoJoinPick) {
          const alternatives = alternativeTimeWindows(ownText, depart, messageTs, flexMinutes);
          if (alternatives.length > 1) {
            tripWindowsToSave = alternatives;
            depart = alternatives[0].depart_at;
            periodTag = alternatives[0].time_period || null;
            tWinStart = alternatives[0].time_start;
            tWinEnd = alternatives[0].time_end;
            tWinLabel = alternatives[0].time_label;
          }
        }
      }







      const askedAt = messageTs;
      const windowEndMs = (window) => Date.parse(window.time_end)
        || Date.parse(window.depart_at) + flexMinutes * 60000;
      if (tripWindowsToSave.length > 1) {
        const future = tripWindowsToSave.filter((w) => windowEndMs(w) > askedAt);
        if (future.length && future.length !== tripWindowsToSave.length) {
          tripWindowsToSave = future;
          depart = future[0].depart_at;
          periodTag = future[0].time_period || null;
          tWinStart = future[0].time_start;
          tWinEnd = future[0].time_end;
          tWinLabel = future[0].time_label;
        }
      }
      if (!tripWindowsToSave.some((window) => windowEndMs(window) > askedAt)) {
        return replyToUser(ctx, `「${fmtTime(depart)}」整个时间窗口都已经过去了，不能登记。`, owner);
      }


      let seats = usePending && pendSeats > 0
        ? pendSeats
        : requestedSeats();
      let capacity = MAX_PER_ORDER;







      if (/(^|[^0-9])0\s*(?:=|＝|等)\s*[0-9一二两三四五六七八九十]/.test(ownText)) {
        const myOpen0 = listMyTrips(qq).filter((x) => x.status === 'open');
        if (!myOpen0.length) {
          const said = await replyToUser(ctx, '你当前没有待拼的订单，没有需要取消的。', qq);
          return { content: said ? '（系统：已直接回复，本轮结束。）' : '你当前没有待拼的订单，没有需要取消的。' };
        }
        if (myOpen0.length === 1) {
          return cancelWithNotice(ctx, myOpen0[0], qq);
        }
        const lines = myOpen0.map((x) => `· 单号 ${orderNoOf(x)}｜${x.from_place} → ${x.to_place}，${fmtTime(x.depart_at)}`).join('\n');
        const ask0 = `你发了「0=${'x'}」，是要取消订单吧？你有 ${myOpen0.length} 条待拼单，要取消哪一条？\n${lines}\n直接说「取消拼车 单号」就行。`;
        const ok0 = await replyToUser(ctx, ask0, qq);
        return { content: ok0 ? '（系统：已追问要取消哪一单，本轮结束。）' : ask0 };
      }

      const seatsExpr = parseSeatsExpr(ownText);
      if (seatsExpr) {
        seats = seatsExpr.self;
        capacity = seatsExpr.capacity;
      }





      const seatNums = mentionedSeats(ownText);


      if (!usePending && !seatsExpr && !seatNums.size && seats > 1) {
        return { content: `（系统：消息里没有写人数，你却填了 ${seats} 人——这是从聊天记录抄的，禁止。请按原文重新调用；车友未写人数填 1，车主未写人数由工具置 0。）`, isError: true };
      }
      if (seatNums.size && !seatNums.has(seats)) {
        return { content: `（系统：人数对不上——本条消息里写的是 ${[...seatNums].join('/')} 人，你填的是 ${seats}。请严格按消息原文的人数重新调用本工具；未写人数时按车主/车友身份默认值处理。）`, isError: true };
      }




      const duplicate = getDb().prepare(`
        SELECT trips.*, COALESCE(messages.ts, CAST(strftime('%s', trips.created_at) AS INTEGER) * 1000) AS source_ts
        FROM trips LEFT JOIN messages ON messages.mid=trips.msg_mid
        WHERE trips.owner_qq=? AND trips.from_place=? AND trips.to_place=?
          AND (trips.depart_at=? OR EXISTS (
            SELECT 1 FROM trip_windows tw WHERE tw.trip_id=trips.id AND tw.depart_at=?
          ))
          AND trips.seats=? AND COALESCE(trips.capacity, 4)=? AND trips.status='open' AND ${ALIVE_TRIP_SQL}
        ORDER BY source_ts ASC, trips.id ASC LIMIT 1
      `).get(qq, fromP, toP, depart, depart, seats, capacity);
      if (duplicate) {
        return { content: `（系统：同一用户的相同行程已在最早来源群 ${duplicate.chat_id} 登记，订单 ${orderNoOf(duplicate)} 保持有效。本次不重复建单、不回复，建单记录只保留最早有效订单，本轮到此结束。）` };
      }
      const sameItinerary = getDb().prepare(`
        SELECT * FROM trips
        WHERE owner_qq=? AND from_place=? AND to_place=? AND depart_at=? AND status='open' AND ${ALIVE_TRIP_SQL}
        ORDER BY id DESC LIMIT 1
      `).get(qq, fromP, toP, depart);
      if (sameItinerary && (seatsExpr || seatNums.size)
        && (Number(sameItinerary.seats) !== Number(seats) || Number(sameItinerary.capacity ?? 4) !== Number(capacity))) {
        const modifyArgs = { user_qq: qq, ref: orderNoOf(sameItinerary), seats };
        if (seatsExpr) modifyArgs.capacity = seatsExpr.capacity;
        return toolImplementations.get('carpool_reschedule').execute(ctx, modifyArgs);
      }

      ensureUser(qq);
      const trip = createTrip({
        owner_qq: qq,
        role,
        chat_id: ctx.kind === 'group' ? String(ctx.chatId) : `private:${String(ctx.chatId)}`,
        from_place: fromP,
        to_place: toP,
        depart_at: depart,
        flex_min: flexMinutes,
        seats,
        capacity,
        note: args.note ? String(args.note).slice(0, 120) : null,
        source_text: ownText,
        time_period: periodTag || (fuzzyTimeFlag ? '全天' : null),
        time_start: tWinStart, time_end: tWinEnd, time_label: tWinLabel,
        windows: tripWindowsToSave,
        msg_mid: resolveTriggerMid(ctx, qq)
      });





      try { PENDING.delete(pendingKey(ctx, qq)); } catch {  }





      const joined = quotedJoinPick ? { others: quotedTarget.others, quoted: true } : await pickJoinTarget(ctx, trip);
      if (joined) {
        const r = await applyJoin(ctx, trip, joined);
        if (!r.error) {
          ctx.session.__carpoolOutcome = `已自动合并至订单 ${orderNoOf(trip)}，本单共 ${r.total} 人。`;
          ctx.session.__carpoolReceipt = r.plainText;
          if (r.suppressed) {
            return { content: `（系统：已自动合并同路车友，共 ${r.total} 人；来源群为静默采集群，不发送任何群消息。）`, silent: true };
          }
          if (r.sent) {
            return { content: `（系统：拼车成功通知已发送并@了所有人，共 ${r.total} 人。**本轮若还有其他人也发了拼车需求，请对每个人各调一次本工具**，全部处理完再结束，不要复述。）` };
          }
          return { content: `${r.plainText}（请把这段文字作为一条消息原样发给用户）` };
        }
      }


      trip.order_no = allocateOrderNo();
      setTripOrderNo(trip.id, trip.order_no);
















      const seatNoteMembers = (() => { try { return getOrderMembers(trip) || [trip]; } catch { return [trip]; } })();
      const seatNoteAgg = orderAgg(seatNoteMembers);
      const groupSeats = seatNoteAgg.total;




      const isFullOrder = seatNoteAgg.wait <= 0;
      const fullLine = isFullOrder ? '本单已满员，暂不能再加人。' : '';
      const tempChatHint = groupSeats >= 2 ? HINT_TEMP_CHAT : '';





      let joinFullNote = '';
      if (quotedText) {
        for (const c of getRouteClusters(trip.from_place, trip.to_place)) {
          const others = c.members.filter((m) => m.id !== trip.id);
          if (!others.length) continue;
          const seatsSum = others.reduce((s, m) => s + (m.seats || 1), 0);
          const cap = orderAgg([...others, trip]).cap;
          if (seatsSum + trip.seats <= cap) continue;
          const dt = Math.abs(new Date(c.displayDepart).getTime() - new Date(trip.depart_at).getTime()) / 60000;
          const flex = Math.max(trip.flex_min || 15, 15);
          if (dt > flex) continue;
          joinFullNote = `你要加入的那一单位置不够（已有 ${seatsSum} 人，加上你 ${trip.seats} 人会超过本单 ${cap} 人上限）。`;
          break;
        }
      }


      const lead = joinFullNote ? `${joinFullNote}${fullLine}` : fullLine;

      const flexibleTime = fuzzyTimeFlag || /(时间未定|未定|可商议|待定|再议|另行商定|不确定)/.test(sourceText);


      const _memNow = (() => { try { return getOrderMembers(trip) || [trip]; } catch { return [trip]; } })();
      const windowsText = orderWindowsText(_memNow) || fmtTime(trip.depart_at);
      const isRangeLabel = Boolean(tWinLabel && /-/.test(String(tWinLabel)));
      const negotiableTime = !periodTag && sourceTimeFacts.negotiable && sourceTimeFacts.hasPreciseTime;
      const timeLabel = periodTag
        ? (sourceTimeFacts.negotiable ? windowsText : `${windowsText}（该时段内均可，具体时间请同行商定）`)
        : negotiableTime ? windowsText
        : (flexibleTime && _memNow.length === 1
          ? `${fmtTime(trip.depart_at)}（时间未定可商议，暂按此时间挂牌，可随时改）`
          : ((_memNow.length > 1 || isRangeLabel) ? windowsText : `${windowsText} 出发`));






      const otherBits = [];

      {
        let mem0 = [trip];
        try { mem0 = getOrderMembers(trip) || [trip]; } catch {  }
        const agg0 = orderAgg(mem0);
        const cap0 = agg0.cap, left0 = agg0.wait;
        otherBits.push(left0 > 0
          ? `本单已拼 ${agg0.total} 人，还可拼 ${left0} 人`
          : `本单已拼 ${agg0.total} 人，已满员`);
      }
      if (tzNote) otherBits.push(String(tzNote).replace(/^（|）$/g, ''));
      if (lead) otherBits.push(String(lead).replace(/\n/g, ' '));
      otherBits.push(role === 'driver'
        ? '你是本单车主，请留意车友加入通知，并提前与同行车友确认行程。'
        : '你是这单的发起人，请先自行联系司机/车主确认行程。');
      if (tempChatHint) otherBits.push(tempChatHint);
      ctx.session.__carpoolOutcome = `已创建新订单 ${orderNo(trip)}，当前未与其他用户拼成。`;
      ctx.session.__carpoolReceipt = [
        '✅ 已登记',
        `地点：${fromP} → ${toP}`,
        `时间：${timeLabel}`,
        `单号：${orderNo(trip)}`,
        ...otherBits
      ].filter((line) => String(line || '').trim()).join('\n');

      return {
        content: `（系统：订单 ${orderNo(trip)} 已登记，当前未与其他用户拼成。按规则不回复本条申请；后续成功拼成时再通知。）`,
        silent: true
      };
    }
  };
  const executePublish = publishTool.execute;
  publishTool.execute = async (ctx, args) => {
    const snapshot = carpoolPublishSnapshot(ctx, resolveOwner(ctx, args?.user_qq));
    const result = await executePublish(ctx, args ?? {});
    if (isDuplicateCarpoolResult(result)) await forwardDuplicateCarpoolDemand(ctx, snapshot?.entry, result);
    else await reportUnhandledCarpoolPublish(ctx, snapshot, result);
    if (!ctx.session?.__carpoolMultiDemand && (result.silent || /拼车成功/.test(String(result.content || '')))) {
      await forwardRegisteredCarpoolDemand(ctx, snapshot?.entry, {
        outcome: ctx.session?.__carpoolOutcome,
        receipt: ctx.session?.__carpoolReceipt
      });
    }
    return result;
  };
  api.registerTool({
    ...publishTool,
    async execute(ctx, args) {
      if (!Array.isArray(args?.requests)) return publishTool.execute(ctx, args ?? {});
      const requests = args.requests;
      if (!requests.length) return { content: 'requests 不能为空；请逐条填写本条消息中的独立拼车需求。', isError: true };

      const owner = resolveOwner(ctx, args.user_qq);
      const ownText = ownerOwnText(ctx, owner);
      const batchSnapshot = carpoolPublishSnapshot(ctx, owner);
      const prepared = [];
      for (let i = 0; i < requests.length; i++) {
        const item = requests[i];
        if (!item || typeof item !== 'object' || Array.isArray(item) || Array.isArray(item.requests)) {
          return { content: `第 ${i + 1} 条需求格式不正确；每项只能是一组独立的拼车参数。`, isError: true };
        }
        if (item.user_qq != null && String(item.user_qq) !== owner) {
          return { content: '一次批量发布只能处理同一发布者；多人同批时请分别调用本工具。', isError: true };
        }
        const sourceText = withoutReplyBlocks(item.source_text);
        if (!sourceText || !ownText.includes(sourceText)) {
          return {
            content: `第 ${i + 1} 条 source_text 必须是发布者本条消息中对应需求的逐字片段，不能概括或引用其他消息。请修正后重新调用；本次尚未建单。`,
            isError: true
          };
        }
        const trigger = (ctx.session?.trigger || []).map((entry) =>
          String(entry?.senderId || '') === owner ? { ...entry, text: sourceText } : entry);
        const itemArgs = { ...item, user_qq: owner };
        delete itemArgs.source_text;
        delete itemArgs.requests;
        prepared.push({
          ctx: {
            ...ctx,
            session: {
              ...ctx.session,
              trigger,
              __carpoolMultiDemand: true,
              __replyBatchKey: null,
              __replyBatchSent: false,
              __repliedQQs: new Set()
            }
          },
          args: itemArgs
        });
      }

      const results = [];
      for (const item of prepared) results.push(await publishTool.execute(item.ctx, item.args));
      if (results.some((result) => result.silent || /拼车成功/.test(String(result.content || '')))) {
        await forwardRegisteredCarpoolDemand(ctx, batchSnapshot?.entry, {
          items: prepared.map((item) => ({
            outcome: item.ctx.session?.__carpoolOutcome || '未成功建单',
            receipt: item.ctx.session?.__carpoolReceipt || '（未生成订单回执）'
          }))
        });
      }
      const details = results.map((result, i) => `需求 ${i + 1}：${String(result?.content || '')}`).join('\n');
      const failed = results.some((result) => result?.isError);
      return {
        content: `（系统：已按原文顺序逐条处理 ${results.length} 条独立拼车需求，各条通知均沿用既有格式；不得合并、复述或追加收尾。）\n${details}`,
        ...(failed ? { isError: true } : {})
      };
    }
  });


  api.registerTool({
    id: 'carpool_list',
    name: '查询拼车',
    description: '仅查看当前消息发送者本人的拼车订单和状态，可按出发地、目的地、time_from/time_to 筛选。绝不返回其他用户订单，也不输出权限提示。无条件查询先尝试撮合本人待拼单，再展示本人订单。',
    category: 'utility',
    parameters: {
      type: 'object',
      properties: {
        from_place: { type: 'string', description: '出发地（可空，支持学校等别名）' },
        to_place: { type: 'string', description: '目的地（可空，支持学校等别名）' },
        time_from: { type: 'string', description: '起始时间，可空，如 2026-11-04 08:00 或 2026-11-04' },
        time_to: { type: 'string', description: '截止时间，可空，如 2026-11-04 12:00；仅日期时含当天至 23:59' },
        view_only: { type: 'boolean', description: '仅查看本人订单，不触发自动撮合' },
        user_qq: { type: 'string', description: '查询者 QQ（触发这条消息的 senderId）。批次里有多人消息时必填' }
      }
    },
    async execute(ctx, args) {
      const owner = resolveOwner(ctx, args?.user_qq);
      const fp = args.from_place ? normalizePlace(gateToSchool(String(args.from_place).trim())) || String(args.from_place).trim() : null;
      const tp = args.to_place ? normalizePlace(gateToSchool(String(args.to_place).trim())) || String(args.to_place).trim() : null;
      const rawFromTime = String(args?.time_from || '').trim();
      const rawToTime = String(args?.time_to || '').trim();
      const parseBound = (raw, endOfDay = false, reference = null) => {
        if (!raw) return null;
        const text = String(raw).trim();
        const full = parseTime(text);
        if (full) return Date.parse(full);
        let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(text);
        if (m) {
          const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
          d.setHours(endOfDay ? 23 : 0, endOfDay ? 59 : 0, 0, 0);
          return d.getTime();
        }
        m = /^(\d{1,2})[-/.](\d{1,2})$/.exec(text);
        if (m) {
          const d = reference ? new Date(reference) : new Date();
          d.setMonth(Number(m[1]) - 1, Number(m[2]));
          d.setHours(endOfDay ? 23 : 0, endOfDay ? 59 : 0, 0, 0);
          return d.getTime();
        }
        m = /^(\d{1,2})[:：](\d{2})$/.exec(text);
        if (m) {
          const d = reference ? new Date(reference) : new Date();
          d.setHours(Number(m[1]), Number(m[2]), 0, 0);
          return d.getTime();
        }
        const parsed = Date.parse(text);
        return Number.isFinite(parsed) ? parsed : null;
      };
      const fromMs = rawFromTime ? parseBound(rawFromTime, false) : null;
      const toMs = rawToTime ? parseBound(rawToTime, true, fromMs) : null;
      if ((rawFromTime && fromMs === null) || (rawToTime && toMs === null) || (fromMs !== null && toMs !== null && toMs < fromMs)) {
        return replyToUser(ctx, '查询时间范围格式不正确，请使用「2026-11-04 08:00」或「2026-11-04」这样的时间。', owner);
      }
      const viewOnly = args?.view_only === true || args?.view_only === 'true' || Boolean(fp || tp || rawFromTime || rawToTime);

      if (!viewOnly) {
        try {
          const mineOpen = listMyTrips(String(owner)).filter((x) => x.status === 'open');
          for (const t of mineOpen) {
            const target = await pickJoinTarget(ctx, t);
            if (!target) continue;
            const r = await applyJoin(ctx, t, target);
            if (r.error) continue;
            if (r.suppressed) return { content: `（系统：已自动合并同路车友，共 ${r.total} 人；静默采集群不发送消息。）`, silent: true };
            return { content: r.sent
              ? `（系统：已自动撮合并发出成行通知（单号 ${orderNoOf(t)}，共 ${r.total} 人），本轮到此结束。你不需要再发任何消息。）`
              : `${r.plainText}（请把这段文字作为一条消息原样发给用户）` };
          }
        } catch (e) {
          console.warn('[carpool] 查询即撮合失败，降级为普通查询:', e?.message ?? e);
        }
      }

      const mine = isVirtualPrivate(ctx)
        ? getDb().prepare('SELECT * FROM trips ORDER BY id DESC').all()
        : listMyTrips(String(owner));
      const filtered = mine.filter((trip) => {
        if (fp && trip.from_place !== fp) return false;
        if (tp && trip.to_place !== tp) return false;
        if (fromMs === null && toMs === null) return true;
        return tripWindows(trip).some((window) => {
          const range = tripWindow({ ...trip, ...window }, trip.flex_min);
          return range && (fromMs === null || range[1] >= fromMs) && (toMs === null || range[0] <= toMs);
        });
      });
      return fp || tp || rawFromTime || rawToTime
        ? replyWithOwnTrips(ctx, owner, filtered)
        : replyWithOwnTrips(ctx, owner);
    }
  });


  api.registerTool({
    id: 'carpool_reschedule',
    name: '修改拼车订单',
    description: '修改已有拼车订单的**出发时间**、**人数**或**起终点**。'
      + '改时间：「把单子推迟一小时」「往后推半小时」「提前 20 分钟」「改到晚上 8 点」。'
      + '改人数：「改成 2=2」「2=1」「修改同行人数」「改一下人数上限」「一等二」→ 传 seats（我方人数）和/或 capacity（本单上限）。'
      + '更正地点：「识别错了出发地是大工盘锦校区」「目的地改成营口万达」。更正信息绝不要取消重发。'
      + '工具也会自己从原文解析「A=B / A等B」和地点更正；引用原始订单或机器人回执时会精准修改被引用订单。'
      + '参数：ref（单号，可空=他自己最近一条待拼单）；delta_minutes（推迟为正、提前为负，单位分钟）；'
      + 'time（可选，直接指定新时间，优先于 delta_minutes）；user_qq（触发消息的 senderId）。'
      + '工具会自行从消息原文里解析「推迟/提前 X 小时/半小时」，所以 delta_minutes 填不准也没关系。',
    category: 'utility',
    parameters: { type: 'object', properties: {
      ref: { type: 'string', description: '单号（如 1019-11），可空' },
      delta_minutes: { type: 'integer', description: '推迟为正数、提前为负数（分钟）' },
      time: { type: 'string', description: '可选：直接指定新出发时间（YYYY-MM-DD HH:MM）' },
      seats: { type: 'integer', description: '改人数时必填：我方人数（「2=2」→ 2）' },
      capacity: { type: 'integer', description: '改上限时可选：本单最多几人（「1=2」→ 3）；不填则按 seats+等人数推算' },
      user_qq: { type: 'string', description: '触发消息的 senderId' }
    } },
    async execute(ctx, args) {

      try { ledgerSync(ctx); ledgerFinish(ctx); } catch {  }

      const owner = String(resolveOwner(ctx, args?.user_qq));
      const sourceText = ownerTriggerText(ctx, owner);
      const modifyText = ownerOwnText(ctx, owner) || withoutReplyBlocks(sourceText);
      const expr2 = parseSeatsExpr(modifyText);
      const routeFix = routeCorrection(modifyText);





      const isModifyReq = /(改|修改|调整|推迟|提前|延后|往后|人数|上限|几个人|同行|取消|出发地|目的地|起点|终点|等\s*[0-9一二两三四五六七八九十])/
        .test(sourceText) || Boolean(expr2 || routeFix.fromPlace || routeFix.toPlace)
        || args?.ref || args?.seats != null || args?.capacity != null
        || args?.delta_minutes != null || String(args?.time || '').trim();
      if (!isModifyReq) {
        return { content: '（系统：这句话不是在改拼车单，**不要回复、不要调用任何工具**，直接结束本轮。）' };
      }

      let trip = null;
      const ref = String(args?.ref || '').trim();
      if (ref) {
        const target = findTripByAnyRef(ref);
        if (!target) return replyToUser(ctx, '没有找到你本人参与的这条订单。', owner);
        const mine = getOrderMembers(target).find((member) => String(member.owner_qq) === owner) || null;
        if (mine) trip = mine;
        else if (isVirtualPrivate(ctx)) trip = target;
        else return replyToUser(ctx, '只能操作你本人参与的订单。', owner);
      }
      const quotedResolution = !trip && !ref
        ? resolveQuotedOrder(ctx, owner)
        : { target: null, ambiguous: false, mid: null };
      if (quotedResolution.mid) {
        trip = quotedResolution.target?.others?.find((member) => String(member.owner_qq) === owner) || null;
        if (!trip && isVirtualPrivate(ctx)) {
          trip = quotedResolution.target?.others?.find((member) => String(member.msg_mid) === String(quotedResolution.mid))
            || quotedResolution.target?.head || null;
        }
        if (!trip) return replyToUser(ctx, '只能操作你本人参与的订单。', owner);
      }
      if (!trip) {
        const mineRows = listMyTrips(owner).filter((row) => row.status === 'open');
        if (mineRows.length) {
          const pick = mineRows[0];
          try { trip = getOrderMembers(pick).find((member) => String(member.owner_qq) === owner) || pick; } catch { trip = pick; }
        }
      }
      if (!trip) {
        return replyToUser(ctx, '你当前没有待拼的订单，没有可以修改的单子。', owner);
      }
      if (!isVirtualPrivate(ctx) && String(trip.owner_qq) !== owner) {
        return replyToUser(ctx, '只能操作你本人参与的订单。', owner);
      }
      if (trip.status !== 'open') {
        return replyToUser(ctx, `单号 ${orderNoOf(trip)} 已经取消或结束了，不能修改。`, owner);
      }

      if (/(不加人|别加人|不再加人|不招了|人够了|人齐了|够人了)/.test(sourceText) && !/(取消|退单|退出|不拼了)/.test(sourceText)) {
        const targets = getOrderMembers(trip).filter((member) => member.status === 'open');
        if (targets.length) {
          const total = targets.reduce((sum, member) => sum + (Number(member.seats) || 1), 0);
          const db = getDb();
          for (const member of targets) db.prepare("UPDATE trips SET capacity=? WHERE id=? AND status='open'").run(total, member.id);
          const msg = `✅ 已停止加人：单号 ${orderNoOf(targets[0])} 本单 ${total} 人，已满。`;
          const sent = await sendOrderUpdate(ctx, targets, msg);
          return { content: sent ? '（系统：已停止加人并回复本人，本轮结束。）' : msg };
        }
      }

      const members = (() => { try { return getOrderMembers(trip); } catch { return [trip]; } })();
      const me = members.find((m) => String(m.owner_qq) === String(owner)) || trip;
      const orderStartTime = Math.max(...members.map((m) => latestTripMs(m)));
      if (Number.isFinite(orderStartTime) && Date.now() >= orderStartTime) {
        return replyToUser(ctx, `这条行程（单号 ${orderNoOf(trip)}）已经到出发时间了，不能改。`, owner);
      }

      if (routeFix.fromPlace || routeFix.toPlace) {
        const fromP = routeFix.fromPlace ? normalizePlace(gateToSchool(routeFix.fromPlace)) : me.from_place;
        const toP = routeFix.toPlace ? normalizePlace(gateToSchool(routeFix.toPlace)) : me.to_place;
        if (!fromP || !toP) return replyToUser(ctx, '更正后的地点暂不在支持范围，请重新说一下出发地或目的地。', owner);
        if (fromP === toP) return replyToUser(ctx, '出发地和目的地不能一样，请重新说一次～', owner);
        const updated = getDb().prepare("UPDATE trips SET from_place=?, to_place=? WHERE id=? AND owner_qq=? AND status='open'")
          .run(fromP, toP, me.id, me.owner_qq);
        if (updated.changes !== 1) return replyToUser(ctx, '只能操作你本人参与且仍有效的订单。', owner);
        const changedMe = { ...me, from_place: fromP, to_place: toP };
        const after = members.map((m) => m.id === me.id ? changedMe : m);
        const agg = orderAgg(after);
        const card = [
          '✏️ 已修改',
          `地点：${fromP} → ${toP}`,
          `时间：${orderWindowsText(after) || fmtTime(me.depart_at)}`,
          `单号：${orderNoOf(me)}`,
          agg.wait > 0 ? `本单已拼 ${agg.total} 人，还可拼 ${agg.wait} 人` : `本单已拼 ${agg.total} 人，已满员`
        ].join('\n');
        if (after.length <= 1) return replyToUser(ctx, card, owner);
        await sendOrderUpdate(ctx, after, card);
        return { content: '（系统：已更正地点并通知订单相关群。你不需要再发任何消息，本轮到此结束。）' };
      }


      const orderTime = new Date(me.depart_at).getTime();


      const wantsSeats = /(人数|上限|几个人|同行)/.test(sourceText) || args?.seats != null || args?.capacity != null;
      const explicitCapacity = Boolean(expr2)
        || /(?:上限|容量|可接受总人数|最多(?:坐|可坐|接受|容纳)?)[^，。；\n]{0,10}(?:\d{1,2}|[一二两三四五六七八九十])\s*(?:个?人|位)?/.test(modifyText)
        || /(?:\d{1,2}|[一二两三四五六七八九十])\s*(?:个?人|位)?\s*(?:上限|容量)/.test(modifyText);
      if (wantsSeats || expr2) {
        let newSeats = expr2 ? expr2.self : Number(args?.seats);
        let newCap = expr2 ? expr2.capacity : Number(args?.capacity);
        const curSeats = Number(me.seats) || 1;
        const curCap = Number(me.capacity) || MAX_PER_ORDER;

        if (!explicitCapacity) newCap = curCap;
        if (!Number.isFinite(newSeats) || newSeats < 1) newSeats = curSeats;
        newSeats = Math.min(MAX_PER_ORDER, Math.max(1, Math.round(newSeats)));
        if (!Number.isFinite(newCap) || newCap < 1) newCap = Math.max(curCap, newSeats);
        newCap = Math.min(MAX_PER_ORDER, Math.max(newSeats, Math.round(newCap)));


        const changedMe = { ...me, seats: newSeats, capacity: newCap };
        const after = members.map((m) => m.id === me.id ? changedMe : m);
        const agg = orderAgg(after);
        const noS = orderNoOf(me);
        const others = members.filter((m) => m.id !== me.id);


        if (agg.total > agg.cap) {
          let nt = null;
          try {
            nt = splitTripToNewOrder(me, { seats: newSeats, capacity: newCap });
          } catch (e) {
            return replyToUser(ctx, `改人数失败：${e?.message || e}`, owner);
          }
          const newNo = nt.order_no;
          const oldAgg = others.length ? orderAgg(others) : { total: 0, cap: MAX_PER_ORDER, wait: MAX_PER_ORDER };
          const leaveLines = [
            `📤 成员变动`,
            `地点：${me.from_place} → ${me.to_place}`,
            `时间：${orderWindowsText(others) || fmtTime(me.depart_at)}`,
            `单号：${noS}`,
            oldAgg.wait > 0 ? `本单已拼 ${oldAgg.total} 人，还可拼 ${oldAgg.wait} 人` : `本单已拼 ${oldAgg.total} 人，已满员`
          ];
          if (others.length) {
            await sendOrderUpdate(ctx, members, leaveLines.join('\n') + `\n有成员改人数后退出本单，转入新单 ${newNo}`);
          }
          const mine = [
            `✏️ 已修改`,
            `地点：${nt.from_place} → ${nt.to_place}`,
            `时间：${orderWindowsText([nt]) || fmtTime(nt.depart_at)}`,
            `单号：${newNo}`,
            newCap - newSeats > 0 ? `本单已拼 ${newSeats} 人，还可拼 ${newCap - newSeats} 人` : `本单已拼 ${newSeats} 人，已满员`,
            `已退出原单 ${noS}，并为你另开一单`
          ].join('\n');
          return replyToUser(ctx, mine, owner);
        }

        const updated = getDb().prepare('UPDATE trips SET seats=?, capacity=? WHERE id=? AND owner_qq=? AND status=\'open\'')
          .run(newSeats, newCap, me.id, me.owner_qq);
        if (updated.changes !== 1) return replyToUser(ctx, '只能操作你本人参与且仍有效的订单。', owner);
        const card = [
          `✏️ 已修改`,
          `地点：${me.from_place} → ${me.to_place}`,
          `时间：${orderWindowsText(after) || fmtTime(me.depart_at)}`,
          `单号：${noS}`,
          agg.wait > 0 ? `本单已拼 ${agg.total} 人，还可拼 ${agg.wait} 人` : `本单已拼 ${agg.total} 人，已满员`
        ];
        const cardText = card.join('\n');
        if (after.length <= 1) {
          const okOne = await replyToUser(ctx, cardText, owner);
          return { content: okOne
            ? '（系统：已直接回复本人，本轮结束。）'
            : `${cardText}（请把这段文字原样发给用户）` };
        }
        await sendOrderUpdate(ctx, after, cardText);
        return { content: '（系统：已修改人数并通知订单相关群。你不需要再发任何消息，本轮到此结束。）' };
      }


      const CN = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 半: 0.5 };
      const num = (s) => (CN[s] != null ? CN[s] : Number(s));
      let deltaMin = null;
      const mHour = /(推迟|延后|往后推|往后拖|改晚|晚)\s*([0-9一二两三四五六七八九十半]+|\.5)?\s*个?\s*(半)?\s*小时/.exec(sourceText)
        || /(提前|提早|改早|早)\s*([0-9一二两三四五六七八九十半]+|\.5)?\s*个?\s*(半)?\s*小时/.exec(sourceText);
      if (mHour) {
        const sign = /^(推迟|延后|往后推|往后拖|改晚|晚)$/.test(mHour[1]) ? 1 : -1;
        const base = mHour[2] ? num(mHour[2]) : (mHour[3] ? 0.5 : 1);
        deltaMin = sign * Math.round((base + (mHour[3] && mHour[2] ? 0.5 : 0)) * 60);
      }
      if (deltaMin == null) {
        const mMin = /(推迟|延后|往后推|晚|提前|提早|早)\s*([0-9一二两三四五六七八九十]+)\s*分钟/.exec(sourceText);
        if (mMin) {
          const sign = /^(推迟|延后|往后推|晚)$/.test(mMin[1]) ? 1 : -1;
          deltaMin = sign * Number(num(mMin[2]));
        }
      }
      if (deltaMin == null && Number.isFinite(Number(args?.delta_minutes))) deltaMin = Math.round(Number(args.delta_minutes));
      if (deltaMin == null && /半小时/.test(sourceText)) deltaMin = /提前/.test(sourceText) ? -30 : 30;

      let newMs = null;
      if (deltaMin != null && deltaMin !== 0) {
        newMs = orderTime + deltaMin * 60000;
      } else if (String(args?.time || '').trim()) {
        const p = parseNaturalTime(String(args.time).trim(), ownerTriggerTs(ctx, owner), modifyText);
        if (p) newMs = new Date(p).getTime();
      }
      if (!Number.isFinite(newMs)) {
        return replyToUser(ctx, `没太看懂要改多少。直接说「推迟一小时」或「改到晚上 8 点」就行～`, owner);
      }
      const newIso = toLocalIso(new Date(newMs));
      const newWin = buildTimeWindow(newIso, me.note || '', null, me.flex_min);
      if (Date.parse(newWin.end) <= Date.now()) {
        return replyToUser(ctx, `改完后的整个时间窗口都过去了（${fmtTime(new Date(newMs).toISOString())}），不行。请说一个仍有有效时间窗口的出发时间。`, owner);
      }
      const changedMe = {
        ...me,
        depart_at: newIso,
        time_period: null,
        time_start: newWin.start,
        time_end: newWin.end,
        time_label: newWin.label,
        msg_mid: null
      };
      const others = members.filter((m) => m.id !== me.id);


      const overlapsSomeone = bestJoinTime(changedMe, others, {
        useStoredWindows: false,
        enforceExactFlex: false
      }).allowed;
      let effectiveMe = changedMe;

      if (others.length && !overlapsSomeone) {
        let nt;
        try {
          nt = splitTripToNewOrder(me, {
            depart_at: changedMe.depart_at,
            time_period: null,
            time_start: changedMe.time_start,
            time_end: changedMe.time_end,
            time_label: changedMe.time_label,
            msg_mid: null
          });
        } catch (e) {
          return replyToUser(ctx, `改时间失败：${e?.message || e}`, owner);
        }
        effectiveMe = nt;

        const oldAgg = orderAgg(others);
        const leaveCard = [
          '📤 成员变动',
          `地点：${me.from_place} → ${me.to_place}`,
          `时间：${orderWindowsText(others) || fmtTime(me.depart_at)}`,
          `单号：${orderNoOf(me)}`,
          oldAgg.wait > 0 ? `本单已拼 ${oldAgg.total} 人，还可拼 ${oldAgg.wait} 人` : `本单已拼 ${oldAgg.total} 人，已满员`,
          `有成员改到 ${fmtTime(newIso)}，与原单时间无重合，已退出本单`
        ].join('\n');
        await sendOrderUpdate(ctx, members, leaveCard);


        const target = await pickJoinTarget(ctx, nt);
        if (target) {
          const r = await applyJoin(ctx, nt, target);
          if (!r.error && r.sent) {
            return { content: '（系统：时间无重合，已退出原单并并入其他同路订单，已发通知。本轮结束。）' };
          }
          if (r.error) return replyToUser(ctx, `已退出原单，但加入其他订单失败：${r.error}。新单号 ${orderNoOf(nt)}。`, owner);
        }
        const aggNew = orderAgg([nt]);
        const mine = [
          '✏️ 已修改',
          `地点：${nt.from_place} → ${nt.to_place}`,
          `时间：${orderWindowsText([nt]) || fmtTime(nt.depart_at)}`,
          `单号：${orderNoOf(nt)}`,
          aggNew.wait > 0 ? `本单已拼 ${aggNew.total} 人，还可拼 ${aggNew.wait} 人` : `本单已拼 ${aggNew.total} 人，已满员`,
          `已退出原单 ${orderNoOf(me)}，并为你另开一单`
        ].join('\n');
        return replyToUser(ctx, mine, owner);
      }

      try {
        const d = getDb();
        d.exec('BEGIN IMMEDIATE');
        try {
          const updated = d.prepare(`UPDATE trips
            SET depart_at=?, time_label=?, time_start=?, time_end=?, time_period=NULL
            WHERE id=? AND owner_qq=? AND status='open'`)
            .run(newIso, newWin.label, newWin.start, newWin.end, me.id, me.owner_qq);
          if (updated.changes !== 1) throw new Error('原订单已变化，请刷新后重试');

          replaceTripWindows(me.id, [changedMe]);
          d.exec('COMMIT');
        } catch (e) {
          try { d.exec('ROLLBACK'); } catch {  }
          throw e;
        }
      } catch (e) {
        return replyToUser(ctx, `改时间失败：${e?.message || e}`, owner);
      }

      const afterMembers = members.map((m) => m.id === me.id ? effectiveMe : m);
      const agg = orderAgg(afterMembers);
      const card = [
        '✏️ 已修改',
        `地点：${me.from_place} → ${me.to_place}`,
        `时间：${orderWindowsText(afterMembers) || fmtTime(newIso)}`,
        `单号：${orderNoOf(me)}`,
        agg.wait > 0 ? `本单已拼 ${agg.total} 人，还可拼 ${agg.wait} 人` : `本单已拼 ${agg.total} 人，已满员`
      ].join('\n');
      if (afterMembers.length <= 1) return replyToUser(ctx, card, owner);
      const sent = (await sendOrderUpdate(ctx, afterMembers, card)).sent;
      return { content: sent
        ? '（系统：已改时间并通知订单相关群。你不需要再发任何消息，本轮到此结束。）'
        : `${card}（请把这段文字原样发给用户）` };
    }
  });

  api.registerTool({
    id: 'carpool_mine',
    name: '我的拼车',
    description: '查看当前用户自己发布的拼车单（含已匹配、已完成）。用户说「我的拼车」「我发的单」时使用。',
    category: 'utility',
    parameters: { type: 'object', properties: {
      user_qq: { type: 'string', description: '要查询的本人 QQ（触发这条消息的 senderId）。批次里有多人消息时必填' }
    } },
    async execute(ctx, args) {
      const owner = resolveOwner(ctx, args?.user_qq);
      return replyWithOwnTrips(ctx, owner);
    }
  });


  api.registerTool({
    id: 'carpool_cancel',
    name: '取消拼车',
    description: '取消用户自己发布的拼车单。参数：ref 为拼车单号（形如 1016-01，从「我的拼车」或发布回复里查）或订单内部编号；all=true 表示**把他自己的全部待拼单都取消**（用户说「全部取消」「都取消」「全取消」时用）。用户说「取消拼车 1016-01」「取消我的拼车」「取消订单」「退出拼车」「退出订单」「退单」「不拼了」「去不了了」时使用（这些说法都是同一个意思）。**用户没说单号时 ref 必须留空**（工具会自动取消他自己的待拼订单，多条时会列出让他选）；**绝不要拿群聊里看到的别人的单号来填**。',
    category: 'utility',
    parameters: {
      type: 'object',
      properties: { ref: { type: 'string', description: '要取消的拼车单号（如 1016-01）或内部编号（可空，默认最近一条）' },
        all: { type: 'boolean', description: 'true=取消他自己的**全部**待拼单（「全部取消」「都取消」时用）' },
        user_qq: { type: 'string', description: '要取消订单的本人 QQ（触发这条取消消息的 senderId）。批次里有多人消息时必填' } }
    },
    async execute(ctx, args) {


      const S = ctx?.session;
      if (S) {
        S.__cancelTries = (S.__cancelTries || 0) + 1;
        if (S.__cancelTries > 5) {
          return { content: '（系统：本轮取消尝试次数过多，已熔断停止。批量取消属于机器人管理操作，用户没有权限；请调用 carpool_noperm 回复「您暂无权限进行该操作」并结束本轮，不要再调用任何取消工具。）' };
        }
      }
      const owner = String(resolveOwner(ctx, args.user_qq));

      {
        const text = ownerOwnText(ctx, owner) || withoutReplyBlocks(ownerTriggerText(ctx, owner));
        const correctionIntent = /(识别错|理解错|判断错|弄错|写错|更正|纠正|出发地.{0,8}(?:错|应该|改成|改为|是|为)|目的地.{0,8}(?:错|应该|改成|改为|是|为))/.test(text);
        const explicitCancel = /(取消|退单|退出|不去了|不拼了|不要了|不坐了|去不了)/.test(text);
        if (correctionIntent && !explicitCancel) {
          return {
            content: '（系统：用户是在更正订单信息，不是取消订单。绝不要取消或重新建单；请改调 carpool_reschedule，由工具按本人新正文更正原订单。）',
            isError: true
          };
        }
      }




      {
        const txt0 = ownerTriggerText(ctx, owner);
        const wantsStopRecruit = /(不加人|别加人|不再加人|不招了|人够了|人齐了|满了|够人了)/.test(txt0);
        const clearlyCancel = /(取消|退单|退出|不去了|不拼了|不要了|不坐了|去不了)/.test(txt0);
        if (wantsStopRecruit && !clearlyCancel) {
          return { content: '（系统：用户说的是**停止加人**（人满了），不是取消订单 ✗。'
            + '请改调 carpool_reschedule，把上限设为当前人数（seats 填他现在的人数），订单不要取消。）' };
        }
      }

      const ref = String(args.ref ?? args.id ?? '').trim();
      const myOpen = listMyTrips(owner).filter(x => x.status === 'open');
      const refTarget = ref ? findTripByAnyRef(ref) : null;
      const refMine = refTarget
        ? getOrderMembers(refTarget).find((member) => String(member.owner_qq) === owner) || null
        : null;
      if (ref && !refTarget) {
        return replyToUser(ctx, '没有找到你本人参与的这条订单。', owner);
      }
      if (refTarget && !refMine && !isVirtualPrivate(ctx)) {
        return replyToUser(ctx, '只能操作你本人参与的订单。', owner);
      }
      const quotedResolution = !ref
        ? resolveQuotedOrder(ctx, owner)
        : { target: null, ambiguous: false, mid: null };
      const quotedMine = quotedResolution.target?.others?.find((member) => String(member.owner_qq) === owner) || null;
      if (quotedResolution.mid && !quotedMine && !isVirtualPrivate(ctx)) {
        return replyToUser(ctx, '只能操作你本人参与的订单。', owner);
      }

      const allFlag = args.all === true || args.all === 'true' || args.all === 1;
      const textSaysAll = /(全部|全都|都|所有|一次)[^。，]{0,4}取消|取消[^。，]{0,4}(全部|所有|全都)/.test(ownerTriggerText(ctx, owner));
      if (allFlag || (textSaysAll && !ref && !quotedResolution.mid)) {
        if (!myOpen.length) {
          return replyToUser(ctx, '你当前没有待拼的订单，没有需要取消的。', owner);
        }
        const done = [];
        const skipped = [];
        const S2 = ctx?.session;
        if (S2) S2.__batchQuiet = true;
        myOpen.sort((a, b) => String(orderNoOf(a)).localeCompare(String(orderNoOf(b)), 'zh-CN', { numeric: true }));
        for (const row of myOpen) {
          const head = (() => { try { return getOrderMembers(row)[0] || row; } catch { return row; } })();
          const _m2 = (() => { try { return getOrderMembers(row) || [row]; } catch { return [row]; } })();
          const dep = Math.max(latestTripMs(head), ..._m2.map((m) => latestTripMs(m)));
          const _late2 = Number.isFinite(dep) && Date.now() >= dep && (Date.now() - dep) <= 30 * 60000 && _m2.length <= 1;
          if (Number.isFinite(dep) && Date.now() >= dep && !_late2) { skipped.push(orderNoOf(head)); continue; }
          try {
            await cancelWithNotice(ctx, row, owner);
            done.push(orderNoOf(head));
          } catch { skipped.push(orderNoOf(head)); }
        }
        if (S2) { S2.__batchQuiet = false; S2.__repliedAt = undefined; }

        const byNo = (a, b) => String(a).localeCompare(String(b), 'zh-CN', { numeric: true });
        done.sort(byNo);
        skipped.sort(byNo);
        const parts = [];
        if (done.length) parts.push(`已取消 ${done.length} 条：${done.join('、')}`);
        if (skipped.length) parts.push(`${skipped.join('、')} 已过出发时间，按规则不能取消（满 7 天自动删除）`);
        const msg = `✅ 你的订单已处理完：${parts.join('；')}`;
        const sentAll = await replyToUser(ctx, msg, owner);
        return { content: sentAll
          ? '（系统：已把他自己的全部待拼单按规则处理并直接回复。本轮到此结束。）'
          : `${msg}（请把这段文字作为一条消息原样发给用户）` };
      }






      if (ref) {
        if (refMine) return cancelWithNotice(ctx, refMine, owner);
        if (isVirtualPrivate(ctx)) return cancelWithNotice(ctx, refTarget, refTarget.owner_qq);
        return replyToUser(ctx, '只能操作你本人参与的订单。', owner);
      }
      if (quotedResolution.mid) {
        if (quotedMine) return cancelWithNotice(ctx, quotedMine, owner);
        if (isVirtualPrivate(ctx)) {
          const target = quotedResolution.target?.others?.find((member) => String(member.msg_mid) === String(quotedResolution.mid))
            || quotedResolution.target?.head || null;
          if (target) return cancelWithNotice(ctx, target, target.owner_qq);
        }
        return replyToUser(ctx, '只能操作你本人参与的订单。', owner);
      }

      if (!myOpen.length) {
        return replyToUser(ctx, '你现在没有待拼的订单。想发布的话，直接告诉我出发地、目的地和时间就行～', owner);
      }
      if (myOpen.length > 1) {
        const list = myOpen
          .map((x) => `· 单号 ${orderNoOf(x)}｜${x.from_place} → ${x.to_place}，${fmtTime(x.depart_at)}`)
          .join('\n');
        return replyToUser(ctx, `你有 ${myOpen.length} 条待拼订单，要取消哪一条？直接说「取消拼车 单号」，比如：\n${list}`, owner);
      }
      return cancelWithNotice(ctx, myOpen[0], owner);
    }
  });

  const FAULT_REPORT_GROUP_ID = 1000000003;
  api.registerTool({
    id: 'carpool_fault_report',
    name: '故障报修',
    description: '处理白名单群内的报修、故障及机器人无法识别、没有响应等表述，无需用户@机器人。即使用户同时要求修改机器人规则，也优先使用本工具。只有报修概括语时追问具体故障，不转发；已描述具体故障时，将故障原文、QQ用户名、群昵称和原消息时间发送至连小理工作群，再在群内@本人确认已私信项目组管理员。工作群转发失败时不得宣称已报修。',
    category: 'utility',
    parameters: {
      type: 'object',
      properties: {
        user_qq: { type: 'string', description: '报修用户的 senderId' }
      },
      required: ['user_qq']
    },
    async execute(ctx, args) {
      try { ledgerSync(ctx); ledgerFinish(ctx); } catch {  }
      const owner = String(resolveOwner(ctx, args?.user_qq));
      const mine = (ctx.session?.trigger || []).filter((entry) => String(entry?.senderId || '') === owner);
      const entry = mine[mine.length - 1];
      if (ctx.kind !== 'group') {
        return { content: '（系统：故障报修仅在白名单群内处理，本次未转发。）', isError: true };
      }
      const fault = ownerOwnText(ctx, owner).trim();
      if (!hasFaultIntent(fault)) {
        return { content: '（系统：未识别到故障报修意图，本次不予理会。不要回复、不要转发、不要调用其他工具。）', isError: true };
      }
      if (isFaultSummaryOnly(fault)) {
        return replyToUser(ctx, '请描述具体故障，我会转交项目组管理员处理。', owner);
      }

      let info;
      try {
        info = await ctx.onebot.getGroupMemberInfo(Number(ctx.chatId), Number(owner));
      } catch {
        return { content: '（系统：无法取得报修用户的QQ用户名和群昵称，本次未转发，请稍后重试。）', isError: true };
      }
      const fallbackName = String(entry?.senderName || '').trim();
      const username = String(info?.nickname || '').trim() || fallbackName || '未知用户名';
      const groupNickname = String(info?.card || '').trim() || fallbackName || '未设置群昵称';
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
      }).formatToParts(new Date(ownerTriggerTs(ctx, owner)));
      const fields = Object.fromEntries(parts.map((part) => [part.type, part.value]));
      const requestTime = `${fields.year}-${fields.month}-${fields.day} ${fields.hour}:${fields.minute}:${fields.second}`;
      const report = [
        '【故障报修】',
        `故障描述：${fault}`,
        `用户名：${username}`,
        `群昵称：${groupNickname}`,
        `请求时间：${requestTime}`
      ].join('\n');
      try {
        await ctx.onebot.sendSegments('group', FAULT_REPORT_GROUP_ID, [{ type: 'text', data: { text: report } }]);
      } catch {
        return { content: '（系统：报修发送至连小理工作群失败，本次未确认报修。不得在群内宣称已报修，请稍后重试。）', isError: true };
      }
      return replyToUser(ctx, '已报修，已将报修消息私信给本项目组管理员。', owner, { safetyReminder: false });
    }
  });




  api.registerTool({
    id: 'carpool_noperm',
    name: '无权限操作',
    description: '当用户请求操作机器人自身（删除/清空/修改数据库数据、更改机器人规则或功能、要求管理权限）时调用，回复「您暂无权限进行该操作」。这类请求不是违规，**不要用警告工具**。含有报修或故障表述时优先转交故障报修工具，不得用本工具拒绝报修。',
    category: 'utility',
    parameters: {
      type: 'object',
      properties: {
        target_qq: { type: 'string', description: '发起请求的用户 QQ 号' }
      },
      required: ['target_qq']
    },
    async execute(ctx, args) {
      const target = String(args.target_qq || '');
      if (!/^\d+$/.test(target)) return { content: '（系统：target_qq 必须是数字 QQ 号——填消息里该用户的 senderId，请修正后重试。）', isError: true };
      if (hasFaultIntent(ownerOwnText(ctx, target))) {
        return toolImplementations.get('carpool_fault_report').execute(ctx, { user_qq: target });
      }
      const text = '您暂无权限进行该操作。';
      const ok = await sendGroupAt(ctx, [target], text);
      return { content: ok
        ? `（系统：已回复"${text}"。你不需要再发任何消息，本轮到此结束。）`
        : text };
    }
  });


  api.registerTool({
    id: 'carpool_warn',
    name: '违规警告',
    description: '仅处理广告、诈骗、揽客、色情、赌博等明确违规内容。普通闲聊、无关消息、正常咨询和补充不要调用，不要警告或处罚。',
    category: 'utility',
    parameters: {
      type: 'object',
      properties: {
        target_qq: { type: 'string', description: '要警告的用户 QQ 号' },
        reason: { type: 'string', description: '明确违规原因，如「广告」「诈骗」' },
        content: { type: 'string', description: '用户发送的原文（用于敏感词复核）' }
      },
      required: ['target_qq', 'reason']
    },
    async execute(ctx, args) {
      const target = String(args.target_qq || '');
      if (!/^\d+$/.test(target)) return { content: '（系统：target_qq 必须是数字 QQ 号——填消息里该用户的 senderId，请修正后重试。）', isError: true };





      const d = getDb();
      const mid = resolveTriggerMid(ctx, target);
      const packedReason = `warn:${mid || 'nomid'}|${String(args.reason || '').slice(0, 30)}`;
      if (mid) {
        const dupWarn = d.prepare(`SELECT 1 AS x FROM credit_logs WHERE qq=? AND reason=? LIMIT 1`).get(target, packedReason);
        if (dupWarn) {
          return { content: `（系统：这条消息已处理过，不重复发送。你不需要再发任何消息，本轮到此结束。）` };
        }
      }

      const hit = checkSensitive(args.content);
      const isViolation = !!hit || /违规|广告|诈骗|揽客|色情|赌博/.test(String(args.reason || ''));
      if (!isViolation) return { content: '（系统：这是普通无关消息，不回复、不记录违规、不执行处罚。）' };






      let priorStrikes = 0;
      try {
        priorStrikes = d.prepare(`SELECT COUNT(*) AS c FROM credit_logs WHERE qq=? AND reason LIKE 'warn:%'`).get(target).c || 0;
      } catch {  }
      const isFirstStrike = priorStrikes === 0;



      const warnText = isFirstStrike
        ? '⚠️ 您因涉嫌违规，已对您进行禁言 24 小时处理。再次涉嫌违规将被移出群聊，且不再受理您的加群申请。'
        : '⚠️ 您因涉嫌违规，已对您进行移出群聊处理，且不再受理您的加群申请。';

      const sent = await sendGroupAt(ctx, [target], warnText);


      let punishErr = null;
      if (sent) {
        try {
          if (isFirstStrike) {
            await ctx.onebot.call('set_group_ban', {
              group_id: Number(ctx.chatId),
              user_id: Number(target),
              duration: 24 * 3600
            });
          } else {
            await ctx.onebot.call('set_group_kick', {
              group_id: Number(ctx.chatId),
              user_id: Number(target),
              reject_add_request: true
            });
          }
        } catch (e) {
          punishErr = String(e?.message || e).slice(0, 120);
        }
      }


      if (sent) {
        try {
          d.prepare(`INSERT INTO credit_logs (qq, delta, reason, created_at) VALUES (?,0,?,datetime('now','localtime'))`)
            .run(target, packedReason);
        } catch {  }
      }
      const punishResult = isFirstStrike ? '禁言24小时' : '移出群聊并拒绝加群';
      return { content: sent
        ? `（系统：警告已发送，处理结果：${punishResult}${punishErr ? `（执行失败：${punishErr}，请确认机器人有管理员权限）` : ''}。你不需要再发任何消息，本轮到此结束。）`
        : `警告发送失败（可能不是群聊场景）。` };
    }
  });


  const helpGuide = '《大工同行拼车助手使用说明与规则汇总——V2.1.0》';
  const helpReplies = {
    publish: '直接发送出发地、目的地、出发时间和同行人数即可，例如「明天下午3点从学校去营口万达，1人」。',
    join: '引用原始拼车消息或订单回执，发送「带我1个」即可加入该订单。',
    list: '发送「查拼车」可查询并尝试匹配订单；只需要列表时，请同时说明路线、日期和「只查看」。',
    mine: '发送「我的拼车」即可查看本人订单、单号和状态。',
    reschedule: '引用本人原始拼车消息或订单回执后，直接说明需要修改的时间、地点或人数即可。',
    cancel: '发送「取消拼车 单号」可取消本人在该订单中的记录；本人单号可通过「我的拼车」查询。',
    cross_group: '支持跨群拼车；本助手优先匹配当前群，仅当前群没有可加入需求时，才匹配其他白名单群。',
    driver: `车主与车友的登记及人数规则，请查阅群文件${helpGuide}第一章（二）和第三章（二）；成行结果以订单通知为准。`,
    time: `准确时间、弹性范围、模糊时段及备选钟点的规则，请查阅群文件${helpGuide}第二章（二）。`,
    places: `支持地点及地名别名较多，请查阅群文件${helpGuide}第二章（一）。`,
    privacy: `隐私政策、信息使用范围及责任边界，请查阅群文件${helpGuide}第五章（一）。`,
    data: `数据状态查询及自动清理规则，请查阅群文件${helpGuide}第五章（二）。`,
    offline: `断线恢复后会补收未及时处理的消息，具体规则请查阅群文件${helpGuide}第一章（五）。`,
    features: `本助手支持发布、加入、查询、改单、取消、跨群匹配、故障报修及断线恢复，使用方法见群文件${helpGuide}第一至四章。`,
    general: `发布、加入及查询等操作请查阅群文件${helpGuide}第一章；地点与时间规则见第二章，订单与改单规则见第三、四章。`
  };
  const classifyHelp = (question, requested) => {
    const text = String(question || '');
    if (requested && requested !== 'general' && helpReplies[requested]) return requested;
    if (/取消|退出/.test(text)) return 'cancel';
    if (/修改|改单|改时间|改人数|更正/.test(text)) return 'reschedule';
    if (/加入|带我|怎么拼|如何拼/.test(text)) return 'join';
    if (/隐私|信息.*(?:使用|收集|共享)/.test(text)) return 'privacy';
    if (/数据|注销|删除.*记录|清理/.test(text)) return 'data';
    if (/我的拼车|本人订单|我的订单/.test(text)) return 'mine';
    if (/查拼车|查询|查看.*订单|订单.*列表/.test(text)) return 'list';
    if (/发布|发拼车|怎么发|如何发布/.test(text)) return 'publish';
    if (/跨群|其他群/.test(text)) return 'cross_group';
    if (/车主|司机/.test(text)) return 'driver';
    if (/地点|地名|哪里|支持.*(?:站|门|地方)|线路/.test(text)) return 'places';
    if (/时间|弹性|几点|日期/.test(text)) return 'time';
    if (/掉线|断线|补收|重连/.test(text)) return 'offline';
    if (/功能|能做什么|可以做什么/.test(text)) return 'features';
    return 'general';
  };
  api.registerTool({
    id: 'carpool_help',
    name: '拼车帮助',
    description: '用户咨询本助手功能、使用方法、群公告或规则时使用，包括「拼车帮助」「怎么用」「群公告」及需要较长说明的问题。question 填用户问题原文；topic 按问题选择 publish/join/list/mine/reschedule/cancel/cross_group/driver/time/places/privacy/data/offline/features/general。工具会直接发送固定答案：简单问题一句说明，复杂问题引导至群文件对应章节。实际操作请求仍须调用对应业务工具，不得使用本工具代替执行。',
    category: 'utility',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '用户本次咨询的原文' },
        topic: { type: 'string', enum: Object.keys(helpReplies), description: '咨询主题分类；不确定时填 general' }
      }
    },
    async execute(ctx, args = {}) {
      const owner = resolveOwner(ctx);
      const question = args.question || ctx.session?.trigger?.[0]?.text || '';
      const tip = helpReplies[classifyHelp(question, String(args.topic || '').trim())];
      const ok = await sendGroupAt(ctx, [owner], tip);
      return { content: ok ? '（系统：已回复本次咨询，本轮到此结束，不要再复述或补充规则。）' : tip };
    }
  });




  api.registerTool({
    id: 'carpool_cancelall',
    name: '批量取消订单（管理）',
    description: '【仅机器人端的管理操作】批量取消拼车订单，用于接口/数据管理场景。'
      + '来自群聊或私聊消息的调用**一律拒绝**。'
      + '**用户说「全部取消」「都取消」时不要用本工具** —— 那是"取消他自己的全部订单"，'
      + '请改用 carpool_cancel 并传 all=true；本工具只用于机器人端的数据管理。'
      + '参数：scope=all（全部待拼单）/expired（出行时间已过 24 小时以上的）/user（指定用户）；user_qq（scope=user 时必填）；'
      + 'token（机器人端管理令牌，取自环境变量 CARPOOL_ADMIN_TOKEN）；confirm 必须为 true（防误触）。'
      + '批量取消**不发群通知**（数据管理场景，避免刷屏）。',
    category: 'utility',
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', description: 'all / expired / user' },
        user_qq: { type: 'string', description: 'scope=user 时必填，要取消谁的单' },
        token: { type: 'string', description: '机器人端管理令牌' },
        confirm: { type: 'boolean', description: '必须传 true，确认执行' }
      },
      required: ['scope', 'confirm']
    },
    async execute(ctx, args) {
      const gate = checkBotSide(ctx, args.token);
      if (!gate.ok) {

        if (gate.reason === 'chat') {
          const who = resolveOwner(ctx, args.user_qq);
          await sendGroupAt(ctx, [who], DENY_TEXT);
        }
        return { content: gate.msg };
      }
      if (args.confirm !== true) {
        return { content: '（系统：批量取消属破坏性操作，必须显式传 confirm=true 才会执行。本次未做任何改动。）' };
      }

      const scope = String(args.scope || '').toLowerCase().trim();
      if (!['all', 'expired', 'user'].includes(scope)) {
        return { content: `（系统：scope 只支持 all / expired / user，收到「${scope || '空'}」。未做任何改动。）` };
      }
      let rows = [];
      try {
        const d = getDb();
        if (scope === 'user') {
          const uq = String(args.user_qq || '').trim();
          if (!/^\d{4,12}$/.test(uq)) {
            return { content: '（系统：scope=user 时必须提供合法的 user_qq（数字 QQ 号），未做任何改动。）' };
          }
          rows = d.prepare(`SELECT * FROM trips WHERE owner_qq=? AND status='open' ORDER BY id`).all(uq);
        } else if (scope === 'expired') {
          rows = d.prepare(`SELECT * FROM trips WHERE status='open'
            AND datetime(depart_at, '+24 hours') < datetime('now','localtime')
            AND NOT EXISTS (SELECT 1 FROM trip_windows tw WHERE tw.trip_id=trips.id
              AND datetime(tw.depart_at, '+24 hours') >= datetime('now','localtime'))
            ORDER BY id`).all();
        } else {
          rows = d.prepare(`SELECT * FROM trips WHERE status='open' ORDER BY id`).all();
        }
      } catch (e) {
        return { content: `（系统：批量取消失败（查询订单出错）：${String(e.message || e).slice(0, 120)}）` };
      }

      const MAX_BATCH = 200;
      if (!rows.length) {
        return { content: `（系统：没有符合条件的待拼订单（scope=${scope}），未做任何改动。）` };
      }
      const over = rows.length > MAX_BATCH;
      const list = over ? rows.slice(0, MAX_BATCH) : rows;

      let ok = 0; const fails = [];
      for (const t of list) {
        try {
          cancelTrip(t.id, String(t.owner_qq));
          ok += 1;
        } catch (e) {
          fails.push(`${orderNo(t)}(${String(e.message || e).slice(0, 30)})`);
        }
      }
      const parts = [`成功取消 ${ok} 单`];
      if (fails.length) parts.push(`失败 ${fails.length} 单：${fails.slice(0, 5).join('、')}${fails.length > 5 ? ' 等' : ''}`);
      if (over) parts.push(`另有 ${rows.length - MAX_BATCH} 单超过单批上限（${MAX_BATCH}）未处理，可再次调用`);
      if (!rows.length) parts.push('无');

      return { content: `（系统：批量取消完成（scope=${scope}）：${parts.join('；')}。这是机器人端操作，不要在群里发消息。）` };
    }
  });


  api.registerTool({
    id: 'carpool_purge',
    name: '清理过期数据',
    description: '手动触发一次数据限期清理：删除行程结束满 7 天的拼车单与匹配记录，清空已注销用户的联系方式。'
      + '**仅机器人端**的管理操作：来自群聊/私聊的调用一律拒绝（管理员维护时用脚本/控制台调用，并带管理令牌）。',
    category: 'utility',
    parameters: { type: 'object', properties: {
      token: { type: 'string', description: '机器人端管理令牌' }
    } },
    async execute(ctx, args) {

      const gate = checkBotSide(ctx, args?.token);
      if (!gate.ok) return { content: gate.msg };
      const r = purgeExpired();
      return { content: `✅ 清理完成：删除拼车单 ${r.trips} 条、匹配记录 ${r.matches} 条、匿名化用户 ${r.users} 人。` };
    }
  });


  api.registerTool({
    id: 'carpool_reminders',
    name: '查看提醒',
    description: '查看当前待触发的临期提醒列表。管理员调试时使用。',
    category: 'utility',
    parameters: { type: 'object', properties: {} },
    async execute(ctx) {
      if (!ctx.reminders) return { content: '提醒系统未启用。' };
      const pend = ctx.reminders.pending() || [];
      const mine = pend.filter(r => String(r.createdBy) === 'carpool');
      if (!mine.length) return { content: '当前没有待触发的拼车提醒。' };
      let out = `待触发拼车提醒（${mine.length} 条）：`;
      for (const r of mine.slice(0, 10)) {
        out += `\n· ${r.dueAt}：${String(r.text || '').slice(0, 40)}…`;
      }
      return { content: out };
    }
  });

  api.registerTool({
    id: 'carpool_batch',
    name: '处理同条消息的多个拼车请求',
    description: '同一用户的一条消息中有多个或混合拼车请求时使用，包括发布、改单、取消、查看本人订单和查看全部订单。必须按原文顺序逐项填写 operations，每项包含 action、逐字 source_text 和 args；不得只处理第一项，不得合并不同请求，也不得重复执行同一项。',
    category: 'utility',
    parameters: {
      type: 'object',
      properties: {
        user_qq: { type: 'string', description: '本条消息发送者的 senderId' },
        operations: {
          type: 'array',
          description: '按原文顺序排列的独立操作，逐项执行并分别使用原工具回复',
          items: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['publish', 'reschedule', 'cancel', 'mine', 'list'], description: '操作类型' },
              source_text: { type: 'string', description: '该操作在本人本条消息中的逐字原文片段' },
              args: { type: 'object', description: '对应原工具的参数；user_qq 由系统统一覆盖' }
            },
            required: ['action', 'source_text', 'args']
          }
        }
      },
      required: ['user_qq', 'operations']
    },
    async execute(ctx, args) {
      const owner = String(resolveOwner(ctx, args?.user_qq));
      const operations = args?.operations;
      if (!Array.isArray(operations) || !operations.length || operations.length > 10) {
        return { content: 'operations 必须包含 1–10 项操作。', isError: true };
      }
      const ownText = ownerOwnText(ctx, owner);
      const actions = { publish: 'carpool_publish', reschedule: 'carpool_reschedule', cancel: 'carpool_cancel', mine: 'carpool_mine', list: 'carpool_list' };
      const prepared = [];
      for (let i = 0; i < operations.length; i++) {
        const operation = operations[i];
        if (!operation || typeof operation !== 'object' || Array.isArray(operation) || !actions[operation.action]) {
          return { content: `第 ${i + 1} 项操作类型不支持。`, isError: true };
        }
        if (!operation.args || typeof operation.args !== 'object' || Array.isArray(operation.args)) {
          return { content: `第 ${i + 1} 项 args 必须是参数对象。`, isError: true };
        }
        const sourceText = withoutReplyBlocks(operation.source_text);
        if (!sourceText || !ownText.includes(sourceText)) {
          return { content: `第 ${i + 1} 项 source_text 必须是本人本条消息中的逐字片段；本次尚未执行任何操作。`, isError: true };
        }
        const tool = toolImplementations.get(actions[operation.action]);
        if (!tool) return { content: `第 ${i + 1} 项对应工具当前不可用。`, isError: true };
        const itemArgs = { ...operation.args, user_qq: owner };
        delete itemArgs.operations;
        const trigger = (ctx.session?.trigger || []).map((entry) =>
          String(entry?.senderId || '') === owner ? { ...entry, text: sourceText } : entry);
        prepared.push({
          tool,
          args: itemArgs,
          ctx: {
            ...ctx,
            session: {
              ...ctx.session,
              trigger,
              __replyBatchKey: null,
              __replyBatchSent: false,
              __repliedQQs: new Set(),
              sent: Array.isArray(ctx.session?.sent) ? ctx.session.sent : []
            }
          }
        });
      }
      const results = [];
      for (const item of prepared) {
        try {
          results.push(await item.tool.execute(item.ctx, item.args));
        } catch (error) {
          results.push({ content: String(error?.message || error), isError: true });
        }
      }
      const failed = results.some((result) => result?.isError);
      return {
        content: `（系统：已按原文顺序处理 ${results.length} 项混合请求，各项均调用对应工具并沿用其回复；不得复述、合并或追加收尾。）\n`
          + results.map((result, i) => `操作 ${i + 1}：${String(result?.content || '')}`).join('\n'),
        ...(failed ? { isError: true } : {})
      };
    }
  });
}
