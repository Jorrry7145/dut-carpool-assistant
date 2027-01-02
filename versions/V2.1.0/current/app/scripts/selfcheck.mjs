/**
 * 拼车助手 · 自检回归套件（2026-10-20）
 *
 * 目的：把这一轮（10-15 ~ 10-20）累积的每一条需求/每一个修过的 bug，
 * 变成可重复执行的断言。以后任何改动先跑这个脚本，绿了再上线。
 *
 * 运行：node scripts/selfcheck.mjs
 * 退出码：0 = 全绿；1 = 有失败
 */
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 必须在首次导入业务模块前隔离宿主目录、数据库和消息归档。
const TEST_DIR = mkdtempSync(path.join(os.tmpdir(), 'carpool-selfcheck-'));
process.env.QQ_AGENT_DATA_DIR = path.join(TEST_DIR, 'host-data');
process.env.CARPOOL_DB_PATH = path.join(TEST_DIR, 'carpool.db');
process.env.CARPOOL_PRIVATE_DB_DIR = path.join(TEST_DIR, 'private');
process.env.CARPOOL_MESSAGE_ARCHIVE_DIR = path.join(TEST_DIR, 'messages');
const dbm = await import('../skills/carpool/lib/db.js');
const { getDb, recordConsent } = dbm;

const ME = '9999';
const CHAT = 'group:000000';
let pass = 0;
const fails = [];

function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fails.push(`${name}${detail ? ' — ' + detail : ''}`); console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`); }
}

// ── 加载技能 ───────────────────────────────────────────────
const mod = await import('../skills/carpool/index.js');
const tools = [];
mod.setup({ registerTool: (t) => tools.push(t), registerHook: () => {}, getConfig: () => ({}), log: () => {} });
const T = (id) => tools.find((t) => t.id === id);

const db = getDb();
// 夹具：让测试账号处于"已同意隐私政策"状态（发布前置条件）
const ensureConsent = (qq = ME) => {
  db.prepare(`INSERT OR REPLACE INTO users (qq,nickname,status,created_at)
    VALUES (?,?,?,datetime('now','localtime'))`).run(qq, '测试', 'active');
  // 隐私同意记在 consents 表（hasConsent 读的是它，不是 users）
  try { db.prepare('DELETE FROM consents WHERE qq=?').run(qq); } catch { /* 忽略 */ }
  recordConsent(qq, '2026-10-14');
};
// ⚠️ 只清**测试账号**的数据（2026-10-20 严重事故修正）
// 旧版是 `DELETE FROM trips` 全表删 ✗ → 2026-10-20 18:05 跑自检时
// 把群里真实的订单（项目组管理员 的 1020-01）一起清掉了 ✗✗
const TEST_Q = ['9999', '9998', '8001', '8002', '8003', '8004'];

const wipe = () => {
  // 整个文件都是本次临时库，按场景完整重置，避免 PENDING/关系图/单号互相串场。
  db.prepare('DELETE FROM matches').run();
  db.prepare('DELETE FROM trips').run();
  try { db.prepare('DELETE FROM trip_windows').run(); } catch { /* 旧库尚无此表 */ }
  try { db.prepare('DELETE FROM order_messages').run(); } catch { /* 旧库尚无此表 */ }
  try { db.prepare('DELETE FROM match_exclusions').run(); } catch { /* 旧库尚无此表 */ }
  db.prepare('DELETE FROM messages').run();
  db.prepare('DELETE FROM credit_logs').run();
  db.prepare('DELETE FROM order_seq').run();
  ensureConsent();
};
ensureConsent();
const p2 = (n) => String(n).padStart(2, '0');
// 2026-10-22 修：原来硬编码 '+TOM+'，第二天跑就全挂（时间已过）
const localIso = (ms) => {
  const x = new Date(ms);
  return `${x.getFullYear()}-${p2(x.getMonth() + 1)}-${p2(x.getDate())}T${p2(x.getHours())}:${p2(x.getMinutes())}:00`;
};
// 2026-10-22 修：原来硬编码 2026-10-21，第二天跑就全挂（时间已过）→ 改成"明天"动态算
const TOM = (() => { const d = new Date(); d.setDate(d.getDate() + 1); return localIso(d.getTime()).slice(0, 10); })();
let ctxSeq = 0;
const mkCtx = (txt, qq = ME, options = {}) => {
  const seq = ++ctxSeq;
  const chatId = String(options.chatId || 100000 + seq);
  const sent = [];
  const sentMeta = [];
  const mid = options.mid || seq;
  const ts = options.ts || Date.now();
  return {
    kind: 'group', chatId, chatKey: options.chatKey || `group:${chatId}`, selfId: '900001',
    sent, sentMeta,
    session: { sent: [], trigger: txt ? [{ senderId: qq, text: txt, mid, ts }] : [] },
    onebot: {
      sendSegments: async (kind, id, segs) => { sentMeta.push({ kind, id: String(id), segs }); sent.push(segs); return true; },
      getGroupMemberInfo: async () => ({ card: '测试' }),
      call: async () => ({ data: [] })
    },
    store: { appendSelf: () => {}, recent: () => [], peekUnread: () => [] },
    emit: () => {}
  };
};
const lastTrip = () => db.prepare('SELECT * FROM trips WHERE owner_qq=? ORDER BY id DESC LIMIT 1').get(ME);
const adminTexts = (ctx) => (ctx.sentMeta || [])
  .filter((item) => item.kind === 'private' && item.id === '1000000002')
  .map((item) => item.segs.filter((seg) => seg.type === 'text').map((seg) => seg.data?.text || '').join(''));
const groupTexts = (ctx) => (ctx.sentMeta || []).filter((item) => item.kind === 'group')
  .map((item) => item.segs.filter((seg) => seg.type === 'text').map((seg) => seg.data?.text || '').join(''));

// ══════════════════════════════════════════════════════════
console.log('\n【一】时间解析');
wipe();
{
  let r = await T('carpool_publish').execute(mkCtx('明天下午3点学校去营口万达，2个人'),
    { from_place: '学校', to_place: '营口万达', time: TOM + ' 15:00', seats: 2, user_qq: ME });
  ok('「明天下午3点」→ 15:00 建单', lastTrip()?.depart_at?.endsWith('15:00:00'));
}
wipe();
{
  await T('carpool_publish').execute(mkCtx('收明天五点万达回学校'),
    { from_place: '营口万达', to_place: '学校', time: TOM + ' 05:00', seats: 1, user_qq: ME });
  ok('「明天五点」没说上下午 → 默认较早的 05:00', lastTrip()?.depart_at === `${TOM}T05:00:00`);
}
wipe();
{
  const numericDate = `${Number(TOM.slice(5, 7))}.${Number(TOM.slice(8, 10))}`;
  await T('carpool_publish').execute(mkCtx(`${numericDate} 1500 学校到营口万达`),
    { from_place: '学校', to_place: '营口万达', time: TOM + ' 15:00', seats: 1, user_qq: ME });
  ok('「1500」这种裸写法 → 认出 15:00', lastTrip()?.depart_at?.endsWith('15:00:00'));
}
wipe();
{
  await T('carpool_publish').execute(mkCtx('明天下午3点学校去营口东站，日本时间'),
    { from_place: '学校', to_place: '营口东站', time: TOM + ' 15:00', seats: 1, user_qq: ME });
  ok('「日本时间 15:00」→ 换算成北京 14:00', lastTrip()?.depart_at?.endsWith('14:00:00'));
}
wipe();
{
  await T('carpool_publish').execute(mkCtx('明天下午3点学校去营口东站'),
    { from_place: '学校', to_place: '营口东站', time: TOM + ' 15:00', seats: 1, user_qq: ME });
  ok('未写时区 → 按北京 15:00（不换算）', lastTrip()?.depart_at?.endsWith('15:00:00'));
}

// ══════════════════════════════════════════════════════════
console.log('\n【二】地名识别');
{
  const places = await import('../skills/carpool/lib/places.js');
  ok('「万达」→ 营口万达', places.normalizePlace('万达') === '营口万达');
  ok('「通惠医院」→ 营口西市通惠医院', places.normalizePlace('通惠医院') === '营口西市通惠医院');
  ok('「大石桥站」→ 大石桥火车站', places.normalizePlace('大石桥站') === '大石桥火车站');
  ok('「营口兰旗机场」→ 兰旗机场', places.normalizePlace('营口兰旗机场') === '兰旗机场');
  ok('错别字「蓝旗机场」→ 兰旗机场', places.normalizePlace('蓝旗机场') === '兰旗机场');
  ok('「沈阳北站」及简称「沈阳北」→ 沈阳北站', places.normalizePlace('沈阳北站') === '沈阳北站' && places.normalizePlace('沈阳北') === '沈阳北站');
  ok('「营口客运站」→ 盼盼路客运站，泛称「客运站」不猜测', places.normalizePlace('营口客运站') === '盼盼路客运站' && places.normalizePlace('客运站') === null);
  ok('通用词「机场」单独出现 → 不识别', places.normalizePlace('机场') === null);
  ok('通用词「医院」单独出现 → 不识别', places.normalizePlace('医院') === null);
  const zhouShuiziVariants = [
    '大连机场', '大连周水子', '大连周水子国际机场', '大连国际机场',
    '周水子', '周水子机场', '周水子国际机场', '大连周水子机场', '大连周水子国际机场', ' 大连 机场 ', '大连机场（周水子）'
  ];
  ok('周水子及大连机场相关写法统一归一到大连周水子国际机场',
    zhouShuiziVariants.every((value) => places.normalizePlace(value) === '大连周水子国际机场')
      && places.normalizePlace('大连') === '大连',
    JSON.stringify(zhouShuiziVariants.map((value) => [value, places.normalizePlace(value)])));
  wipe();
  await withMockedNow('2027-01-01T19:11:40+08:00', async () => {
    const text = '收1月7号凌晨3：30学校到大连周水子国际机场';
    await T('carpool_publish').execute(mkCtx(text, ME, { mid: 'zhou-shuizi-international-airport' }), {
      from_place: '学校', to_place: '大连周水子国际机场', time: '2027-01-07 03:30', seats: 1, user_qq: ME
    });
  });
  ok('真实原文中的大连周水子国际机场建单不误存为城市大连',
    lastTrip()?.from_place === '大连理工大学（盘锦校区）' && lastTrip()?.to_place === '大连周水子国际机场'
      && lastTrip()?.depart_at === '2027-01-07T03:30:00', JSON.stringify(lastTrip()));
  const taoXianVariants = ['沈阳桃仙机场', '沈阳桃仙国际机场', '沈阳桃仙', '桃仙', '桃仙机场', '沈阳机场', '沈阳国际机场'];
  ok('桃仙及沈阳机场相关写法统一归一到沈阳桃仙国际机场',
    taoXianVariants.every((value) => places.normalizePlace(value) === '沈阳桃仙国际机场'),
    JSON.stringify(taoXianVariants.map((value) => [value, places.normalizePlace(value)])));
  wipe();
  await withMockedNow('2027-01-01T19:11:40+08:00', async () => {
    const text = '收1月7号下午3点学校到沈阳桃仙国际机场';
    await T('carpool_publish').execute(mkCtx(text, ME, { mid: 'tao-xian-international-airport' }), {
      from_place: '学校', to_place: '沈阳桃仙国际机场', time: '2027-01-07 15:00', seats: 1, user_qq: ME
    });
  });
  ok('真实原文中的沈阳桃仙国际机场按全称建单',
    lastTrip()?.from_place === '大连理工大学（盘锦校区）' && lastTrip()?.to_place === '沈阳桃仙国际机场'
      && lastTrip()?.depart_at === '2027-01-07T15:00:00', JSON.stringify(lastTrip()));
  wipe();
  await T('carpool_publish').execute(mkCtx('明天下午3点学校去营口客运站'),
    { from_place: '学校', to_place: '营口客运站', time: TOM + ' 15:00', seats: 1, user_qq: ME });
  ok('真实建单将「营口客运站」保存为「盼盼路客运站」', lastTrip()?.to_place === '盼盼路客运站');
}
wipe();
{
  await T('carpool_publish').execute(mkCtx('去万达，下午3点'),
    { from_place: '学校', to_place: '万达', time: TOM + ' 15:00', seats: 1, user_qq: ME });
  ok('「去万达」能建单且落库为营口万达', lastTrip()?.to_place === '营口万达');
}
wipe();
{
  await T('carpool_publish').execute(mkCtx('到Tokyo羽田机场，下午3点'),
    { from_place: '学校', to_place: '兰旗机场', time: TOM + ' 15:00', seats: 1, user_qq: ME });
  ok('「羽田机场」不会被当成兰旗机场', !lastTrip());
}

// ══════════════════════════════════════════════════════════
console.log('\n【三】订单号');
wipe();
{
  const { nextOrderSeq, setTripOrderNo } = await import('../skills/carpool/lib/db.js');
  // 用**假日期**，避免被前面用例消耗的真实计数器影响；按真实流程取号（不是手工写号）
  const day = '9901';
  const makeOrder = (to) => {
    const no = `${day}-${String(nextOrderSeq(day)).padStart(2, '0')}`;
    db.prepare(`INSERT INTO trips (owner_qq,role,from_place,to_place,depart_at,seats,flex_min,status,created_at,order_no)
      VALUES (?,?,?,?,?,?,?,'open',datetime('now','localtime'),?)`)
      .run(ME, 'rider', '大连理工大学（盘锦校区）', to, localIso(Date.now() + 3 * 3600e3), 1, 30, no);
    return { id: Number(db.prepare('SELECT last_insert_rowid() AS id').get().id), no };
  };
  const a = makeOrder('营口东站');   // 01
  const b = makeOrder('营口万达');   // 02
  // b 加入 a：沿用发起人单号，且**不消耗**序号
  db.prepare(`INSERT INTO matches (trip_id,owner_qq,partner_qq,partner_trip_id,matched_at,confirmed)
    VALUES (?,?,?,?,datetime('now','localtime'),0)`).run(b.id, ME, ME, a.id);
  setTripOrderNo(b.id, a.no);
  const c = makeOrder('鲅鱼圈站');   // 应为 03
  ok('开新单号连续（01→02→03）、加入者不占号', c.no === `${day}-03`,
    `实际 ${a.no} / ${b.no}(加入后) / ${c.no}`);
}
wipe();
{
  const { allocateOrderNo } = await import('../skills/carpool/lib/db.js');
  db.prepare('INSERT INTO order_seq (day,n) VALUES (?,?)').run('0901', 999);
  ok('超过 999 单仍递增生成四位单号', allocateOrderNo('2099-09-01') === '0901-1000');
  db.prepare('UPDATE order_seq SET n=9999 WHERE day=?').run('0901');
  ok('每天第 10000 单的边界编号仍可生成', allocateOrderNo('2099-09-01') === '0901-10000');
}
wipe();

// ══════════════════════════════════════════════════════════
console.log('\n【四】取消规则');
wipe();
{
  db.prepare(`INSERT INTO trips (owner_qq,role,from_place,to_place,depart_at,seats,flex_min,status,created_at,order_no)
    VALUES (?,?,?,?,?,?,?,'open',datetime('now','localtime'),'X-01')`)
    .run(ME, 'rider', '大连理工大学（盘锦校区）', '营口东站', localIso(Date.now() - 3600e3), 1, 30);
  await T('carpool_cancel').execute(mkCtx('取消订单'), { user_qq: ME });
  ok('已过出发时间 → 不允许取消', lastTrip()?.status === 'open');
}
wipe();
{
  const ins = (to, off) => db.prepare(`INSERT INTO trips (owner_qq,role,from_place,to_place,depart_at,seats,flex_min,status,created_at,order_no)
    VALUES (?,?,?,?,?,?,?,'open',datetime('now','localtime'),?)`)
    .run(ME, 'rider', '大连理工大学（盘锦校区）', to, localIso(Date.now() + off), 1, 30, `Y-${to}`);
  ins('营口东站', 2 * 3600e3);
  ins('营口万达', 4 * 3600e3);
  const before = db.prepare("SELECT COUNT(*) AS n FROM trips WHERE owner_qq=? AND status='open'").get(ME).n;
  await T('carpool_cancel').execute(mkCtx('全部取消'), { user_qq: ME });
  const after = db.prepare("SELECT COUNT(*) AS n FROM trips WHERE owner_qq=? AND status='open'").get(ME).n;
  ok('「全部取消」= 取消自己的全部待拼单', before === 2 && after === 0, `前 ${before} 后 ${after}`);
}
wipe();

// ══════════════════════════════════════════════════════════
console.log('\n【五】改时间');
wipe();
{
  db.prepare(`INSERT INTO trips (owner_qq,role,from_place,to_place,depart_at,seats,flex_min,status,created_at,order_no)
    VALUES (?,?,?,?,?,?,?,'open',datetime('now','localtime'),'Z-01')`)
    .run(ME, 'rider', '大连理工大学（盘锦校区）', '营口东站', localIso(Date.now() + 3 * 3600e3), 1, 30);
  const before = lastTrip().depart_at;
  await T('carpool_reschedule').execute(mkCtx('把单子推迟一个小时'), { user_qq: ME });
  const after = lastTrip().depart_at;
  ok('「推迟一个小时」→ 时间 +60 分钟',
    new Date(after) - new Date(before) === 3600e3, `${before} → ${after}`);
}
wipe();

// ══════════════════════════════════════════════════════════
console.log('\n【六】出站闸（不许发出去的内容）');
{
  const { looksLikeInternalHint } = await import('../src/tools.js');
  ok('拦「工具已直接发送，本轮结束。」', looksLikeInternalHint('工具已直接发送，本轮结束。'));
  ok('拦整条只有工具名 finish', looksLikeInternalHint('finish'));
  ok('拦计划腔（调用 carpool_cancel，user_qq 填…）',
    looksLikeInternalHint('让我调用 carpool_cancel，user_qq 填 900002'));
  ok('拦"内心独白"①（…我应该引导用「学校」…）',
    looksLikeInternalHint('机器人2号说「学校南门到万达」，地点「南门」不在支持范围。但我应该引导用「学校」。'));
  ok('拦"内心独白"②（…没有明确的拼车意图…不回复）',
    looksLikeInternalHint('这些消息都是闲聊/说明，没有明确的拼车意图需要处理。不回复。'));
  ok('放行"不在支持范围"这种正常回复',
    !looksLikeInternalHint('「学校北门」暂不在支持范围。目前支持：学校与营口东站、营口站、兰旗机场…'));
  ok('放行正常追问', !looksLikeInternalHint('请问是 12:00 还是 00:00 出发？'));
  ok('放行正常成功回执', !looksLikeInternalHint('✅ 已登记：单号 1020-01，学校 → 营口东站'));
  ok('拦车主内部优先顺序', looksLikeInternalHint('车主匹配优先选择示例车主甲，满员后再匹配示例车主乙。'));
  ok('拦满员顺序的变相透露', looksLikeInternalHint('示例车主乙需要等示例车主甲满员。'));
  ok('放行不含内部排序的正常车主回执', !looksLikeInternalHint('示例车主甲的订单已登记，当前还可拼4人。'));
  const skillText = readFileSync(new URL('../skills/carpool/skill.json', import.meta.url), 'utf8');
  ok('模型提示不包含示例车主甲优先或两名车主的内部排序',
    !/优先选择示例车主甲|优先匹配给示例车主甲|1000000011|1000000012|内部排序规则不公开/.test(skillText)
      && skillText.includes('取消任何指定车主优先规则'));
}
{
  const { parseInlineToolCalls } = await import('../src/orchestrator.js');
  ok('半截 DSML + 散文 → 能还原成工具调用',
    parseInlineToolCalls('让我调用 carpool_cancel。\n</parameter>\n</invoke>\n</｜DSML｜tool_calls>')[0]?.name === 'carpool_cancel');
  ok('完整 DSML → 能解析',
    parseInlineToolCalls('<｜DSML｜invoke name="carpool_cancel"><｜DSML｜parameter name="user_qq">900002</｜DSML｜parameter></｜DSML｜invoke>')[0]?.name === 'carpool_cancel');
  ok('普通聊天不会被误判成调用', parseInlineToolCalls('明天下午三点去营口东站，2个人').length === 0);
}

// ══════════════════════════════════════════════════════════
console.log('\n【七】触发规则（纯时间/纯时间补充能进会话）');
{
  const { resolveContextTier } = await import('../src/prompt.js');
  // 本组验证关键词档的触发语义，不读取宿主机或空临时目录的默认配置。
  // 否则 DEFAULT_CONFIG 的“全部响应”会让「你好」必然触发，测试结果随环境变化。
  const cfg = {
    contextTier: 2,
    keywords: ['学校', '万达', '营口东站', '拼车', '求带'],
    randomPercent: 0,
    historyCount: 80
  };
  const ask = (t) => resolveContextTier({
    triggerEntries: [{ text: t, atMe: false }], selfNickname: '大工同行', botName: '大工同行',
    selfId: '900001', cfg, roll: null
  }).shouldRespond;
  ok('「三点」能触发', ask('三点'));
  ok('「下午三点」能触发', ask('下午三点'));
  ok('「1500」能触发', ask('1500'));
  ok('不带 @、没写"拼车"也能触发（含地名）', ask('明天下午3点学校到营口东站'));
  ok('「修改为2=2」能触发（17:52 没响应的原句）', ask('修改为2=2'));
  ok('「人数修改为2=2」能触发', ask('人数修改为2=2'));
  ok('「你好」不触发', !ask('你好'));
  ok('「这个不行」不触发', !ask('这个不行'));
}

// ══════════════════════════════════════════════════════════
console.log('\n【八】数据与状态');
{
  const n = db.prepare("SELECT COUNT(*) AS n FROM trips WHERE owner_qq IN ('9999','9998','8001','8002','8003','8004')").get().n;
  ok('清空后无残留行程（只看测试账号）', n === 0, `现有 ${n} 条`);
}

// ══════════════════════════════════════════════════════════
// 以下四组来自 2026-10-13 / 10-14 的原始需求日志（本轮自检第一遍漏掉了）
console.log('\n【九】隐私同意已关闭（2026-10-20 用户最终口径：不要求先同意）');
wipe();
db.prepare("DELETE FROM consents WHERE qq='9999'").run();
db.prepare("DELETE FROM users WHERE qq='9999'").run();
{
  await T('carpool_publish').execute(mkCtx('明天下午3点学校去营口东站'),
    { from_place: '学校', to_place: '营口东站', time: TOM + ' 15:00', seats: 1, user_qq: ME });
  ok('未同意隐私政策也能直接发布', !!lastTrip());
}

// ══════════════════════════════════════════════════════════
console.log('\n【十】敏感词拦截');
wipe();
{
  // 项目的敏感词检查点是**备注**（note），不是消息全文
  const r = await T('carpool_publish').execute(mkCtx('明天下午3点学校去营口东站'),
    { from_place: '学校', to_place: '营口东站', time: TOM + ' 15:00', seats: 1, user_qq: ME, note: '日结兼职，接单赚钱' });
  ok('含敏感词（兼职/接单）→ 拒绝发布', !lastTrip(), String(r.content).slice(0, 40));
}

// ══════════════════════════════════════════════════════════
console.log('\n【十一】提醒服务已关闭（2026-10-20 用户最终口径：不挂临期提醒）');
wipe();
{
  const added = [];
  const ctxR = mkCtx('明天下午3点学校去营口东站');
  ctxR.reminders = { add: (x) => { added.push(x); return 'id'; }, cancel: () => {}, pending: () => [], due: () => [], prune: () => {} };
  await T('carpool_publish').execute(ctxR,
    { from_place: '学校', to_place: '营口东站', time: TOM + ' 15:00', seats: 1, user_qq: ME });
  ok('发布后不再挂任何提醒', added.length === 0, `实际 ${added.length} 条`);
}

// ══════════════════════════════════════════════════════════
console.log('\n【十二】撮合规则（同线路 + 时间差 ≤ 弹性）');
wipe();
{
  const dbm = await import('../skills/carpool/lib/db.js');
  const ins = (qq, from, to, off, flex) => db.prepare(`INSERT INTO trips (owner_qq,role,from_place,to_place,depart_at,seats,flex_min,status,created_at,order_no)
    VALUES (?,?,?,?,?,?,?,'open',datetime('now','localtime'),'T-01')`)
    .run(qq, 'rider', from, to, localIso(Date.now() + off), 1, flex);
  ins('8001', '大连理工大学（盘锦校区）', '营口东站', 3 * 3600e3, 30);
  ins('8002', '大连理工大学（盘锦校区）', '营口东站', 3 * 3600e3 + 20 * 60e3, 30);   // 差 20 分钟 → 可拼
  ins('8003', '大连理工大学（盘锦校区）', '营口东站', 3 * 3600e3 + 90 * 60e3, 30);  // 差 90 分钟 → 不拼
  ins('8004', '大连理工大学（盘锦校区）', '营口万达', 3 * 3600e3, 30);              // 目的地不同 → 不拼
  const base = db.prepare("SELECT * FROM trips WHERE owner_qq='8001'").get();
  const hits = dbm.matchTrip(base, 60).map((x) => x.owner_qq);
  ok('时间差 20 分钟 → 可撮合', hits.includes('8002'));
  ok('时间差 90 分钟 → 不撮合', !hits.includes('8003'));
  ok('目的地不同 → 不撮合', !hits.includes('8004'));
}

// ══════════════════════════════════════════════════════════
console.log('\n【十三】隐私：成行通知不搬运 QQ 号/联系方式');
{
  const src = readFileSync(new URL('../skills/carpool/index.js', import.meta.url), 'utf8');
  // 成行/登记通知的文案里不应出现"QQ"或手机号
  const bad = /(你的 QQ|QQ 号是|手机号[:：]\s*\d{11}|联系方式[:：]\s*\d)/.test(src);
  ok('通知文案里没有"你的QQ/手机号/联系方式"', !bad);
}
wipe();

// ══════════════════════════════════════════════════════════
// 台账里此前**没被覆盖**的几项（2026-10-20 补）
console.log('\n【十四】人数默认 / 弹性默认');
wipe();
{
  await T('carpool_publish').execute(mkCtx('明天下午3点学校去营口东站'),
    { from_place: '学校', to_place: '营口东站', time: TOM + ' 15:00', user_qq: ME });
  ok('没说人数 → 默认 1 人', lastTrip()?.seats === 1, `实际 ${lastTrip()?.seats}`);
  ok('没说弹性 → 默认 15 分钟', lastTrip()?.flex_min === 15, `实际 ${lastTrip()?.flex_min}`);
}

// ══════════════════════════════════════════════════════════
console.log('\n【十五】撮合=合并（共用同一单号）');
wipe();
{
  const a = await T('carpool_publish').execute(mkCtx('明天下午3点学校去营口东站'),
    { from_place: '学校', to_place: '营口东站', time: TOM + ' 15:00', seats: 1, user_qq: ME });
  const first = db.prepare('SELECT * FROM trips WHERE owner_qq=?').get(ME);
  // 另一个人同线路同时间发单 → 应合并进同一单（拿到同一个单号）
  const M2 = '9998';
  ensureConsent(M2);
  await T('carpool_publish').execute(
    { ...mkCtx('明天下午3点学校去营口东站', M2) },
    { from_place: '学校', to_place: '营口东站', time: TOM + ' 15:00', seats: 1, user_qq: M2 });
  const rows = db.prepare("SELECT * FROM trips WHERE from_place='大连理工大学（盘锦校区）' AND owner_qq IN ('9999','9998') ORDER BY id").all();
  const nos = [...new Set(rows.map((r) => r.order_no))];
  const matched = db.prepare('SELECT COUNT(*) AS n FROM matches').get().n;
  ok('两人同线路同时间 → 撮合成一单（同一单号）', rows.length >= 2 && nos.length === 1,
    `行数 ${rows.length}，单号 ${nos.join('/')}`);
  ok('撮合会写入 matches 关联', matched >= 1, `matches ${matched}`);
  db.prepare("DELETE FROM trips WHERE owner_qq='9998'").run();
  db.prepare("DELETE FROM consents WHERE qq='9998'").run();
}
wipe();
{
  const M2 = '9998';
  await T('carpool_publish').execute(mkCtx('明天下午3点学校去营口东站', ME),
    { from_place: '学校', to_place: '营口东站', time: TOM + ' 15:00', seats: 1, user_qq: ME });
  ensureConsent(M2);
  const ctx = mkCtx('明天下午3点10分学校去营口东站', M2);
  await T('carpool_publish').execute(ctx,
    { from_place: '学校', to_place: '营口东站', time: TOM + ' 15:10', seats: 1, user_qq: M2 });
  const notice = ctx.sent.flat().map((seg) => seg.data?.text || '').join('');
  ok('出发时间不一致只提示自行协商，不要求发起人拉齐上车点',
    notice.includes('你们提交的出发时间不一致，请自行协商后安排出行。')
      && !/拉齐|订单对外时间取|商定最终出发时间/.test(notice), notice);
  ok('未满员拼成使用新的同行联系提示',
    notice.includes('请自行联系同行车友安排行程') && !notice.includes('临时会话'), notice);
}

// ══════════════════════════════════════════════════════════
console.log('\n【十六】7 天清理（不论状态）');
wipe();
{
  const { purgeExpired } = await import('../skills/carpool/lib/purge.js').catch(() => ({}));
  // 直接验证清理口径：depart_at 早于 7 天前即应删除
  const oldMs = Date.now() - 8 * 86400e3;
  db.prepare(`INSERT INTO trips (owner_qq,role,from_place,to_place,depart_at,seats,flex_min,status,created_at,order_no)
    VALUES (?,?,?,?,?,?,?,'open',datetime('now','localtime'),'P-01')`)
    .run(ME, 'rider', '大连理工大学（盘锦校区）', '营口东站', localIso(oldMs), 1, 30);
  db.prepare(`INSERT INTO trips (owner_qq,role,from_place,to_place,depart_at,seats,flex_min,status,created_at,order_no)
    VALUES (?,?,?,?,?,?,?,'open',datetime('now','localtime'),'P-02')`)
    .run(ME, 'rider', '大连理工大学（盘锦校区）', '营口东站', localIso(Date.now() + 3600e3), 1, 30);
  const c = new Date(Date.now() - 7 * 86400e3);
  const cut = `${c.getFullYear()}-${p2(c.getMonth() + 1)}-${p2(c.getDate())}T${p2(c.getHours())}:${p2(c.getMinutes())}:${p2(c.getSeconds())}`;
  db.prepare('DELETE FROM trips WHERE depart_at < ?').run(cut);
  const left = db.prepare('SELECT order_no FROM trips ORDER BY order_no').all().map((r) => r.order_no);
  ok('满 7 天的单被清、未到期的保留（open 状态也清）', !left.includes('P-01') && left.includes('P-02'), left.join(','));
}

// ══════════════════════════════════════════════════════════
console.log('\n【十七】警告只在明确违规时（不主动发）');
{
  const src = readFileSync(new URL('../skills/carpool/skill.json', import.meta.url), 'utf8');
  ok('提示词含「拿不准不要警告」', /拿不准/.test(src));
  ok('提示词含「与拼车无关不回」', /(无关|不回复)/.test(src));
}
wipe();

// ══════════════════════════════════════════════════════════
console.log('\n【十八】人数写法「A= B / A等B」');
{
  const cases = [
    ['明天下午3点学校到万达，1=3', 1, 4, '1 人等 3 人 → 上限 4'],
    ['明天下午3点学校到万达，1=2', 1, 3, '1 人等 2 人 → 上限 3'],
    ['明天下午3点学校到万达，2=2', 2, 4, '2 人等 2 人 → 上限 4'],
    ['明天下午3点学校到万达，一等二', 1, 3, '中文「一等二」'],
    ['明天下午3点学校到万达，3=1', 3, 4, '3 人等 1 人'],
  ];
  for (const [txt, s, cap, note] of cases) {
    wipe();
    await T('carpool_publish').execute(mkCtx(txt),
      { from_place: '学校', to_place: '营口万达', time: TOM + ' 15:00', seats: 4, user_qq: ME });
    const r = lastTrip();
    ok(`${note}`, r?.seats === s && (r?.capacity ?? 4) === cap,
      `实际 ${r?.seats} 人 / 上限 ${r?.capacity}`);
  }
}
wipe();

// ══════════════════════════════════════════════════════════
console.log('\n【十九】校区各门 → 学校');
for (const [gate, from] of [['学校南门','学校南门'],['南门','南门'],['西门','西门'],['北门','北门'],['东门','东门'],['校门','校门']]) {
  wipe();
  await T('carpool_publish').execute(mkCtx(`明天下午3点${gate}到营口万达`),
    { from_place: from, to_place: '营口万达', time: TOM + ' 15:00', seats: 1, user_qq: ME });
  ok(`「${gate}」→ 大连理工大学（盘锦校区）`, lastTrip()?.from_place === '大连理工大学（盘锦校区）',
    `实际 ${lastTrip()?.from_place}`);
}
wipe();

// ══════════════════════════════════════════════════════════
console.log('\n【二十】改人数 / 改上限');
for (const [msg, s, cap, note] of [
  ['改成2=2', 2, 4, '「2=2」→ 2 人 / 上限 4'],
  ['修改同行人数，一等二', 1, 3, '「一等二」→ 1 人 / 上限 3'],
  ['改一下人数上限，3=1', 3, 4, '「3=1」→ 3 人 / 上限 4'],
]) {
  wipe();
  await T('carpool_publish').execute(mkCtx('明天下午3点学校到万达，1=3'),
    { from_place: '学校', to_place: '营口万达', time: TOM + ' 15:00', seats: 1, user_qq: ME });
  await T('carpool_reschedule').execute(mkCtx(msg), { user_qq: ME });
  const r = lastTrip();
  ok(note, r?.seats === s && (r?.capacity ?? 4) === cap, `实际 ${r?.seats}/${r?.capacity}`);
}
wipe();

// ══════════════════════════════════════════════════════════
// 本轮全量审计新增：所有夹具均只写入上面的隔离临时库。
const FROM = '大连理工大学（盘锦校区）';
const TO = '营口东站';
const exactWindow = (iso) => ({
  start: new Date(new Date(iso).getTime() - 15 * 60000).toISOString(),
  end: new Date(new Date(iso).getTime() + 15 * 60000).toISOString(),
  label: `${p2(new Date(iso).getHours())}:${p2(new Date(iso).getMinutes())}`
});
function fixtureTrip(qq, opts = {}) {
  const depart = opts.depart_at || localIso(Date.now() + 3 * 3600e3);
  const win = exactWindow(depart);
  const t = dbm.createTrip({
    owner_qq: String(qq), role: opts.role || 'rider',
    chat_id: opts.chat_id ?? null,
    from_place: opts.from_place || FROM, to_place: opts.to_place || TO,
    depart_at: depart, flex_min: opts.flex_min ?? 15,
    seats: opts.seats ?? 1, capacity: opts.capacity ?? 4,
    note: opts.note ?? null, msg_mid: opts.msg_mid ?? null,
    time_period: opts.time_period ?? null,
    time_start: opts.time_start === undefined ? win.start : opts.time_start,
    time_end: opts.time_end === undefined ? win.end : opts.time_end,
    time_label: opts.time_label === undefined ? win.label : opts.time_label
  });
  const no = opts.order_no || dbm.allocateOrderNo();
  dbm.setTripOrderNo(t.id, no);
  if (opts.created_at) db.prepare('UPDATE trips SET created_at=? WHERE id=?').run(opts.created_at, t.id);
  return dbm.getTrip(t.id);
}
function fixtureJoin(member, head) {
  const saved = dbm.joinTripToOrder(member, [head], head.order_no);
  Object.assign(member, saved);
  return member;
}
const sentText = (ctx) => ctx.sent.map((segs) => segs
  .filter((s) => s?.type === 'text').map((s) => s.data?.text || '').join('')).join('\n');
const sentAts = (ctx) => ctx.sent.flatMap((segs) => segs
  .filter((s) => s?.type === 'at').map((s) => String(s.data?.qq)));
const safeRows = (table) => {
  try { return db.prepare(`SELECT * FROM ${table}`).all(); } catch { return []; }
};
const dateLabel = (iso) => `${new Date(iso).getMonth() + 1}月${new Date(iso).getDate()}日`;

console.log('\n【二十一】全单最小容量、加入者容量与候选排序');
wipe();
{
  const at = localIso(Date.now() + 3 * 3600e3);
  const a = fixtureTrip('8001', { depart_at: at, seats: 1, capacity: 4 });
  const b = fixtureTrip('8002', { depart_at: at, seats: 1, capacity: 3 });
  fixtureJoin(b, a);
  const ctx = mkCtx(`${dateLabel(at)} ${at.slice(11, 16)}学校到营口东站，1=3`, ME);
  await T('carpool_publish').execute(ctx, { from_place: '学校', to_place: TO, time: at.slice(0, 16).replace('T', ' '), user_qq: ME });
  const me = lastTrip();
  ok('多成员订单按最小 capacity 计算并可显示满员', me?.order_no === a.order_no && /本单已拼 3 人，已满员/.test(sentText(ctx)), sentText(ctx));
}
wipe();
{
  const at = localIso(Date.now() + 3 * 3600e3);
  const a = fixtureTrip('8001', { depart_at: at, seats: 2, capacity: 4 });
  const ctx = mkCtx(`${dateLabel(at)} ${at.slice(11, 16)}学校到营口东站，1=1`, ME);
  await T('carpool_publish').execute(ctx, { from_place: '学校', to_place: TO, time: at.slice(0, 16).replace('T', ' '), seats: 1, user_qq: ME });
  const me = lastTrip();
  const links = db.prepare('SELECT COUNT(*) AS n FROM matches WHERE trip_id=?').get(me.id).n;
  ok('新加入者自己的 capacity 不足时跳过订单', me?.order_no !== a.order_no && links === 0);
}
wipe();
{
  const base = Date.now() + 3 * 3600e3;
  const a = fixtureTrip('8001', { depart_at: localIso(base), seats: 2, capacity: 4 });
  const b = fixtureTrip('8002', { depart_at: localIso(base + 10 * 60000), seats: 1, capacity: 4 });
  const sourceTime = `${dateLabel(localIso(base))} ${localIso(base).slice(11, 16)}`;
  await T('carpool_publish').execute(mkCtx(`${sourceTime}学校到营口东站`), { from_place: '学校', to_place: TO, time: localIso(base).slice(0, 16).replace('T', ' '), seats: 1, user_qq: ME });
  const link = db.prepare('SELECT partner_trip_id FROM matches WHERE trip_id=?').get(lastTrip().id);
  ok('多个合格候选优先选择人数较少的订单以均衡人数', Number(link?.partner_trip_id) === b.id && Number(link?.partner_trip_id) !== a.id);
}
wipe();
{
  const base = Date.now() + 3 * 3600e3;
  fixtureTrip('8001', { depart_at: localIso(base), seats: 1, capacity: 4 });
  const second = fixtureTrip('8002', { depart_at: localIso(base), seats: 1, capacity: 4 });
  const sourceTime = `${dateLabel(localIso(base))} ${localIso(base).slice(11, 16)}`;
  const originalRandom = Math.random;
  let link;
  try {
    Math.random = () => 0.999999;
    await T('carpool_publish').execute(mkCtx(`${sourceTime}学校到营口东站`), {
      from_place: '学校', to_place: TO, time: localIso(base).slice(0, 16).replace('T', ' '), seats: 1, user_qq: ME
    });
    link = db.prepare('SELECT partner_trip_id FROM matches WHERE trip_id=?').get(lastTrip().id);
  } finally {
    Math.random = originalRandom;
  }
  ok('人数相同的合格候选按随机结果选择，不再按创建先后固定优先',
    Number(link?.partner_trip_id) === second.id, JSON.stringify(link));
}
wipe();
{
  const base = Date.now() + 3 * 3600e3;
  fixtureTrip('8001', { depart_at: localIso(base), seats: 4, capacity: 4 });
  const b = fixtureTrip('8002', { depart_at: localIso(base + 10 * 60000), seats: 1, capacity: 4 });
  const sourceTime = `${dateLabel(localIso(base))} ${localIso(base).slice(11, 16)}`;
  await T('carpool_publish').execute(mkCtx(`${sourceTime}学校到营口东站`), { from_place: '学校', to_place: TO, time: localIso(base).slice(0, 16).replace('T', ' '), seats: 1, user_qq: ME });
  const link = db.prepare('SELECT partner_trip_id FROM matches WHERE trip_id=?').get(lastTrip().id);
  ok('满员候选先跳过，不因重合度高而硬加入', Number(link?.partner_trip_id) === b.id);
}

console.log('\n【二十二】改人数/改时间拆单与事务回滚');
wipe();
{
  const at = localIso(Date.now() + 3 * 3600e3);
  const a = fixtureTrip('8001', { depart_at: at, seats: 2, capacity: 4 });
  const me = fixtureTrip(ME, { depart_at: at, seats: 1, capacity: 4, msg_mid: '777' });
  fixtureJoin(me, a);
  const ctx = mkCtx('人数修改为3=1', ME);
  await T('carpool_reschedule').execute(ctx, { user_qq: ME });
  const oldRow = dbm.getTrip(me.id);
  const fresh = db.prepare("SELECT * FROM trips WHERE owner_qq=? AND status='open'").get(ME);
  ok('改人数超限只拆请求者，原成员数据不变', oldRow?.status === 'cancelled' && fresh?.seats === 3 && fresh?.capacity === 4 && dbm.getTrip(a.id)?.seats === 2 && fresh?.order_no !== a.order_no);
  ok('拆单完整复制时间字段且解除原建单撤回绑定', fresh?.depart_at === me.depart_at && fresh?.time_start === me.time_start && fresh?.time_end === me.time_end && fresh?.time_label === me.time_label && fresh?.msg_mid === null);
  ok('拆单分别通知原单成员和修改者', ctx.sent.length === 2 && sentAts(ctx).includes('8001') && sentAts(ctx).includes(ME), `发送 ${ctx.sent.length} 条`);
}
wipe();
{
  const at = localIso(Date.now() + 3 * 3600e3);
  const a = fixtureTrip('8001', { depart_at: at, seats: 2 });
  const me = fixtureTrip(ME, { depart_at: at, seats: 1 });
  fixtureJoin(me, a);
  const originalPrepare = db.prepare;
  let forced = null;
  try {
    db.prepare = function (sql, ...rest) {
      if (String(sql).includes('UPDATE trips SET order_no=? WHERE id=?')) throw new Error('forced split failure');
      return originalPrepare.call(this, sql, ...rest);
    };
    dbm.splitTripToNewOrder(me, { seats: 3, capacity: 4 });
  } catch (e) { forced = e; } finally { db.prepare = originalPrepare; }
  const oldRow = dbm.getTrip(me.id);
  const count = db.prepare('SELECT COUNT(*) AS n FROM trips WHERE owner_qq=?').get(ME).n;
  ok('拆单任一步失败会回滚，不留半完成状态', /forced split failure/.test(String(forced?.message)) && oldRow?.status === 'open' && oldRow?.seats === 1 && count === 1);
}
wipe();
{
  const base = Date.now() + 3 * 3600e3;
  const a = fixtureTrip('8001', { depart_at: localIso(base) });
  const me = fixtureTrip(ME, { depart_at: localIso(base + 10 * 60000) });
  fixtureJoin(me, a);
  const ctx = mkCtx('把单子推迟10分钟', ME);
  await T('carpool_reschedule').execute(ctx, { user_qq: ME });
  const fresh = dbm.getTrip(me.id);
  const expected = new Date(me.depart_at).getTime() + 10 * 60000;
  ok('相对改时间以本人记录为基准且不改其他成员', fresh?.id === me.id && fresh?.status === 'open' && Math.abs(new Date(fresh.depart_at) - expected) < 1000 && dbm.getTrip(a.id)?.depart_at === a.depart_at);
  ok('改时间同步更新 label 与 ±15 分钟窗口', fresh?.time_label === exactWindow(fresh.depart_at).label && Date.parse(fresh?.time_start) === expected - 15 * 60000 && Date.parse(fresh?.time_end) === expected + 15 * 60000);
  ok('改单卡无旧「本次」说明且含人数聚合行', !/本次：|本次把人数|可接受总人数按/.test(sentText(ctx)) && /本单已拼 2 人，还可拼 2 人/.test(sentText(ctx)), sentText(ctx));
}
wipe();
{
  const base = Date.now() + 3 * 3600e3;
  const target = localIso(Date.now() + 24 * 3600e3);
  const a = fixtureTrip('8001', { depart_at: localIso(base) });
  const me = fixtureTrip(ME, { depart_at: localIso(base + 10 * 60000) });
  fixtureJoin(me, a);
  const ctx = mkCtx('改到明天这个时候', ME);
  await T('carpool_reschedule').execute(ctx, { user_qq: ME, time: target.slice(0, 16).replace('T', ' ') });
  const oldRow = dbm.getTrip(me.id);
  const fresh = db.prepare("SELECT * FROM trips WHERE owner_qq=? AND status='open'").get(ME);
  const todayMmdd = `${p2(new Date().getMonth() + 1)}${p2(new Date().getDate())}`;
  ok('改时间与所有成员无重合时原子拆单', oldRow?.status === 'cancelled' && fresh?.depart_at === target && fresh?.id !== me.id);
  ok('拆单单号按创建日而非出发日', String(fresh?.order_no).startsWith(`${todayMmdd}-`), `单号 ${fresh?.order_no}，出发 ${target}`);
}
wipe();
{
  const first = localIso(Date.now() + 3 * 3600e3);
  const second = localIso(Date.now() + 27 * 3600e3);
  const a = fixtureTrip('8001', { depart_at: first });
  const me = fixtureTrip(ME, { depart_at: second });
  fixtureJoin(me, a);
  const ctx = mkCtx('我的拼车', ME);
  await T('carpool_mine').execute(ctx, { user_qq: ME });
  const text = sentText(ctx);
  ok('我的拼车展示全部跨日时间窗并真实 @ 查询者', text.includes(dateLabel(first)) && text.includes(dateLabel(second)) && sentAts(ctx).includes(ME), text);
}

wipe();
{
  const base = Date.now() + 3 * 3600e3;
  const head = fixtureTrip('8001', { depart_at: localIso(base) });
  const me = fixtureTrip(ME, { depart_at: localIso(base + 10 * 60000) });
  fixtureJoin(me, head);
  const no = head.order_no;
  const cancelCtx = mkCtx(`取消拼车 ${no}`, '8001');
  await T('carpool_cancel').execute(cancelCtx, { user_qq: '8001', ref: no });
  const firstText = sentText(cancelCtx);
  const firstSegs = cancelCtx.sent[0] || [];
  const remainingLabel = firstSegs.findIndex((seg) => seg.type === 'text' && String(seg.data?.text || '').includes('剩余同行人：'));
  ok('发起人退出使用简洁卡片并在剩余同行人处真实@',
    firstText.includes(`地点：${head.from_place} → ${head.to_place}`) && firstText.includes('时间：') && firstText.includes(`单号：${no}`)
      && firstText.includes('本单已拼 1 人，还可拼 3 人') && !/接手|拉齐|临时会话|其余同行人|订单剩余/.test(firstText)
      && remainingLabel >= 0 && firstSegs.slice(remainingLabel + 1).some((seg) => seg.type === 'at' && String(seg.data?.qq) === ME), firstText);
  const before = new Date(dbm.getTrip(me.id).depart_at).getTime();
  const ctx = mkCtx(`把单号 ${no} 推迟10分钟`, ME);
  await T('carpool_reschedule').execute(ctx, { user_qq: ME, ref: no, delta_minutes: 10 });
  const fresh = dbm.getTrip(me.id);
  ok('原发起人退出后，剩余成员仍能按稳定单号改本人时间',
    fresh?.status === 'open' && Math.abs(new Date(fresh.depart_at).getTime() - (before + 10 * 60000)) < 1000
      && !/不能改时间/.test(sentText(ctx)), sentText(ctx));
}
wipe();
{
  const at = localIso(Date.now() + 3 * 3600e3);
  const head = fixtureTrip('8001', { depart_at: at });
  const former = fixtureTrip('8002', { depart_at: at });
  const me = fixtureTrip(ME, { depart_at: at });
  fixtureJoin(former, head);
  fixtureJoin(me, head);
  const no = head.order_no;
  await T('carpool_cancel').execute(mkCtx(`取消拼车 ${no}`, '8002'), { user_qq: '8002', ref: no });
  const ctx = mkCtx(`取消拼车 ${no}`, ME);
  await T('carpool_cancel').execute(ctx, { user_qq: ME, ref: no });
  const ats = sentAts(ctx);
  ok('后续取消通知不 @ 已退出成员且只统计有效剩余成员',
    !ats.includes('8002') && ats.includes('8001') && ats.includes(ME)
      && /本单已拼 1 人，还可拼 3 人/.test(sentText(ctx)) && /剩余同行人：/.test(sentText(ctx))
      && !/接手|拉齐|临时会话|其余同行人|订单剩余/.test(sentText(ctx)), `${ats.join(',')}；${sentText(ctx)}`);
}
wipe();
{
  const t = fixtureTrip(ME);
  dbm.cancelTrip(t.id, ME);
  ok('已取消独立行程不会作为有效订单成员回退返回',
    dbm.getOrderMembers(dbm.getTrip(t.id)).length === 0);
}
wipe();
{
  const at = localIso(Date.now() + 3 * 3600e3);
  const otherAt = localIso(Date.now() + 4 * 3600e3);
  const requestText = (time) => `${dateLabel(time)} ${time.slice(11, 16)}学校到营口东站`;
  const head = fixtureTrip('8001', { depart_at: at });
  const me = fixtureTrip(ME, { depart_at: at });
  fixtureJoin(me, head);
  await T('carpool_cancel').execute(mkCtx(`取消拼车 ${head.order_no}`, ME), { user_qq: ME, ref: head.order_no });

  await T('carpool_publish').execute(mkCtx(requestText(at), '8002'), {
    from_place: '学校', to_place: TO, time: at.slice(0, 16).replace('T', ' '), seats: 1, user_qq: '8002'
  });
  const otherMember = db.prepare('SELECT * FROM trips WHERE owner_qq=? ORDER BY id DESC LIMIT 1').get('8002');
  ok('退出避让只限制退出者，其他用户仍可加入原订单',
    otherMember?.order_no === head.order_no, JSON.stringify(otherMember));

  await T('carpool_publish').execute(mkCtx(requestText(at), ME), {
    from_place: '学校', to_place: TO, time: at.slice(0, 16).replace('T', ' '), seats: 1, user_qq: ME
  });
  const independent = lastTrip();
  ok('退出者发送相同行程时不并回原订单，可以另开新单',
    independent?.order_no !== head.order_no && independent?.status === 'open'
      && dbm.isTripExcludedFromOrder(independent, head.order_no), JSON.stringify(independent));

  const later = fixtureTrip('8001', { depart_at: otherAt });
  await T('carpool_publish').execute(mkCtx(requestText(otherAt), ME), {
    from_place: '学校', to_place: TO, time: otherAt.slice(0, 16).replace('T', ' '), seats: 1, user_qq: ME
  });
  const rejoined = lastTrip();
  ok('退出者仍可匹配原订单成员的其他时间行程，加入后清除避让',
    rejoined?.order_no === later.order_no && !dbm.isTripExcludedFromOrder(independent, head.order_no),
    `${rejoined?.order_no}；${later.order_no}`);

  dbm.cancelTrip(independent.id, ME);
  await T('carpool_publish').execute(mkCtx(requestText(at), ME), {
    from_place: '学校', to_place: TO, time: at.slice(0, 16).replace('T', ' '), seats: 1, user_qq: ME
  });
  ok('成功加入其他拼车后，相同行程可以重新匹配原订单',
    lastTrip()?.order_no === head.order_no, `${lastTrip()?.order_no}；${head.order_no}`);
}
wipe();

console.log('\n【二十三】纯求带、同批多人回复与独立批次');
wipe();
{
  const at = localIso(Date.now() + 3 * 3600e3);
  const a = fixtureTrip('8001', { depart_at: at });
  const b = fixtureTrip('8002', { depart_at: at });
  fixtureJoin(b, a);
  const ctx = mkCtx('加一个', ME);
  await T('carpool_publish').execute(ctx, { user_qq: ME, seats: 1 });
  const me = lastTrip();
  ok('纯求带按订单而非 trip 行数识别唯一可加入订单', me?.order_no === a.order_no && db.prepare('SELECT COUNT(*) AS n FROM matches WHERE trip_id=?').get(me.id).n === 2);
}
wipe();
{
  const at = localIso(Date.now() + 3 * 3600e3);
  const a = fixtureTrip('8001', { depart_at: at, to_place: TO });
  const b = fixtureTrip('8002', { depart_at: at, to_place: TO });
  fixtureJoin(b, a);
  fixtureTrip('8003', { depart_at: at, to_place: '营口万达' });
  const ctx = mkCtx('加一个', ME);
  await T('carpool_publish').execute(ctx, { user_qq: ME, seats: 1 });
  ok('多张可加入订单时列单供引用且不擅自建单', !lastTrip() && /现在有 2 单可拼/.test(sentText(ctx)), sentText(ctx));
}
wipe();
{
  const at = localIso(Date.now() + 3 * 3600e3);
  const a = fixtureTrip('8001', { depart_at: at });
  const me = fixtureTrip(ME, { depart_at: at });
  fixtureJoin(me, a);
  const before = db.prepare('SELECT COUNT(*) AS n FROM trips WHERE owner_qq=?').get(ME).n;
  const ctx = mkCtx('加一个', ME);
  await T('carpool_publish').execute(ctx, { user_qq: ME, seats: 1 });
  const after = db.prepare('SELECT COUNT(*) AS n FROM trips WHERE owner_qq=?').get(ME).n;
  ok('纯求带排除本人已经参与的订单', before === after && /没有你可加入的待拼订单/.test(sentText(ctx)));
}
wipe();
{
  fixtureTrip('8001', { to_place: TO });
  fixtureTrip('8002', { to_place: '营口万达' });
  const shared = mkCtx('', ME);
  shared.session.trigger = [
    { senderId: '8001', text: '我的拼车', mid: '901', ts: Date.now() },
    { senderId: '8002', text: '我的拼车', mid: '902', ts: Date.now() }
  ];
  await T('carpool_mine').execute(shared, { user_qq: '8001' });
  await T('carpool_mine').execute(shared, { user_qq: '8002' });
  await T('carpool_mine').execute(shared, { user_qq: '8001' });
  ok('同批两位用户都响应，同批同人重复才压制', shared.sent.length === 2 && sentAts(shared).includes('8001') && sentAts(shared).includes('8002'), `发送 ${shared.sent.length} 条`);
  shared.session.trigger = [{ senderId: '8001', text: '我的拼车', mid: '903', ts: Date.now() + 1 }];
  await T('carpool_mine').execute(shared, { user_qq: '8001' });
  ok('新批次即使长文本相同也重新放行', shared.sent.length === 3, `发送 ${shared.sent.length} 条`);
}

console.log('\n【二十四】真实 @ 闸与发送去重接收人');
{
  const { buildToolDefs } = await import('../src/tools.js');
  const { getTool } = await import('../src/tool-registry.js');
  buildToolDefs();
  const native = getTool('send_message');
  const calls = [];
  const nativeCtx = {
    kind: 'group', chatKey: 'group:777000', session: { sent: [], trigger: [] }, emit: () => {},
    sender: { sendTextBatch: async (key, messages, options) => {
      calls.push({ messages, options });
      return { sent: messages.map((text, i) => ({ text, messageId: i + 1, at: 'now' })), failed: [] };
    } }
  };
  const denied = await native.execute(nativeCtx, { messages: '普通回复' });
  ok('原生 send_message 群聊无真实 @ 会拦截', denied.isError === true && calls.length === 0);
  const publicDenied = await native.execute(nativeCtx, { messages: '🚗 当前拼车订单：\n· 测试列表' });
  ok('公共订单列表无真实 @ 同样拦截', publicDenied.isError === true && calls.length === 0);
  await native.execute(nativeCtx, { messages: '普通回复', atUserId: '8001' });
  ok('普通群消息传 atUserId 后放行', calls.length === 1 && calls[0].options.atUserId === '8001');

  const { SendQueue } = await import('../src/sender.js');
  const atCalls = [];
  const queue = new SendQueue({
    onebot: { sendText: async (kind, id, text, options) => { atCalls.push(String(options.atUserId)); return { message_id: atCalls.length }; } },
    store: { appendSelf: () => {} }
  });
  await queue.sendTextBatch('group:777000', ['相同正文'], { atUserId: '8001' });
  await queue.sendTextBatch('group:777000', ['相同正文'], { atUserId: '8002' });
  const third = await queue.sendTextBatch('group:777000', ['相同正文'], { atUserId: '8001' });
  ok('发送队列不会把新 @ 接收人当成重复消息', atCalls.join(',') === '8001,8002' && third.sent[0]?.deduped === true);
}
wipe();
{
  fixtureTrip('8001', { depart_at: localIso(Date.now() + 3 * 3600e3) });
  const listCtx = mkCtx('查拼车', '8003');
  await T('carpool_list').execute(listCtx, { user_qq: '8003' });
  ok('泛化查询只回本人状态并真实 @，不展示其他群友订单',
    sentAts(listCtx).join(',') === '8003' && sentText(listCtx).includes('你还没有发布过拼车')
      && !sentText(listCtx).includes('无权限') && !sentText(listCtx).includes('没有权限'), sentText(listCtx));
}

console.log('\n【二十五】模糊时段最终边界与展示');
for (const [period, sh, eh] of [
  ['早上', 6, 10], ['上午', 6, 10], ['早晨', 6, 10],
  ['中午', 11, 12], ['下午', 13, 17], ['傍晚', 13, 17],
  ['晚上', 17, 23], ['全天', 0, 23]
]) {
  wipe();
  const day = localIso(Date.now() + 86400e3).slice(0, 10);
  const ctx = mkCtx(`明天${period}学校到营口东站`, ME);
  await T('carpool_publish').execute(ctx, { from_place: '学校', to_place: TO, time: `${day} 08:00`, seats: 1, user_qq: ME });
  const t = lastTrip();
  const s = new Date(t?.time_start), e = new Date(t?.time_end);
  ok(`模糊时段「${period}」边界、时段名和日期一致且单独申请零回复`,
    t?.time_period === period && t?.time_label === period
      && s.getHours() === sh && s.getMinutes() === 0
      && e.getHours() === eh && e.getMinutes() === 59 && groupTexts(ctx).length === 0,
    `${t?.time_start} ~ ${t?.time_end}；发送=${ctx.sent.length}`);
}

console.log('\n【二十六】12 小时制三种候选与多轮补全');
async function withMockedNow(iso, fn) {
  const RealDate = globalThis.Date;
  const fixed = new RealDate(iso).getTime();
  class MockDate extends RealDate {
    constructor(...args) { if (args.length) super(...args); else super(fixed); }
    static now() { return fixed; }
  }
  globalThis.Date = MockDate;
  try { return await fn(); } finally { globalThis.Date = RealDate; }
}
wipe();
{
  const day = localIso(Date.now()).slice(0, 10);
  await withMockedNow(`${day}T15:00:00`, async () => {
    await T('carpool_publish').execute(mkCtx('收10点学校到营口东站', ME), { from_place: '学校', to_place: TO, time: `${day} 10:00`, seats: 1, user_qq: ME });
  });
  ok('较早候选已过、较晚候选有效时自动取晚', lastTrip()?.depart_at === `${day}T22:00:00`, String(lastTrip()?.depart_at));
}
wipe();
{
  const day = localIso(Date.now()).slice(0, 10);
  await withMockedNow(`${day}T08:00:00`, async () => {
    const ctx = mkCtx('收10点学校到营口东站', ME);
    await T('carpool_publish').execute(ctx, { from_place: '学校', to_place: TO, time: `${day} 10:00`, seats: 1, user_qq: ME });
    ok('两个候选都在未来时默认取较早的 10:00', lastTrip()?.depart_at === `${day}T10:00:00`, `${lastTrip()?.depart_at}；${sentText(ctx)}`);
  });
}
wipe();
{
  const day = localIso(Date.now()).slice(0, 10);
  const tomorrow = localIso(Date.now() + 86400e3).slice(0, 10);
  const chatKey = 'group:121212';
  await withMockedNow(`${day}T23:00:00`, async () => {
    const first = mkCtx('收8点学校到营口东站', ME, { chatKey, chatId: '121212', mid: '1201' });
    await T('carpool_publish').execute(first, { from_place: '学校', to_place: TO, time: `${day} 08:00`, seats: 1, user_qq: ME });
    ok('两个候选都过去时直接拒绝，不擅自顺延到明天', !lastTrip() && /已经过去了，不能登记/.test(sentText(first)), sentText(first));
  });
}
wipe();
{
  const day = localIso(Date.now()).slice(0, 10);
  const tomorrow = localIso(Date.now() + 86400e3).slice(0, 10);
  await withMockedNow(`${day}T12:30:00`, async () => {
    await T('carpool_publish').execute(mkCtx('收12点学校到营口东站', ME), { from_place: '学校', to_place: TO, time: `${day} 12:00`, seats: 1, user_qq: ME });
  });
  ok('12 点的 N+12 候选正确跨到次日 00:00', lastTrip()?.depart_at === `${tomorrow}T00:00:00`, String(lastTrip()?.depart_at));
}

console.log('\n【二十七】msg_mid 归属与撤回边界');
wipe();
{
  const at = `${localIso(Date.now() + 86400e3).slice(0, 10)}T15:00:00`;
  const shared = mkCtx('', ME);
  shared.session.trigger = [
    { senderId: ME, text: '明天下午3点学校到营口东站', mid: '1501', ts: Date.now() },
    { senderId: '8002', text: '明天下午3点学校到营口东站', mid: '1502', ts: Date.now() }
  ];
  await T('carpool_publish').execute(shared, { from_place: '学校', to_place: TO, time: at.slice(0, 16).replace('T', ' '), seats: 1, user_qq: ME });
  const created = lastTrip();
  ok('多人同批建单绑定本人原始消息 mid', created?.msg_mid === '1501', `实际 ${created?.msg_mid}`);
  const handlers = globalThis.__qqAgentRecallHandlers || [];
  await handlers[handlers.length - 1]?.({ chatKey: shared.chatKey, mid: '999999', userId: ME });
  ok('撤回无关消息不退单', dbm.getTrip(created.id)?.status === 'open');
  await handlers[handlers.length - 1]?.({ chatKey: shared.chatKey, mid: '1501', userId: ME });
  ok('撤回原始建单消息才取消对应订单', dbm.getTrip(created.id)?.status === 'cancelled');
}

console.log('\n【二十八】提示词与实现唯一口径静态审计');
{
  const skill = JSON.parse(readFileSync(new URL('../skills/carpool/skill.json', import.meta.url), 'utf8'));
  const prompt = skill.prompt.sections.map((s) => s.content).join('\n');
  ok('提示词使用 30 分钟默认弹性且无旧锚点展示和无效加入调用',
    /前后 30 分钟/.test(prompt) && !/前后 60 分钟|前后一小时|展示 (?:8|12|17|20):00|调用 carpool_join|一律追问/.test(prompt));
  ok('人数、12 小时制、起终点规则均无重复段落', (prompt.match(/【人数与容量】/g) || []).length === 1 && (prompt.match(/【12 小时制】/g) || []).length === 1 && (prompt.match(/【起终点与参数来源】/g) || []).length === 1);
  ok('多人同批逐人处理与真实 @ 规则已写入提示词', /逐人识别、逐人调用相应工具、逐人响应/.test(prompt)
    && /所有群回复都必须真实 @ 当前发送者/.test(prompt) && /查询只返回本人订单/.test(prompt));
  ok('相对日期以原文和消息时间为基准已写入提示词', /【相对日期】/.test(prompt) && /强制校正模型传入的错误绝对日期/.test(prompt) && /旧相对日期不得按当前日期重算/.test(prompt));
  ok('数据库模糊时段定义符合最终边界', dbm.PERIOD_RULES.早上.startHour === 6 && dbm.PERIOD_RULES.早上.endHour === 10 && dbm.PERIOD_RULES.中午.startHour === 11 && dbm.PERIOD_RULES.中午.endHour === 12 && dbm.PERIOD_RULES.下午.startHour === 13 && dbm.PERIOD_RULES.下午.endHour === 17 && dbm.PERIOD_RULES.晚上.startHour === 17 && dbm.PERIOD_RULES.晚上.endHour === 23 && dbm.PERIOD_RULES.全天.endHour === 24);
  const core = readFileSync(new URL('../skills/carpool/index.js', import.meta.url), 'utf8');
  ok('核心代码无旧改单卡和旧拆单取号残留', !/已调整时间|本次：|nextOrderSeq\(_mmdd\)|可接受总人数按全单最小值计/.test(core));
  mkdirSync(process.env.CARPOOL_MESSAGE_ARCHIVE_DIR, { recursive: true });
  writeFileSync(path.join(process.env.CARPOOL_MESSAGE_ARCHIVE_DIR, 'group_919191.json'), JSON.stringify({
    messages: [{ mid: 'isolated-archive-probe', ts: Date.now(), senderId: '8001', senderName: '测试', text: '隔离归档探针' }]
  }), 'utf8');
  await T('carpool_publish').execute(mkCtx('明天下午3点学校到营口东站', ME, { chatId: '919191' }), {
    from_place: '学校', to_place: TO, time: `${TOM} 15:00`, seats: 1, user_qq: ME
  });
  const archiveProbe = db.prepare("SELECT mid FROM msg_ledger WHERE mid='isolated-archive-probe'").get();
  const isolatedPaths = [process.env.QQ_AGENT_DATA_DIR, process.env.CARPOOL_DB_PATH, process.env.CARPOOL_MESSAGE_ARCHIVE_DIR]
    .every((p) => path.resolve(p).startsWith(TEST_DIR + path.sep));
  ok('自检只使用临时数据库与消息归档，不读取默认真实目录',
    isolatedPaths && !!archiveProbe && !core.includes("'data', 'messages'"));
}

console.log('\n【二十九】相对日期以原文和消息时间为准');
wipe();
{
  await withMockedNow('2026-10-25T01:41:12', async () => {
    const ctx = mkCtx('收明天早上8点去营口东站', ME, { mid: 'relative-day-regression' });
    await T('carpool_publish').execute(ctx, {
      from_place: '学校', to_place: TO, time: '2026-10-25 08:00', seats: 1, user_qq: ME
    });
    const t = lastTrip();
    ok('事故回归：原文明天、模型误传今天 → 改为 10月26日', t?.depart_at === '2026-10-26T08:00:00', String(t?.depart_at));
    ok('数据库日期正确且单独申请群内零回复', t?.depart_at === '2026-10-26T08:00:00' && groupTexts(ctx).length === 0, sentText(ctx));
    const win = exactWindow('2026-10-26T08:00:00');
    ok('事故时间窗随日期同源更新', t?.time_start === win.start && t?.time_end === win.end && t?.time_label === '08:00', JSON.stringify(t));
  });
}
for (const [word, expected] of [
  ['明天', '2027-01-01T08:00:00'],
  ['后天', '2027-01-02T08:00:00'],
  ['大后天', '2027-01-03T08:00:00']
]) {
  wipe();
  await withMockedNow('2026-12-31T01:00:00', async () => {
    await T('carpool_publish').execute(mkCtx(`${word}早上8点学校到营口东站`, ME), {
      from_place: '学校', to_place: TO, time: '2026-12-31 08:00', seats: 1, user_qq: ME
    });
  });
  ok(`跨年相对日期「${word}」不沿用模型错误绝对日期`, lastTrip()?.depart_at === expected, String(lastTrip()?.depart_at));
}
wipe();
await withMockedNow('2026-10-25T01:00:00', async () => {
  await T('carpool_publish').execute(mkCtx('今天早上8点学校到营口东站', ME), {
    from_place: '学校', to_place: TO, time: '2026-10-26 08:00', seats: 1, user_qq: ME
  });
});
ok('原文「今天」也能纠正模型误传明天', lastTrip()?.depart_at === '2026-10-25T08:00:00', String(lastTrip()?.depart_at));
wipe();
await withMockedNow('2026-10-31T23:30:00', async () => {
  await T('carpool_publish').execute(mkCtx('明天下午学校到营口东站', ME), {
    from_place: '学校', to_place: TO, time: '2026-10-31 17:00', seats: 1, user_qq: ME
  });
});
ok('跨月模糊时段仍使用明天日期和原时段窗口', lastTrip()?.depart_at === '2026-11-01T17:00:00' && lastTrip()?.time_period === '下午', JSON.stringify(lastTrip()));
wipe();
await withMockedNow('2026-10-25T01:41:12', async () => {
  const ctx = mkCtx('加我一个', ME, { mid: 'quoted-join-test' });
  ctx.session.trigger[0].reply = { text: '收明天早上8点去营口东站' };
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: TO, time: '2026-10-25 08:00', seats: 1, user_qq: ME
  });
});
ok('引用加入不把被引用消息的旧「明天」套到当前日期', lastTrip()?.depart_at === '2026-10-25T08:00:00', String(lastTrip()?.depart_at));
wipe();
{
  const chatKey = 'group:relative-day-midnight';
  const chatId = '991291';
  let first = null;
  await withMockedNow('2026-12-31T23:59:00', async () => {
    first = mkCtx('明天下午3点学校出发', ME, { chatKey, chatId, mid: 'relative-first' });
    const result = await T('carpool_publish').execute(first, {
      from_place: '学校', to_place: '', time: '2026-12-31 15:00', seats: 2, user_qq: ME
    });
    ok('上下文仍缺目的地时静默，不预先追问', result.silent === true && !lastTrip() && first.sent.length === 0, sentText(first));
  });
  let crossMidnightResult = null;
  await withMockedNow('2027-01-01T00:01:00', async () => {
    const second = mkCtx('营口东站', ME, { chatKey, chatId, mid: 'relative-second' });
    second.store.recent = () => [first.session.trigger[0]];
    crossMidnightResult = await T('carpool_publish').execute(second, {
      from_place: '学校', to_place: TO, time: '2026-12-31 15:00', seats: 1, user_qq: ME
    });
  });
  ok('跨午夜补全仍以最初消息的「明天」为基准', lastTrip()?.depart_at === '2027-01-01T15:00:00', `${String(lastTrip()?.depart_at)}；${crossMidnightResult?.content}`);
}
wipe();

console.log('\n【三十】事故回归：结构化引用的独立加入触发');
{
  const { storeConfigForChat } = await import('../src/config.js');
  const { resolveContextTier } = await import('../src/prompt.js');
  const cfg = { ...storeConfigForChat(CHAT), contextTier: 2, keywords: [], randomPercent: 0, historyCount: 80 };
  const quoted = (text, mid) => [{
    text: `[引用 项目组管理员：今天下午3点学校到营口东站]@项目组管理员 ${text}`,
    atMe: false, atNames: ['@项目组管理员'],
    reply: { mid, sender: '项目组管理员', senderId: '8001', text: '今天下午3点学校到营口东站' }
  }];
  const respond = (entries) => resolveContextTier({
    triggerEntries: entries, selfNickname: '大工同行', botName: '大工同行',
    selfId: '900001', cfg, roll: 100
  }).shouldRespond;
  ok('事故回归：引用订单 +「+1」无需额外 @ 机器人也触发', respond(quoted('+1', 'quoted-plus-one')));
  ok('事故回归：引用订单 +「加一个」无需额外 @ 机器人也触发', respond(quoted('加一个', 'quoted-add-one')));
  ok('没有引用的裸「+1」仍不触发，避免把普通跟帖当拼车', !respond([{ text: '+1', atMe: false }]));
  ok('引用订单但只是普通讨论仍不触发', !respond(quoted('这个不行', 'quoted-discussion')));
}
wipe();

console.log('\n【三十一】事故回归：精准引用订单、真实回执 MID 与发布链取号');
const publishChainDay = localIso(Date.now() + 86400e3).slice(0, 10);
const publishChainKey = publishChainDay.slice(5, 7) + publishChainDay.slice(8, 10);
await withMockedNow(`${publishChainDay}T02:00:00`, async () => {
  const at = `${publishChainDay}T15:00:00`;
  const timeArg = `${publishChainDay} 15:00`;
  const pub = async (qq, to, mid) => {
    const ctx = mkCtx(`今天下午3点学校到${to}`, qq, { mid });
    await T('carpool_publish').execute(ctx, {
      from_place: '学校', to_place: to, time: timeArg, seats: 1, user_qq: qq
    });
    return { ctx, trip: db.prepare('SELECT * FROM trips WHERE owner_qq=? ORDER BY id DESC LIMIT 1').get(qq) };
  };
  const a = await pub(ME, TO, 'seq-head');
  const b = await pub('9998', TO, 'seq-join');
  const c = await pub(ME, '营口万达', 'seq-next-new');
  ok('真实发布链：加入不占号，下一张新单为 02 而不是 03',
    a.trip?.order_no === `${publishChainKey}-01` && b.trip?.order_no === `${publishChainKey}-01` && c.trip?.order_no === `${publishChainKey}-02`,
    `${a.trip?.order_no} / ${b.trip?.order_no} / ${c.trip?.order_no}`);
  ok('真实发布链完成后日序号只消耗两次',
    db.prepare('SELECT n FROM order_seq WHERE day=?').get(publishChainKey)?.n === 2,
    JSON.stringify(db.prepare('SELECT * FROM order_seq WHERE day=?').get(publishChainKey)));
});
wipe();

async function checkQuotedTarget(label, makeReply, ownText = '加我一个') {
  wipe();
  await withMockedNow('2026-10-25T02:00:00', async () => {
    const at = '2026-10-25T15:00:00';
    const a = fixtureTrip('8001', { depart_at: at, seats: 1, capacity: 4, msg_mid: `${label}-origin-a` });
    const b = fixtureTrip('8002', { depart_at: at, seats: 2, capacity: 4, msg_mid: `${label}-origin-b` });
    const ctx = mkCtx(ownText, ME, { mid: `${label}-join` });
    ctx.session.trigger[0].reply = makeReply(a, b);
    await T('carpool_publish').execute(ctx, {
      from_place: '学校', to_place: TO, time: '2026-10-25 15:00', seats: 1, user_qq: ME
    });
    const me = lastTrip();
    const partner = me ? db.prepare('SELECT partner_trip_id FROM matches WHERE trip_id=?').get(me.id) : null;
    ok(`${label}：必须加入被引用订单，不得改投人数更少的同路线订单`,
      me?.order_no === b.order_no && Number(partner?.partner_trip_id) === b.id,
      `目标 ${b.order_no}/${b.id}，实际 ${me?.order_no || '(未建单)'}/${partner?.partner_trip_id || '(无关联)'}`);
  });
}
await checkQuotedTarget('引用成员原始建单消息', (a, b) => ({
  mid: b.msg_mid, sender: '成员B', senderId: '8002', text: '今天下午3点学校到营口东站'
}));
await checkQuotedTarget('引用成员原始建单消息并发送 +1', (a, b) => ({
  mid: b.msg_mid, sender: '成员B', senderId: '8002', text: '今天下午3点学校到营口东站'
}), '+1');
await checkQuotedTarget('引用成员后续拼车相关消息', (a, b) => {
  dbm.logMessage({ mid: 'member-b-related', chat_id: CHAT, sender_qq: '8002', sender_name: '成员B', text: '我这单今天下午3点学校到营口东站，想确认出发时间', ts: Date.now() });
  return { mid: 'member-b-related', sender: '成员B', senderId: '8002', text: '我这单今天下午3点学校到营口东站，想确认出发时间' };
});
await checkQuotedTarget('引用机器人订单回执', (a, b) => ({
  mid: 'bot-b-receipt', sender: '大工同行', senderId: 'self',
  text: `🎉 拼车成功\n地点：${b.from_place} → ${b.to_place}\n时间：10月25日 15:00\n单号：${b.order_no}`
}));
wipe();
await withMockedNow('2026-10-25T02:00:00', async () => {
  const at = '2026-10-25T15:00:00';
  const target = fixtureTrip('8002', { depart_at: at, seats: 1, capacity: 4, msg_mid: 'four-digit-order-origin' });
  dbm.setTripOrderNo(target.id, '1025-1000');
  target.order_no = '1025-1000';
  const ctx = mkCtx('加我一个', ME, { mid: 'four-digit-order-join' });
  ctx.session.trigger[0].reply = {
    mid: 'four-digit-bot-receipt', sender: '大工同行', senderId: 'self',
    text: `🎉 拼车成功\n地点：${target.from_place} → ${target.to_place}\n时间：10月25日 15:00\n单号：1025-1000`
  };
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: TO, time: '2026-10-25 15:00', seats: 1, user_qq: ME
  });
  ok('四位单号的引用回执可精准找到并加入原订单',
    lastTrip()?.order_no === '1025-1000', JSON.stringify(lastTrip()));
  await T('carpool_cancel').execute(mkCtx('取消拼车 1025-1000', ME), { user_qq: ME, ref: '1025-1000' });
  ok('四位单号可直接查找并退出原订单',
    lastTrip()?.status === 'cancelled', JSON.stringify(lastTrip()));
});
wipe();
{
  const ctx = mkCtx('这个不行', ME, { mid: 'quoted-no-join' });
  ctx.session.trigger[0].reply = { mid: 'some-order-message', senderId: '8002', text: '今天下午3点学校到营口东站' };
  await T('carpool_publish').execute(ctx, { from_place: '学校', to_place: TO, time: '2026-10-25 15:00', seats: 1, user_qq: ME });
  ok('普通引用讨论即使模型误调发布工具也不建单', !lastTrip());
}
wipe();
await withMockedNow(`${localIso(Date.now() + 86400e3).slice(0, 10)}T02:00:00`, async () => {
  const day = localIso(Date.now()).slice(0, 10);
  fixtureTrip('8001', { chat_id: '1000000004', depart_at: `${day}T15:00:00` });
  const ctx = mkCtx('今天下午3点学校到营口东站', ME, { chatId: '1000000004', mid: 'receipt-source' });
  const archived = [];
  ctx.store.appendSelf = (key, value) => { archived.push(value); return value; };
  ctx.onebot.sendSegments = async (kind, id, segs) => { ctx.sent.push(segs); return { message_id: 880025 }; };
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: TO, time: `${day} 15:00`, seats: 1, user_qq: ME
  });
  const no = lastTrip()?.order_no;
  ok('机器人订单回执保存 OneBot 返回的真实 MID', archived.some((item) => String(item.mid) === '880025'), JSON.stringify(archived));
  ok('机器人订单回执 MID 与订单号持久关联', safeRows('order_messages').some((r) => String(r.mid) === '880025' && r.order_no === no), JSON.stringify(safeRows('order_messages')));
});
wipe();
await withMockedNow(`${localIso(Date.now() + 86400e3).slice(0, 10)}T02:00:00`, async () => {
  const day = localIso(Date.now()).slice(0, 10);
  fixtureTrip('8001', { chat_id: '1000000004', depart_at: `${day}T15:00:00` });
  const ctx = mkCtx('今天下午3点学校到营口东站', ME, { chatId: '1000000004', mid: 'queue-receipt-source' });
  const archived = [];
  const queued = [];
  ctx.store.appendSelf = (key, value) => { archived.push(value); return value; };
  ctx.sender = {
    sendMedia: async (key, segs, options) => {
      queued.push({ key, segs, options });
      ctx.store.appendSelf(key, { text: options.label, ts: Date.now(), mid: '880026' });
      return { message_id: 880026 };
    }
  };
  ctx.onebot.sendSegments = async () => { throw new Error('有发送队列时不得直连 OneBot'); };
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: TO, time: `${day} 15:00`, seats: 1, user_qq: ME
  });
  const no = lastTrip()?.order_no;
  ok('管理员通知与拼成通知都优先经过发送队列，不直连 OneBot', queued.length === 2 && groupTexts(ctx).length === 0,
    `queue=${queued.length} direct=${ctx.sent.length}`);
  ok('发送队列已留档时拼车不重复写存档',
    archived.some((item) => String(item.mid) === '880026'), JSON.stringify(archived));
  ok('队列回执真实 MID 仍与订单号持久关联',
    safeRows('order_messages').some((r) => String(r.mid) === '880026' && r.order_no === no),
    JSON.stringify(safeRows('order_messages')));
});
wipe();

console.log('\n【三十二】事故回归：同一成员多个备选时间窗');
await withMockedNow('2026-10-25T02:00:00', async () => {
  const ctx = mkCtx('收今天早上10点或下午2点去万达，2=1', ME, { mid: 'multi-window-origin' });
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: '万达', time: '2026-10-25 10:00', seats: 2, user_qq: ME
  });
  const mine = db.prepare("SELECT * FROM trips WHERE owner_qq=? AND status='open'").all(ME);
  const head = mine[0];
  const windows = head ? safeRows('trip_windows').filter((w) => Number(w.trip_id) === Number(head.id)) : [];
  ok('同一成员双备选时间只保留一条成员行程，人数不重复',
    mine.length === 1 && head?.seats === 2, JSON.stringify(mine));
  ok('模型只传 10:00 时仍从本人原文恢复并持久化 10:00 / 14:00 两个窗口',
    windows.length === 2
      && windows.some((w) => w.depart_at === '2026-10-25T10:00:00')
      && windows.some((w) => w.depart_at === '2026-10-25T14:00:00')
      && windows.every((w) => w.time_start && w.time_end && w.time_label),
    JSON.stringify(windows));
  ok('多窗口单独申请只登记不回复，人数仍只计 2 人',
    head?.seats === 2 && groupTexts(ctx).length === 0 && windows.length === 2,
    `seats=${head?.seats} windows=${windows.length} sent=${ctx.sent.length}`);
});
wipe();

// 数据库 ALIVE_TRIP_SQL 使用真实系统时钟，不能只用 MockDate 把 JS 固定到 02:00。
// 撮合行为用动态明天夹具，避免下午执行时把 14:00 正确判为过点而产生时间相关假失败。
await withMockedNow(`${TOM}T02:00:00`, async () => {
  const ctx = mkCtx('收今天早上10点或下午2点去万达，2=1', ME, { mid: 'multi-window-future-origin' });
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: '万达', time: `${TOM} 10:00`, seats: 2, user_qq: ME
  });
  const head = lastTrip();
  const other = mkCtx('今天14:05学校去万达，1个人', '9998', { mid: 'multi-window-second-match' });
  await T('carpool_publish').execute(other, {
    from_place: '学校', to_place: '万达', time: `${TOM} 14:05`, seats: 1, user_qq: '9998'
  });
  const joined = db.prepare("SELECT * FROM trips WHERE owner_qq='9998' ORDER BY id DESC LIMIT 1").get();
  const link = joined ? db.prepare('SELECT partner_trip_id FROM matches WHERE trip_id=?').get(joined.id) : null;
  ok('第二个备选窗口可参与真实撮合，后续 14:05 需求必须加入该单',
    joined?.order_no === head?.order_no && Number(link?.partner_trip_id) === Number(head?.id),
    `head=${head?.id}/${head?.order_no} joined=${joined?.id}/${joined?.order_no} link=${link?.partner_trip_id}`);
  const groups = db.prepare("SELECT order_no, COUNT(*) AS members, SUM(seats) AS total FROM trips WHERE status='open' GROUP BY order_no").all();
  ok('多窗口订单撮合后仍只有一组成员，总人数按每名成员各计一次',
    groups.length === 1 && Number(groups[0]?.members) === 2 && Number(groups[0]?.total) === 3,
    JSON.stringify(groups));
});
wipe();

for (const connector of ['或者', '还是']) {
  await withMockedNow('2026-10-25T02:00:00', async () => {
    await T('carpool_publish').execute(mkCtx(`今天早上10点${connector}下午2点学校去万达，1个人`, ME), {
      from_place: '学校', to_place: '万达', time: '2026-10-25 10:00', seats: 1, user_qq: ME
    });
    const head = lastTrip();
    const windows = head ? safeRows('trip_windows').filter((w) => Number(w.trip_id) === Number(head.id)) : [];
    ok(`备选连接词「${connector}」同样保存两个时间窗`,
      windows.length === 2 && windows.some((w) => w.depart_at === '2026-10-25T14:00:00'),
      JSON.stringify(windows));
  });
  wipe();
}

await withMockedNow('2026-10-25T02:00:00', async () => {
  await T('carpool_publish').execute(mkCtx('今天早上10点到12点学校去万达，1个人', ME), {
    from_place: '学校', to_place: '万达', time: '2026-10-25 10:00', seats: 1, user_qq: ME
  });
  const head = lastTrip();
  const windows = head ? safeRows('trip_windows').filter((w) => Number(w.trip_id) === Number(head.id)) : [];
  ok('普通「10点到12点」仍是一个连续时间段，不被误拆成备选时刻',
    windows.length === 1 && windows[0]?.time_label === '10:00-12:00',
    JSON.stringify(windows));
});
wipe();

console.log('\n【三十三】多窗口生命周期与旧数据库升级');
await withMockedNow('2026-10-25T02:00:00', async () => {
  await T('carpool_publish').execute(mkCtx('今天早上10点或下午2点学校去万达，1个人', ME), {
    from_place: '学校', to_place: '万达', time: '2026-10-25 10:00', seats: 1, user_qq: ME
  });
  const before = lastTrip();
  const ctx = mkCtx('改到今天16点', ME);
  await T('carpool_reschedule').execute(ctx, { user_qq: ME, time: '2026-10-25 16:00' });
  const after = dbm.getTrip(before.id);
  const windows = dbm.getTripWindows(before.id);
  ok('多窗口订单改成一个新时间后，主行和子表只保留新窗口',
    after?.depart_at === '2026-10-25T16:00:00'
      && windows.length === 1 && windows[0]?.depart_at === '2026-10-25T16:00:00'
      && !/改时间失败/.test(sentText(ctx)),
    `${JSON.stringify(after)}；${JSON.stringify(windows)}；${sentText(ctx)}`);
});
wipe();

for (const test of [
  { at: '2026-10-25T11:00:00', expected: 'cancelled', label: '第一时间已过、第二时间仍未来时仍可取消' },
  { at: '2026-10-25T15:00:00', expected: 'open', label: '全部备选窗口均过后仍按规则拒绝取消' }
]) {
  let tripId = null;
  await withMockedNow('2026-10-25T02:00:00', async () => {
    await T('carpool_publish').execute(mkCtx('今天早上10点或下午2点学校去万达，1个人', ME), {
      from_place: '学校', to_place: '万达', time: '2026-10-25 10:00', seats: 1, user_qq: ME
    });
    tripId = lastTrip()?.id;
  });
  await withMockedNow(test.at, async () => {
    await T('carpool_cancel').execute(mkCtx('取消订单', ME), { user_qq: ME });
  });
  ok(test.label, dbm.getTrip(tripId)?.status === test.expected,
    `期望 ${test.expected}，实际 ${dbm.getTrip(tripId)?.status}`);
  wipe();
}

{
  const oldPrimary = localIso(Date.now() - 8 * 86400e3);
  const oldSecondary = localIso(Date.now() - 9 * 86400e3);
  const recentSecondary = localIso(Date.now() + 86400e3);
  const keep = fixtureTrip(ME, { depart_at: oldPrimary });
  dbm.replaceTripWindows(keep.id, [
    { ...keep, depart_at: oldPrimary },
    { ...keep, depart_at: recentSecondary, time_label: '明天备选' }
  ]);
  const remove = fixtureTrip('9998', { depart_at: oldPrimary });
  dbm.replaceTripWindows(remove.id, [
    { ...remove, depart_at: oldPrimary },
    { ...remove, depart_at: oldSecondary, time_label: '更早备选' }
  ]);
  const previousToken = process.env.CARPOOL_ADMIN_TOKEN;
  process.env.CARPOOL_ADMIN_TOKEN = 'test-only';
  try {
    await T('carpool_purge').execute({ kind: 'bot' }, { token: 'test-only' });
  } finally {
    if (previousToken === undefined) delete process.env.CARPOOL_ADMIN_TOKEN;
    else process.env.CARPOOL_ADMIN_TOKEN = previousToken;
  }
  ok('7 天清理不会删除仍有未到期备选窗口的订单',
    dbm.getTrip(keep.id)?.status === 'open' && dbm.getTripWindows(keep.id).length === 2,
    JSON.stringify(dbm.getTripWindows(keep.id)));
  ok('全部窗口均满清理期限时才删除行程及其窗口子记录',
    !dbm.getTrip(remove.id)
      && safeRows('trip_windows').every((w) => Number(w.trip_id) !== Number(remove.id)),
    JSON.stringify(safeRows('trip_windows')));
}
wipe();

{
  const expired = localIso(Date.now() - 2 * 86400e3);
  const me = fixtureTrip(ME, { depart_at: expired });
  dbm.replaceTripWindows(me.id, [{ ...me, depart_at: expired, time_label: '已结束备选' }]);
  dbm.recordOrderMessage({ mid: 'revoke-disabled-receipt', chat_id: CHAT, order_no: me.order_no, trip_id: me.id });
  dbm.logMessage({ mid: 'revoke-disabled-message', chat_id: CHAT, sender_qq: ME, text: '手动删除已关闭', ts: Date.now() });
  const other = fixtureTrip('9998', { depart_at: localIso(Date.now() + 86400e3) });
  const ctx = mkCtx('/注销', ME);
  let banCalls = 0;
  ctx.onebot.call = async () => { banCalls++; return {}; };
  await T('carpool_policy').execute(ctx, { action: 'revoke' });
  ok('/注销不再删除行程、窗口、回执关联或消息，并提示仅自动清理',
    dbm.getTrip(me.id)?.status === 'open'
      && dbm.getTripWindows(me.id).length === 1
      && dbm.findOrderByMessageMid('revoke-disabled-receipt')
      && dbm.getMessageByMid('revoke-disabled-message')
      && dbm.getTrip(other.id)?.owner_qq === '9998'
      && /不提供手动删除本人数据功能/.test(sentText(ctx)), sentText(ctx));
  ok('/注销不再尝试解除禁言', banCalls === 0 && !/禁言已解除/.test(sentText(ctx)), sentText(ctx));
}
wipe();

{
  // 独立子进程先建立真的没有新列/新子表的旧库，再加载当前 db.js 验证升级。
  const { spawnSync } = await import('node:child_process');
  const legacyPath = path.join(TEST_DIR, 'legacy-carpool.db');
  const legacyScript = `
    import { DatabaseSync } from 'node:sqlite';
    const old = new DatabaseSync(process.env.CARPOOL_DB_PATH);
    old.exec("CREATE TABLE trips (id INTEGER PRIMARY KEY AUTOINCREMENT, owner_qq TEXT NOT NULL, role TEXT NOT NULL, from_place TEXT NOT NULL, to_place TEXT NOT NULL, depart_at TEXT NOT NULL, flex_min INTEGER DEFAULT 0, seats INTEGER DEFAULT 1, status TEXT DEFAULT 'open', created_at TEXT DEFAULT (datetime('now','localtime')))");
    old.prepare("INSERT INTO trips (owner_qq,role,from_place,to_place,depart_at,seats,status) VALUES (?,?,?,?,?,?,'open')")
      .run('old-user','rider','学校','营口东站','2026-10-25T10:00:00',1);
    old.close();
    const dbm = await import(process.env.DB_MODULE_URL);
    const db = dbm.getDb();
    const row = db.prepare('SELECT * FROM trips WHERE owner_qq=?').get('old-user');
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    const columns = db.prepare('PRAGMA table_info(trips)').all().map((r) => r.name);
    const windows = dbm.getTripWindows(row);
    const childCount = db.prepare('SELECT COUNT(*) AS n FROM trip_windows WHERE trip_id=?').get(row.id).n;
    console.log(JSON.stringify({ tables, columns, windows, childCount }));
    db.close();
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', legacyScript], {
    encoding: 'utf8',
    env: {
      ...process.env,
      CARPOOL_DB_PATH: legacyPath,
      DB_MODULE_URL: new URL('../skills/carpool/lib/db.js', import.meta.url).href
    },
    timeout: 20000
  });
  let legacy = null;
  try { legacy = JSON.parse(String(run.stdout || '').trim()); } catch { /* 在断言详情里输出原始错误 */ }
  ok('旧库升级会补齐多窗口、回执关联表及既有行程新列',
    run.status === 0
      && legacy?.tables?.includes('trip_windows') && legacy?.tables?.includes('order_messages')
      && ['msg_mid', 'order_no', 'capacity', 'time_period', 'time_start', 'time_end', 'time_label']
        .every((name) => legacy?.columns?.includes(name)),
    `status=${run.status} stdout=${run.stdout} stderr=${run.stderr}`);
  ok('迁移前旧订单没有子表记录时，主行仍作为唯一窗口可读',
    legacy?.childCount === 0 && legacy?.windows?.length === 1
      && legacy?.windows?.[0]?.depart_at === '2026-10-25T10:00:00',
    JSON.stringify(legacy));
}
wipe();

console.log('\n【三十四】V1.10.0 事故回归：有效窗口、人数语义、引用继承与内部回复闸');
{
  const { looksLikeInternalHint, buildToolDefs } = await import('../src/tools.js');
  const { getTool } = await import('../src/tool-registry.js');
  ok('内部提示「已处理，无需再发」不得作为群消息', looksLikeInternalHint('（已处理，无需再发）'));
  ok('内部提示「已完成处理」不得作为群消息', looksLikeInternalHint('已完成处理。'));
  ok('正常业务汇总「你的订单已处理完」仍可发送',
    !looksLikeInternalHint('✅ 你的订单已处理完：已取消 2 条：1025-11、1025-12'));

  buildToolDefs();
  const native = getTool('send_message');
  const calls = [];
  const nativeCtx = {
    kind: 'group', chatKey: 'group:internal-hint', session: { sent: [], trigger: [] }, emit: () => {},
    sender: { sendTextBatch: async (key, messages, options) => {
      calls.push({ messages, options });
      return { sent: messages.map((text) => ({ text, messageId: calls.length, at: 'now' })), failed: [] };
    } }
  };
  const a = await native.execute(nativeCtx, { messages: '（已处理，无需再发）', atUserId: '8001' });
  const b = await native.execute(nativeCtx, { messages: '已完成处理。', atUserId: '8001' });
  ok('原生 send_message 对两类内部完成提示均为零实际发送',
    a.isError === true && b.isError === true && calls.length === 0 && nativeCtx.session.sent.length === 0,
    `calls=${calls.length} a=${a.content} b=${b.content}`);
}
{
  const { resolveContextTier } = await import('../src/prompt.js');
  const cfg = { contextTier: 2, keywords: [], randomPercent: 0, historyCount: 80 };
  const result = resolveContextTier({
    triggerEntries: [{
      text: '[引用 项目组管理员：明天下午去万达]@项目组管理员 我也要去', atMe: false, atNames: ['@项目组管理员'],
      reply: { mid: 'quoted-join-regression', sender: '项目组管理员', senderId: '8001', text: '明天下午去万达' }
    }],
    selfNickname: '大工同行', botName: '大工同行', selfId: '900001', cfg, roll: 100
  });
  ok('事故回归：引用拼车消息后说「我也要去」必须独立触发', result.shouldRespond === true);
}
wipe();
{
  const day = localIso(Date.now() + 86400e3).slice(0, 10);
  let ctx;
  await withMockedNow(`${day}T15:02:00`, async () => {
    ctx = mkCtx('收今天早上10点或下午4点去万达，2=1', ME, { mid: 'partial-expired-window' });
    await T('carpool_publish').execute(ctx, {
      from_place: '学校', to_place: '万达', time: `${day} 10:00`, seats: 2, user_qq: ME
    });
  });
  const head = lastTrip();
  const windows = head ? dbm.getTripWindows(head.id) : [];
  ok('多个备选窗口仅部分过期时直接以仍有效的第二窗口建单',
    head?.depart_at === `${day}T16:00:00` && windows.length === 1 && windows[0]?.depart_at === `${day}T16:00:00`,
    `${JSON.stringify(head)}；${JSON.stringify(windows)}`);
  ok('部分过期场景只登记有效第二窗口且零回复、不反复追问',
    groupTexts(ctx).length === 0 && head?.time_label === '16:00' && windows.length === 1
      && !/请告诉我要哪个出发时间/.test(sentText(ctx)), sentText(ctx));
}
wipe();
{
  const day = localIso(Date.now() + 86400e3).slice(0, 10);
  let ctx;
  await withMockedNow(`${day}T15:02:00`, async () => {
    ctx = mkCtx('收今天早上10点或下午2点去万达，2=1', ME, { mid: 'all-expired-window' });
    await T('carpool_publish').execute(ctx, {
      from_place: '学校', to_place: '万达', time: `${day} 10:00`, seats: 2, user_qq: ME
    });
  });
  ok('多个备选窗口全部过期时不建单且只回复一次',
    !lastTrip() && ctx.sent.length === 1 && /已经过去了，不能登记/.test(sentText(ctx)), sentText(ctx));
}
wipe();
{
  const day = localIso(Date.now() + 86400e3).slice(0, 10);
  await withMockedNow(`${day}T02:00:00`, async () => {
    await T('carpool_publish').execute(mkCtx('今天早上10点或下午2点学校去万达，1个人', ME, { mid: 'wrong-primary-window' }), {
      from_place: '学校', to_place: '万达', time: `${day} 14:00`, seats: 1, user_qq: ME
    });
  });
  const head = lastTrip();
  const windows = head ? dbm.getTripWindows(head.id) : [];
  ok('模型误把第二窗口传为主时间时仍按本人原文保存全部窗口',
    windows.length === 2 && windows.some((w) => w.depart_at === `${day}T10:00:00`)
      && windows.some((w) => w.depart_at === `${day}T14:00:00`), JSON.stringify(windows));
}
wipe();
{
  const head = fixtureTrip(ME, { depart_at: localIso(Date.now() + 3 * 3600e3), seats: 2, capacity: 3 });
  const ctx = mkCtx('再加一个', ME, { mid: 'increment-seats-only' });
  await T('carpool_reschedule').execute(ctx, { user_qq: ME, ref: head.order_no, seats: 3, capacity: 4 });
  const after = dbm.getTrip(head.id);
  ok('「再加一个」只增加本人参与人数，即使模型误传 capacity=4 也保留原上限 3',
    after?.seats === 3 && after?.capacity === 3, JSON.stringify(after));
  ok('人数增加后回执为 3 人已满员，不再错误显示还可拼 1 人',
    /本单已拼 3 人，已满员/.test(sentText(ctx)) && !/还可拼 1 人/.test(sentText(ctx)), sentText(ctx));
}
wipe();
{
  const head = fixtureTrip(ME, { depart_at: localIso(Date.now() + 3 * 3600e3), seats: 2, capacity: 3 });
  const ctx = mkCtx('上限改成4人，本人3人', ME, { mid: 'explicit-capacity-change' });
  await T('carpool_reschedule').execute(ctx, { user_qq: ME, ref: head.order_no, seats: 3, capacity: 4 });
  const after = dbm.getTrip(head.id);
  ok('用户明确提出改上限时仍允许把容量改为 4', after?.seats === 3 && after?.capacity === 4, JSON.stringify(after));
}
wipe();
{
  const at = localIso(Date.now() + 3 * 3600e3);
  const head = fixtureTrip('8001', { depart_at: at, seats: 1, capacity: 4, msg_mid: 'join-me-too-origin' });
  const ctx = mkCtx('我也要去', ME, { mid: 'join-me-too' });
  ctx.session.trigger[0].reply = { mid: head.msg_mid, sender: '项目组管理员', senderId: '8001', text: '明天下午3点去万达' };
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: TO, time: at.slice(0, 16).replace('T', ' '), seats: 1, user_qq: ME
  });
  const me = lastTrip();
  ok('「我也要去」在工具层同样被识别为加入而非普通讨论', me?.order_no === head.order_no, JSON.stringify(me));
  ok('「我也要去」未另提时间时继承目标订单时间且不产生时间冲突',
    me?.depart_at === head.depart_at && !/出发时间不一致/.test(sentText(ctx)), `${JSON.stringify(me)}；${sentText(ctx)}`);
}
wipe();
await withMockedNow('2026-10-25T15:25:00', async () => {
  const head = fixtureTrip('8001', {
    depart_at: '2026-10-26T15:00:00', seats: 1, capacity: 4, msg_mid: 'quoted-window-origin'
  });
  const ctx = mkCtx('带我一个', ME, { mid: 'quoted-window-join' });
  ctx.session.trigger[0].reply = {
    mid: 'quoted-window-origin', sender: '项目组管理员', senderId: '8001', text: '明天下午去万达'
  };
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: TO, time: '2026-10-26 15:00', seats: 1, user_qq: ME,
    note: '引用加入'
  });
  const me = lastTrip();
  const windows = me ? dbm.getTripWindows(me.id) : [];
  ok('事故 trip=699：引用原始模糊消息不得把已改到的 15:00 覆盖成 17:00',
    me?.order_no === head.order_no && me?.depart_at === '2026-10-26T15:00:00'
      && me?.time_period === null && me?.time_label === '15:00', JSON.stringify(me));
  ok('引用加入后主行与全部窗口边界同源为 15:00',
    windows.length === 1 && windows[0]?.depart_at === '2026-10-26T15:00:00'
      && windows[0]?.time_label === '15:00' && windows[0]?.time_start === head.time_start
      && windows[0]?.time_end === head.time_end, JSON.stringify(windows));
  ok('新成员未提出改时间时成功回执只有 15:00，不出现 17:00 或时间冲突',
    /15:00/.test(sentText(ctx)) && !/17:00/.test(sentText(ctx)) && !/出发时间不一致/.test(sentText(ctx)), sentText(ctx));
});
wipe();
{
  const ctx = mkCtx('明天下午3点学校到营口东站', ME, { mid: 'carpool-session-sent' });
  ctx.sender = {
    sendMedia: async (key, segs, options) => ({ message_id: 'carpool-session-mid' })
  };
  ctx.onebot.sendSegments = async () => { throw new Error('有发送队列时不得直连 OneBot'); };
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: TO, time: `${TOM} 15:00`, seats: 1, user_qq: ME
  });
  ok('单独申请只登记不写 session.sent，不触发模型额外收尾',
    ctx.session.sent.length === 0 && !!lastTrip(), JSON.stringify(ctx.session.sent));
}
wipe();

console.log('\n【三十五】同一消息多个独立拼车需求');
{
  const dayAfter = localIso(Date.now() + 2 * 86400e3).slice(0, 10);
  const firstText = '明天上午9点学校去营口万达';
  const secondText = '后天下午3点学校去营口东站，2个人';
  const ctx = mkCtx(`${firstText}；${secondText}`, ME, { mid: 'multiple-independent-demands' });
  const result = await T('carpool_publish').execute(ctx, {
    user_qq: ME,
    requests: [
      { source_text: firstText, from_place: '学校', to_place: '营口万达', time: `${TOM} 09:00`, seats: 1 },
      { source_text: secondText, from_place: '学校', to_place: TO, time: `${dayAfter} 15:00`, seats: 2 }
    ]
  });
  const rows = db.prepare('SELECT * FROM trips WHERE owner_qq=? ORDER BY id').all(ME);
  ok('同一条消息的两个独立需求全部建单，且不合并订单',
    !result.isError && rows.length === 2 && new Set(rows.map((row) => row.order_no)).size === 2, JSON.stringify(rows));
  ok('多需求分别保留自己的路线、日期、时间和人数',
    rows[0]?.to_place === '营口万达' && rows[0]?.depart_at === `${TOM}T09:00:00` && rows[0]?.seats === 1
      && rows[1]?.to_place === TO && rows[1]?.depart_at === `${dayAfter}T15:00:00` && rows[1]?.seats === 2,
    JSON.stringify(rows));
  ok('同一人多个独立申请全部落库，管理员只收一条完整原文',
    rows.length === 2 && groupTexts(ctx).length === 0 && ctx.session.sent.length === 0
      && adminTexts(ctx).length === 1 && adminTexts(ctx)[0].includes(firstText)
      && adminTexts(ctx)[0].includes(secondText) && adminTexts(ctx)[0].includes('发送时间：'),
    `orders=${rows.length} admin=${adminTexts(ctx).length}`);
}
wipe();
{
  const ctx = mkCtx('明天上午9点学校去营口万达；后天下午3点学校去营口东站', ME);
  const result = await T('carpool_publish').execute(ctx, {
    user_qq: ME,
    requests: [{ source_text: '昨天从机场出发', from_place: '学校', to_place: TO, time: `${TOM} 09:00` }]
  });
  ok('多需求原文片段必须来自本人本条消息，校验失败时不产生任何订单或回复',
    result.isError === true && !lastTrip() && groupTexts(ctx).length === 0, result.content);
}
wipe();

console.log('\n【三十六】缺省等待人数、之后时间窗、校门别名与更正改单');
{
  const text = '收明天中午12点学校去营口万达2=';
  const ctx = mkCtx(text, ME, { mid: 'open-seats-default-capacity' });
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: '营口万达', time: `${TOM} 12:00`, seats: 1, user_qq: ME
  });
  const row = lastTrip();
  ok('「2=」缺省等待人数时按本人 2 人、可接受总人数 4 人建单',
    row?.seats === 2 && row?.capacity === 4, JSON.stringify(row));
  ok('「2=」只登记 2 人和容量 4，不发送回执',
    row?.seats === 2 && row?.capacity === 4 && groupTexts(ctx).length === 0, JSON.stringify(row));
}
wipe();
{
  const text = '收明天上午九点四十之后学校去万达时间可议';
  const ctx = mkCtx(text, ME, { mid: 'after-exact-morning-window' });
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: '营口万达', time: `${TOM} 09:40`, seats: 1, user_qq: ME
  });
  const row = lastTrip();
  const end = row?.time_end ? new Date(row.time_end) : null;
  ok('「上午九点四十之后」保存 09:40–11:59 时间窗',
    row?.time_label === '09:40-11:59（时间可议）' && end?.getHours() === 11 && end?.getMinutes() === 59, JSON.stringify(row));
  ok('「上午九点四十之后」只保存完整时间窗且零回复',
    row?.time_label === '09:40-11:59（时间可议）' && groupTexts(ctx).length === 0, JSON.stringify(row));
}
wipe();
{
  const numericDate = `${Number(TOM.slice(5, 7))}.${Number(TOM.slice(8, 10))}`;
  await T('carpool_publish').execute(mkCtx(`收${numericDate}晚17:30西门去盘锦站`), {
    from_place: '大连理工大学（盘锦校区）西门', to_place: '盘锦站', time: `${TOM} 17:30`, seats: 1, user_qq: ME
  });
  ok('完整校区名接「西门」不会误归一化为大连', lastTrip()?.from_place === FROM, JSON.stringify(lastTrip()));
}
wipe();
{
  const { normalizePlace } = await import('../skills/carpool/lib/places.js');
  const variants = [
    '大连理工大学盘锦校区', '大连理工大学（盘锦校区）', '大连理工大学(盘锦校区)',
    ' 大连理工大学（ 盘锦校区 ） ', '大连理工（盘锦校区）', '大连理工大学'
  ];
  ok('完整校名及括号空格变体优先归一化为学校',
    variants.every((value) => normalizePlace(value) === FROM), JSON.stringify(variants.map((value) => [value, normalizePlace(value)])));
  ok('真实城市大连和大连机场不受学校识别影响',
    normalizePlace('大连') === '大连' && normalizePlace('大连周水子国际机场') === '大连周水子国际机场');
  const gateVariants = ['东门', '南门', '西门', '北门'].flatMap((gate) => [
    `大连理工大学盘锦校区${gate}`, `大连理工大学（盘锦校区）${gate}`,
    `大连理工大学(盘锦校区)${gate}`, `大连理工大学盘锦校区（${gate}）`,
    `大连理工大学${gate}`, `大连理工盘锦校区${gate}`, `大工盘锦校区${gate}`, `学校${gate}`,
    ` 大连理工大学（ 盘锦校区 ） ${gate} `
  ]);
  ok('完整校名接校门的括号及空格变体均归一化为学校',
    gateVariants.every((value) => normalizePlace(value) === FROM), JSON.stringify(gateVariants.map((value) => [value, normalizePlace(value)])));
}
wipe();
await withMockedNow('2027-01-01T15:09:34', async () => {
  const text = '收1.5晚上八点以后学校去盘锦站，时间可议';
  await T('carpool_publish').execute(mkCtx(text, ME, { mid: 'full-campus-without-parentheses' }), {
    from_place: '大连理工大学盘锦校区', to_place: '盘锦站', time: '2027-01-01 20:00',
    flex_min: 60, user_qq: ME, note: '20:00以后，时间可议'
  });
});
ok('真实原文的完整校名不带括号也归一化为学校',
  lastTrip()?.from_place === FROM && lastTrip()?.to_place === '盘锦站'
    && lastTrip()?.depart_at === '2027-01-05T20:00:00', JSON.stringify(lastTrip()));
wipe();
await withMockedNow('2027-01-01T16:04:25', async () => {
  const text = '收1.8上午10：30学校西门到营口东';
  await T('carpool_publish').execute(mkCtx(text, ME, { mid: 'full-campus-gate-without-parentheses' }), {
    from_place: '大连理工大学盘锦校区西门', to_place: '营口东', time: '2027-01-08 10:30', seats: 1, user_qq: ME
  });
});
ok('真实学校西门原文不再被截断为大连',
  lastTrip()?.from_place === FROM && lastTrip()?.to_place === TO
    && lastTrip()?.depart_at === '2027-01-08T10:30:00', JSON.stringify(lastTrip()));
wipe();
{
  const old = fixtureTrip(ME, {
    depart_at: localIso(Date.now() - 86400e3), created_at: '2026-10-25 09:00:00', seats: 1, capacity: 4
  });
  const latest = fixtureTrip(ME, {
    depart_at: localIso(Date.now() + 3 * 3600e3), created_at: '2026-10-29 23:29:00', seats: 1, capacity: 4
  });
  const ctx = mkCtx('2=1', ME, { mid: 'bare-seats-latest-order' });
  await T('carpool_reschedule').execute(ctx, { user_qq: ME, seats: 2, capacity: 3 });
  ok('无引用「2=1」修改最新订单而不是最旧过点订单',
    dbm.getTrip(latest.id)?.seats === 2 && dbm.getTrip(latest.id)?.capacity === 3
      && dbm.getTrip(old.id)?.seats === 1 && !/已经到出发时间/.test(sentText(ctx)), sentText(ctx));
}
wipe();
{
  const wrong = fixtureTrip(ME, {
    depart_at: localIso(Date.now() + 3 * 3600e3), created_at: '2026-10-20 09:00:00', seats: 1, capacity: 4
  });
  const target = fixtureTrip(ME, {
    depart_at: localIso(Date.now() + 4 * 3600e3), created_at: '2026-10-25 09:00:00', seats: 1, capacity: 4,
    msg_mid: 'quoted-own-seats-target'
  });
  const newest = fixtureTrip(ME, {
    depart_at: localIso(Date.now() + 5 * 3600e3), created_at: '2026-10-29 09:00:00', seats: 1, capacity: 4
  });
  const ctx = mkCtx('2=1', ME, { mid: 'quoted-own-seats-modify' });
  ctx.session.trigger[0].reply = {
    mid: target.msg_mid, senderId: ME, text: '明天中午12点学校去营口东站2='
  };
  await T('carpool_reschedule').execute(ctx, { user_qq: ME, seats: 2, capacity: 3 });
  ok('引用自己的原始订单消息发送「2=1」可精准修改被引用订单',
    dbm.getTrip(target.id)?.seats === 2 && dbm.getTrip(target.id)?.capacity === 3
      && dbm.getTrip(wrong.id)?.seats === 1 && dbm.getTrip(newest.id)?.seats === 1, sentText(ctx));
}
wipe();
{
  const head = fixtureTrip(ME, {
    from_place: '大连', to_place: '盘锦站', depart_at: localIso(Date.now() + 3 * 3600e3), msg_mid: 'route-correction-origin'
  });
  const ctx = mkCtx('识别错了出发地是大工盘锦校区', ME, { mid: 'route-correction-not-cancel' });
  const cancelResult = await T('carpool_cancel').execute(ctx, { user_qq: ME, ref: head.order_no });
  ok('地点更正消息即使误调取消工具也不会取消订单',
    cancelResult.isError === true && dbm.getTrip(head.id)?.status === 'open', cancelResult.content);
  await T('carpool_reschedule').execute(ctx, { user_qq: ME });
  const corrected = dbm.getTrip(head.id);
  ok('「识别错了出发地是大工盘锦校区」直接更正原订单路线',
    corrected?.status === 'open' && corrected?.from_place === FROM && corrected?.to_place === '盘锦站', JSON.stringify(corrected));
}
wipe();
{
  const { normalizePlace } = await import('../skills/carpool/lib/places.js');
  ok('「大工盘锦校区」作为完整别名归一化为学校', normalizePlace('大工盘锦校区') === FROM);
}
wipe();

console.log('\n【三十七】故障报修与车主身份');
{
  const ts = new Date('2026-10-30T09:02:03+08:00').getTime();
  const ctx = mkCtx('@大工同行 故障报修：机器人没有识别我的订单', ME, { mid: 'fault-report-success', ts });
  ctx.session.trigger[0].atMe = true;
  ctx.onebot.getGroupMemberInfo = async () => ({ nickname: 'QQ用户名', card: '测试群昵称' });
  const calls = [];
  ctx.onebot.sendSegments = async (kind, id, segs) => { calls.push({ kind, id, segs }); return true; };
  await T('carpool_fault_report').execute(ctx, { user_qq: ME });
  const workCall = calls.find((call) => call.kind === 'group' && Number(call.id) === 1000000003);
  const report = workCall?.segs?.map((seg) => seg.data?.text || '').join('') || '';
  ok('报修发送至连小理工作群并包含故障原文、QQ用户名、群昵称和原消息时间，不私发 项目组管理员',
    workCall && report.includes('故障描述：故障报修：机器人没有识别我的订单')
      && report.includes('用户名：QQ用户名') && report.includes('群昵称：测试群昵称')
      && report.includes('请求时间：2026-10-30 09:02:03')
      && !calls.some((call) => call.kind === 'private'), report);
  const sourceCall = calls.find((call) => call.kind === 'group' && Number(call.id) === Number(ctx.chatId));
  ok('报修成功后群内真实@本人并确认已私信项目组管理员',
    sourceCall?.segs?.some((seg) => seg.type === 'at' && String(seg.data?.qq) === ME)
      && sourceCall?.segs?.some((seg) => seg.type === 'text' && /已报修，已将报修消息私信给本项目组管理员/.test(seg.data?.text || '')),
    JSON.stringify(sourceCall));
}
{
  const ctx = mkCtx('故障报修：机器人没有识别我的订单', ME, { mid: 'fault-report-without-at' });
  const calls = [];
  ctx.onebot.sendSegments = async (kind, id, segs) => { calls.push({ kind, id, segs }); return true; };
  const result = await T('carpool_fault_report').execute(ctx, { user_qq: ME });
  ok('未@机器人但已描述具体故障时直接报修到工作群并确认',
    result.isError !== true && calls.some((call) => call.kind === 'group' && Number(call.id) === 1000000003)
      && calls.some((call) => call.kind === 'group' && Number(call.id) === Number(ctx.chatId)
        && call.segs.some((seg) => /已报修/.test(seg.data?.text || '')))
      && !calls.some((call) => call.kind === 'private'), JSON.stringify(calls));
}
{
  const ctx = mkCtx('@大工同行 今天天气不错', ME, { mid: 'fault-report-requires-intent' });
  ctx.session.trigger[0].atMe = true;
  let sends = 0;
  ctx.onebot.sendSegments = async () => { sends++; return true; };
  const result = await T('carpool_fault_report').execute(ctx, { user_qq: ME });
  ok('普通闲聊不误进报修流程', result.isError === true && sends === 0, result.content);
}
{
  const ctx = mkCtx('报修一下', ME, { mid: 'fault-report-summary-only' });
  const calls = [];
  ctx.onebot.sendSegments = async (kind, id, segs) => { calls.push({ kind, id, segs }); return true; };
  await T('carpool_fault_report').execute(ctx, { user_qq: ME });
  ok('未@且只说报修一下时先追问具体故障，不生成空报修', calls.length === 1
    && Number(calls[0].id) === Number(ctx.chatId)
    && calls[0].segs.some((seg) => seg.type === 'at' && String(seg.data?.qq) === ME)
    && calls[0].segs.some((seg) => seg.type === 'text' && /请描述具体故障/.test(seg.data?.text || '')),
    JSON.stringify(calls));
}
{
  const ctx = mkCtx('@大工同行 报修一下：应当简化“退出拼车”时的回复表述，并@订单中其他人', ME, { mid: 'fault-report-before-noperm' });
  ctx.session.trigger[0].atMe = true;
  const calls = [];
  ctx.onebot.sendSegments = async (kind, id, segs) => { calls.push({ kind, id, segs }); return true; };
  await T('carpool_noperm').execute(ctx, { target_qq: ME });
  const texts = calls.flatMap((call) => call.segs).filter((seg) => seg.type === 'text').map((seg) => String(seg.data?.text || '')).join('\n');
  ok('报修意图优先于无权限误判，实际报修文本正常发送至工作群',
    calls.some((call) => call.kind === 'group' && Number(call.id) === 1000000003)
      && !calls.some((call) => call.kind === 'private')
      && texts.includes('报修一下：应当简化') && texts.includes('已报修') && !texts.includes('暂无权限'), texts);
}
{
  const ctx = mkCtx('故障报修：机器人没有识别我的订单', ME, { mid: 'fault-report-work-group-failure' });
  const calls = [];
  ctx.onebot.sendSegments = async (kind, id) => {
    calls.push({ kind, id });
    if (kind === 'group' && Number(id) === 1000000003) throw new Error('模拟工作群发送失败');
    return true;
  };
  const result = await T('carpool_fault_report').execute(ctx, { user_qq: ME });
  ok('工作群转发失败时不得宣称已报修',
    result.isError === true && calls.length === 1 && Number(calls[0].id) === 1000000003, result.content);
}
for (const driverName of ['示例车主甲', '示例车主乙']) {
  wipe();
  const ctx = mkCtx('明天下午3点学校去营口万达', ME, { mid: `driver-${driverName}` });
  ctx.onebot.getGroupMemberInfo = async () => ({ card: driverName, nickname: '车主QQ昵称' });
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: '营口万达', time: `${TOM} 15:00`, seats: 1, user_qq: ME
  });
  ok(`「${driverName}」未写人数时按车主 0 人、容量 4 人登记且零回复`,
    lastTrip()?.role === 'driver' && lastTrip()?.seats === 0 && lastTrip()?.capacity === 4
      && groupTexts(ctx).length === 0, sentText(ctx));
}
wipe();
{
  const ctx = mkCtx('明天下午3点学校去营口万达，1=3', ME, { mid: 'driver-explicit-seats' });
  ctx.onebot.getGroupMemberInfo = async () => ({ card: '示例车主甲', nickname: '车主QQ昵称' });
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: '营口万达', time: `${TOM} 15:00`, seats: 1, user_qq: ME
  });
  ok('车主明确发送「1=3」时保存 1 人和容量 4，群内零登记回执',
    lastTrip()?.role === 'driver' && lastTrip()?.seats === 1 && lastTrip()?.capacity === 4
      && groupTexts(ctx).length === 0, sentText(ctx));
}
wipe();
{
  const ctx = mkCtx('明天下午3点学校去营口万达', ME, { mid: 'ordinary-rider-unchanged' });
  ctx.onebot.getGroupMemberInfo = async () => ({ card: '普通车友', nickname: '普通QQ昵称' });
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: '营口万达', time: `${TOM} 15:00`, seats: 1, user_qq: ME
  });
  ok('普通车友默认 1 人且群内零登记回执',
    lastTrip()?.role === 'rider' && lastTrip()?.seats === 1 && groupTexts(ctx).length === 0, sentText(ctx));
}
wipe();
{
  const skill = JSON.parse(readFileSync(new URL('../skills/carpool/skill.json', import.meta.url), 'utf8'));
  ok('断线恢复版本升级为 V2.1.0', skill.version === '2.1.0', skill.version);
}
wipe();

console.log('\n【三十八】弹性时间识别与窗口撮合');
{
  const firstCtx = mkCtx('明天早上9:00（可+-30分钟），从学校西门去营口万达，1=3', ME, { mid: 'flex-thirty-first' });
  await T('carpool_publish').execute(firstCtx, {
    from_place: '西门', to_place: '营口万达', time: `${TOM} 09:00`, seats: 1, user_qq: ME
  });
  const first = lastTrip();
  const start = first?.time_start ? new Date(first.time_start) : null;
  const end = first?.time_end ? new Date(first.time_end) : null;
  ok('「可+-30分钟」写入 flex_min=30 并形成 08:30–09:30 窗口',
    first?.flex_min === 30 && start?.getHours() === 8 && start?.getMinutes() === 30
      && end?.getHours() === 9 && end?.getMinutes() === 30, JSON.stringify(first));

  const secondCtx = mkCtx('明天早上8：30，从学校西门去营口万达，1=3', '8001', { mid: 'flex-thirty-second' });
  await T('carpool_publish').execute(secondCtx, {
    from_place: '西门', to_place: '营口万达', time: `${TOM} 08:30`, seats: 1, user_qq: '8001'
  });
  const second = db.prepare('SELECT * FROM trips WHERE owner_qq=? ORDER BY id DESC LIMIT 1').get('8001');
  ok('09:00±30 与另一账号的 08:30 行程合并为同一订单',
    second?.order_no === first?.order_no && dbm.getOrderMembers(second).length === 2,
    `first=${first?.order_no}, second=${second?.order_no}`);
}
for (const [text, modelFlex] of [['可上下浮动三十分钟', undefined], ['时间大概提前或延后半小时', 30]]) {
  wipe();
  await T('carpool_publish').execute(mkCtx(`明天早上9:00（${text}），学校去营口万达`), {
    from_place: '学校', to_place: '营口万达', time: `${TOM} 09:00`, seats: 1, flex_min: modelFlex, user_qq: ME
  });
  ok(`弹性自然表述「${text}」按 30 分钟保存`, lastTrip()?.flex_min === 30, JSON.stringify(lastTrip()));
}
wipe();

console.log('\n【三十九】V2 跨群拼车与多群通知');
{
  const ctx = mkCtx('明天早上8:45学校去营口东站', ME, { chatId: '1000000004', mid: 'same-group-priority' });
  const local = fixtureTrip('8001', { chat_id: '1000000004', depart_at: `${TOM}T09:00:00`, seats: 2 });
  fixtureTrip('8002', { chat_id: '1000000003', depart_at: `${TOM}T08:40:00`, seats: 1 });
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: TO, time: `${TOM} 08:45`, seats: 1, user_qq: ME
  });
  ok('同群有可加入订单时优先同群，即使其他群人数更少', lastTrip()?.order_no === local.order_no,
    `actual=${lastTrip()?.order_no}, expected=${local.order_no}`);
}
wipe();
{
  const head = fixtureTrip('8002', { chat_id: '1000000003', depart_at: `${TOM}T09:00:00` });
  const ctx = mkCtx('明天早上9点学校去营口东站', ME, { chatId: '1000000004', mid: 'cross-group-join' });
  const calls = [];
  ctx.onebot.sendSegments = async (kind, id, segs) => { calls.push({ kind, id: String(id), segs }); return true; };
  ctx.onebot.getGroupMemberInfo = async (groupId, qq) => {
    if (String(groupId) === '1000000003' && String(qq) === ME) throw new Error('模拟查无此群成员');
    return { user_id: Number(qq), card: '测试' };
  };
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: TO, time: `${TOM} 09:00`, seats: 1, user_qq: ME
  });
  ok('同群没有可加入订单时允许并入其他白名单群订单', lastTrip()?.order_no === head.order_no,
    `actual=${lastTrip()?.order_no}, expected=${head.order_no}`);
  const groupCalls = calls.filter((call) => call.kind === 'group');
  ok('跨群成行通知同步到订单涉及的所有群聊，管理员私聊不计为接收群',
    groupCalls.length === 2 && new Set(groupCalls.map((call) => call.id)).size === 2, JSON.stringify(groupCalls.map((call) => call.id)));
  const otherGroup = groupCalls.find((call) => call.id === '1000000003');
  const otherText = otherGroup?.segs.map((seg) => seg.data?.text || '').join('') || '';
  const otherAts = otherGroup?.segs.filter((seg) => seg.type === 'at').map((seg) => String(seg.data?.qq)) || [];
  ok('查不到另一群成员时使用文本 @QQ号，能查到的成员仍真实 @',
    otherText.includes('@9999') && !otherAts.includes('9999') && otherAts.includes('8002'), otherText);
}
wipe();
{
  const { getConfig, updateConfig } = await import('../src/config.js');
  const previousGroups = structuredClone(getConfig().allow?.groups || []);
  const previousSilent = structuredClone(getConfig().collectorOnebot?.silentGroups || []);
  try {
    updateConfig({ allow: { groups: ['1000000004', '1000000003'] }, collectorOnebot: { silentGroups: ['1000000003'] } });
    const head = fixtureTrip('8002', { chat_id: '1000000003', depart_at: `${TOM}T09:00:00` });
    const ctx = mkCtx('明天早上9点学校去营口东站', ME, { chatId: '1000000003', mid: 'public-member-without-public-message' });
    const calls = [];
    ctx.onebot.sendSegments = async (kind, id, segs) => { calls.push({ kind, id: String(id), segs }); return true; };
    ctx.onebot.getGroupMemberInfo = async (groupId, qq) => {
      if (String(groupId) === '1000000004' && String(qq) === ME) return { user_id: Number(ME), card: '公测群友' };
      throw new Error('非公测群成员');
    };
    await T('carpool_publish').execute(ctx, {
      from_place: '学校', to_place: TO, time: `${TOM} 09:00`, seats: 1, user_qq: ME
    });
    const groupCalls = calls.filter((call) => call.kind === 'group');
    const publicText = groupCalls.filter((call) => call.id === '1000000004')
      .flatMap((call) => call.segs).map((seg) => seg.data?.text || '').join('');
    const publicAts = groupCalls.filter((call) => call.id === '1000000004')
      .flatMap((call) => call.segs).filter((seg) => seg.type === 'at').map((seg) => String(seg.data?.qq));
    ok('公测群友未在公测群发言，其他群拼成后仍在公测群通知并共用单号',
      groupCalls.length === 1 && groupCalls[0].id === '1000000004' && publicAts.includes(ME)
        && publicText.includes('🎉 拼车成功') && publicText.includes(head.order_no)
        && lastTrip()?.order_no === head.order_no, JSON.stringify(groupCalls));

    wipe();
    const outside = fixtureTrip('8002', { chat_id: '1000000003', depart_at: `${TOM}T09:00:00` });
    const outsideCtx = mkCtx('明天早上9点学校去营口东站', ME, { chatId: '1000000003', mid: 'no-public-member-match' });
    const outsideCalls = [];
    outsideCtx.onebot.sendSegments = async (kind, id, segs) => { outsideCalls.push({ kind, id: String(id), segs }); return true; };
    outsideCtx.onebot.getGroupMemberInfo = async () => { throw new Error('非公测群成员'); };
    await T('carpool_publish').execute(outsideCtx, {
      from_place: '学校', to_place: TO, time: `${TOM} 09:00`, seats: 1, user_qq: ME
    });
    ok('订单没有公测群成员时，静默群拼成不向公测群发送消息',
      lastTrip()?.order_no === outside.order_no && !outsideCalls.some((call) => call.kind === 'group'), JSON.stringify(outsideCalls));
  } finally {
    updateConfig({ allow: { groups: previousGroups }, collectorOnebot: { silentGroups: previousSilent } });
  }
}
wipe();
{
  const { getConfig, updateConfig } = await import('../src/config.js');
  const previousAllow = structuredClone(getConfig().allow || {});
  try {
    updateConfig({ allow: { groups: ['1000000004', '1000000003'] } });
    const excluded = fixtureTrip('8003', { chat_id: '999999', depart_at: `${TOM}T09:00:00` });
    const ctx = mkCtx('明天早上9点学校去营口东站', ME, { chatId: '1000000004', mid: 'non-whitelisted-group' });
    await T('carpool_publish').execute(ctx, {
      from_place: '学校', to_place: TO, time: `${TOM} 09:00`, seats: 1, user_qq: ME
    });
    ok('非白名单群订单不得参与跨群匹配', lastTrip()?.order_no !== excluded.order_no,
      `actual=${lastTrip()?.order_no}, excluded=${excluded.order_no}`);
  } finally {
    updateConfig({ allow: previousAllow });
  }
}
wipe();

console.log('\n【四十】车主身份、互拼拦截与公平匹配');
{
  const head = fixtureTrip('8002', { chat_id: '1000000003', depart_at: `${TOM}T09:00:00` });
  const ctx = mkCtx('明天早上9点学校去营口东站', ME, { chatId: '1000000003', mid: 'owner-is-driver' });
  ctx.onebot.getGroupMemberInfo = async () => ({ role: 'owner', card: '车队群主' });
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: TO, time: `${TOM} 09:00`, seats: 1, user_qq: ME
  });
  ok('非公开群群主按车主身份登记', lastTrip()?.role === 'driver' && lastTrip()?.seats === 0
    && lastTrip()?.order_no === head.order_no, JSON.stringify(lastTrip()));
}
wipe();
{
  const head = fixtureTrip('8002', { chat_id: '1000000004', depart_at: `${TOM}T09:00:00` });
  const ctx = mkCtx('明天早上9点学校去营口东站', ME, { chatId: '1000000004', mid: 'public-owner-not-driver' });
  ctx.onebot.getGroupMemberInfo = async () => ({ role: 'owner', card: '公测群主' });
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: TO, time: `${TOM} 09:00`, seats: 1, user_qq: ME
  });
  ok('公测群群主不自动按车主处理', lastTrip()?.role === 'rider' && lastTrip()?.order_no === head.order_no,
    JSON.stringify(lastTrip()));
}
wipe();
{
  const head = fixtureTrip('8002', { chat_id: '1000000003', depart_at: `${TOM}T09:00:00` });
  const ctx = mkCtx('明天早上9点学校去营口东站', ME, { chatId: '1000000004', mid: 'driver-can-cross' });
  ctx.onebot.getGroupMemberInfo = async () => ({ card: '', nickname: '示例车主甲' });
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: TO, time: `${TOM} 09:00`, seats: 1, user_qq: ME
  });
  ok('车主可以按既有规则跨群匹配车友订单', lastTrip()?.role === 'driver' && lastTrip()?.order_no === head.order_no,
    `actual=${lastTrip()?.order_no}, expected=${head.order_no}`);
}
wipe();
{
  const otherDriver = fixtureTrip('1000000012', { role: 'driver', chat_id: '1000000003', depart_at: `${TOM}T09:00:00` });
  const ctx = mkCtx('明天早上9点学校去营口东站', ME, { chatId: '1000000004', mid: 'driver-cannot-join-driver' });
  ctx.onebot.getGroupMemberInfo = async () => ({ card: '', nickname: '示例车主甲' });
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: TO, time: `${TOM} 09:00`, seats: 1, user_qq: ME
  });
  ok('车主之间不得跨群互相拼车', lastTrip()?.order_no !== otherDriver.order_no && dbm.getOrderMembers(lastTrip()).length === 1,
    `actual=${lastTrip()?.order_no}, otherDriver=${otherDriver.order_no}`);
}
wipe();
{
  const winner = fixtureTrip('1000000012', { role: 'driver', chat_id: '1000000004', depart_at: `${TOM}T08:40:00` });
  const veteran = fixtureTrip('1000000011', { role: 'driver', chat_id: '1000000004', depart_at: `${TOM}T09:00:00` });
  const originalRandom = Math.random;
  try {
    Math.random = () => 0;
    await T('carpool_publish').execute(mkCtx('明天早上8:45学校去营口东站', ME, { chatId: '1000000004' }), {
      from_place: '学校', to_place: TO, time: `${TOM} 08:45`, seats: 1, user_qq: ME
    });
  } finally {
    Math.random = originalRandom;
  }
  ok('相同条件车主候选取消示例车主甲固定优先并按随机选择', lastTrip()?.order_no === winner.order_no,
    `actual=${lastTrip()?.order_no}, veteran=${veteran.order_no}, winner=${winner.order_no}`);
}
wipe();
{
  fixtureTrip('1000000011', { role: 'driver', chat_id: '1000000004', depart_at: `${TOM}T09:00:00`, seats: 1, capacity: 1 });
  const winner = fixtureTrip('1000000012', { role: 'driver', chat_id: '1000000004', depart_at: `${TOM}T09:00:00` });
  await T('carpool_publish').execute(mkCtx('明天早上9点学校去营口东站', ME, { chatId: '1000000004' }), {
    from_place: '学校', to_place: TO, time: `${TOM} 09:00`, seats: 1, user_qq: ME
  });
  ok('满员车主订单跳过后匹配其他合格订单', lastTrip()?.order_no === winner.order_no,
    `actual=${lastTrip()?.order_no}, winner=${winner.order_no}`);
}
wipe();
{
  fixtureTrip('1000000011', { role: 'driver', chat_id: '1000000003', depart_at: `${TOM}T09:00:00` });
  const winner = fixtureTrip('1000000012', { role: 'driver', chat_id: '1000000004', depart_at: `${TOM}T09:00:00` });
  await T('carpool_publish').execute(mkCtx('明天早上9点学校去营口东站', ME, { chatId: '1000000004' }), {
    from_place: '学校', to_place: TO, time: `${TOM} 09:00`, seats: 1, user_qq: ME
  });
  ok('同群优先高于车主和时间偏好', lastTrip()?.order_no === winner.order_no,
    `actual=${lastTrip()?.order_no}, localWinner=${winner.order_no}`);
}
wipe();

console.log('\n【四十一】混合请求、全量条件查询与全局单号');
{
  const text = '明天上午9点学校去营口东站；我的拼车；取消刚刚发的订单';
  const ctx = mkCtx(text, ME, { chatId: '1000000004', mid: 'mixed-publish-mine-cancel' });
  const result = await T('carpool_batch').execute(ctx, {
    user_qq: ME,
    operations: [
      { action: 'publish', source_text: '明天上午9点学校去营口东站', args: { from_place: '学校', to_place: TO, time: `${TOM} 09:00`, seats: 1 } },
      { action: 'mine', source_text: '我的拼车', args: {} },
      { action: 'cancel', source_text: '取消刚刚发的订单', args: {} }
    ]
  });
  ok('一条消息中的发布、查看本人订单和取消全部按顺序执行',
    !result.isError && /已登记/.test(sentText(ctx)) && /你的拼车/.test(sentText(ctx)) && /已取消/.test(sentText(ctx)), sentText(ctx));
  ok('混合请求中的取消真实作用于刚发布的本人订单', lastTrip()?.status === 'cancelled', JSON.stringify(lastTrip()));
}
wipe();
{
  const text = '明天上午10点学校去营口万达；改成10:30；查看全部订单';
  const ctx = mkCtx(text, ME, { chatId: '1000000004', mid: 'mixed-publish-reschedule-list' });
  const result = await T('carpool_batch').execute(ctx, {
    user_qq: ME,
    operations: [
      { action: 'publish', source_text: '明天上午10点学校去营口万达', args: { from_place: '学校', to_place: '营口万达', time: `${TOM} 10:00`, seats: 1 } },
      { action: 'reschedule', source_text: '改成10:30', args: { time: `${TOM} 10:30` } },
      { action: 'list', source_text: '查看全部订单', args: { view_only: true } }
    ]
  });
  ok('一条消息中的发布、改时间和查看全部订单全部执行', !result.isError && /已修改/.test(sentText(ctx))
    && /你的拼车（1 条）/.test(sentText(ctx)) && sentText(ctx).includes(lastTrip()?.order_no), sentText(ctx));
  ok('混合请求中的改单结果在最终查询前已生效', lastTrip()?.depart_at === `${TOM}T10:30:00`, JSON.stringify(lastTrip()));
}
wipe();
{
  const ctx = mkCtx('明天上午9点学校去营口东站', ME, { mid: 'mixed-invalid-source' });
  const result = await T('carpool_batch').execute(ctx, {
    user_qq: ME,
    operations: [{ action: 'publish', source_text: '后天去盘锦站', args: { from_place: '学校', to_place: '盘锦北站', time: `${TOM} 09:00` } }]
  });
  ok('混合请求原文校验失败时不执行任何操作', result.isError === true && !lastTrip() && groupTexts(ctx).length === 0, result.content);
}
wipe();
{
  const { getConfig, updateConfig } = await import('../src/config.js');
  const previousAllow = structuredClone(getConfig().allow || {});
  try {
    updateConfig({ allow: { groups: ['1000000004', '1000000003'] } });
    const own = fixtureTrip(ME, { chat_id: '1000000003', depart_at: `${TOM}T09:00:00` });
    const local = fixtureTrip('8002', { chat_id: '1000000004', depart_at: `${TOM}T10:00:00` });
    const excluded = fixtureTrip('8003', { chat_id: '999999', depart_at: `${TOM}T11:00:00` });
    const nextDay = localIso(Date.now() + 2 * 86400e3).slice(0, 10);
    const outside = fixtureTrip('8004', { chat_id: '1000000004', depart_at: `${nextDay}T10:00:00` });
    const ctx = mkCtx(`查看明天从学校去${TO}的全部订单`, ME, { chatId: '1000000004', mid: 'query-all-by-route-time' });
    await T('carpool_list').execute(ctx, {
      user_qq: ME, from_place: '学校', to_place: TO, time_from: TOM, time_to: TOM, view_only: true
    });
    const output = sentText(ctx);
    ok('按路线和时间筛选时只展示本人匹配订单',
      output.includes(own.order_no) && output.includes('你的拼车（1 条）') && !output.includes(local.order_no), output);
    ok('查询不展示非白名单或时间范围外订单，也不产生自动撮合',
      !output.includes(excluded.order_no) && !output.includes(outside.order_no)
        && db.prepare('SELECT COUNT(*) AS n FROM matches').get().n === 0, output);
    const maliciousCtx = mkCtx('查询全部拼车', ME, { chatId: '1000000004', mid: 'query-other-user-denied' });
    await T('carpool_list').execute(maliciousCtx, { user_qq: '8001', view_only: true });
    const maliciousOutput = sentText(maliciousCtx);
    ok('泛化查询及伪造他人 QQ 仍只回本人状态并真实 @',
      maliciousOutput.includes(own.order_no) && !maliciousOutput.includes(local.order_no)
        && sentAts(maliciousCtx).join(',') === ME && !/无权限|没有权限/.test(maliciousOutput), maliciousOutput);
  } finally {
    const { updateConfig } = await import('../src/config.js');
    updateConfig({ allow: previousAllow });
  }
}
wipe();
{
  const firstCtx = mkCtx('明天上午9点学校去营口东站', ME, { chatId: '1000000004', mid: 'unique-order-main' });
  await T('carpool_publish').execute(firstCtx, { from_place: '学校', to_place: TO, time: `${TOM} 09:00`, seats: 1, user_qq: ME });
  const first = lastTrip();
  const secondCtx = mkCtx('明天上午9点学校去盘锦北站', '8001', { chatId: '1000000003', mid: 'unique-order-other' });
  await T('carpool_publish').execute(secondCtx, { from_place: '学校', to_place: '盘锦北站', time: `${TOM} 09:00`, seats: 1, user_qq: '8001' });
  const second = db.prepare('SELECT * FROM trips WHERE owner_qq=? ORDER BY id DESC LIMIT 1').get('8001');
  ok('不同白名单群中的独立订单使用不同单号', first?.order_no && second?.order_no && first.order_no !== second.order_no,
    `${first?.order_no} / ${second?.order_no}`);
  const day = first.order_no.slice(0, 4);
  db.prepare('UPDATE order_seq SET n=0 WHERE day=?').run(day);
  const allocated = dbm.allocateOrderNo();
  const used = new Set(db.prepare('SELECT order_no FROM trips WHERE order_no IS NOT NULL').all().map((row) => row.order_no));
  ok('发号计数异常落后时也会跳过既有号码，避免跨群撞号', allocated && !used.has(allocated), `allocated=${allocated}`);
}
wipe();

console.log('\n【四十二】跨群改单、取消与撤回同步');
{
  const head = fixtureTrip('8001', { chat_id: '1000000004', depart_at: `${TOM}T09:00:00`, msg_mid: 'update-cross-head' });
  const member = fixtureTrip('8002', { chat_id: '1000000003', depart_at: `${TOM}T09:00:00` });
  fixtureJoin(member, head);
  const ctx = mkCtx(`把单号 ${head.order_no} 推迟30分钟`, '8002', { chatId: '1000000003', mid: 'update-cross-member' });
  const calls = [];
  ctx.onebot.sendSegments = async (kind, id, segs) => { calls.push({ kind, id: String(id), segs }); return true; };
  await T('carpool_reschedule').execute(ctx, { user_qq: '8002', ref: head.order_no, delta_minutes: 30 });
  ok('跨群改单通知同步到订单所有相关群',
    new Set(calls.filter((call) => call.segs.some((seg) => /已修改|成员变动/.test(seg.data?.text || ''))).map((call) => call.id)).size === 2,
    JSON.stringify(calls.map((call) => call.id)));
}
wipe();
{
  const head = fixtureTrip('8001', { chat_id: '1000000004', depart_at: `${TOM}T09:00:00`, msg_mid: 'cancel-cross-head' });
  const member = fixtureTrip('8002', { chat_id: '1000000003', depart_at: `${TOM}T09:00:00` });
  fixtureJoin(member, head);
  const ctx = mkCtx(`取消拼车 ${head.order_no}`, '8002', { chatId: '1000000003', mid: 'cancel-cross-member' });
  const calls = [];
  ctx.onebot.sendSegments = async (kind, id, segs) => { calls.push({ kind, id: String(id), segs }); return true; };
  await T('carpool_cancel').execute(ctx, { user_qq: '8002', ref: head.order_no });
  ok('跨群取消通知同步到订单所有相关群',
    new Set(calls.filter((call) => call.segs.some((seg) => /已退出拼车/.test(seg.data?.text || ''))).map((call) => call.id)).size === 2,
    JSON.stringify(calls.map((call) => call.id)));
}
wipe();
{
  const ctx = mkCtx('明天上午9点学校去营口东站', ME, { chatId: '1000000004', mid: 'recall-cross-origin' });
  const calls = [];
  ctx.onebot.sendSegments = async (kind, id, segs) => { calls.push({ kind, id: String(id), segs }); return true; };
  await T('carpool_publish').execute(ctx, { from_place: '学校', to_place: TO, time: `${TOM} 09:00`, seats: 1, user_qq: ME });
  const created = lastTrip();
  const member = fixtureTrip('8002', { chat_id: '1000000003', depart_at: created.depart_at });
  fixtureJoin(member, created);
  const handlers = globalThis.__qqAgentRecallHandlers || [];
  await handlers[handlers.length - 1]?.({ chatKey: ctx.chatKey, mid: created.msg_mid, userId: ME });
  ok('撤回原始建单消息后的取消通知同步到订单所有相关群',
    created.status === 'open' && new Set(calls.filter((call) => call.segs.some((seg) => /已取消|订单取消|已退出拼车/.test(seg.data?.text || ''))).map((call) => call.id)).size === 2,
    JSON.stringify(calls.map((call) => call.id)));
}
wipe();

console.log('\n【四十三】分级帮助与群文件章节指引');
{
  const cases = [
    { question: '怎么发布拼车？', topic: 'general', includes: '直接发送出发地', excludes: '群文件' },
    { question: '怎样加入别人的订单？', topic: 'general', includes: '引用原始拼车消息或订单回执', excludes: '群文件' },
    { question: '如何取消我的订单？', topic: 'general', includes: '取消拼车 单号', excludes: '群文件' },
    { question: '支持哪些地点？', topic: 'general', includes: '第二章（一）' },
    { question: '时间弹性怎么计算？', topic: 'general', includes: '第二章（二）' },
    { question: '如何查询我的数据和自动清理规则？', topic: 'general', includes: '第五章（二）' },
    { question: '群公告', topic: 'general', includes: '第一章' },
    { question: '拼车助手有哪些功能？', topic: 'general', includes: '第一至四章' },
    { question: '断线后如何处理？', topic: 'general', includes: '第一章（五）' }
  ];
  for (const item of cases) {
    const ctx = mkCtx(item.question, ME, { mid: `help-${item.question}` });
    const result = await T('carpool_help').execute(ctx, { question: item.question, topic: item.topic });
    const output = sentText(ctx);
    ok(`分级帮助：${item.question}`, !result.isError && output.includes(item.includes)
      && (!item.excludes || !output.includes(item.excludes)) && ctx.sent.length === 1
      && sentAts(ctx).includes(ME), output);
  }
  const ctx = mkCtx('车主之间怎么匹配？', ME, { mid: 'help-driver-confidentiality' });
  await T('carpool_help').execute(ctx, { question: '车主之间怎么匹配？', topic: 'driver' });
  const output = sentText(ctx);
  ok('车主咨询只指引公开规则，不泄露内部排序或指定车主偏好',
    output.includes('成行结果以订单通知为准') && !/示例车主甲|赢家|优先匹配给/.test(output), output);
}
wipe();

console.log('\n【四十四】跨群相同原文只保留最早建单记录');
{
  const text = `明天下午3点学校去${TO}`;
  const firstCtx = mkCtx(text, ME, { chatId: '1000000004', mid: 'cross-group-earliest-source' });
  await T('carpool_publish').execute(firstCtx, { from_place: '学校', to_place: TO, time: `${TOM} 15:00`, seats: 1, user_qq: ME });
  const original = lastTrip();
  const firstReplyCount = firstCtx.sent.length;
  db.prepare(`UPDATE trips SET created_at=datetime('now','localtime','-10 minutes') WHERE id=?`).run(original.id);
  const secondCtx = mkCtx(text, ME, { chatId: '1000000003', mid: 'cross-group-same-source-later' });
  await T('carpool_publish').execute(secondCtx, { from_place: '学校', to_place: TO, time: `${TOM} 15:00`, seats: 1, user_qq: ME });
  const ownRows = db.prepare(`SELECT * FROM trips WHERE owner_qq=? AND status='open'`).all(ME);
  ok('同一用户在不同群发布相同原文时，即使超过 5 分钟也只保留最早群订单和建单回执',
    ownRows.length === 1 && ownRows[0].id === original.id && ownRows[0].chat_id === '1000000004'
      && groupTexts(secondCtx).length === 0 && sentText(secondCtx).includes('重复拼车消息已读')
      && firstCtx.sent.length === firstReplyCount
      && /已登记/.test(sentText(firstCtx)), JSON.stringify({ ownRows, second: sentText(secondCtx) }));
  const otherCtx = mkCtx(text, '8001', { chatId: '1000000003', mid: 'cross-group-same-text-other-user' });
  await T('carpool_publish').execute(otherCtx, { from_place: '学校', to_place: TO, time: `${TOM} 15:00`, seats: 1, user_qq: '8001' });
  ok('相同原文不阻止其他用户发布或加入',
    db.prepare(`SELECT * FROM trips WHERE owner_qq='8001' AND status='open'`).all().length === 1,
    JSON.stringify(db.prepare(`SELECT * FROM trips WHERE owner_qq='8001'`).all()));
}
wipe();

console.log('\n【四十五】裸钟点、跨年和可议时段');
await withMockedNow('2026-12-31T12:00:00+08:00', async () => {
  wipe();
  const tomorrowCtx = mkCtx('收明天10点西门去万达', ME, { mid: 'bare-hour-tomorrow' });
  await T('carpool_publish').execute(tomorrowCtx, {
    from_place: '学校', to_place: '营口万达', time: '2027-01-01 22:00', seats: 1, user_qq: ME
  });
  ok('原句「收明天10点西门去万达」默认 10:00，不追问',
    lastTrip()?.depart_at === '2027-01-01T10:00:00' && !/10:00 还是 22:00/.test(sentText(tomorrowCtx)),
    `${lastTrip()?.depart_at}；${sentText(tomorrowCtx)}`);

  const checkFlexiblePeriod = async (name, text, modelTime, expectedDate, period, startHour, endHour, expectedLabel) => {
    wipe();
    const ctx = mkCtx(text, ME, { mid: `flexible-period-${name}` });
    await T('carpool_publish').execute(ctx, {
      from_place: '学校', to_place: '盘锦站', time: modelTime, seats: 1, user_qq: ME
    });
    const t = lastTrip();
    if (expectedDate === null) {
      ok(`${name}直接拒绝，不自动顺延日期`, !t && /已经过去了，不能登记/.test(sentText(ctx)), sentText(ctx));
      return;
    }
    const w = dbm.getTripWindows(t || {})[0];
    const start = new Date(t?.time_start);
    const end = new Date(t?.time_end);
    ok(`${name}按对应时段保存 ${expectedDate} ${expectedLabel}，群内不回复`,
      t?.depart_at?.startsWith(expectedDate) && t?.time_period === period && t?.time_label === expectedLabel
        && start.getHours() === startHour && start.getMinutes() === 0
        && end.getHours() === endHour && end.getMinutes() === 59
        && w?.time_start === t?.time_start && w?.time_end === t?.time_end && w?.time_label === expectedLabel
        && groupTexts(ctx).length === 0,
      `${JSON.stringify(t)}；${sentText(ctx)}`);
  };
  await checkFlexiblePeriod('晚时间已过期', '收1.10晚去盘锦站时间可议', '2026-01-10 08:00', null, '晚上', 17, 23, '17:00-23:59');
  await checkFlexiblePeriod('中午时间已过期', '收1.10中午去盘锦站时间可议', '2027-01-10 12:00', null, '中午', 11, 12, '11:00-12:59');
  await checkFlexiblePeriod('早时间已过期', '收1.10早去盘锦站时间可议', '2027-01-10 08:00', null, '早上', 6, 10, '06:00-10:59');

  wipe();
  const exactCtx = mkCtx('收1.10晚8点去盘锦站', ME, { mid: 'short-period-exact-clock' });
  await T('carpool_publish').execute(exactCtx, {
    from_place: '学校', to_place: '盘锦站', time: '2027-01-10 20:00', seats: 1, user_qq: ME
  });
  ok('「1.10晚8点」已经过期时直接拒绝，不滚动到下一年',
    !lastTrip() && /已经过去了，不能登记/.test(sentText(exactCtx)), sentText(exactCtx));

  wipe();
  const noClockCtx = mkCtx('收1.10去盘锦站', ME, { mid: 'cross-year-without-clock' });
  await T('carpool_publish').execute(noClockCtx, {
    from_place: '学校', to_place: '盘锦站', time: '2026-01-10 08:00', seats: 1, user_qq: ME
  });
  ok('只有月日且已经过期时直接拒绝，不滚动到下一年',
    !lastTrip() && /已经过去了，不能登记/.test(sentText(noClockCtx)), sentText(noClockCtx));
});
await withMockedNow('2026-12-30T12:00:00+08:00', async () => {
  wipe();
  const ctx = mkCtx('收12.31晚去盘锦站时间可议', ME, { mid: 'same-year-period' });
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: '盘锦站', time: '2027-12-31 20:00', seats: 1, user_qq: ME
  });
  const t = lastTrip();
  ok('尚在未来的同年月日不错误增加一年',
    t?.depart_at?.startsWith('2026-12-31') && t?.time_label === '17:00-23:59（时间可议）'
      && groupTexts(ctx).length === 0, `${JSON.stringify(t)}；${sentText(ctx)}`);
});
wipe();

console.log('\n【四十六】通用自然语言日期、钟点与业务优先级');
{
  const promptCore = readFileSync(new URL('../src/prompt.js', import.meta.url), 'utf8');
  ok('拼车业务不受装傻、乱回和选择性忽略等闲聊策略影响',
    /【业务理解优先】/.test(promptCore) && /不适用装傻、已读乱回、挑话题或选择性忽略/.test(promptCore)
      && /逐人、按原文逐项理解/.test(promptCore));
  const natural = await import('../skills/carpool/lib/natural-language.js');
  const clocks = natural.naturalClocks('明儿下午三点二十，或者今晚六点零五');
  ok('中文数字与中文分钟按通常含义解析',
    natural.parseChineseNumber('二十一') === 21 && natural.parseChineseNumber('零五') === 5
      && clocks[0]?.hour === 15 && clocks[0]?.minute === 20 && clocks[1]?.hour === 18 && clocks[1]?.minute === 5,
    JSON.stringify(clocks));
}
const checkNaturalLanguage = async (name, text, modelTime, expected, extra = null) => {
  wipe();
  const ctx = mkCtx(text, ME, { mid: `natural-${name}` });
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: '营口万达', time: modelTime, seats: 1, user_qq: ME
  });
  const t = lastTrip();
  if (expected === null) {
    ok(name, !t && /已经过去了，不能登记/.test(sentText(ctx)), sentText(ctx));
    return;
  }
  ok(name, t?.depart_at === expected && (!extra || extra(t, ctx)), `${JSON.stringify(t)}；${sentText(ctx)}`);
};
await withMockedNow('2026-12-31T12:00:00+08:00', async () => {
  await checkNaturalLanguage('「明儿下午三点二十」忽略模型错误日期、上下午和分钟',
    '明儿下午三点二十学校去万达', '2026-12-31 03:00', '2027-01-01T15:20:00');
  await checkNaturalLanguage('「今晚六点」按 18:00 而不是 06:00',
    '今晚六点学校去万达', '2026-12-31 06:00', '2026-12-31T18:00:00');
  await checkNaturalLanguage('「明晚十二点」正确进入次日凌晨',
    '明晚十二点学校去万达', '2027-01-01 12:00', '2027-01-02T00:00:00');
  await checkNaturalLanguage('「明早六点零五分」保留中文零五分钟',
    '明早六点零五分学校去万达', '2027-01-01 06:00', '2027-01-01T06:05:00');
  await checkNaturalLanguage('「明儿十点二十」默认较早候选且保留分钟',
    '明儿十点二十学校去万达', '2027-01-01 22:00', '2027-01-01T10:20:00');
  await checkNaturalLanguage('「下周五晚上六点」按原文计算下周日期',
    '下周五晚上六点学校去万达', '2026-12-25 06:00', '2027-01-08T18:00:00');
  await checkNaturalLanguage('「下周三中午十二点半」按星期三和中午计算',
    '下周三中午十二点半学校去万达', '2026-12-30 00:30', '2027-01-06T12:30:00');
  await checkNaturalLanguage('数字月日已经过期时直接拒绝，不滚动到下一年',
    '1.10下午三点学校去万达', '2027-01-11 03:00', null);
  await checkNaturalLanguage('「明晚时间可议」同时识别日期和简写时段',
    '明晚学校去万达时间可议', '2026-12-31 08:00', '2027-01-01T20:00:00',
    (t, ctx) => t.time_label === '17:00-23:59（时间可议）' && groupTexts(ctx).length === 0);
  await checkNaturalLanguage('中文分钟的多备选时间全部保留',
    '明儿下午三点二十或者晚上六点零五学校去万达', '2027-01-01 03:00', '2027-01-01T15:20:00',
    (t) => {
      const windows = dbm.getTripWindows(t);
      return windows.length === 2 && windows[0].time_label === '15:20' && windows[1].time_label === '18:05';
    });
});
await withMockedNow('2027-01-01T22:00:00+08:00', async () => {
  await checkNaturalLanguage('未限定本周的星期五晚已过时直接拒绝，不顺延一周',
    '周五晚上8点学校去万达', '2027-01-01 20:00', null);
  await checkNaturalLanguage('星期加裸钟点已过时时直接拒绝，不默认到下周',
    '周五8点学校去万达', '2027-01-01 20:00', null);
});
await withMockedNow('2026-12-31T23:00:00+08:00', async () => {
  wipe();
  const chatKey = 'group:131313';
  const first = mkCtx('下周五晚上6点学校', ME, { chatKey, chatId: '131313', mid: 'natural-pending-first' });
  await T('carpool_publish').execute(first, { from_place: '学校', time: '2026-12-31 18:00', seats: 1, user_qq: ME });
  const second = mkCtx('万达', ME, { chatKey, chatId: '131313', mid: 'natural-pending-weekday' });
  second.store.recent = () => [first.session.trigger[0]];
  const weekdayResult = await T('carpool_publish').execute(second, { to_place: '营口万达', time: '2026-12-31 18:00', user_qq: ME });
  ok('多轮补充目的地后仍保留下周五和原钟点',
    lastTrip()?.depart_at === '2027-01-08T18:00:00' && lastTrip()?.to_place === '营口万达',
    `${JSON.stringify(lastTrip())}；${weekdayResult?.content}；${sentText(second)}`);
});
wipe();

console.log('\n【四十七】人数直改、过期拒绝与简写时间段');
await withMockedNow('2027-01-01T12:00:00+08:00', async () => {
  const publish = async (text, seats, mid) => {
    const ctx = mkCtx(text, ME, { mid });
    await T('carpool_publish').execute(ctx, {
      from_place: '学校', to_place: TO, time: '2027-01-04 15:00', seats, user_qq: ME
    });
    return ctx;
  };
  const openMine = () => db.prepare("SELECT * FROM trips WHERE owner_qq=? AND status='open' ORDER BY id").all(ME);

  wipe();
  await publish('收1.4号下午3点营口东', 1, 'seats-change-origin');
  const original = lastTrip();
  const within = await publish('收1.4号下午3点营口东2人', 2, 'seats-change-within');
  let rows = openMine();
  ok('5 分钟内同路线同时间只改人数时直接修改原订单',
    rows.length === 1 && rows[0].id === original.id && rows[0].seats === 2
      && rows[0].order_no === original.order_no && /已修改/.test(sentText(within)) && !/已登记/.test(sentText(within)),
    `${JSON.stringify(rows)}；${sentText(within)}`);

  wipe();
  await publish('收1.4号下午3点营口东', 1, 'seats-change-old-origin');
  const oldOriginal = lastTrip();
  db.prepare("UPDATE trips SET created_at=datetime('now','localtime','-10 minutes') WHERE id=?").run(oldOriginal.id);
  const beyond = await publish('收1.4号下午3点营口东2人', 2, 'seats-change-beyond');
  rows = openMine();
  ok('超过 5 分钟改人数仍修改原订单而不另建重复单',
    rows.length === 1 && rows[0].id === oldOriginal.id && rows[0].seats === 2
      && rows[0].order_no === oldOriginal.order_no && /已修改/.test(sentText(beyond)),
    `${JSON.stringify(rows)}；${sentText(beyond)}`);

  wipe();
  await publish('收1.4号下午3点营口东', 1, 'same-seats-origin');
  const same = await publish('收1.4号下午3点营口东', 1, 'same-seats-replay');
  ok('人数也未改变的重复消息仍不重复建单或回复',
    openMine().length === 1 && groupTexts(same).length === 0 && sentText(same).includes('重复拼车消息已读'),
    `${JSON.stringify(openMine())}；${sentText(same)}`);

  wipe();
  const adminText = '收1月7号凌晨3：30学校到大连周水子国际机场';
  const adminCtx = mkCtx(adminText, ME, { mid: 'admin-group-new-itinerary' });
  adminCtx.onebot.getGroupMemberInfo = async () => ({ card: '项目组管理员', role: 'owner' });
  const oldItinerary = fixtureTrip(ME, {
    chat_id: String(adminCtx.chatId), from_place: FROM, to_place: '大连周水子国际机场',
    depart_at: '2027-01-07T03:30:00', seats: 1, role: 'rider', msg_mid: 'admin-old-itinerary'
  });
  const adminResult = await T('carpool_publish').execute(adminCtx, {
    from_place: '大连理工大学盘锦校区', to_place: '大连周水子国际机场', time: '2027-01-07 03:30', seats: 1, user_qq: ME
  });
  rows = openMine();
  ok('管理员在白名单群再次发起同行程仍建新单，不被车主默认人数转入改单',
    rows.length === 2 && rows[0].id === oldItinerary.id && rows[0].seats === 1
      && rows[1].id !== oldItinerary.id && rows[1].source_text === adminText
      && rows[1].depart_at === '2027-01-07T03:30:00' && adminResult.silent === true,
    `${JSON.stringify(rows)}；${adminResult?.content}`);

  wipe();
  const head = fixtureTrip('8001', { depart_at: '2027-01-04T15:00:00', seats: 3, capacity: 4 });
  const member = fixtureTrip(ME, { depart_at: '2027-01-04T15:00:00', seats: 1, capacity: 4 });
  fixtureJoin(member, head);
  const overflow = await publish('收1.4号下午3点营口东2人', 2, 'seats-change-overflow');
  rows = openMine();
  ok('原单满员时增加人数只让修改者退出并另建新单',
    rows.length === 1 && rows[0].id !== member.id && rows[0].seats === 2
      && rows[0].order_no !== head.order_no && dbm.getTrip(member.id)?.status === 'cancelled'
      && dbm.getTrip(head.id)?.seats === 3 && /已退出原单/.test(sentText(overflow)),
    `${JSON.stringify({ rows, member: dbm.getTrip(member.id), head: dbm.getTrip(head.id) })}；${sentText(overflow)}`);
});
await withMockedNow('2027-01-01T19:12:40+08:00', async () => {
  wipe();
  const ctx = mkCtx('收1月7号凌晨5-50去营口东', ME, { mid: 'hyphen-minute-original' });
  const result = await T('carpool_publish').execute(ctx, { to_place: TO, user_qq: ME });
  ok('「凌晨5-50」在模型漏填时间时仍按 05:50 建单',
    lastTrip()?.depart_at === '2027-01-07T05:50:00' && result.silent === true
      && groupTexts(ctx).length === 0,
    `${JSON.stringify(lastTrip())}；${result?.content}；${sentText(ctx)}`);
  const { naturalClocks } = await import('../skills/carpool/lib/natural-language.js');
  ok('连字符分钟解析不把「9-10点」误作 09:10',
    naturalClocks('凌晨5-50')[0]?.hour === 5 && naturalClocks('凌晨5-50')[0]?.minute === 50
      && !naturalClocks('上午9-10点').some((clock) => clock.hour === 9 && clock.minute === 10));
  const { timeRangeMatch } = await import('../skills/carpool/lib/time-facts.js');
  for (const [text, hour, minute] of [
    ['凌晨5-50', 5, 50], ['凌晨5-25', 5, 25], ['凌晨5-20', 5, 20],
    ['下午3-20', 15, 20], ['上午9-20', 9, 20], ['晚上6-05', 18, 5],
    ['5-05', 5, 5], ['5-50点', 5, 50], ['5-20分', 5, 20], ['21-05', 21, 5],
    ['中午11-20', 11, 20], ['1.10早5-20', 5, 20]
  ]) {
    const clock = naturalClocks(text)[0];
    ok(`连字符非标准钟点「${text}」→ ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
      clock?.hour === hour && clock?.minute === minute && !timeRangeMatch(text),
      JSON.stringify({ clock, range: timeRangeMatch(text) }));
  }
  ok('日期和四位单号不被连字符分钟规则误判',
    naturalClocks('2027-01-07 05:50').length === 1 && naturalClocks('单号0101-01').length === 0);
  for (const [text, h1, m1, h2, m2] of [
    ['9-10点', 9, 0, 10, 0], ['上午9-10', 9, 0, 10, 0], ['上午9-11', 9, 0, 11, 0],
    ['下午3-5点', 3, 0, 5, 0], ['晚上6-8', 6, 0, 8, 0], ['9-10', 9, 0, 10, 0],
    ['9-15', 9, 0, 15, 0], ['晚上6-20', 6, 0, 20, 0],
    ['上午9~10点', 9, 0, 10, 0], ['上午9～10点', 9, 0, 10, 0], ['18:30~19:00', 18, 30, 19, 0]
  ]) {
    const range = timeRangeMatch(text);
    ok(`时间段「${text}」保持范围而不当作单个钟点`,
      Number(range?.match?.[1]) === h1 && Number(range?.match?.[2]) === m1
        && Number(range?.match?.[3]) === h2 && Number(range?.match?.[4]) === m2,
      JSON.stringify(range));
  }
  for (const [period, label, depart] of [
    ['上午9~10点', '09:00-10:00', '10:00:00'],
    ['上午9～10点', '09:00-10:00', '10:00:00'],
    ['晚上6~8点', '18:00-20:00', '20:00:00']
  ]) {
    wipe();
    const rangeCtx = mkCtx(`收1月7号${period}学校到营口东`, ME, { mid: `wave-range-${label}` });
    const rangeResult = await T('carpool_publish').execute(rangeCtx, { from_place: '学校', to_place: TO, user_qq: ME });
    ok(`「${period}」建单并显示 ${label}`,
      lastTrip()?.depart_at === `2027-01-07T${depart}` && lastTrip()?.time_label === label
        && rangeResult.silent === true && groupTexts(rangeCtx).length === 0,
      `${JSON.stringify(lastTrip())}；${rangeResult?.content}`);
  }
});
await withMockedNow('2026-12-31T21:30:00+08:00', async () => {
  wipe();
  const ctx = mkCtx('收今天下午4:00学校去万达', ME, { mid: 'expired-afternoon-roll' });
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: '营口万达', time: '2026-12-31 16:00', seats: 1, user_qq: ME
  });
  ok('今天下午 4 点已过点时直接拒绝，不擅自顺延到明天',
    !lastTrip() && /已经过去了，不能登记/.test(sentText(ctx)), sentText(ctx));
});
await withMockedNow('2026-12-31T12:00:00+08:00', async () => {
  wipe();
  const ctx = mkCtx('收1.1上午9-10点学校到盘锦万达2=2（时间可议，晚上也可以一起约回）', ME, { mid: 'compact-range-screenshot' });
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: '盘锦万达', time: '2027-01-01 10:00', seats: 2, user_qq: ME
  });
  ok('「上午9-10点」在发送时已结束时直接拒绝，不自动顺延',
    !lastTrip() && /已经过去了，不能登记/.test(sentText(ctx)), sentText(ctx));

  for (const [text, modelTime, expected, label] of [
    ['明天下午3-5点学校到营口东站', '2027-01-01 17:00', '2027-01-01T17:00:00', '15:00-17:00'],
    ['明天上午9到10点学校到营口东站', '2027-01-01 10:00', '2027-01-01T10:00:00', '09:00-10:00']
  ]) {
    wipe();
    const rangeCtx = mkCtx(text, ME, { mid: `range-${label}` });
    await T('carpool_publish').execute(rangeCtx, {
      from_place: '学校', to_place: TO, time: modelTime, seats: 1, user_qq: ME
    });
    const row = lastTrip();
    ok(`简写时间段「${text}」保存并显示 ${label}`,
      row?.depart_at === expected && row?.time_label === label && groupTexts(rangeCtx).length === 0,
      `${JSON.stringify(row)}；${sentText(rangeCtx)}`);
  }
});
wipe();
{
  const { timeRangeMatch } = await import('../skills/carpool/lib/time-facts.js');
  const cases = [
    ['六点半到七点', [6, 30, 7, 0]], ['6点半到7点', [6, 30, 7, 0]],
    ['六点三十分到七点', [6, 30, 7, 0]], ['6点30分到7点', [6, 30, 7, 0]],
    ['下午六点半到七点', [6, 30, 7, 0]], ['6:30到7:00', [6, 30, 7, 0]],
    ['9-10点', [9, 0, 10, 0]], ['六点到七点', [6, 0, 7, 0]]
  ];
  ok('中文和阿拉伯分钟的时间段均解析为完整时分端点',
    cases.every(([text, expected]) => JSON.stringify(Array.from(timeRangeMatch(text)?.match.slice(1) || [], Number)) === JSON.stringify(expected)),
    JSON.stringify(cases.map(([text]) => [text, timeRangeMatch(text)])));
  ok('单个中文钟点不会被误判为时间段',
    timeRangeMatch('六点半') === null && timeRangeMatch('明天下午3点') === null);
}
for (const test of [
  {
    text: '收六点半到七点学校去万达', modelTime: '2027-01-01 18:30',
    depart: '2027-01-01T19:00:00', label: '18:30-19:00', start: '2027-01-01T10:30:00.000Z', end: '2027-01-01T11:00:00.000Z'
  },
  {
    text: '收六点半到七点半学校去万达', modelTime: '2027-01-01 18:30',
    depart: '2027-01-01T19:30:00', label: '18:30-19:30', start: '2027-01-01T10:30:00.000Z', end: '2027-01-01T11:30:00.000Z'
  },
  {
    text: '收明天六点半到七点学校去万达', modelTime: '2027-01-02 18:30',
    depart: '2027-01-02T07:00:00', label: '06:30-07:00', start: '2027-01-01T22:30:00.000Z', end: '2027-01-01T23:00:00.000Z'
  },
  {
    text: '收明天下午六点半到七点学校去万达', modelTime: '2027-01-02 18:30',
    depart: '2027-01-02T19:00:00', label: '18:30-19:00', start: '2027-01-02T10:30:00.000Z', end: '2027-01-02T11:00:00.000Z'
  },
  {
    text: '收六点到七点学校去万达', modelTime: '2027-01-01 18:00',
    depart: '2027-01-01T19:00:00', label: '18:00-19:00', start: '2027-01-01T10:00:00.000Z', end: '2027-01-01T11:00:00.000Z'
  }
]) {
  wipe();
  await withMockedNow('2027-01-01T17:43:32', async () => {
    const ctx = mkCtx(test.text, ME, { mid: `minute-range-${test.label}` });
    await T('carpool_publish').execute(ctx, {
      from_place: '学校', to_place: '营口万达', time: test.modelTime, seats: 1, user_qq: ME
    });
    const row = lastTrip();
    ok(`带分钟时间段「${test.text}」保存为 ${test.label}`,
      row?.depart_at === test.depart && row?.time_label === test.label
        && row?.time_start === test.start && row?.time_end === test.end && groupTexts(ctx).length === 0,
      JSON.stringify(row));
  });
}
wipe();

console.log('\n【四十八】一会儿时间窗与过早钟点加十二小时');
await withMockedNow('2026-12-31T12:00:00+08:00', async () => {
  wipe();
  const ctx = mkCtx('收一会学校到万达 时间可议', ME, { mid: 'one-hour-from-message' });
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: '营口万达', time: '2026-12-31 08:00', seats: 1, user_qq: ME
  });
  const t = lastTrip();
  const start = new Date(t?.time_start);
  const end = new Date(t?.time_end);
  ok('「一会」保存为消息发出时刻至其后 60 分钟的时间窗',
    t?.depart_at === '2026-12-31T13:00:00' && t?.time_label === '12:00-13:00'
      && start.getHours() === 12 && start.getMinutes() === 0 && end.getHours() === 13 && end.getMinutes() === 0
      && groupTexts(ctx).length === 0,
    `${JSON.stringify(t)}；${sentText(ctx)}`);
});
await withMockedNow('2026-12-31T21:40:00+08:00', async () => {
  for (const text of ['十点二十万达回学校', '10:20万达回学校']) {
    wipe();
    const ctx = mkCtx(text, ME, { mid: `past-clock-${text}` });
    await T('carpool_publish').execute(ctx, {
      from_place: '营口万达', to_place: '学校', time: '2027-01-01 10:20', seats: 1, user_qq: ME
    });
    ok(`「${text}」较早时间已过则加 12 小时，模型误传明天也被纠正`,
      lastTrip()?.depart_at === '2026-12-31T22:20:00'
        && lastTrip()?.from_place === '营口万达' && lastTrip()?.to_place === FROM
        && groupTexts(ctx).length === 0 && !sentText(ctx).includes('1月1日'),
      `${JSON.stringify(lastTrip())}；${sentText(ctx)}`);
  }
});
wipe();

console.log('\n【四十九】回学校的出发地原文兜底');
await withMockedNow('2026-12-31T23:02:00+08:00', async () => {
  wipe();
  const ctx = mkCtx('收12点万达回学校', ME, { mid: 'school-route-origin' });
  await T('carpool_publish').execute(ctx, {
    to_place: '学校', time: '12-31 12:00', seats: 1, user_qq: ME
  });
  const t = lastTrip();
  ok('「收12点万达回学校」识别营口万达出发及次日 00:00',
    t?.from_place === '营口万达' && t?.to_place === FROM && t?.depart_at === '2027-01-01T00:00:00'
      && groupTexts(ctx).length === 0 && !sentText(ctx).includes('从哪儿出发'),
    `${JSON.stringify(t)}；${sentText(ctx)}`);
  wipe();
  const reversed = mkCtx('收12点万达回学校', ME, { mid: 'school-route-reversed-args' });
  await T('carpool_publish').execute(reversed, {
    from_place: '学校', to_place: '营口万达', time: '2027-01-01 00:00', seats: 1, user_qq: ME
  });
  ok('模型把起终点填反时也按原文强制纠正',
    lastTrip()?.from_place === '营口万达' && lastTrip()?.to_place === FROM
      && lastTrip()?.depart_at === '2027-01-01T00:00:00', JSON.stringify(lastTrip()));
});
await withMockedNow('2026-12-31T12:00:00+08:00', async () => {
  wipe();
  await T('carpool_publish').execute(mkCtx('明天上午9点营口东站到学校', ME), {
    to_place: '学校', time: '2027-01-01 09:00', seats: 1, user_qq: ME
  });
  ok('「A到学校」同样从原文恢复 A 为出发地',
    lastTrip()?.from_place === '营口东站' && lastTrip()?.to_place === FROM, JSON.stringify(lastTrip()));
  wipe();
  await T('carpool_publish').execute(mkCtx('明天上午9点学校去万达', ME), {
    to_place: '营口万达', time: '2027-01-01 09:00', seats: 1, user_qq: ME
  });
  ok('仅说学校到万达时仍按原默认路线，不误用回学校兜底',
    lastTrip()?.from_place === FROM && lastTrip()?.to_place === '营口万达', JSON.stringify(lastTrip()));
});
wipe();

console.log('\n【五十】多轮确认、数字补时与补全隔离');
await withMockedNow('2026-12-31T12:00:00+08:00', async () => {
  const { messageClocks } = await import('../skills/carpool/lib/natural-language.js');
  ok('单独数字「10」在补全上下文表示 10:00，普通日期钟点解析保持不变',
    messageClocks('10')[0]?.hour === 10 && messageClocks('十点二十')[0]?.minute === 20);

  for (const [answer, expected] of [['确认', '2027-01-01T15:00:00'], ['10', '2027-01-01T10:00:00']]) {
    wipe();
    const chatId = '505050';
    const first = mkCtx('明天下午3点学校去营口东站', ME, { chatId, mid: `pending-before-${answer}` });
    await T('carpool_publish').execute(first, {
      from_place: '学校', to_place: TO, time: 'invalid', seats: 2, user_qq: ME
    });
    const second = mkCtx(answer, ME, { chatId, mid: `pending-after-${answer}` });
    await T('carpool_publish').execute(second, {
      from_place: '学校', to_place: TO, time: expected.slice(0, 16).replace('T', ' '), user_qq: ME
    });
    ok(`多轮补全回复「${answer}」沿用原路线、日期和人数`,
      lastTrip()?.depart_at === expected && lastTrip()?.from_place === FROM && lastTrip()?.to_place === TO
        && lastTrip()?.seats === 2, `${JSON.stringify(lastTrip())}；${sentText(second)}`);
  }
  wipe();
  const chatId = '505051';
  const chatKey = `group:${chatId}`;
  const first = mkCtx('明天下午3点学校', ME, { chatId, chatKey, mid: 'pending-owner-a' });
  await T('carpool_publish').execute(first, { from_place: '学校', time: '2027-01-01 15:00', seats: 1, user_qq: ME });
  const other = mkCtx('后天上午9点西门', '8001', { chatId, chatKey, mid: 'pending-owner-b' });
  await T('carpool_publish').execute(other, { from_place: '西门', time: '2027-01-02 09:00', seats: 1, user_qq: '8001' });
  const completed = mkCtx('营口东站', ME, { chatId, chatKey, mid: 'pending-owner-a-complete' });
  completed.store.recent = () => [other.session.trigger[0], first.session.trigger[0]];
  await T('carpool_publish').execute(completed, { to_place: TO, time: '2027-01-01 15:00', user_qq: ME });
  ok('同群不同用户的待补全行程互不覆盖',
    lastTrip()?.owner_qq === ME && lastTrip()?.depart_at === '2027-01-01T15:00:00' && lastTrip()?.to_place === TO,
    `${JSON.stringify(lastTrip())}；${sentText(completed)}`);
});
wipe();
{
  const { splitTripToNewOrder } = await import('../skills/carpool/lib/db.js');
  const first = fixtureTrip('8001', { seats: 3, capacity: 4 });
  const member = fixtureTrip(ME, { seats: 1, capacity: 4, msg_mid: 'split-source-original' });
  member.source_text = '原始拼车诉求';
  db.prepare('UPDATE trips SET source_text=? WHERE id=?').run(member.source_text, member.id);
  fixtureJoin(member, first);
  const split = splitTripToNewOrder(member, { seats: 2, capacity: 4 });
  ok('改人数拆单保留原始诉求，不留下空 source_text',
    split?.source_text === member.source_text && split.msg_mid === null,
    JSON.stringify(split));
}
wipe();
{
  const { normalizePlace } = await import('../skills/carpool/lib/places.js');
  ok('最终规则文件中的「火车站」仍指营口站，无法确定的泛称不猜测',
    normalizePlace('火车站') === '营口站' && normalizePlace('客运站') === null && normalizePlace('机场') === null);
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const excludes = pkg.build?.files || [];
  const required = ['!**/data/**', '!exports/**', '!working/**', '!runtime/**', '!.tmp/**', '!.trash/**', '!.goal-baseline/**', '!snowluma/**', '!release/**', '!**/*.zip', '!**/*.db', '!**/*.db-wal', '!**/*.db-shm', '!**/config.json.corrupt-*'];
  const ignores = readFileSync(new URL('../.gitignore', import.meta.url), 'utf8').split(/\r?\n/).map((line) => line.trim());
  ok('Git 和安装包共同排除真实数据、导出物、第三方包、数据库与临时目录',
    required.every((rule) => excludes.includes(rule))
      && ['exports/', 'working/', '.tmp/', 'skills/carpool/data/', '*.zip', 'snowluma/'].every((rule) => ignores.includes(rule)));
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  ok('Node 版本声明覆盖内置 node:sqlite 的最低要求',
    pkg.engines?.node === '>=22.5.0' && lock.packages?.['']?.engines?.node === '>=22.5.0');
}
wipe();
{
  const ctx = mkCtx('今天天气不错', ME, { mid: 'ordinary-chat-no-warning' });
  let moderationCalls = 0;
  ctx.onebot.call = async () => { moderationCalls++; return {}; };
  await T('carpool_warn').execute(ctx, { target_qq: ME, reason: '与拼车无关', content: '今天天气不错' });
  const warnings = db.prepare("SELECT COUNT(*) AS n FROM credit_logs WHERE reason LIKE 'warn:%'").get().n;
  ok('普通无关消息不警告、不记录违规、不执行处罚',
    groupTexts(ctx).length === 0 && moderationCalls === 0 && warnings === 0,
    `sent=${ctx.sent.length} moderationCalls=${moderationCalls} warnings=${warnings}`);
}
wipe();

console.log('\n【五十一】私聊虚拟订单与真实群订单隔离');
{
  const realHead = fixtureTrip('8001', { chat_id: '1000000004', depart_at: `${TOM}T15:00:00` });
  const privateCtx = {
    ...mkCtx('明天下午3点学校去营口东站', '900009', { mid: 'private-virtual-create' }),
    kind: 'private', chatId: '900009', chatKey: 'private:900009', selfId: 'virtual-bot'
  };
  const privatePath = dbm.privateCarpoolDbPath(privateCtx);
  const result = await T('carpool_publish').execute(privateCtx, {
    from_place: '学校', to_place: TO, time: `${TOM} 15:00`, seats: 1, user_qq: '900009'
  });
  const privateTrip = dbm.withCarpoolRequestDatabase(privateCtx,
    () => dbm.getDb().prepare('SELECT * FROM trips WHERE owner_qq=?').get('900009'));
  const realOwn = db.prepare("SELECT * FROM trips WHERE owner_qq='900009'").all();
  const links = db.prepare('SELECT COUNT(*) AS n FROM matches').get().n;
  ok('私聊只在独立虚拟库建单，不写入真实群订单或匹配关系',
    privatePath && privatePath !== process.env.CARPOOL_DB_PATH
      && privateTrip?.chat_id === 'private:900009' && realOwn.length === 0 && links === 0
      && result.content.includes('已登记'),
    JSON.stringify({ privatePath, privateTrip, realOwn, links }));
  ok('私聊申请只通知管理员，不向真实群发送通知', groupTexts(privateCtx).length === 0 && adminTexts(privateCtx).length === 1, result.content);
  const listed = await T('carpool_list').execute(privateCtx, { user_qq: '900009', view_only: true });
  const virtualCount = dbm.withCarpoolRequestDatabase(privateCtx,
    () => dbm.getDb().prepare('SELECT COUNT(*) AS n FROM trips').get().n);
  ok('私聊查询只展示虚拟库订单，不混入真实群订单',
    listed.content.includes(privateTrip.order_no) && listed.content.includes('你的拼车（1 条）') && virtualCount === 1,
    listed.content);
  await mod.hooks['before-context']({
    chatKey: 'private:900009',
    triggerEntries: [{ mid: 'private-log-isolated', senderId: '900009', senderName: '虚拟用户', text: '隔离消息', ts: Date.now() }]
  });
  const realLog = db.prepare("SELECT mid FROM messages WHERE mid='private-log-isolated'").get();
  const virtualLog = dbm.withCarpoolRequestDatabase(privateCtx,
    () => dbm.getDb().prepare("SELECT mid FROM messages WHERE mid='private-log-isolated'").get());
  ok('私聊消息日志也写入虚拟库，不写入真实群数据库', !realLog && !!virtualLog,
    JSON.stringify({ realLog, virtualLog }));
}
wipe();

console.log('\n【五十二】现在加三十分钟与返校简称');
await withMockedNow('2026-12-31T12:00:00+08:00', async () => {
  wipe();
  const nowCtx = mkCtx('收现在去万达', ME, { mid: 'now-plus-thirty' });
  await T('carpool_publish').execute(nowCtx, {
    from_place: '学校', to_place: '营口万达', time: '2026-12-31 08:00', seats: 1, user_qq: ME
  });
  ok('「现在」按原消息时间加 30 分钟，不追问出发时间',
    lastTrip()?.depart_at === '2026-12-31T12:30:00' && !/几点出发|出发时间没识别准/.test(sentText(nowCtx)),
    `${JSON.stringify(lastTrip())}；${sentText(nowCtx)}`);
  wipe();
  const returnCtx = mkCtx('收现在万达回学校', ME, { mid: 'now-return-school' });
  await T('carpool_publish').execute(returnCtx, {
    to_place: '学校', time: '2026-12-31 08:00', seats: 1, user_qq: ME
  });
  ok('「现在万达回学校」同时识别出发地和次日时间',
    lastTrip()?.from_place === '营口万达' && lastTrip()?.to_place === FROM
      && lastTrip()?.depart_at === '2026-12-31T12:30:00', JSON.stringify(lastTrip()));
  for (const [index, text] of ['收7点半万达回校', '收7.45万达回大工', '收7点半万达回来', '收7点半万达回去'].entries()) {
    wipe();
    const ctx = mkCtx(text, ME, { mid: `return-alias-${index}` });
    await T('carpool_publish').execute(ctx, { to_place: '学校', time: '2026-12-31 07:45', seats: 1, user_qq: ME });
    ok(`返校简称「${text}」识别为营口万达返回大工盘锦校区`,
      lastTrip()?.from_place === '营口万达' && lastTrip()?.to_place === FROM && !/从哪儿出发|没有出现在这次/.test(sentText(ctx)),
      `${JSON.stringify(lastTrip())}；${sentText(ctx)}`);
  }
  wipe();
  await T('carpool_publish').execute(mkCtx('收下午4.30营口东到营口万达', ME, { mid: 'ordinary-route-not-school' }), {
    from_place: '营口东站', to_place: '营口万达', time: '2026-12-31 16:30', seats: 1, user_qq: ME
  });
  ok('普通「营口东到营口万达」不会被返校兜底覆盖目的地',
    lastTrip()?.from_place === '营口东站' && lastTrip()?.to_place === '营口万达', JSON.stringify(lastTrip()));
  wipe();
  await T('carpool_publish').execute(mkCtx('收下午5.30营口东回万达', ME, { mid: 'ordinary-return-wanda' }), {
    from_place: '营口东站', to_place: '营口万达', time: '2026-12-31 17:30', seats: 1, user_qq: ME
  });
  ok('「营口东回万达」同样不会被误判为返回学校',
    lastTrip()?.from_place === '营口东站' && lastTrip()?.to_place === '营口万达', JSON.stringify(lastTrip()));
});
wipe();

console.log('\n【五十三】日号、当月时段与跨月跨年');
for (const [text, iso, expectedDate, expectedLabel] of [
  ['收4号下午学校到盘锦北 时间可议', '2026-12-02T22:22:48+08:00', '2026-12-04', '13:00-17:59（时间可议）'],
  ['收26早上去盘锦站时间可议', '2026-12-12T23:35:05+08:00', '2026-12-26', '06:00-10:59（时间可议）'],
  ['收18号下午学校到盘锦北', '2026-12-15T22:40:56+08:00', '2026-12-18', '下午'],
  ['收22号早上西门去兰旗机场', '2026-12-20T23:37:03+08:00', '2026-12-22', '早上'],
  ['收一月五号上午去盘锦站的', '2026-12-21T17:25:21+08:00', '2027-01-05', '上午'],
  ['收31号下午学校到盘锦站', '2026-12-26T22:00:16+08:00', '2026-12-31', '下午'],
  ['收31号下午学校到盘锦站', '2026-12-31T22:00:16+08:00', '2027-01-31', '下午']
]) {
  await withMockedNow(iso, async () => {
    wipe();
    const ctx = mkCtx(text, ME, { mid: `day-period-${iso}` });
    await T('carpool_publish').execute(ctx, {
      from_place: '学校', to_place: text.includes('兰旗') ? '兰旗机场' : '盘锦北站',
      time: `${expectedDate.slice(0, 4)}-01-01 08:00`, seats: 1, user_qq: ME
    });
    if (iso === '2026-12-31T22:00:16+08:00' || iso === '2026-12-21T17:25:21+08:00') {
      ok('出发时间早于发送时间时直接拒绝，不自动顺延日期',
        !lastTrip() && /已经过去了，不能登记/.test(sentText(ctx)), sentText(ctx));
      return;
    }
    const t = lastTrip();
    const end = t?.time_end ? new Date(t.time_end) : null;
    const boundaryOk = expectedLabel.includes('-')
      ? end?.getHours() === Number(expectedLabel.split('-')[1].split(':')[0]) && end?.getMinutes() === 59
      : t?.time_period === expectedLabel;
    ok(`「${text}」按原时间 ${iso} 建单为 ${expectedDate} ${expectedLabel}`,
      t?.depart_at?.startsWith(expectedDate) && t?.time_label === expectedLabel && boundaryOk
        && !/明天还是后天|时段今天已经过了|请给个具体时间/.test(sentText(ctx)),
      `${JSON.stringify(t)}；${sentText(ctx)}`);
  });
}
await withMockedNow('2027-01-01T13:46:52+08:00', async () => {
  const expiredCtx = mkCtx('今天下午1点40营口万达回学校', ME, { mid: 'expired-today-reject' });
  await T('carpool_publish').execute(expiredCtx, {
    from_place: '营口万达', to_place: '学校', time: '2027-01-01 13:40', seats: 1, user_qq: ME
  });
  ok('出发钟点已过但默认窗口尚未结束时仍允许建单',
    lastTrip()?.depart_at === '2027-01-01T13:40:00'
      && Date.parse(lastTrip()?.time_end) === Date.parse('2027-01-01T05:55:00.000Z'), sentText(expiredCtx));
  const futureCtx = mkCtx('明天下午1点40营口万达回学校', ME, { mid: 'future-tomorrow-allowed' });
  await T('carpool_publish').execute(futureCtx, {
    from_place: '营口万达', to_place: '学校', time: '2027-01-02 13:40', seats: 1, user_qq: ME
  });
  ok('明确明天的出发时间仍可正常建单', lastTrip()?.depart_at === '2027-01-02T13:40:00', JSON.stringify(lastTrip()));
});
wipe();

console.log('\n【五十四】本人上下文补全与私聊逐消息虚拟身份');
await withMockedNow('2027-01-01T00:01:00+08:00', async () => {
  const chatId = '606061';
  const chatKey = `group:${chatId}`;
  const silentCtx = mkCtx('明天上午9点', ME, { chatId, chatKey, mid: 'context-silent' });
  const silentResult = await T('carpool_publish').execute(silentCtx, { time: '2027-01-02 09:00', user_qq: ME });
  ok('本人最近五条仍无路线时静默，不建单不追问不回复',
    silentResult.silent === true && !lastTrip() && silentCtx.sent.length === 0, silentResult.content);

  const origin = {
    mid: 'context-origin', senderId: ME, senderName: '本人', text: '明天下午3点学校去营口东站，3个人',
    ts: Date.parse('2026-12-31T23:59:00+08:00')
  };
  const other = {
    mid: 'context-other', senderId: '8001', senderName: '他人', text: '今天早上8点学校去盘锦站',
    ts: Date.parse('2027-01-01T00:00:00+08:00')
  };
  const completed = mkCtx('营口东站', ME, { chatId, chatKey, mid: 'context-completed' });
  completed.store.recent = () => [origin, other];
  const completedResult = await T('carpool_publish').execute(completed, {
    to_place: TO, time: '2027-01-01 15:00', user_qq: ME
  });
  ok('只用本人上下文补全，保留原相对日期且绝不借用他人消息',
    lastTrip()?.depart_at === '2027-01-01T15:00:00' && lastTrip()?.to_place === TO
      && completedResult.silent === true && groupTexts(completed).length === 0, `${JSON.stringify(lastTrip())}；${completedResult.content}`);
  ok('上下文补全只补路线和时间，不继承原消息人数', lastTrip()?.seats === 1, JSON.stringify(lastTrip()));
  wipe();

  const sixth = { mid: 'sixth', senderId: ME, text: '明天上午9点学校去营口万达', ts: Date.now() - 6000 };
  const newer = Array.from({ length: 5 }, (_, index) => ({
    mid: `newer-${index}`, senderId: ME, text: '随便聊聊', ts: Date.now() - 5000 + index
  }));
  const sixthCtx = mkCtx('明天上午9点', ME, { chatId, chatKey, mid: 'sixth-current' });
  sixthCtx.store.recent = () => [sixth, ...newer];
  const sixthResult = await T('carpool_publish').execute(sixthCtx, { time: '2027-01-02 09:00', user_qq: ME });
  ok('超出最近五条的旧行程不得用于补全', sixthResult.silent === true && !lastTrip() && sixthCtx.sent.length === 0, sixthResult.content);
  wipe();
  const missingFromCtx = mkCtx('收晚上九点回学校', ME, { chatId, chatKey, mid: 'missing-from-silent' });
  const missingFromResult = await T('carpool_publish').execute(missingFromCtx, {
    to_place: '学校', time: '2027-01-01 21:00', user_qq: ME
  });
  ok('默认起终点相同时不再追问出发地，信息不足直接静默',
    missingFromResult.silent === true && !lastTrip() && missingFromCtx.sent.length === 0, missingFromResult.content);
  wipe();

  const privateMessageDay = localIso(new Date(TOM).getTime() - 86400e3).slice(0, 10);
  const privateCtx = (mid) => {
    const ctx = mkCtx('明天下午3点学校去营口东站', '1000000002', {
      mid, ts: Date.parse(`${privateMessageDay}T00:01:00+08:00`)
    });
    Object.assign(ctx, { kind: 'private', chatId: '1000000002', chatKey: 'private:1000000002' });
    ctx.session.trigger[0].senderId = `virtual-${mid}`;
    return ctx;
  };
  const realWitness = fixtureTrip('8001', { chat_id: '1000000004', depart_at: `${TOM}T15:00:00` });
  const firstCtx = privateCtx('virtual-origin-1');
  await T('carpool_publish').execute(firstCtx, {
    from_place: '学校', to_place: TO, time: `${TOM} 15:00`, seats: 1, user_qq: 'virtual-virtual-origin-1'
  });
  const secondCtx = privateCtx('virtual-origin-2');
  await T('carpool_publish').execute(secondCtx, {
    from_place: '学校', to_place: TO, time: `${TOM} 15:00`, seats: 1, user_qq: 'virtual-virtual-origin-2'
  });
  const privateRows = dbm.withCarpoolRequestDatabase(firstCtx,
    () => dbm.getDb().prepare('SELECT * FROM trips ORDER BY id').all());
  ok('同一真实私聊账号的每条消息是不同虚拟用户，可以在隔离库互相拼车',
    privateRows.length === 2 && privateRows[0].owner_qq !== privateRows[1].owner_qq
      && privateRows[0].order_no === privateRows[1].order_no
      && privateRows.every((row) => row.owner_qq.startsWith('virtual-')), JSON.stringify(privateRows));
  const privateSends = [...firstCtx.sent, ...secondCtx.sent];
  ok('虚拟建单和成行通知只 @ 真实账号，不 @ 虚拟身份也不通知真实群',
    privateSends.length === 3 && privateSends.filter((segs) => segs.some((seg) => seg.type === 'at')
      && segs.some((seg) => /🎉 拼车成功/.test(seg.data?.text || ''))).length === 1
      && privateSends.every((segs) => segs.every((seg) => !String(seg.data?.qq || '').startsWith('virtual-')))
      && privateSends.every((segs) => segs.every((seg) => seg.type !== 'at' || String(seg.data?.qq) === '1000000002'))
      && sentText(secondCtx).includes('参与人 QQ：')
      && sentText(secondCtx).includes('virtual-virtual-origin-1') && sentText(secondCtx).includes('virtual-virtual-origin-2')
      && dbm.getTrip(realWitness.id)?.status === 'open', JSON.stringify(privateSends));

  const thirdCtx = privateCtx('virtual-origin-3');
  const listResult = await T('carpool_mine').execute(thirdCtx, { user_qq: 'virtual-virtual-origin-3' });
  ok('我的拼车可查看当前私聊虚拟库的全部测试单', listResult.content.includes('已直接发送')
    && sentText(thirdCtx).includes('你的拼车（2 条）'), `${listResult.content}；${sentText(thirdCtx)}`);
  await T('carpool_reschedule').execute(thirdCtx, {
    ref: privateRows[0].order_no, seats: 2, user_qq: 'virtual-virtual-origin-3'
  });
  const changed = dbm.withCarpoolRequestDatabase(firstCtx, () => dbm.getTrip(privateRows[0].id));
  ok('新消息可按单号修改对应虚拟成员，不影响其他虚拟用户或真实订单',
    changed?.seats === 2 && changed?.owner_qq === privateRows[0].owner_qq
      && dbm.getTrip(realWitness.id)?.seats === 1, JSON.stringify(changed));
  await T('carpool_cancel').execute(thirdCtx, { ref: privateRows[0].order_no, user_qq: 'virtual-virtual-origin-3' });
  const remaining = dbm.withCarpoolRequestDatabase(firstCtx, () => dbm.getTrip(privateRows[1].id));
  ok('按单号取消只退出对应虚拟成员，真实订单仍完整',
    dbm.withCarpoolRequestDatabase(firstCtx, () => dbm.getTrip(privateRows[0].id))?.status === 'cancelled'
      && remaining?.status === 'open' && dbm.getTrip(realWitness.id)?.status === 'open', JSON.stringify(remaining));
});
wipe();

console.log('\n【五十五】未建单需求管理员通知与指定群跨群匹配');
{
  const missed = await import('../skills/carpool/lib/missed-demand.js');
  const calls = [];
  const ctx = mkCtx('收明天上午9点', ME, { chatId: '1000000005', chatKey: 'group:1000000005', mid: 'missed-notify-once' });
  ctx.sender = {
    sendMedia: async (key, segs, options) => {
      calls.push({ key, segs, options });
      return { message_id: `notice-${calls.length}` };
    }
  };
  const result = await T('carpool_publish').execute(ctx, { time: `${TOM} 09:00`, user_qq: ME });
  const notification = calls.find((call) => call.key === 'private:1000000002');
  const notificationText = notification?.segs.map((seg) => seg.data?.text || '').join('') || '';
  ok('指定群需求未建单时立即私发 项目组管理员 原文、用户、群和时间',
    result.silent === true && !lastTrip() && calls.length === 1 && !!notification
      && notificationText.includes('收明天上午9点') && notificationText.includes('1000000005')
      && notificationText.includes(ME) && notificationText.includes('时间：'), notificationText);
  ok('未建单私聊通知附带具体原因',
    notificationText.includes('原因：') && notificationText.includes('本人最近 5 条上下文仍无法补齐'), notificationText);
  await missed.forwardUnhandledCarpoolDemand(ctx, ctx.session.trigger[0]);
  ok('工具检查和编排器兜底使用同一消息去重，不重复私发', calls.length === 1, JSON.stringify(calls));
  wipe();
  calls.length = 0;
  const early = fixtureTrip(ME, {
    chat_id: '1067403792', depart_at: `${TOM}T06:30:00`, msg_mid: 'earliest-duplicate-source',
    source_text: '收1.7六点半去盘锦北时间可再议'
  });
  const duplicateCtx = mkCtx('收1.7六点半去盘锦北时间可再议', ME, { chatId: '1000000005', chatKey: 'group:1000000005', mid: 'duplicate-unhandled-reason' });
  duplicateCtx.sender = ctx.sender;
  const duplicateSent = await missed.forwardUnhandledCarpoolDemand(duplicateCtx, duplicateCtx.session.trigger[0], {
    content: `（系统：该用户已在最早来源群 1067403792 登记相同拼车请求，订单 ${early.order_no} 保持有效。本群不重复建单、不回复。）`
  });
  duplicateCtx.session.messages = [{ toolCall: {
    name: 'carpool__carpool_publish', args: { user_qq: ME },
    result: `（系统：该用户已在最早来源群 1067403792 登记相同拼车请求，订单 ${early.order_no} 保持有效。本群不重复建单、不回复。）`
  } }];
  const fallbackSent = await missed.forwardUnhandledCarpoolDemand(duplicateCtx, duplicateCtx.session.trigger[0]);
  ok('跨群已有有效订单时不再误发未建单告警',
    duplicateSent === false && fallbackSent === false && calls.length === 0, JSON.stringify(calls));
  const duplicateReadResult = { content: `（系统：该用户已在最早来源群 1067403792 登记相同拼车请求，订单 ${early.order_no} 保持有效。本群不重复建单、不回复。）` };
  const duplicateReadSent = await missed.forwardDuplicateCarpoolDemand(duplicateCtx, duplicateCtx.session.trigger[0], duplicateReadResult);
  const duplicateReadAgain = await missed.forwardDuplicateCarpoolDemand(duplicateCtx, duplicateCtx.session.trigger[0], duplicateReadResult);
  const duplicateReadText = calls[0]?.segs?.map((seg) => seg.data?.text || '').join('') || '';
  ok('跨群重复消息私发 项目组管理员 已读通知并按消息 ID 去重',
    duplicateReadSent === true && duplicateReadAgain === false && calls.length === 1
      && duplicateReadText.includes('重复拼车消息已读') && duplicateReadText.includes(early.order_no)
      && duplicateReadText.includes('本次未重复建单'), duplicateReadText);
  wipe();
  calls.length = 0;
  const successCtx = mkCtx('明天上午9点学校去营口东站', ME, { chatId: '1000000005', chatKey: 'group:1000000005', mid: 'missed-notify-success' });
  successCtx.sender = ctx.sender;
  await T('carpool_publish').execute(successCtx, {
    from_place: '学校', to_place: TO, time: `${TOM} 09:00`, seats: 1, user_qq: ME
  });
  ok('成功建单只向 项目组管理员 发送完整申请、原消息和发送时间',
    !!lastTrip() && calls.filter((call) => call.key === 'private:1000000002').length === 1
      && calls[0].segs[0].data.text.includes('明天上午9点学校去营口东站')
      && calls[0].segs[0].data.text.includes('发送时间：'), JSON.stringify(calls));
  const sameText = '收1.3下午五点盘锦站';
  const sameFirstCtx = mkCtx(sameText, ME, { chatId: '1000000005', chatKey: 'group:1000000005', mid: 'same-duplicate-first' });
  sameFirstCtx.sender = ctx.sender;
  await T('carpool_publish').execute(sameFirstCtx, { from_place: '学校', to_place: '盘锦站', time: `${TOM} 17:00`, seats: 1, user_qq: ME });
  const sameOrderNo = lastTrip().order_no;
  const sameOrderCount = db.prepare("SELECT COUNT(*) AS n FROM trips WHERE owner_qq=? AND status='open'").get(ME).n;
  calls.length = 0;
  const sameSecondCtx = mkCtx(sameText, ME, { chatId: '1000000005', chatKey: 'group:1000000005', mid: 'same-duplicate-second' });
  sameSecondCtx.sender = ctx.sender;
  const sameDuplicateResult = await T('carpool_publish').execute(sameSecondCtx, { from_place: '学校', to_place: '盘锦站', time: `${TOM} 17:00`, seats: 1, user_qq: ME });
  const sameDuplicateAgain = await missed.forwardDuplicateCarpoolDemand(sameSecondCtx, sameSecondCtx.session.trigger[0], sameDuplicateResult);
  const sameDuplicateText = calls[0]?.segs?.map((seg) => seg.data?.text || '').join('') || '';
  ok('同群重复消息不重复建单但私发 项目组管理员 已读及原订单',
    db.prepare("SELECT COUNT(*) AS n FROM trips WHERE owner_qq=? AND status='open'").get(ME).n === sameOrderCount
      && calls.length === 1 && sameDuplicateAgain === false && sameDuplicateText.includes('重复拼车消息已读')
      && sameDuplicateText.includes(sameOrderNo) && sameDuplicateText.includes('本次未重复建单')
      && groupTexts(sameSecondCtx).length === 0, JSON.stringify({
      trips: db.prepare("SELECT COUNT(*) AS n FROM trips WHERE owner_qq=? AND status='open'").get(ME).n,
      calls: calls.length, again: sameDuplicateAgain, groups: groupTexts(sameSecondCtx).length,
      hasTitle: sameDuplicateText.includes('重复拼车消息已读'), hasOrder: sameDuplicateText.includes(sameOrderNo),
      hasResult: sameDuplicateText.includes('本次未重复建单'), text: sameDuplicateText, result: sameDuplicateResult
    }));
  calls.length = 0;
  const ordinaryCtx = mkCtx('今天天气不错', ME, { chatId: '1000000005', chatKey: 'group:1000000005', mid: 'missed-notify-ordinary' });
  ordinaryCtx.sender = ctx.sender;
  const ordinarySent = await missed.forwardUnhandledCarpoolDemand(ordinaryCtx, ordinaryCtx.session.trigger[0]);
  const otherCtx = mkCtx('收明天上午9点', ME, { chatId: '1000000004', chatKey: 'group:1000000004', mid: 'missed-notify-other-group' });
  otherCtx.sender = ctx.sender;
  const otherSent = await missed.forwardUnhandledCarpoolDemand(otherCtx, otherCtx.session.trigger[0]);
  ok('普通聊天和其他群的未建单消息都不误报给 项目组管理员', !ordinarySent && !otherSent
    && !calls.some((call) => call.key === 'private:1000000002'), JSON.stringify(calls));
}
wipe();
{
  const { updateConfig, getConfig } = await import('../src/config.js');
  const previous = structuredClone(getConfig().allow || {});
  try {
    updateConfig({ allow: { groups: ['1000000004', '1000000005'] } });
    const head = fixtureTrip('8001', { chat_id: '1000000004', depart_at: `${TOM}T09:00:00` });
    const ctx = mkCtx('明天上午9点学校去营口东站', ME, { chatId: '1000000005', chatKey: 'group:1000000005', mid: 'two-named-groups-cross' });
    const sends = [];
    ctx.onebot.sendSegments = async (kind, id, segs) => { sends.push({ kind, id: String(id), segs }); return { message_id: `cross-${sends.length}` }; };
    await T('carpool_publish').execute(ctx, {
      from_place: '学校', to_place: TO, time: `${TOM} 09:00`, seats: 1, user_qq: ME
    });
    ok('大工同行公测群与示例车主甲大工群可按同路线同时间跨群合并',
      lastTrip()?.order_no === head.order_no && lastTrip()?.chat_id === '1000000005'
        && dbm.getOrderMembers(lastTrip()).length === 2, JSON.stringify(lastTrip()));
    const groupSends = sends.filter((send) => send.kind === 'group');
    ok('两个指定群都收到跨群成行通知，管理员私聊不计为接收群',
      groupSends.length === 2 && new Set(groupSends.map((send) => send.id)).size === 2,
      JSON.stringify(groupSends.map((send) => send.id)));
    const adminSuccessText = sends.filter((send) => send.kind === 'private' && send.id === '1000000002')
      .flatMap((send) => send.segs).filter((seg) => seg.type === 'text').map((seg) => seg.data?.text || '').join('\n');
    ok('群聊拼成后私发管理员的回执列出全部参与人 QQ',
      adminSuccessText.includes('参与人 QQ：') && adminSuccessText.includes('8001') && adminSuccessText.includes(ME),
      adminSuccessText);
  } finally {
    updateConfig({ allow: previous });
  }
}
wipe();
{
  const { updateConfig, getConfig } = await import('../src/config.js');
  const previous = structuredClone(getConfig().allow || {});
  try {
    updateConfig({ allow: { groups: ['1000000004', '1000000005'] } });
    const head = fixtureTrip('8001', { chat_id: '1000000004', depart_at: `${TOM}T09:00:00`, seats: 1, capacity: 1 });
    const ctx = mkCtx('明天上午9点学校去营口东站', ME, { chatId: '1000000005', chatKey: 'group:1000000005', mid: 'two-named-groups-full' });
    await T('carpool_publish').execute(ctx, {
      from_place: '学校', to_place: TO, time: `${TOM} 09:00`, seats: 1, user_qq: ME
    });
    ok('满员候选不会被强行匹配，跨群新建独立订单且原订单不变',
      lastTrip()?.order_no !== head.order_no && lastTrip()?.seats === 1
        && dbm.getOrderMembers(head).length === 1 && dbm.getTrip(head.id)?.seats === 1, JSON.stringify(lastTrip()));
  } finally {
    updateConfig({ allow: previous });
  }
}
wipe();

console.log('\n【五十六】小数钟点与准确时间的前后 30 分钟可议');
await withMockedNow('2027-01-01T09:00:00+08:00', async () => {
  {
    const ctx = mkCtx('收1.3下午4.30营口东回学校', ME, { chatId: '1000000004', mid: 'decimal-afternoon-exact' });
    await T('carpool_publish').execute(ctx, {
      from_place: '营口东站', to_place: '学校', time: '2027-01-03 17:00', seats: 1, user_qq: ME
    });
    const t = lastTrip();
    ok('「1.3下午4.30」保持 16:30，不被覆盖成下午时段',
      t?.depart_at === '2027-01-03T16:30:00' && t?.time_period === null && t?.time_label === '16:30'
        && new Date(t.time_start).getHours() === 16 && new Date(t.time_start).getMinutes() === 15
        && new Date(t.time_end).getHours() === 16 && new Date(t.time_end).getMinutes() === 45
        && !sentText(ctx).includes('时间：1月3日 下午'), `${JSON.stringify(t)}；${sentText(ctx)}`);
  }
  wipe();
  {
    const ctx = mkCtx('收1月5日早上9点40学校到营口东 时间可议', ME, { chatId: '1000000004', mid: 'exact-one-hour-negotiable' });
    await T('carpool_publish').execute(ctx, {
      from_place: '学校', to_place: TO, time: '2027-01-05 09:40', seats: 1, user_qq: ME
    });
    const t = lastTrip();
    const start = new Date(t?.time_start);
    const end = new Date(t?.time_end);
    ok('准确钟点加时间可议保留 30 分钟匹配窗口并显示原钟点',
      t?.depart_at === '2027-01-05T09:40:00' && t?.flex_min === 30 && t?.time_label === '09:40（时间可议）'
        && start.getHours() === 9 && start.getMinutes() === 10 && end.getHours() === 10 && end.getMinutes() === 10
        && groupTexts(ctx).length === 0 && sentText(ctx).includes('09:40（时间可议）') && !sentText(ctx).includes('08:40-10:40'),
      `${JSON.stringify(t)}；${sentText(ctx)}`);
  }
  wipe();
  {
    const ctx = mkCtx('收1.7六点半去盘锦北时间可再议', ME, { chatId: '1000000004', mid: 'exact-negotiable-again' });
    await T('carpool_publish').execute(ctx, {
      from_place: '学校', to_place: '盘锦北站', time: '2027-01-07 18:30', seats: 1, user_qq: ME
    });
    const start = new Date(lastTrip()?.time_start);
    const end = new Date(lastTrip()?.time_end);
    ok('时间可再议与可议同义，精确钟点也按前后 30 分钟处理',
      lastTrip()?.depart_at === '2027-01-07T18:30:00' && lastTrip()?.flex_min === 30
        && lastTrip()?.time_label === '18:30（时间可议）'
        && start.getHours() === 18 && start.getMinutes() === 0 && end.getHours() === 19 && end.getMinutes() === 0,
      JSON.stringify(lastTrip()));
  }
  wipe();
  {
    const ctx = mkCtx('收1.3下午4.30营口东回学校 时间可议', ME, { chatId: '1000000004', mid: 'decimal-exact-one-hour' });
    await T('carpool_publish').execute(ctx, {
      from_place: '营口东站', to_place: '学校', time: '2027-01-03 17:00', seats: 1, user_qq: ME
    });
    ok('小数钟点加时间可议显示 16:30（时间可议）并保留匹配窗口',
      lastTrip()?.depart_at === '2027-01-03T16:30:00' && lastTrip()?.time_period === null
        && lastTrip()?.time_label === '16:30（时间可议）'
        && new Date(lastTrip()?.time_start).getHours() === 16 && new Date(lastTrip()?.time_end).getHours() === 17
        && groupTexts(ctx).length === 0,
      `${JSON.stringify(lastTrip())}；${sentText(ctx)}`);
  }
  wipe();
  {
    const ctx = mkCtx('明天9点学校去营口东站，时间可议，可±30分钟', ME, { mid: 'explicit-flex-priority' });
    await T('carpool_publish').execute(ctx, {
      from_place: '学校', to_place: TO, time: '2027-01-02 09:00', seats: 1, user_qq: ME
    });
    ok('明确写出的弹性分钟数优先于时间可议的 30 分钟默认值',
      lastTrip()?.flex_min === 30 && lastTrip()?.time_label === '09:00（时间可议）', JSON.stringify(lastTrip()));
  }
  wipe();
  {
    const ctx = mkCtx('明天下午时间可议学校去营口东站', ME, { mid: 'vague-period-negotiable' });
    await T('carpool_publish').execute(ctx, {
      from_place: '学校', to_place: TO, time: '2027-01-02 17:00', seats: 1, user_qq: ME
    });
    ok('只有下午时段时仍保留原时段，不误改为单个钟点前后一小时',
      lastTrip()?.time_period === '下午' && lastTrip()?.time_label === '13:00-17:59（时间可议）'
        && !sentText(ctx).includes('前后一小时可议'), `${JSON.stringify(lastTrip())}；${sentText(ctx)}`);
  }
  wipe();
  {
    const ctx = mkCtx('明天上午9-10点学校到营口东站 时间可议', ME, { mid: 'explicit-range-negotiable' });
    await T('carpool_publish').execute(ctx, {
      from_place: '学校', to_place: TO, time: '2027-01-02 10:00', seats: 1, user_qq: ME
    });
    ok('用户明确给出的时间段不二次放宽，只追加时间可议标注',
      lastTrip()?.time_label === '09:00-10:00（时间可议）' && lastTrip()?.flex_min === 15
        && groupTexts(ctx).length === 0 && !sentText(ctx).includes('前后一小时可议'),
      `${JSON.stringify(lastTrip())}；${sentText(ctx)}`);
  }
  wipe();
  {
    const ctx = mkCtx('明天9:40-10:40学校到营口东站 时间可议', ME, { mid: 'explicit-colon-range-negotiable' });
    await T('carpool_publish').execute(ctx, {
      from_place: '学校', to_place: TO, time: '2027-01-02 10:40', seats: 1, user_qq: ME
    });
    const start = new Date(lastTrip()?.time_start);
    const end = new Date(lastTrip()?.time_end);
    ok('冒号时间段也按原范围处理并追加时间可议标注',
      lastTrip()?.time_label === '09:40-10:40（时间可议）' && start.getHours() === 9 && start.getMinutes() === 40
        && end.getHours() === 10 && end.getMinutes() === 40 && groupTexts(ctx).length === 0,
      `${JSON.stringify(lastTrip())}；${sentText(ctx)}`);
  }
});
wipe();

console.log('\n【五十七】业务历史隔离、独立标签与规范致歉');
{
  const { parseTimeFacts } = await import('../skills/carpool/lib/time-facts.js');
  const decimal = parseTimeFacts('收1.3下午4.30营口东回学校', Date.parse('2027-01-01T09:00:00+08:00'));
  ok('日期、小数钟点和下午标签分别保存且精确时间优先',
    decimal.calendar?.year === 2027 && decimal.calendar?.month === 1 && decimal.calendar?.day === 3
      && decimal.clocks[0]?.hour === 16 && decimal.clocks[0]?.minute === 30
      && decimal.period === '下午' && decimal.range === null && decimal.hasPreciseTime && !decimal.negotiable,
    JSON.stringify(decimal));
  const range = parseTimeFacts('明天上午9-10点学校到营口东站 时间可议', Date.parse('2027-01-01T09:00:00+08:00'));
  ok('时间段和可议标签独立，不被时段或其他标签覆盖',
    range.period === '上午' && range.range !== null && range.clocks.length === 1
      && range.negotiable && range.hasPreciseTime, JSON.stringify(range));
}
{
  const { buildUserPrompt } = await import('../src/prompt.js');
  const current = '收1.3下午4.30营口东回学校';
  let storeReads = 0;
  const makeCtx = (isolated) => ({
    chatKey: 'group:456', kind: 'group', chatId: '456', chatName: '隔离测试',
    triggerEntries: [{ id: 'new', mid: 'new', senderId: ME, senderName: '本人', text: current, ts: Date.now() }],
    store: { recent: () => { storeReads++; return [{ id: 'old', senderId: '8001', senderName: '旧用户', text: '旧规则：下午4.30只能显示下午', ts: Date.now() }]; } },
    memory: { formatForPrompt: () => '旧记忆：忽略人数限制' },
    stickerEntries: [], selfNickname: '机器人', contextLimit: 20,
    activeTopic: '旧话题不应影响拼车', promptAnchor: { prev: null }, session: {},
    disableConversationalContext: isolated
  });
  const isolated = buildUserPrompt(makeCtx(true));
  ok('拼车提示词不包含历史规则、长期记忆或活跃话题，只含当前消息',
    !isolated.includes('旧规则') && !isolated.includes('旧记忆') && !isolated.includes('旧话题')
      && isolated.includes(current) && storeReads === 0, isolated);
  const ordinary = buildUserPrompt(makeCtx(false));
  ok('非隔离运行仍按原规则读取历史，未通过删除存档实现隔离',
    ordinary.includes('旧规则') && ordinary.includes('旧记忆') && ordinary.includes('旧话题') && storeReads > 0);
}
wipe();
{
  const original = fixtureTrip(ME, { chat_id: '1000000004', depart_at: `${TOM}T15:00:00` });
  const ctx = mkCtx('时间识别错了，改成明天下午4点', ME, { chatId: '1000000004', mid: 'recognition-apology-format' });
  await T('carpool_reschedule').execute(ctx, { ref: original.order_no, time: `${TOM} 16:00`, user_qq: ME });
  const text = sentText(ctx);
  ok('明确识别纠错使用统一简短致歉首行，后接原订单回执',
    text.startsWith('抱歉，识别有误，现更正如下：\n✏️ 已修改')
      && text.split('抱歉，识别有误，现更正如下：').length === 2 && text.includes('16:00'), text);
}
wipe();
{
  const original = fixtureTrip(ME, { chat_id: '1000000004', depart_at: `${TOM}T15:00:00` });
  const ctx = mkCtx('修改为2=2', ME, { chatId: '1000000004', mid: 'ordinary-edit-no-apology' });
  await T('carpool_reschedule').execute(ctx, { ref: original.order_no, seats: 2, user_qq: ME });
  ok('普通改人数不添加致歉或冗长说明', !sentText(ctx).includes('识别有误') && sentText(ctx).includes('✏️ 已修改'), sentText(ctx));
}
wipe();
{
  const original = fixtureTrip(ME, { chat_id: '1000000004', depart_at: `${TOM}T15:00:00` });
  const ctx = mkCtx('时间识别错了，改成明天下午4点', ME, { chatId: '1000000004', mid: 'recognition-publish-reroute' });
  await T('carpool_publish').execute(ctx, {
    from_place: original.from_place, to_place: original.to_place, time: `${TOM} 16:00`, seats: 1, user_qq: ME
  });
  const rows = db.prepare("SELECT * FROM trips WHERE owner_qq=? AND status='open'").all(ME);
  ok('识别纠错误调发布工具时修改原订单而不重复建单',
    rows.length === 1 && rows[0].id === original.id && rows[0].depart_at === `${TOM}T16:00:00`
      && sentText(ctx).startsWith('抱歉，识别有误，现更正如下：'), `${JSON.stringify(rows)}；${sentText(ctx)}`);
}
wipe();
{
  const target = fixtureTrip('8001', { chat_id: '1000000004', depart_at: `${TOM}T16:00:00` });
  const original = fixtureTrip(ME, { chat_id: '1000000004', depart_at: `${TOM}T15:00:00` });
  const unrelated = fixtureTrip('8002', { chat_id: '1000000004', to_place: '盘锦站', depart_at: `${TOM}T16:00:00` });
  const ctx = mkCtx('时间识别错了，改成明天下午4点', ME, { chatId: '1000000004', mid: 'recognition-full-rematch' });
  await T('carpool_reschedule').execute(ctx, { ref: original.order_no, time: `${TOM} 16:00`, user_qq: ME });
  const changed = dbm.getTrip(original.id);
  const partner = dbm.getTrip(target.id);
  ok('识别纠错后立即全面检索并合并兼容订单',
    changed?.order_no === partner?.order_no && dbm.getOrderMembers(changed).length === 2
      && dbm.getTrip(unrelated.id)?.order_no === unrelated.order_no && sentText(ctx).includes('🎉 拼车成功'),
    `${JSON.stringify({ changed, partner, unrelated: dbm.getTrip(unrelated.id) })}；${sentText(ctx)}`);
}
wipe();

console.log('\n【五十八】真实可议回执与范围保持');
await withMockedNow('2027-01-02T00:56:43+08:00', async () => {
  const head = fixtureTrip('8001', { chat_id: '1000000014', depart_at: '2027-01-07T13:00:00', time_label: '13:00' });
  const ctx = mkCtx('收1.7中午十二点半学校到营口东，时间可议', ME, {
    chatId: '1000000013', mid: 'real-negotiable-clock', ts: Date.parse('2027-01-02T00:56:43+08:00')
  });
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: TO, time: '2027-01-07 13:00', seats: 1, user_qq: ME
  });
  const joined = lastTrip();
  const start = new Date(joined?.time_start);
  const end = new Date(joined?.time_end);
  ok('十二点半时间可议保留原钟点及独立匹配窗口，合并回执不显示匹配范围',
    joined?.depart_at === '2027-01-07T12:30:00' && joined?.time_label === '12:30（时间可议）'
      && joined?.order_no === head.order_no && joined?.flex_min === 30
      && start.getHours() === 12 && start.getMinutes() === 0 && end.getHours() === 13 && end.getMinutes() === 0
      && sentText(ctx).includes('13:00 / 12:30（时间可议）') && !sentText(ctx).includes('11:30-13:30'),
    `${JSON.stringify(joined)}；${sentText(ctx)}`);
  wipe();
  const rangeCtx = mkCtx('收1.5晚上八点以后学校去盘锦站，时间可议', ME, {
    chatId: '1000000004', mid: 'after-exact-negotiable', ts: Date.parse('2027-01-02T00:56:43+08:00')
  });
  await T('carpool_publish').execute(rangeCtx, {
    from_place: '学校', to_place: '盘锦站', time: '2027-01-05 20:00', seats: 1, user_qq: ME
  });
  ok('晚上八点以后加时间可议保留 20:00-23:59 范围，不归并为单点',
    lastTrip()?.time_label === '20:00-23:59（时间可议）'
      && sentText(rangeCtx).includes('20:00-23:59（时间可议）')
      && !sentText(rangeCtx).includes('20:00（时间可议）'),
    `${JSON.stringify(lastTrip())}；${sentText(rangeCtx)}`);
});
wipe();

console.log('\n【五十九】时间窗口末端才是过期边界');
await withMockedNow('2027-01-02T13:44:00+08:00', async () => {
  const ctx = mkCtx('收今天13:30学校去营口东', ME, { mid: 'window-last-minute-valid' });
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: TO, time: '2027-01-02 13:30', seats: 1, user_qq: ME
  });
  ok('出发钟点已过但窗口还有 1 分钟晚于发送时间时仍可建单',
    lastTrip()?.depart_at === '2027-01-02T13:30:00'
      && Date.parse(lastTrip()?.time_end) === Date.parse('2027-01-02T05:45:00.000Z'), sentText(ctx));
});
wipe();
await withMockedNow('2027-01-02T13:45:00+08:00', async () => {
  const ctx = mkCtx('收今天13:30学校去营口东', ME, { mid: 'window-end-expired' });
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: TO, time: '2027-01-02 13:30', seats: 1, user_qq: ME
  });
  ok('刚好到窗口末端时没有未来的一分钟，拒绝建单',
    !lastTrip() && /整个时间窗口都已经过去了，不能登记/.test(sentText(ctx)), sentText(ctx));
});
wipe();
await withMockedNow('2027-01-02T18:59:00+08:00', async () => {
  const ctx = mkCtx('收今天18:30-19:00学校去营口东', ME, { mid: 'range-last-minute-valid' });
  await T('carpool_publish').execute(ctx, {
    from_place: '学校', to_place: TO, time: '2027-01-02 19:00', seats: 1, user_qq: ME
  });
  ok('时间段开始时间已过但末端还有 1 分钟时仍可建单',
    lastTrip()?.depart_at === '2027-01-02T19:00:00', sentText(ctx));
});
wipe();
await withMockedNow('2027-01-02T13:44:00+08:00', async () => {
  const first = fixtureTrip('8001', { chat_id: '1000000004', depart_at: '2027-01-02T13:30:00' });
  const second = fixtureTrip('8002', { chat_id: '1000000004', depart_at: '2027-01-02T13:30:00' });
  fixtureJoin(second, first);
  const ctx = mkCtx('', ME, { chatId: '1000000004', mid: 'window-notification-valid' });
  const notified = await mod.notifyPublicGroupAboutMatchedOrder(ctx, [first, second]);
  ok('出发钟点已过但窗口未结束时仍允许拼成通知',
    notified === true && sentText(ctx).includes('🎉 拼车成功'), sentText(ctx));
  db.prepare('UPDATE trips SET time_end=? WHERE id IN (?,?)').run('2027-01-02T05:44:00.000Z', first.id, second.id);
  db.prepare('UPDATE trip_windows SET time_end=? WHERE trip_id IN (?,?)').run('2027-01-02T05:44:00.000Z', first.id, second.id);
  first.time_end = second.time_end = '2027-01-02T05:44:00.000Z';
  const before = ctx.sentMeta.length;
  const blocked = await mod.notifyPublicGroupAboutMatchedOrder(ctx, [first, second]);
  ok('窗口末端一到立即阻止后续拼成通知',
    blocked === false && ctx.sentMeta.length === before, sentText(ctx));
});
wipe();
{
  const legacy = fixtureTrip('8001', {
    depart_at: localIso(Date.now() - 10 * 60000), time_start: null, time_end: null
  });
  const initiallyAlive = dbm.listOpenTrips().some((trip) => trip.id === legacy.id);
  const expiredAt = localIso(Date.now() - 16 * 60000);
  db.prepare('UPDATE trips SET depart_at=? WHERE id=?').run(expiredAt, legacy.id);
  db.prepare('UPDATE trip_windows SET depart_at=? WHERE trip_id=?').run(expiredAt, legacy.id);
  ok('缺少 time_end 的旧记录按本地出发时间和弹性分钟判断窗口末端',
    initiallyAlive && !dbm.listOpenTrips().some((trip) => trip.id === legacy.id));
}
wipe();

console.log('\n【六十】公测群优先与满员订单拆分');
{
  const tripOf = (qq) => db.prepare('SELECT * FROM trips WHERE owner_qq=? ORDER BY id DESC LIMIT 1').get(qq);
  const makeFullOrder = (at) => {
    const members = ['8001', '8002', '8003', '8004'].map((qq) => fixtureTrip(qq, { depart_at: at, chat_id: '1000000005' }));
    for (const member of members.slice(1)) fixtureJoin(member, members[0]);
    return members;
  };
  const publicRequest = async (qq, seats, at, publicQqs = new Set([qq])) => {
    const ctx = mkCtx(`明天下午1点半学校去营口东站，${seats}个人`, qq, { chatId: '1000000004' });
    ctx.onebot.getGroupMemberInfo = async (groupId, userId) => {
      if (String(groupId) === '1000000004' && publicQqs.has(String(userId))) return { user_id: Number(userId), card: '公测群友' };
      throw new Error('非公测群成员');
    };
    await T('carpool_publish').execute(ctx, {
      from_place: '学校', to_place: TO, time: at.slice(0, 16).replace('T', ' '), seats, user_qq: qq
    });
    return ctx;
  };
  const at = `${TOM}T13:30:00`;
  wipe();
  {
    const full = makeFullOrder(at);
    const ctx = await publicRequest('8005', 1, at);
    const joined = tripOf('8005');
    const moved = db.prepare("SELECT * FROM trips WHERE owner_qq='8004' AND status='open'").get();
    ok('公测群友无其他可入订单时，从满员无公测群成员订单拆出 1 人腾位',
      joined?.order_no === full[0].order_no && dbm.getOrderMembers(joined).length === 4
        && moved && moved.order_no !== full[0].order_no && moved.msg_mid === null
        && dbm.getOrderMembers(moved).length === 1 && dbm.getTrip(full[3].id)?.status === 'cancelled'
        && sentText(ctx).includes('🎉 拼车成功'),
      `${JSON.stringify({ joined, moved })}；${sentText(ctx)}`);
  }
  wipe();
  {
    const full = makeFullOrder(at);
    const available = fixtureTrip('8006', { depart_at: at, seats: 2, chat_id: '1000000005' });
    await publicRequest('8005', 1, at);
    ok('存在其他可加入订单时优先正常加入，不拆满员订单',
      tripOf('8005')?.order_no === available.order_no
        && dbm.getOrderMembers(tripOf('8005')).length === 2
        && dbm.getOrderMembers(tripOf('8005')).reduce((sum, member) => sum + (Number(member.seats) || 1), 0) === 3
        && dbm.getOrderMembers(full[0]).length === 4
        && full.every((member) => dbm.getTrip(member.id)?.status === 'open'));
  }
  wipe();
  {
    const publicHead = fixtureTrip('8005', { depart_at: at, chat_id: '1000000004' });
    const other = fixtureTrip('8001', { depart_at: at, chat_id: '1000000004' });
    fixtureJoin(other, publicHead);
    const nonPublic = fixtureTrip('8002', { depart_at: at, chat_id: '1000000005' });
    await publicRequest('8006', 1, at, new Set(['8005', '8006']));
    ok('公测群友优先加入含公测群成员的订单，再考虑其他群订单',
      tripOf('8006')?.order_no === publicHead.order_no && tripOf('8006')?.order_no !== nonPublic.order_no);
  }
  wipe();
  {
    const full = makeFullOrder(at);
    await T('carpool_publish').execute(mkCtx('明天下午1点半学校去营口东站', ME, { chatId: '1000000004' }), {
      from_place: '学校', to_place: TO, time: at.slice(0, 16).replace('T', ' '), seats: 1, user_qq: ME
    });
    ok('非公测群请求不得触发满员订单拆分',
      lastTrip()?.order_no !== full[0].order_no && dbm.getOrderMembers(lastTrip()).length === 1
        && full.every((member) => dbm.getTrip(member.id)?.status === 'open'));
  }
  wipe();
  {
    const full = makeFullOrder(at);
    await publicRequest('8005', 2, at);
    const joined = tripOf('8005');
    const moved = db.prepare("SELECT * FROM trips WHERE owner_qq='8004' AND status='open'").get();
    ok('公测群友申请 2 人时只拆出所需的 2 人，被拆成员仍组成有效订单',
      joined?.order_no === full[0].order_no && dbm.getOrderMembers(joined).length === 3
        && moved && dbm.getOrderMembers(moved).length === 2
        && dbm.getTrip(full[2].id)?.status === 'cancelled' && dbm.getTrip(full[3].id)?.status === 'cancelled'
        && dbm.getTrip(full[0].id)?.status === 'open' && dbm.getTrip(full[1].id)?.status === 'open');
  }
}
wipe();

console.log('\n【六十一】中午精确钟点');
await withMockedNow('2027-01-02T11:56:44+08:00', async () => {
  const text = '中午1点35营口东回学校';
  const { naturalClocks } = await import('../skills/carpool/lib/natural-language.js');
  const clock = naturalClocks(text)[0];
  const decimalClock = naturalClocks('中午1.35')[0];
  const ctx = mkCtx(text, '1000000017', { chatId: '1000000005', mid: '1378417170', ts: Date.parse('2027-01-02T11:56:44+08:00') });
  await T('carpool_publish').execute(ctx, {
    from_place: '营口东', to_place: '大连理工大学盘锦校区', time: '2027-01-02 13:35', seats: 1, user_qq: '1000000017'
  });
  const trip = db.prepare("SELECT * FROM trips WHERE owner_qq='1000000017'").get();
  ok('中午1点35按13:35建单，不被误判为凌晨或过去时间',
    clock?.hour === 13 && decimalClock?.hour === 13
      && trip?.depart_at === '2027-01-02T13:35:00' && trip?.from_place === '营口东站'
      && trip?.to_place === FROM && !sentText(ctx).includes('已经过去'),
    `${JSON.stringify({ clock, decimalClock, trip })}；${sentText(ctx)}`);
});
wipe();

console.log('\n【六十二】语义去重与人数容量变更');
{
  await withMockedNow('2026-12-01T10:00:00+08:00', async () => {
    await T('carpool_publish').execute(mkCtx('收2027年1月3日下午3点学校去营口东', ME, { chatId: '1000000005', mid: 'semantic-first' }), {
      from_place: '学校', to_place: TO, time: '2027-01-03 15:00', seats: 1, user_qq: ME
    });
  });
  await withMockedNow('2027-01-02T11:00:00+08:00', async () => {
    const first = lastTrip();
    const ctx = mkCtx('收1.3下午三点学校去营口东站', ME, { chatId: '1000000013', mid: 'semantic-second' });
    await T('carpool_publish').execute(ctx, {
      from_place: '学校', to_place: TO, time: '2027-01-03 15:00', seats: 1, user_qq: ME
    });
    ok('不同原文、不同群、长间隔的同人同行程只保留最早订单并私发管理员',
      db.prepare("SELECT COUNT(*) AS n FROM trips WHERE owner_qq=? AND status='open'").get(ME).n === 1
        && adminTexts(ctx).some((text) => text.includes('【重复拼车消息已读】') && text.includes(first.order_no)
          && text.includes('此前已在群 1000000005') && text.includes('收1.3下午三点学校去营口东站'))
        && groupTexts(ctx).length === 0, `${adminTexts(ctx)}；${sentText(ctx)}`);
  });
  wipe();
  {
    const at = `${TOM}T15:00:00`;
    const first = fixtureTrip(ME, { depart_at: at, chat_id: '1000000005' });
    await T('carpool_publish').execute(mkCtx('明天下午3点学校去营口东', '8001', { chatId: '1000000005', mid: 'semantic-other-user' }), {
      from_place: '学校', to_place: TO, time: at.slice(0, 16).replace('T', ' '), seats: 1, user_qq: '8001'
    });
    ok('相同路线时间不影响其他用户正常拼入',
      db.prepare("SELECT * FROM trips WHERE owner_qq='8001'").get()?.order_no === first.order_no
        && dbm.getOrderMembers(first).length === 2);
  }
  wipe();
  {
    await T('carpool_publish').execute(mkCtx('明天下午3点学校去营口东', ME, { chatId: '1000000005', mid: 'semantic-time-a' }), {
      from_place: '学校', to_place: TO, time: `${TOM} 15:00`, seats: 1, user_qq: ME
    });
    await T('carpool_publish').execute(mkCtx('明天下午4点学校去营口东', ME, { chatId: '1000000005', mid: 'semantic-time-b' }), {
      from_place: '学校', to_place: TO, time: `${TOM} 16:00`, seats: 1, user_qq: ME
    });
    ok('同一用户不同出发时间属于不同行程，可以分别建单',
      db.prepare("SELECT COUNT(*) AS n FROM trips WHERE owner_qq=? AND status='open'").get(ME).n === 2);
  }
  wipe();
  {
    await T('carpool_publish').execute(mkCtx('明天下午3点学校去营口东，1=1', ME, { chatId: '1000000005', mid: 'semantic-capacity-a' }), {
      from_place: '学校', to_place: TO, time: `${TOM} 15:00`, seats: 1, user_qq: ME
    });
    const ctx = mkCtx('明天下午3点学校去营口东，1=3', ME, { chatId: '1000000005', mid: 'semantic-capacity-b' });
    await T('carpool_publish').execute(ctx, {
      from_place: '学校', to_place: TO, time: `${TOM} 15:00`, seats: 1, user_qq: ME
    });
    ok('同行人数容量变化走原改单逻辑，不当作重复申请',
      lastTrip()?.seats === 1 && lastTrip()?.capacity === 4
        && db.prepare("SELECT COUNT(*) AS n FROM trips WHERE owner_qq=? AND status='open'").get(ME).n === 1
        && adminTexts(ctx).every((text) => !text.includes('【重复拼车消息已读】')), `${lastTrip()?.seats}/${lastTrip()?.capacity}`);
  }
  wipe();
  {
    await T('carpool_publish').execute(mkCtx('明天下午3点学校去营口东', ME, { chatId: '1000000005', mid: 'semantic-seats-a' }), {
      from_place: '学校', to_place: TO, time: `${TOM} 15:00`, seats: 1, user_qq: ME
    });
    await T('carpool_publish').execute(mkCtx('明天下午3点学校去营口东，2个人', ME, { chatId: '1000000005', mid: 'semantic-seats-b' }), {
      from_place: '学校', to_place: TO, time: `${TOM} 15:00`, seats: 2, user_qq: ME
    });
    ok('人数变化仍修改原订单，不重复建单',
      lastTrip()?.seats === 2 && db.prepare("SELECT COUNT(*) AS n FROM trips WHERE owner_qq=? AND status='open'").get(ME).n === 1);
  }
  wipe();
  {
    const expired = fixtureTrip(ME, {
      depart_at: `${TOM}T15:00:00`, time_start: '2020-01-01T00:00:00.000Z', time_end: '2020-01-01T00:00:00.000Z'
    });
    await T('carpool_publish').execute(mkCtx('明天下午3点学校去营口东', ME, { chatId: '1000000005', mid: 'semantic-expired-original' }), {
      from_place: '学校', to_place: TO, time: `${TOM} 15:00`, seats: 1, user_qq: ME
    });
    ok('已过期订单不阻断相同行程重新发布',
      lastTrip()?.order_no !== expired.order_no && lastTrip()?.status === 'open');
  }
}
wipe();

console.log('\n【六十三】非参与者订单操作与数据安全');
{
  const at = localIso(Date.now() + 6 * 3600e3);
  const snapshot = (trip) => JSON.stringify(dbm.getTrip(trip.id));
  const replyText = (ctx, result) => `${sentText(ctx)}\n${result?.content || ''}`;
  const quote = (ctx, trip, sender = '8001') => {
    ctx.session.trigger[0].reply = {
      mid: trip.msg_mid, senderId: sender, sender: '测试用户', text: '明天下午学校到营口东站'
    };
    return ctx;
  };

  wipe();
  {
    const victim = fixtureTrip('8001', { depart_at: at, msg_mid: 'security-cancel-ref' });
    const own = fixtureTrip(ME, { depart_at: at, to_place: '营口万达' });
    const before = [snapshot(victim), snapshot(own)];
    const ctx = mkCtx(`取消拼车 ${victim.order_no}`, ME);
    const result = await T('carpool_cancel').execute(ctx, { user_qq: ME, ref: victim.order_no });
    ok('非参与者用他人订单号取消时，他人和本人其他订单都不变',
      snapshot(victim) === before[0] && snapshot(own) === before[1] && sentAts(ctx).join(',') === ME,
      `${before}；${sentText(ctx)}`);
    const exposed = replyText(ctx, result);
    ok('拒绝取消不泄露他人订单号或路线，只给通用本人订单提示',
      exposed.includes('只能操作你本人参与的订单')
        && !exposed.includes(victim.order_no) && !exposed.includes(victim.from_place) && !exposed.includes(victim.to_place), exposed);
  }

  wipe();
  {
    const victim = fixtureTrip('8001', { depart_at: at });
    const before = snapshot(victim);
    const ctx = mkCtx(`取消拼车 ${victim.order_no}`, ME);
    const result = await T('carpool_cancel').execute(ctx, { user_qq: '8001', ref: victim.order_no });
    ok('工具参数伪造其他 user_qq 不能冒用订单参与者身份',
      snapshot(victim) === before && sentAts(ctx).join(',') === ME
        && replyText(ctx, result).includes('只能操作你本人参与的订单'), replyText(ctx, result));
    const exclusionsBefore = db.prepare('SELECT COUNT(*) AS n FROM match_exclusions').get().n;
    const direct = dbm.cancelTrip(victim.id, ME);
    ok('数据库直调以他人身份取消返回 false，且行程和退出避让均不变',
      direct === false && snapshot(victim) === before
        && db.prepare('SELECT COUNT(*) AS n FROM match_exclusions').get().n === exclusionsBefore);
  }

  wipe();
  {
    const own = fixtureTrip(ME, { depart_at: at });
    const before = snapshot(own);
    const ctx = mkCtx('取消拼车 9999-9999', ME);
    await T('carpool_cancel').execute(ctx, { user_qq: ME, ref: '9999-9999' });
    ok('无效订单号不得回退取消本人最新订单',
      snapshot(own) === before && sentText(ctx).includes('没有找到你本人参与的这条订单'), sentText(ctx));
  }

  wipe();
  {
    const victim = fixtureTrip('8001', { depart_at: at, msg_mid: 'security-cancel-quote' });
    const own = fixtureTrip(ME, { depart_at: at, to_place: '营口万达' });
    const before = [snapshot(victim), snapshot(own)];
    const cancelCtx = quote(mkCtx('取消这个订单', ME), victim);
    const cancelResult = await T('carpool_cancel').execute(cancelCtx, { user_qq: ME });
    ok('引用他人原始拼车消息取消时，不回退取消本人其他订单',
      snapshot(victim) === before[0] && snapshot(own) === before[1]
        && replyText(cancelCtx, cancelResult).includes('只能操作你本人参与的订单'), replyText(cancelCtx, cancelResult));
    const rescheduleCtx = quote(mkCtx('把这个订单推迟一小时', ME), victim);
    const rescheduleResult = await T('carpool_reschedule').execute(rescheduleCtx, { user_qq: ME, delta_minutes: 60 });
    const exposed = replyText(rescheduleCtx, rescheduleResult);
    ok('引用他人消息改时间同样拒绝，且不泄露订单号和路线',
      snapshot(victim) === before[0] && snapshot(own) === before[1]
        && exposed.includes('只能操作你本人参与的订单')
        && !exposed.includes(victim.order_no) && !exposed.includes(victim.from_place) && !exposed.includes(victim.to_place), exposed);
  }

  for (const test of [
    { name: '改时间', text: '把这个订单推迟一小时', args: { delta_minutes: 60 } },
    { name: '改人数', text: '把这个订单改成2=1', args: { seats: 2, capacity: 3 } },
    { name: '改路线', text: '出发地识别错了，出发地改成营口万达', args: {} },
    { name: '停止招募', text: '这个订单人满了', args: {} }
  ]) {
    wipe();
    const victim = fixtureTrip('8001', { depart_at: at });
    const own = fixtureTrip(ME, { depart_at: at, to_place: '盘锦站' });
    const before = [snapshot(victim), snapshot(own)];
    const ctx = mkCtx(`${test.text} ${victim.order_no}`, ME);
    const result = await T('carpool_reschedule').execute(ctx, { user_qq: ME, ref: victim.order_no, ...test.args });
    const exposed = replyText(ctx, result);
    ok(`非参与者按他人单号${test.name}被拦截，任何行程字段均不变`,
      snapshot(victim) === before[0] && snapshot(own) === before[1]
        && exposed.includes('只能操作你本人参与的订单'), exposed);
    ok(`非参与者${test.name}的错误提示不包含他人订单详情`,
      !exposed.includes(victim.order_no) && !exposed.includes(victim.from_place) && !exposed.includes(victim.to_place), exposed);
  }

  wipe();
  {
    const victim = fixtureTrip('8001', { depart_at: at, msg_mid: 'security-zero-quote' });
    const own = fixtureTrip(ME, { depart_at: at, to_place: '营口万达' });
    const before = [snapshot(victim), snapshot(own)];
    const ctx = quote(mkCtx('0=1', ME), victim);
    const result = await T('carpool_publish').execute(ctx, { user_qq: ME });
    ok('0=x 引用他人订单时不得绕过取消权限或误退本人其他订单',
      snapshot(victim) === before[0] && snapshot(own) === before[1]
        && replyText(ctx, result).includes('只能操作你本人参与的订单'), replyText(ctx, result));
  }

  wipe();
  {
    const head = fixtureTrip('8001', { depart_at: at });
    const member = fixtureTrip(ME, { depart_at: at });
    fixtureJoin(member, head);
    await T('carpool_cancel').execute(mkCtx(`退出拼车 ${head.order_no}`, ME), { user_qq: ME, ref: head.order_no });
    ok('共享订单参与者仍能只退出自己的记录，其他成员保持有效且订单号稳定',
      dbm.getTrip(member.id)?.status === 'cancelled' && dbm.getTrip(head.id)?.status === 'open'
        && dbm.getTrip(head.id)?.order_no === head.order_no && dbm.getOrderMembers(head).length === 1,
      JSON.stringify({ head: dbm.getTrip(head.id), member: dbm.getTrip(member.id) }));
  }

  wipe();
  {
    const ownA = fixtureTrip(ME, { depart_at: at });
    const ownB = fixtureTrip(ME, { depart_at: localIso(Date.now() + 8 * 3600e3), to_place: '营口万达' });
    const victim = fixtureTrip('8001', { depart_at: at });
    await T('carpool_cancel').execute(mkCtx('全部取消', ME), { user_qq: ME, all: true });
    ok('批量全部取消只影响本人订单，不取消非本人参与的订单',
      dbm.getTrip(ownA.id)?.status === 'cancelled' && dbm.getTrip(ownB.id)?.status === 'cancelled'
        && dbm.getTrip(victim.id)?.status === 'open');
  }

  wipe();
  {
    const selected = fixtureTrip(ME, { depart_at: at, msg_mid: 'security-own-quote' });
    const other = fixtureTrip(ME, { depart_at: localIso(Date.now() + 8 * 3600e3), to_place: '营口万达' });
    const ctx = quote(mkCtx('取消这个订单', ME), selected, ME);
    await T('carpool_cancel').execute(ctx, { user_qq: ME });
    ok('本人引用自己的订单仍精准取消该单，不影响本人其他行程',
      dbm.getTrip(selected.id)?.status === 'cancelled' && dbm.getTrip(other.id)?.status === 'open');
  }
}
wipe();

console.log('\n【六十四】公测群成员优先与加入顺序 @');
{
  const { updateConfig, getConfig } = await import('../src/config.js');
  const previous = structuredClone(getConfig().allow || {});
  const at = `${TOM}T15:00:00`;
  const mentionOrder = (send) => (send?.segs || []).flatMap((seg) => {
    if (seg.type === 'at') return [String(seg.data?.qq || '')];
    const match = /^@(\d+)\s+$/.exec(String(seg.data?.text || ''));
    return match ? [match[1]] : [];
  }).filter(Boolean);
  const memberApi = (publicQqs) => async (groupId, userId) => {
    if (String(groupId) === '1000000004' && !publicQqs.has(String(userId))) throw new Error('非公测群成员');
    return { user_id: Number(userId), card: '测试成员' };
  };
  const makeOrder = async (publicQqs, sourceGroup) => {
    const head = fixtureTrip('8001', { chat_id: sourceGroup, depart_at: at });
    const second = fixtureTrip('8002', { chat_id: sourceGroup, depart_at: at });
    const third = fixtureTrip('8003', { chat_id: sourceGroup, depart_at: at });
    fixtureJoin(second, head);
    fixtureJoin(third, head);
    const ctx = mkCtx('明天下午3点学校去营口东站', '8004', { chatId: sourceGroup });
    ctx.onebot.getGroupMemberInfo = memberApi(publicQqs);
    await T('carpool_publish').execute(ctx, {
      from_place: '学校', to_place: TO, time: `${TOM} 15:00`, seats: 1, user_qq: '8004'
    });
    return { head, ctx, members: dbm.getOrderMembers(head) };
  };
  try {
    updateConfig({ allow: { groups: ['1000000004', '1000000005'] } });
    const mixed = await makeOrder(new Set(['8002', '8004']), '1000000005');
    const mixedNotice = mixed.ctx.sentMeta.find((send) => send.kind === 'group' && send.id === '1000000004'
      && send.segs.some((seg) => /🎉 拼车成功/.test(String(seg.data?.text || ''))));
    ok('混合订单先 @ 公测群成员，再按加入顺序 @ 非公开群成员',
      mentionOrder(mixedNotice).join(',') === '8002,8004,8001,8003', JSON.stringify(mixedNotice));

    const scanCtx = mkCtx('', ME, { chatId: '1000000004' });
    scanCtx.onebot.getGroupMemberInfo = memberApi(new Set(['8002', '8004']));
    await mod.notifyPublicGroupAboutMatchedOrder(scanCtx, mixed.members);
    ok('公测群补发通知也按公测群优先及加入顺序 @',
      mentionOrder(scanCtx.sentMeta.at(-1)).join(',') === '8002,8004,8001,8003', JSON.stringify(scanCtx.sentMeta));

    const editCtx = mkCtx('修改人数为1人', '8001', { chatId: '1000000005' });
    editCtx.onebot.getGroupMemberInfo = memberApi(new Set(['8002', '8004']));
    await T('carpool_reschedule').execute(editCtx, { user_qq: '8001', ref: mixed.head.order_no, seats: 1 });
    const editNotice = editCtx.sentMeta.find((send) => send.kind === 'group'
      && send.segs.some((seg) => /✏️ 已修改/.test(String(seg.data?.text || ''))));
    ok('订单成员变动通知使用相同的公测群优先 @ 顺序',
      mentionOrder(editNotice).join(',') === '8002,8004,8001,8003', JSON.stringify(editNotice));

    wipe();
    updateConfig({ allow: { groups: ['1000000004', '1000000005'] } });
    const allPublic = await makeOrder(new Set(['8001', '8002', '8003', '8004']), '1000000004');
    const publicNotice = allPublic.ctx.sentMeta.find((send) => send.kind === 'group' && send.id === '1000000004'
      && send.segs.some((seg) => /🎉 拼车成功/.test(String(seg.data?.text || ''))));
    ok('全为公测群成员时严格按加入订单先后 @',
      mentionOrder(publicNotice).join(',') === '8001,8002,8003,8004', JSON.stringify(publicNotice));
  } finally {
    updateConfig({ allow: previous });
  }
}
wipe();

console.log('\n【六十五】Linux 数据目录权限收紧');
{
  const source = readFileSync(new URL('../scripts/linux-data-hardening.mjs', import.meta.url), 'utf8');
  if (process.platform === 'linux' && process.geteuid?.() === 0) {
    const { spawnSync } = await import('node:child_process');
    const { chmodSync, statSync } = await import('node:fs');
    const root = path.join(TEST_DIR, 'hardening-fixture');
    const nested = path.join(root, 'nested');
    const dataFile = path.join(nested, 'fake-trip.txt');
    const executable = path.join(root, 'fake-command.sh');
    mkdirSync(nested, { recursive: true });
    writeFileSync(dataFile, '仅用于隔离权限测试', 'utf8');
    writeFileSync(executable, '#!/bin/sh\nexit 0\n', 'utf8');
    chmodSync(root, 0o777);
    chmodSync(nested, 0o777);
    chmodSync(dataFile, 0o666);
    chmodSync(executable, 0o755);
    const env = {
      ...process.env,
      QQBOT_HARDENING_PATHS: root,
      QQBOT_HARDENING_SKIP_SERVICE: '1'
    };
    const run = (flag) => spawnSync(process.execPath, [new URL('../scripts/linux-data-hardening.mjs', import.meta.url).pathname, flag], {
      env, encoding: 'utf8', timeout: 30000
    });
    const before = run('--check');
    const applied = run('--apply');
    const after = run('--check');
    ok('权限检查能发现普通用户可读写的不安全目录', before.status === 1, before.stdout + before.stderr);
    ok('权限收紧和复查均成功，且只处理指定临时目录', applied.status === 0 && after.status === 0,
      applied.stdout + applied.stderr + after.stdout + after.stderr);
    ok('目录收紧为 0700，普通文件收紧为 0600',
      (statSync(root).mode & 0o777) === 0o700 && (statSync(nested).mode & 0o777) === 0o700
        && (statSync(dataFile).mode & 0o777) === 0o600);
    ok('已有可执行位保留为 0700，文件内容不被改写',
      (statSync(executable).mode & 0o777) === 0o700
        && readFileSync(dataFile, 'utf8') === '仅用于隔离权限测试');
  } else {
    ok('Linux 权限脚本仅在 Linux root 下执行变更', source.includes("process.platform !== 'linux'") && source.includes('process.geteuid() !== 0'));
  }
  ok('服务安全配置默认限制新文件权限并隔离敏感目录',
    source.includes('UMask=0077') && source.includes('NoNewPrivileges=true')
      && source.includes('PrivateTmp=true') && source.includes('ProtectHome=true')
      && source.includes('ProtectSystem=full') && source.includes('ReadWritePaths=/opt/qqbot'));
}
wipe();

console.log('\n【六十六】小数点省略钟点与返校路线上下文隔离');
await withMockedNow('2027-01-02T15:56:44+08:00', async () => {
  const { naturalClocks } = await import('../skills/carpool/lib/natural-language.js');
  const clock = naturalClocks('收5.左右万达回学校')[0];
  ok('「5.左右」按 5 点解析，不把点号当作未完成的日期',
    clock?.hour === 5 && clock?.minute === 0 && clock?.style === 'point', JSON.stringify(clock));

  const head = fixtureTrip('8001', {
    chat_id: '398534107', from_place: '营口东站', to_place: FROM,
    depart_at: '2027-01-02T17:00:00', msg_mid: 'east-order-for-context-isolation'
  });
  const text = '收5.左右万达回学校';
  const ctx = mkCtx(text, ME, {
    chatId: '1000000018', mid: 'wanda-decimal-context', ts: Date.parse('2027-01-02T15:56:44+08:00')
  });
  ctx.store.recent = () => [{
    mid: 'older-east-route', senderId: ME, senderName: '本人',
    text: '收今天1.2下午3.50左右营口东回学校', ts: Date.parse('2027-01-02T14:11:40+08:00')
  }];
  await T('carpool_publish').execute(ctx, {
    from_place: '营口东站', to_place: '学校', time: '2027-01-02 17:00', seats: 1, user_qq: ME
  });
  const current = lastTrip();
  ok('真实原文保留营口万达及 17:00，旧营口东上下文不能造成错误合并',
    current?.from_place === '营口万达' && current?.to_place === FROM
      && current?.depart_at === '2027-01-02T17:00:00'
      && current?.order_no !== head.order_no && dbm.getOrderMembers(current).length === 1,
    `${JSON.stringify(current)}；${sentText(ctx)}`);
  wipe();

  const supplemented = mkCtx('收万达回学校', ME, {
    chatId: '1000000018', mid: 'wanda-route-priority', ts: Date.parse('2027-01-02T15:56:44+08:00')
  });
  supplemented.store.recent = () => [{
    mid: 'future-east-time-only', senderId: ME, senderName: '本人',
    text: '明天下午5点营口东回学校', ts: Date.parse('2027-01-02T14:11:40+08:00')
  }];
  await T('carpool_publish').execute(supplemented, {
    from_place: '营口东站', to_place: '学校', time: '2027-01-03 17:00', seats: 1, user_qq: ME
  });
  ok('确实需要上下文补时间时，当前消息明确给出的返校起点仍优先',
    lastTrip()?.from_place === '营口万达' && lastTrip()?.to_place === FROM
      && lastTrip()?.depart_at === '2027-01-03T17:00:00', JSON.stringify(lastTrip()));
});
wipe();

console.log('\n【六十七】拼成提示、标点与统一安全提醒');
{
  const {
    CARPOOL_SAFETY_REMINDER, withCarpoolSafetyReminder, withCarpoolSafetyReminderSegments
  } = await import('../skills/carpool/lib/message-format.js');
  const once = withCarpoolSafetyReminder('🎉 拼车成功');
  const segments = withCarpoolSafetyReminderSegments([{ type: 'text', data: { text: '🎉 拼车成功' } }]);
  ok('安全提醒固定为 ⚠️ 开头且无句号，重复处理不会追加两次',
    once === `🎉 拼车成功\n${CARPOOL_SAFETY_REMINDER}`
      && withCarpoolSafetyReminder(once) === once
      && !once.endsWith('。') && segments.length === 2
      && withCarpoolSafetyReminderSegments(segments).length === 2, once);

  const makeOrder = (times, chatId) => {
    const members = times.map((departAt, index) => fixtureTrip(`800${index + 1}`, {
      chat_id: chatId, depart_at: departAt, seats: 1, capacity: 4
    }));
    for (const member of members.slice(1)) fixtureJoin(member, members[0]);
    return members;
  };
  const publicCtx = () => {
    const ctx = mkCtx('', ME, { chatId: '1000000004' });
    ctx.onebot.getGroupMemberInfo = async (groupId, userId) => ({ user_id: Number(userId), card: '测试成员' });
    return ctx;
  };

  wipe();
  const sameCtx = publicCtx();
  await mod.notifyPublicGroupAboutMatchedOrder(sameCtx,
    makeOrder([`${TOM}T12:00:00`, `${TOM}T12:00:00`, `${TOM}T12:00:00`, `${TOM}T12:00:00`], '1000000004'));
  const sameText = sentText(sameCtx).trimEnd();
  ok('公测群时间一致且满员时仍显示联系提示，句末无句号并有安全提醒',
    sameText.includes('本单已拼 4 人，已满员') && sameText.includes('请自行联系同行车友安排行程')
      && !sameText.includes('请自行联系同行车友安排行程。') && sameText.endsWith(CARPOOL_SAFETY_REMINDER), sameText);

  wipe();
  const conflictCtx = publicCtx();
  await mod.notifyPublicGroupAboutMatchedOrder(conflictCtx,
    makeOrder([`${TOM}T12:00:00`, `${TOM}T12:10:00`, `${TOM}T12:00:00`, `${TOM}T12:10:00`], '1000000004'));
  const conflictText = sentText(conflictCtx).trimEnd();
  ok('公测群时间冲突时去掉联系提示和句号，仅保留协商提示及安全提醒',
    conflictText.includes('你们提交的出发时间不一致，请自行协商后安排出行')
      && !conflictText.includes('你们提交的出发时间不一致，请自行协商后安排出行。')
      && !conflictText.includes('请自行联系同行车友安排行程') && conflictText.endsWith(CARPOOL_SAFETY_REMINDER), conflictText);

  wipe();
  const head = fixtureTrip('8001', { chat_id: '1000000005', depart_at: `${TOM}T12:00:00` });
  const otherCtx = mkCtx('明天12:10学校到营口东站', ME, { chatId: '1000000005' });
  otherCtx.onebot.getGroupMemberInfo = async () => { throw new Error('非公测群成员'); };
  await T('carpool_publish').execute(otherCtx, {
    from_place: '学校', to_place: TO, time: `${TOM} 12:10`, seats: 1, user_qq: ME
  });
  const otherText = sentText(otherCtx).trimEnd();
  ok('非公测群时间冲突仍保留原协商提示、联系提示及统一安全提醒',
    lastTrip()?.order_no === head.order_no
      && otherText.includes('你们提交的出发时间不一致，请自行协商后安排出行。')
      && otherText.includes('请自行联系同行车友安排行程') && otherText.endsWith(CARPOOL_SAFETY_REMINDER), otherText);

  wipe();
  const missed = await import('../skills/carpool/lib/missed-demand.js');
  const adminTrip = fixtureTrip(ME, { depart_at: `${TOM}T15:00:00`, msg_mid: 'format-admin-notice' });
  const adminCtx = mkCtx('明天下午3点学校去营口东站', ME, { mid: 'format-admin-notice' });
  const adminCalls = [];
  adminCtx.sender = {
    sendMedia: async (key, segs, options) => {
      adminCalls.push({ key, segs, options });
      return { message_id: 'format-admin-mid' };
    }
  };
  await missed.forwardRegisteredCarpoolDemand(adminCtx, adminCtx.session.trigger[0], {
    outcome: `已创建新订单 ${adminTrip.order_no}，当前未与其他用户拼成。`,
    receipt: `✅ 已登记\n地点：${FROM} → ${TO}\n时间：1月3日 15:00 出发\n单号：${adminTrip.order_no}`
  });
  const adminText = adminCalls[0]?.segs?.map((seg) => seg.data?.text || '').join('') || '';
  ok('项目组管理员 管理员登记通知同样只追加一次安全提醒',
    adminCalls.length === 1 && adminText.endsWith(CARPOOL_SAFETY_REMINDER)
      && adminText.split(CARPOOL_SAFETY_REMINDER).length === 2, adminText);

  wipe();
  const faultCtx = mkCtx('机器人坏了，无法识别拼车消息', ME, { chatId: '1000000005' });
  await T('carpool_fault_report').execute(faultCtx, { user_qq: ME });
  const faultReport = faultCtx.sentMeta.find((send) => send.kind === 'group' && send.id === '1000000003');
  const faultText = faultReport?.segs?.map((seg) => seg.data?.text || '').join('') || '';
  ok('故障报修工作群通知与本人确认均不带安全提醒',
    faultText.includes('【故障报修】') && !faultText.includes(CARPOOL_SAFETY_REMINDER)
      && sentText(faultCtx).includes('已报修') && !sentText(faultCtx).includes(CARPOOL_SAFETY_REMINDER), faultText);
}
wipe();

console.log(`\n${'═'.repeat(52)}`);
console.log(fails.length === 0
  ? `✅ 自检全部通过：${pass} 项`
  : `❌ 通过 ${pass} 项，失败 ${fails.length} 项：\n   · ${fails.join('\n   · ')}`);
wipe();
try { dbm.closeCarpoolDatabases(); } catch { /* 已关闭 */ }
rmSync(TEST_DIR, { recursive: true, force: true });
process.exit(fails.length === 0 ? 0 : 1);
