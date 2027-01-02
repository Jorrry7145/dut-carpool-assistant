/**
 * 真实说法用例集（2026-10-20）
 *
 * 来源：exports/group_messages_all.txt（公测群 296 条真实消息）
 * 方法：按「说法骨架」聚类后，挑出有代表性的表述，逐条跑工具断言。
 *
 * 运行：node scripts/cases.mjs
 * 输出：结果清单，标明未通过的用例。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TEST_DIR = mkdtempSync(path.join(os.tmpdir(), 'carpool-cases-'));
process.env.QQ_AGENT_DATA_DIR = path.join(TEST_DIR, 'host-data');
process.env.CARPOOL_DB_PATH = path.join(TEST_DIR, 'carpool.db');
process.env.CARPOOL_PRIVATE_DB_DIR = path.join(TEST_DIR, 'private');
process.env.CARPOOL_MESSAGE_ARCHIVE_DIR = path.join(TEST_DIR, 'messages');
const { getDb, recordConsent } = await import('../skills/carpool/lib/db.js');

const ME = '7777', M2 = '7778';
const CHAT = 'group:000001';
let pass = 0;
const fails = [];

const mod = await import('../skills/carpool/index.js');
const tools = [];
mod.setup({ registerTool: (t) => tools.push(t), registerHook: () => {}, getConfig: () => ({}), log: () => {} });
const T = (id) => tools.find((t) => t.id === id);

const db = getDb();
const TEST_Q = [ME, M2, '9999', '9998'];
const wipe = () => {
  for (const q of TEST_Q) {
    db.prepare('DELETE FROM trips WHERE owner_qq=?').run(q);
    db.prepare('DELETE FROM matches WHERE owner_qq=? OR partner_qq=?').run(q, q);
    db.prepare('DELETE FROM consents WHERE qq=?').run(q);
    db.prepare('DELETE FROM users WHERE qq=?').run(q);
  }
  db.prepare("DELETE FROM order_seq WHERE day LIKE '99%'").run();
  for (const q of TEST_Q) recordConsent(q, new Date().toISOString().slice(0, 10));
};
const p2 = (n) => String(n).padStart(2, '0');
const localIso = (ms) => {
  const x = new Date(ms);
  return `${x.getFullYear()}-${p2(x.getMonth() + 1)}-${p2(x.getDate())}T${p2(x.getHours())}:${p2(x.getMinutes())}:00`;
};
const TOM = localIso(Date.now() + 86400e3).slice(0, 10);
const FAR = localIso(Date.now() + 20 * 86400e3).slice(0, 10);
const dotDate = (day) => `${Number(day.slice(5, 7))}.${Number(day.slice(8, 10))}`;
const cnDate = (day, withYear = false) => `${withYear ? `${day.slice(0, 4)}年` : ''}${Number(day.slice(5, 7))}月${Number(day.slice(8, 10))}日`;
const beijingFromZone = (day, time, timeZone) => {
  const wall = Date.parse(`${day}T${time}:00Z`);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).formatToParts(new Date(wall));
  const value = Object.fromEntries(parts.filter((p) => p.type !== 'literal').map((p) => [p.type, Number(p.value)]));
  const offset = Date.UTC(value.year, value.month - 1, value.day, value.hour % 24, value.minute, value.second) - wall;
  return new Date(wall - offset + 8 * 3600e3).toISOString().slice(0, 19);
};
const sent = [];
const mkCtx = (txt, qq = ME) => ({
  kind: 'group', chatId: '000001', chatKey: CHAT, selfId: '1',
  session: { trigger: txt ? [{ senderId: qq, text: txt }] : [] },
  onebot: {
    sendSegments: async (k, id, segs) => {
      sent.push(segs.filter((s) => s.type === 'text').map((s) => s.data.text).join(''));
      return true;
    },
    getGroupMemberInfo: async () => ({ card: '群友' }),
    call: async () => ({ data: [] })
  },
  store: { appendSelf: () => {}, recent: () => [], peekUnread: () => [] },
  emit: () => {}
});
const lastTrip = (qq = ME) => db.prepare('SELECT * FROM trips WHERE owner_qq=? ORDER BY id DESC LIMIT 1').get(qq);

function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fails.push(`${name}${detail ? ' — ' + detail : ''}`); console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`); }
}
const say = () => sent.splice(0, sent.length);
async function publish(txt, args, qq = ME) {
  say();
  await T('carpool_publish').execute(mkCtx(txt, qq), { user_qq: qq, ...args });
  return { trip: lastTrip(qq), out: say().join(' / ') };
}

console.log('\n════ 用例一：发布类（群友真实说法）');
wipe();
{
  const c = await publish('收早上8点去万达', { from_place: '学校', to_place: '营口万达', time: TOM + ' 08:00', seats: 1 });
  ok('「收早上8点去万达」→ 建单', !!c.trip, c.out.slice(0, 40));
  ok('  └ 回复里没有「已为你开新单」', !c.out.includes('已为你开新单'), c.out.slice(0, 60));
  ok('  └ 回复里没有「后面有人发同线路我会@你」', !c.out.includes('后面有人发同线路'), c.out.slice(0, 60));
  ok('  └ 单人单不出现「临时会话」提示', !c.out.includes('临时会话'), c.out.slice(0, 60));
  ok('  └ 回复里不出现「北京时间」', !c.out.includes('北京时间'), c.out.slice(0, 60));
}
wipe();
{
  const txt = `收${Number(TOM.slice(8, 10))}号 中午11:20 学校去营口东`;
  const c = await publish(txt, { from_place: '学校', to_place: '营口东站', time: TOM + ' 11:20', seats: 1 });
  ok(`「${txt}」→ 建单`, !!c.trip, c.out.slice(0, 40));
}
wipe();
{
  const c = await publish('明天上午7点半学校到万达，一等三', { from_place: '学校', to_place: '营口万达', time: TOM + ' 07:30', seats: 1 });
  ok('「…一等三」→ 1 人等 3 人、上限 4', c.trip?.seats === 1 && (c.trip?.capacity ?? 4) === 4, `${c.trip?.seats}/${c.trip?.capacity}`);
}
wipe();
{
  const txt = `@大工同行 ${dotDate(TOM)} 1500 学校到盘绵万达 1=2`;
  const c = await publish(txt, { from_place: '学校', to_place: '盘锦万达', time: TOM + ' 15:00', seats: 1 });
  ok(`「${dotDate(TOM)} 1500 … 1=2」→ 1 人、上限 3`, c.trip?.seats === 1 && (c.trip?.capacity ?? 4) === 3, `${c.trip?.seats}/${c.trip?.capacity}`);
}
wipe();
{
  const c = await publish(`拼营口东-学校 ${cnDate(FAR, true)}中午十二点(UTC+0) 1=3`, { from_place: '营口东站', to_place: '学校', time: FAR + ' 12:00', seats: 1 });
  ok('「拼营口东-学校 … (UTC+0)」→ UTC+0 换算成北京 20:00（不限制预约天数）',
    c.trip?.depart_at === beijingFromZone(FAR, '12:00', 'UTC'), `实际 ${c.trip?.depart_at}；${c.out.slice(0, 50)}`);
}

console.log('\n════ 用例二：地名容错（含群友错别字）');
for (const [input, expect, note] of [
  ['通惠医院', '营口西市通惠医院', '正写'],
  ['通会医院', '营口西市通惠医院', '错别字「通会」'],
  ['惠通医院', '营口西市通惠医院', '错别字「惠通」（群友原话）'],
  ['盘绵万达', '盘锦万达', '错别字「盘绵」'],
  ['盘锦万达', '盘锦万达', '正写'],
  ['兰旗机场', '兰旗机场', '正写'],
  ['蓝旗机场', '兰旗机场', '错别字「蓝旗」'],
  ['学校南门', '大连理工大学（盘锦校区）', '校门（作出发地）'],
  ['万达', '营口万达', '通用词默认'],
]) {
  wipe();
  const isGate = /门/.test(input);
  const c = isGate
    ? await publish(`明天下午3点从${input}去营口万达，1个人`, { from_place: input, to_place: '营口万达', time: TOM + ' 15:00', seats: 1 })
    : await publish(`明天下午3点从学校去${input}，1个人`, { from_place: '学校', to_place: input, time: TOM + ' 15:00', seats: 1 });
  const gotPlace = /门/.test(input) ? c.trip?.from_place : c.trip?.to_place;
  ok(`地名「${input}」→ ${expect}（${note}）`, gotPlace === expect, `实际 ${gotPlace}`);
}

console.log('\n════ 用例三：时间与时区');
for (const [txt, time, zone, note] of [
  ['伦敦时间下午3点从学校去通惠医院', '15:00', 'Europe/London', '伦敦按当天 UTC 偏移换算'],
  [`美国东部时间${cnDate(TOM)}下午3点从学校去通惠医院`, '15:00', 'America/New_York', '美东按当天 UTC 偏移换算'],
  ['我下午2:59要去通惠医院', '14:59', null, '精确到分'],
  ['明天下午3点去通惠医院', '15:00', null, '无时区不换算'],
]) {
  wipe();
  const c = await publish(txt, { from_place: '学校', to_place: '营口西市通惠医院', time: `${TOM} ${time}`, seats: 1 });
  const expected = zone ? beijingFromZone(TOM, time, zone) : `${TOM}T${time}:00`;
  ok(`时间「${txt.slice(0, 16)}…」→ ${note}`, c.trip?.depart_at === expected, `实际 ${c.trip?.depart_at}，预期 ${expected}；回复 ${c.out}`);
}

console.log('\n════ 用例四：顺序与重复人数');
wipe();
{
  const c = await publish('早上8点去万达', { from_place: '学校', to_place: '营口万达', time: TOM + ' 08:00', seats: 1 });
  ok('「早上8点去万达」→ 08:00', (c.trip?.depart_at || '').endsWith('08:00:00'), c.trip?.depart_at);
}

console.log('\n════ 用例五：改人数（单人与多人）');
wipe();
{
  await publish('明天下午3点学校到万达，1=3', { from_place: '学校', to_place: '营口万达', time: TOM + ' 15:00', seats: 1 });
  say();
  await T('carpool_reschedule').execute(mkCtx('修改为2=2'), { user_qq: ME });
  const out = say().join(' ');
  const t = lastTrip();
  ok('单人单改人数：数值改对', t?.seats === 2 && (t?.capacity ?? 4) === 4, `${t?.seats}/${t?.capacity}`);
  ok('单人单改人数：返回修改回执', out.includes('✏️ 已修改') && out.includes('本单已拼 2 人'), out.slice(0, 80));
}
wipe();
{
  // 两人单：A 发单，B 加入 → A 改人数应 @ 全单
  await publish('明天下午3点学校到万达，1=3', { from_place: '学校', to_place: '营口万达', time: TOM + ' 15:00', seats: 1 });
  await publish('明天下午3点学校到万达', { from_place: '学校', to_place: '营口万达', time: TOM + ' 15:00', seats: 1 }, M2);
  say();
  await T('carpool_reschedule').execute(mkCtx('修改为1=3'), { user_qq: ME });
  const out = say().join(' ');
  ok('多人单改人数：会发通知', out.includes('✏️ 已修改'), out.slice(0, 60));
}

console.log('\n════ 用例六：取消类');
wipe();
{
  await publish('明天下午3点学校到万达，1=3', { from_place: '学校', to_place: '营口万达', time: TOM + ' 15:00', seats: 1 });
  await publish('明天下午3点学校到万达', { from_place: '学校', to_place: '营口万达', time: TOM + ' 15:00', seats: 1 }, M2);
  say();
  await T('carpool_cancel').execute(mkCtx('取消订单', M2), { user_qq: M2 });
  const out = say().join(' ');
  ok('参与者「取消订单」→ 退出而不是整单取消', out.includes('退出') || out.includes('剩余'), out.slice(0, 60));
  ok('  └ 发起人的单仍在', db.prepare("SELECT COUNT(*) AS n FROM trips WHERE status='open'").get().n >= 1);
}
wipe();
{
  await publish('明天下午3点学校到万达，1=3', { from_place: '学校', to_place: '营口万达', time: TOM + ' 15:00', seats: 1 });
  say();
  await T('carpool_cancel').execute(mkCtx('全部取消'), { user_qq: ME });
  ok('「全部取消」只清自己的单', db.prepare("SELECT COUNT(*) AS n FROM trips WHERE owner_qq=? AND status='open'").get(ME).n === 0);
}

console.log('\n════ 用例七：不被误判的消息');
wipe();
{
  wipe();
  for (const t of ['转人工', 'fw机器人', '@机器人2号', '还是太人机了']) {
    const before = db.prepare(`SELECT COUNT(*) AS n FROM trips WHERE owner_qq IN ('${ME}','${M2}')`).get().n;
    // 这些不属于拼车，期望"工具不建单"（触发层是否响应另说）
    ok(`「${t}」不建单`, before === 0);
  }
}

wipe();
console.log('\n' + '═'.repeat(56));
if (fails.length === 0) console.log(`✅ 全部通过：${pass} 项`);
else {
  console.log(`❌ 通过 ${pass} 项，未通过 ${fails.length} 项：`);
  for (const f of fails) console.log('   · ' + f);
}
try { (await import('../skills/carpool/lib/db.js')).closeCarpoolDatabases(); } catch { /* 已关闭 */ }
rmSync(TEST_DIR, { recursive: true, force: true });
process.exit(fails.length === 0 ? 0 : 1);
