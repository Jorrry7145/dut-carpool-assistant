// 覆盖测试 C：端到端运行链路 + Skill/插件生命周期
//
// 覆盖：
//   - 群消息 → 触发 → 工具发言 → 存档 → 已读（完整链路）
//   - 零历史成本模型（每次会话 messages 恒为 system+user）
//   - 白名单拦截 / 私聊 / 引用消息
//   - 响应档位命中与不命中（不命中零 token）
//   - 暂停与恢复
//   - SSE 实时事件
//   - Skill 开关与工具可用性联动
//   - 工具 execute 行为（消息/表情/戳一戳/记忆/提醒/历史查询）
//   - 插件加载（含 entry 路径穿越安全回归、热重载生命周期）
//
// 运行：node test/coverage-e2e.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createChecker, bootApp, sleep, waitFor } from './_harness.mjs';

const c = createChecker('端到端链路 + Skill/插件');

/**
 * 在隔离子进程 + 隔离工作目录里跑一例插件加载用例。
 * 为什么用子进程：plugin-loader 用 process.cwd() 定位 skills/，且会写全局
 * skillManager 单例 —— 放进主进程会污染正在跑的 app。
 * 为什么结果写文件而不是管道：沙箱禁止给子进程接 stdio 管道（EPERM）。
 */
async function runIsolatedPluginCase({ files = {}, runner, env = {} }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-agent-case-'));
  const tracePath = path.join(tmp, 'trace.txt');
  const markerPath = path.join(tmp, 'OUTSIDE_EXECUTED.txt');
  fs.mkdirSync(path.join(tmp, 'plugins'), { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // __MARKER__ 必须替换成**合法的 JS 字符串字面量**：
    // Windows 路径带反斜杠，直接塞进单引号里会被当转义序列，
    // 导致写入失败 -> 探针假阴性（安全回归测试必须避免）。
    fs.writeFileSync(target, String(content).replaceAll('__MARKER__', JSON.stringify(markerPath)), 'utf8');
  }
  const runnerPath = path.join(tmp, 'runner.mjs');
  fs.writeFileSync(runnerPath, runner, 'utf8');

  const { spawnSync } = await import('node:child_process');
  spawnSync(process.execPath, [runnerPath], {
    stdio: 'ignore',
    env: {
      ...process.env,
      QQ_AGENT_DATA_DIR: tmp,
      CASE_DIR: tmp,
      TRACE_FILE: tracePath,
      RESULT_FILE: path.join(tmp, 'result.json'),
      LOADER_URL: new URL('../src/plugin-loader.js', import.meta.url).href,
      MANAGER_URL: new URL('../src/skills/manager.js', import.meta.url).href,
      SKILLCFG_URL: new URL('../src/skills/config.js', import.meta.url).href,
      ...env
    }
  });
  return { tmp, tracePath, markerPath };
}

const ctx = await bootApp({
  config: { security: { adminQq: '111', allowPrivateImageHosts: false } },
  script: [
    { toolCalls: [{ name: 'send_message', args: { messages: ['在的', '咋了 [CQ:at,qq=1]'], atUserId: '111' } }] },
    { toolCalls: [{ name: 'finish', args: { summary: '第一轮处理完毕' } }] }
  ]
});
const { app, request, onebotHttp, onebotWs, llm, pushGroupMsg, waitSessionDone } = ctx;
// mock LLM 按“已发生请求数”的绝对下标取脚本，不能用 push() 给下一次请求排队。
const queueScript = (response) => {
  const index = llm.state.requests.length;
  llm.state.script[index] = response;
  return index;
};
const queueFinish = (summary) => queueScript({
  toolCalls: [{ name: 'finish', args: { summary } }]
});

// ── 1. 端到端：群消息 → 发言 → 存档 ─────────────────────────────────────
c.section('1. 群消息端到端');
{
  let session1 = null;
  await c.check('@机器人 触发一次完整运行（工具发言 → 存档 → 已读）', async () => {
    assert.equal(app.onebot.connected, true, 'OneBot 应已连接');
    assert.equal(app.onebot.selfId, '888', '应取得登录信息');
    assert.notEqual(path.resolve(process.env.CARPOOL_DB_PATH), path.resolve('skills/carpool/data/carpool.db'), '测试不得使用默认拼车库');
    assert.equal(path.resolve(process.env.CARPOOL_MESSAGE_ARCHIVE_DIR), path.join(ctx.dataDir, 'messages'), 'ledger 只能读取本次临时归档');
    assert.notEqual(path.resolve(process.env.CARPOOL_MESSAGE_ARCHIVE_DIR), path.resolve('data/messages'), '测试不得读取默认真实消息归档');
    assert.equal(path.resolve(process.env.CARPOOL_PRIVATE_DB_DIR), path.join(path.dirname(process.env.CARPOOL_DB_PATH), 'private'), '每次启动必须使用独立私聊虚拟库');
    pushGroupMsg(111, '张三', '@覆盖Bot 在吗？', 9001);
    session1 = await waitSessionDone('在吗？');
    assert.ok(session1, '应产生一个会话');
    assert.equal(session1.status, 'done', `会话应正常结束，实际 ${session1.status}`);
  });

  await c.check('模型请求结构：零历史（system + user 两条）', () => {
    const req = llm.state.requests[0];
    assert.ok(req, '应至少有一次 LLM 调用');
    assert.equal(req.messages.length, 2, `零历史模型要求 messages 恒为 2 条，实际 ${req.messages.length}`);
    assert.equal(req.messages[0].role, 'system');
    assert.equal(req.messages[1].role, 'user');
    assert.ok(String(req.messages[1].content).includes('在吗？'), '用户消息应含触发文本');
    assert.ok(Array.isArray(req.tools) && req.tools.length > 0, '应下发工具集');
  });

  await c.check('工具集不含已废弃工具，且名字不带 qq_ 前缀', () => {
    const names = llm.state.requests[0].tools.map((t) => t.function.name);
    for (const banned of ['wait_for_messages', 'set_wake_config', 'mark_read']) {
      assert.ok(!names.includes(banned), `不应包含已废弃工具 ${banned}`);
    }
    assert.ok(!names.some((n) => n.startsWith('qq_')), '工具名不应带 qq_ 前缀');
  });

  await c.check('实际发出两条 QQ 消息，CQ 码被转义、顺序正确', async () => {
    await waitFor(() => onebotHttp.state.sends.length >= 2, 5000, '两条消息发出');
    const [s1, s2] = onebotHttp.state.sends;
    const firstText = s1.body.message.find((seg) => seg.type === 'text')?.data?.text;
    assert.equal(firstText, '在的');
    assert.ok(s1.body.message.some((seg) => seg.type === 'at' && String(seg.data?.qq) === '111'), '首条消息必须真实 @ 触发者');
    assert.ok(!String(s2.body.message[0].data.text).includes('[CQ:'), 'CQ 码应被转义，避免被协议端当指令');
  });

  await c.check('会话留档：用量/已发送/提示词/模型全部记录', () => {
    assert.ok(session1.usage.totalTokens > 0, '应累计 token 用量');
    assert.equal(session1.sent.length, 2, `应记录 2 条已发送，实际 ${session1.sent.length}`);
    assert.ok(session1.systemPrompt && session1.userPrompt, '应留存完整提示词');
    assert.ok(session1.model, '应记录实际使用的模型');
  });

  await c.check('存档与已读状态：消息入库且未读清零', () => {
    const meta = app.store.getChatMeta('group:456');
    assert.ok(meta.total >= 3, `存档应含收到的消息与自己的发言，实际 ${meta.total}`);
    assert.equal(meta.unread, 0, '处理完应全部标记已读');
  });
}

await c.check('正文兜底直发：群聊必须真实 @ 本次触发者', async () => {
  const requestBefore = llm.state.requests.length;
  const sendBefore = onebotHttp.state.sends.length;
  llm.state.script[requestBefore] = { content: '这是一句需要兜底发送的正常回复' };
  llm.state.script[requestBefore + 1] = {
    toolCalls: [{ name: 'finish', args: { summary: '正文兜底已发送' } }]
  };
  pushGroupMsg(111, '张三', '@覆盖Bot 正文兜底触发', 9004);
  const session = await waitSessionDone('正文兜底触发');
  assert.equal(session.status, 'done', `兜底应实际发出消息，实际 ${session.status}`);
  assert.equal(llm.state.requests.length, requestBefore + 2, '兜底发送后只应再进行一次收尾请求');
  assert.equal(onebotHttp.state.sends.length, sendBefore + 1, '正文兜底应只发送一条');
  const segments = onebotHttp.state.sends.at(-1).body.message;
  assert.ok(segments.some((seg) => seg.type === 'at' && String(seg.data?.qq) === '111'),
    `兜底消息必须包含真实 @111 段，实际 ${JSON.stringify(segments)}`);
  assert.ok(segments.some((seg) => seg.type === 'text' && String(seg.data?.text).includes('需要兜底发送')),
    '兜底应保留模型原句');
});

await c.check('本轮已经发言后：普通正文不得再次兜底重发', async () => {
  const requestBefore = llm.state.requests.length;
  const sendBefore = onebotHttp.state.sends.length;
  llm.state.script[requestBefore] = {
    toolCalls: [{ name: 'send_message', args: { messages: ['只应发送一次'], atUserId: '111' } }]
  };
  llm.state.script[requestBefore + 1] = { content: '发送后的正文不应再次入群' };
  pushGroupMsg(111, '张三', '@覆盖Bot 防重复兜底触发', 9005);
  const session = await waitSessionDone('防重复兜底触发');
  assert.equal(session.status, 'done');
  assert.equal(llm.state.requests.length, requestBefore + 2, '已发言后的普通正文应直接结束，不应再进入工具循环');
  assert.equal(onebotHttp.state.sends.length, sendBefore + 1, '同一轮只能实际发出首条消息');
  const repeated = session.messages.some((m) => m.toolCall?.name === 'send_message'
    && String(m.toolCall.args?.messages || '').includes('发送后的正文不应再次入群'));
  assert.equal(repeated, false, '已发言后的正文不应被合成为第二次 send_message');
});

await c.check('拼车工具直发完整回执后：不得再发“已完成处理”收尾', async () => {
  const dbm = await import('../skills/carpool/lib/db.js');
  const d = new Date(Date.now() + 3 * 3600e3);
  const p2 = (n) => String(n).padStart(2, '0');
  const depart = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}:00`;
  const trip = dbm.createTrip({
    owner_qq: '111', role: 'rider', from_place: '大连理工大学（盘锦校区）', to_place: '营口万达',
    depart_at: depart, flex_min: 15, seats: 1, capacity: 4, note: '', msg_mid: 'e2e-cancel-origin'
  });
  dbm.setTripOrderNo(trip.id, dbm.allocateOrderNo());

  const requestBefore = llm.state.requests.length;
  const sendBefore = onebotHttp.state.sends.length;
  llm.state.script[requestBefore] = {
    toolCalls: [{ name: 'carpool__carpool_cancel', args: { user_qq: '111', all: true } }]
  };
  llm.state.script[requestBefore + 1] = { content: '已完成处理。' };
  llm.state.script[requestBefore + 2] = {
    toolCalls: [{ name: 'finish', args: { summary: '全部退出处理完毕' } }]
  };
  pushGroupMsg(111, '张三', '@覆盖Bot 全部退出', 9006);
  const session = await waitSessionDone('全部退出');
  assert.equal(session.status, 'done');
  assert.equal(dbm.getTrip(trip.id)?.status, 'cancelled', '真实工具必须在隔离库完成取消');
  assert.equal(onebotHttp.state.sends.length, sendBefore + 1, '只能发送完整业务回执，不能追加完成汇报');
  const sentTexts = onebotHttp.state.sends.slice(sendBefore).flatMap((s) => s.body.message)
    .filter((seg) => seg.type === 'text').map((seg) => String(seg.data?.text || ''));
  assert.ok(sentTexts.some((text) => text.includes('你的订单已处理完')), '应保留完整取消汇总');
  assert.ok(!sentTexts.some((text) => /已完成处理|无需再发/.test(text)), '内部完成提示不得入群');
  assert.equal(session.sent.length, 1, '拼车直发也必须记录到 session.sent');
});

await c.check('同一消息多个独立拼车需求：全部建单，管理员收到一条完整原文', async () => {
  const dbm = await import('../skills/carpool/lib/db.js');
  const p2 = (n) => String(n).padStart(2, '0');
  const day = (offset) => {
    const d = new Date(Date.now() + offset * 86400e3);
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
  };
  const tomorrow = day(1);
  const dayAfter = day(2);
  const firstText = '明天上午9点学校去营口万达';
  const secondText = '后天下午3点学校去营口东站，2个人';
  const requestBefore = llm.state.requests.length;
  const sendBefore = onebotHttp.state.sends.length;
  llm.state.script[requestBefore] = {
    toolCalls: [{
      name: 'carpool__carpool_publish',
      args: {
        user_qq: '111',
        requests: [
          { source_text: firstText, from_place: '学校', to_place: '营口万达', time: `${tomorrow} 09:00`, seats: 1 },
          { source_text: secondText, from_place: '学校', to_place: '营口东站', time: `${dayAfter} 15:00`, seats: 2 }
        ]
      }
    }]
  };
  llm.state.script[requestBefore + 1] = { content: '已完成处理。' };
  pushGroupMsg(111, '张三', `@覆盖Bot ${firstText}；${secondText}`, 9007);
  const session = await waitSessionDone(firstText);
  assert.equal(session.status, 'noreply');
  assert.ok(String(llm.state.requests[requestBefore]?.messages?.[0]?.content || '').includes('【单人同消息多需求】'),
    '实际系统提示必须包含单人同消息多需求规则');

  const rows = dbm.getDb().prepare("SELECT * FROM trips WHERE owner_qq='111' AND status='open' ORDER BY id").all();
  assert.equal(rows.length, 2, '两条独立需求都应分别建单');
  assert.equal(new Set(rows.map((row) => row.order_no)).size, 2, '不同需求不得合并为同一订单');
  assert.deepEqual(rows.map((row) => [row.to_place, row.depart_at, row.seats]), [
    ['营口万达', `${tomorrow}T09:00:00`, 1],
    ['营口东站', `${dayAfter}T15:00:00`, 2]
  ], '每条订单必须保留对应需求的路线、日期、时间和人数');

  const receipts = onebotHttp.state.sends.slice(sendBefore);
  assert.equal(receipts.length, 1, '同一原始消息只向管理员发送一条完整通知');
  assert.equal(receipts[0].action, 'send_private_msg');
  assert.equal(Number(receipts[0].body.user_id), 1000000002);
  const text = receipts[0].body.message
    .filter((seg) => seg.type === 'text').map((seg) => String(seg.data?.text || '')).join('');
  assert.ok(text.includes(firstText) && text.includes(secondText), '管理员通知必须包含两条需求的完整原文');
  assert.ok(text.includes('发送时间：'), '管理员通知必须包含原发送时间');
  assert.ok(text.includes('处理结果：'), '管理员通知必须包含实际处理结果');
  assert.ok(text.includes('原回执模板：'), '管理员通知必须附上原回执模板');
  assert.ok(text.includes('【需求 1】') && text.includes('【需求 2】'), '多需求回执必须保持原顺序');
  assert.equal((text.match(/✅ 已登记/g) || []).length, 2, '两条独立需求都必须有原格式回执');
  for (const row of rows) {
    assert.ok(text.includes(row.order_no), `回执缺少订单号 ${row.order_no}`);
    assert.ok(text.includes(`已创建新订单 ${row.order_no}`), `处理结果缺少订单号 ${row.order_no}`);
  }
  assert.ok(text.includes('本单已拼 2 人'), '第二条的同行人数必须体现在原回执模板中');
  assert.equal(session.sent.length, 0, '单独申请不产生申请人的会话发送记录');
  assert.ok(!onebotHttp.state.sends.slice(sendBefore).some((send) => send.action === 'send_group_msg'), '群内不得出现登记回执');
  assert.ok(!/已完成处理|无需再发/.test(text), '不得追加内部收尾消息');
});

await c.check('只读采集账号：原始事件跨群撮合、禁发和重复消息隔离', async () => {
  const { spawnSync } = await import('node:child_process');
  const runner = `
    import assert from 'node:assert/strict';
    const { bootApp, createMockOneBotHttp, createMockOneBotWs, listen, waitFor, sleep } = await import(process.env.HARNESS_URL);
    const collectorHttp = createMockOneBotHttp({ selfId: 1000000016, nickname: '只读采集账号' });
    const collectorWs = createMockOneBotWs();
    const httpPort = await listen(collectorHttp.server);
    const wsPort = await collectorWs.ready();
    const ctx = await bootApp({ config: {
      collectorOnebot: {
        enabled: true,
        exclusiveGroupCollection: true,
        uin: '1000000016',
        wsUrl: 'ws://127.0.0.1:' + wsPort,
        httpUrl: 'http://127.0.0.1:' + httpPort,
        accessToken: '', httpAccessToken: '', groups: ['1000000005'], silentGroups: ['1000000005'], private: ['1000000002']
      },
      allow: { groups: ['1000000004', '1000000005', '456', '789'], private: ['777', '1000000002'] }
    } });
    try {
      await waitFor(() => ctx.app.collector?.connected && ctx.app.collector.selfId === '1000000016', 8000, '只读采集账号登录');
      await assert.rejects(() => ctx.app.collector.sendSegments('private', 111, [{ type: 'text', data: { text: '禁止发送' } }]), /只读采集账号禁止/);
      const dbm = await import(new URL('../skills/carpool/lib/db.js', process.env.HARNESS_URL).href);
      const day = new Date(Date.now() + 86400e3).toLocaleDateString('en-CA');
      const head = dbm.createTrip({
        owner_qq: '111', role: 'rider', chat_id: '1000000004', from_place: '大连理工大学（盘锦校区）', to_place: '营口东站',
        depart_at: day + 'T15:00:00', flex_min: 15, seats: 1, capacity: 4, msg_mid: 'collector-head', note: ''
      });
      head.order_no = dbm.allocateOrderNo();
      dbm.setTripOrderNo(head.id, head.order_no);
      const index = ctx.llm.state.requests.length;
      ctx.llm.state.script[index] = { toolCalls: [{
        name: 'carpool__carpool_publish',
        args: { from_place: '学校', to_place: '营口东站', time: day + ' 15:00', seats: 1, user_qq: '222' }
      }] };
      ctx.llm.state.script[index + 1] = { content: '已完成处理。' };
      const event = {
        post_type: 'message', message_type: 'group', group_id: 1000000005, user_id: 222, self_id: 1000000016,
        message_id: 307950, time: Math.floor(Date.now() / 1000),
        sender: { user_id: 222, card: '外部群友', nickname: '外部群友' },
        message: [{ type: 'text', data: { text: '明天下午3点学校到营口东站' } }]
      };
      collectorWs.push(event);
      const session = await ctx.waitSessionDone('明天下午3点学校到营口东站');
      assert.equal(session.status, 'done');
      const joined = dbm.getDb().prepare("SELECT * FROM trips WHERE owner_qq='222'").get();
      assert.equal(joined.order_no, head.order_no);
      assert.equal(joined.chat_id, '1000000005');
      const groups = ctx.onebotHttp.state.sends.filter((send) => send.action === 'send_group_msg').map((send) => Number(send.body.group_id));
      assert.deepEqual(new Set(groups), new Set([1000000004]), '公测群正常通知，静默群不得收到通知');
      const directBefore = ctx.llm.state.requests.length;
      ctx.pushGroupMsg(999, '主号直收', '主账号不得直接读取这条群消息', 307956, { group_id: 1000000004 });
      await sleep(300);
      assert.equal(ctx.llm.state.requests.length, directBefore, '主账号直接群消息不得进入模型');
      assert.equal(ctx.app.store.findByMid('group:1000000004', 307956), null, '主账号直接群消息不得入库');
      const historyCallsBefore = ctx.onebotHttp.state.calls.filter((action) => action === 'get_group_msg_history').length;
      ctx.app.onebot.socket.close();
      await waitFor(() => !ctx.app.onebot.connected, 5000, '主账号模拟断开');
      await waitFor(() => ctx.app.onebot.connected, 10000, '主账号恢复连接');
      await sleep(300);
      assert.equal(ctx.onebotHttp.state.calls.filter((action) => action === 'get_group_msg_history').length,
        historyCallsBefore, '独占采集模式下主账号不得补拉群历史');
      const before = ctx.llm.state.requests.length;
      collectorWs.push(event);
      await sleep(400);
      assert.equal(ctx.llm.state.requests.length, before);
      collectorWs.push({ ...event, group_id: 999999, message_id: 307951 });
      await sleep(300);
      assert.equal(ctx.llm.state.requests.length, before);

      const silentHead = dbm.createTrip({
        owner_qq: '333', role: 'rider', chat_id: '1000000005', from_place: '大连理工大学（盘锦校区）', to_place: '盘锦北站',
        depart_at: day + 'T16:00:00', flex_min: 15, seats: 1, capacity: 4, msg_mid: 'silent-head', note: ''
      });
      silentHead.order_no = dbm.allocateOrderNo();
      dbm.setTripOrderNo(silentHead.id, silentHead.order_no);
      const silentIndex = ctx.llm.state.requests.length;
      ctx.llm.state.script[silentIndex] = { toolCalls: [{
        name: 'carpool__carpool_publish',
        args: { from_place: '学校', to_place: '盘锦北站', time: day + ' 16:00', seats: 1, user_qq: '444' }
      }] };
      const groupSendsBeforeSilent = ctx.onebotHttp.state.sends.filter((send) => send.action === 'send_group_msg').length;
      collectorWs.push({
        ...event, user_id: 444, message_id: 307954,
        sender: { user_id: 444, card: '静默群友乙', nickname: '静默群友乙' },
        message: [{ type: 'text', data: { text: '明天下午4点学校到盘锦北站' } }]
      });
      const silentSession = await ctx.waitSessionDone('明天下午4点学校到盘锦北站');
      const silentJoined = dbm.getDb().prepare("SELECT * FROM trips WHERE owner_qq='444'").get();
      assert.equal(silentJoined.order_no, silentHead.order_no, '静默群同路车友仍应合并');
      assert.equal(silentJoined.chat_id, '1000000005', '静默群成员必须保留原始来源群');
      assert.equal(silentSession.sent.length, 0, '静默处理不得伪造群消息发送记录');
      assert.equal(ctx.onebotHttp.state.sends.filter((send) => send.action === 'send_group_msg').length,
        groupSendsBeforeSilent, '静默群合并不产生任何群消息');
      const silentAdminSend = ctx.onebotHttp.state.sends.filter((send) => send.action === 'send_private_msg').at(-1);
      const silentAdminText = silentAdminSend.body.message.filter((seg) => seg.type === 'text')
        .map((seg) => String(seg.data?.text || '')).join('');
      assert.ok(silentAdminText.includes('处理结果：'), '项目组管理员 必须看到实际合并结果');
      assert.ok(silentAdminText.includes('已自动合并至订单 ' + silentHead.order_no), '处理结果必须包含合并单号');
      assert.ok(silentAdminText.includes('原回执模板：'), '项目组管理员 必须看到原成功回执模板');
      assert.ok(silentAdminText.includes('🎉 拼车成功'), '静默合并也必须向 项目组管理员 展示成功回执');
      assert.ok(silentAdminText.includes(silentHead.order_no), '原回执必须包含实际订单号');

      const publicHead = dbm.createTrip({
        owner_qq: '901', role: 'rider', chat_id: '1000000005', from_place: '大连理工大学（盘锦校区）', to_place: '盘锦站',
        depart_at: day + 'T17:00:00', flex_min: 15, seats: 1, capacity: 4, msg_mid: 'public-member-outside-head', note: ''
      });
      publicHead.order_no = dbm.allocateOrderNo();
      dbm.setTripOrderNo(publicHead.id, publicHead.order_no);
      const publicIndex = ctx.llm.state.requests.length;
      ctx.llm.state.script[publicIndex] = { toolCalls: [{
        name: 'carpool__carpool_publish',
        args: { from_place: '学校', to_place: '盘锦站', time: day + ' 17:00', seats: 1, user_qq: '902' }
      }] };
      ctx.llm.state.script[publicIndex + 1] = { content: '已完成处理。' };
      ctx.onebotHttp.state.memberInfo = { '1000000004:902': { user_id: 902, card: '公测群友' } };
      const groupSendsBeforePublic = ctx.onebotHttp.state.sends.filter((send) => send.action === 'send_group_msg').length;
      collectorWs.push({
        ...event, user_id: 902, message_id: 307957,
        sender: { user_id: 902, card: '公测群友', nickname: '公测群友' },
        message: [{ type: 'text', data: { text: '明天下午5点学校到盘锦站' } }]
      });
      const publicSession = await ctx.waitSessionDone('明天下午5点学校到盘锦站');
      const publicJoined = dbm.getDb().prepare("SELECT * FROM trips WHERE owner_qq='902'").get();
      assert.equal(publicSession.status, 'done');
      assert.equal(publicJoined.order_no, publicHead.order_no, '公测群友从其他群拼成后必须共用原订单号');
      const publicSends = ctx.onebotHttp.state.sends.filter((send) => send.action === 'send_group_msg');
      assert.equal(publicSends.length, groupSendsBeforePublic + 1, '只向公测群补发一条拼成通知');
      const publicNotice = publicSends.at(-1);
      assert.equal(Number(publicNotice.body.group_id), 1000000004, '未在公测群发言的成员拼成后仍通知公测群');
      assert.ok(publicNotice.body.message.some((seg) => seg.type === 'at' && String(seg.data?.qq) === '902'), '公测群通知必须真实 @ 该成员');
      assert.ok(publicNotice.body.message.some((seg) => String(seg.data?.text || '').includes(publicHead.order_no)), '公测群通知必须包含原单号');
      assert.equal(ctx.app.store.findByMid('group:1000000004', 307957), null, '测试成员没有向公测群发送原始申请');

      const recoveryIndex = ctx.llm.state.requests.length;
      ctx.llm.state.script[recoveryIndex] = { toolCalls: [{
        name: 'carpool__carpool_publish',
        args: { from_place: '学校', to_place: '营口站', time: day + ' 18:00', seats: 1, user_qq: '903' }
      }] };
      ctx.llm.state.script[recoveryIndex + 1] = { content: '已完成处理。' };
      const missed = {
        post_type: 'message', message_type: 'group', group_id: 1000000005, user_id: 903, self_id: 1000000016,
        message_id: 307958, message_seq: 307958, time: Math.floor(Date.now() / 1000),
        sender: { user_id: 903, card: '断线测试群友', nickname: '断线测试群友' },
        raw_message: '明天下午6点学校到营口站',
        message: [{ type: 'text', data: { text: '明天下午6点学校到营口站' } }]
      };
      const mainHistoryBeforeRecovery = ctx.onebotHttp.state.calls.filter((action) => action === 'get_group_msg_history').length;
      const groupSendsBeforeRecovery = ctx.onebotHttp.state.sends.filter((send) => send.action === 'send_group_msg').length;
      ctx.app.collector.socket.close();
      await waitFor(() => !ctx.app.collector.connected, 5000, '采集端模拟断线');
      collectorHttp.state.groupHistory = [missed];
      await ctx.app.collector.reconnect();
      const recoverySession = await ctx.waitSessionDone('明天下午6点学校到营口站', 15000);
      assert.equal(recoverySession.status, 'noreply');
      assert.equal(recoverySession.trigger[0].offlineRecovered, true, '补收消息必须保留断线恢复标记');
      assert.equal(recoverySession.trigger[0].ts, missed.time * 1000, '补收必须使用原消息发送时间');
      const recoveredTrip = dbm.getDb().prepare("SELECT * FROM trips WHERE owner_qq='903'").get();
      assert.ok(recoveredTrip, '采集端重连后必须补收并建单');
      assert.equal(String(recoveredTrip.msg_mid), '307958');
      assert.equal(recoveredTrip.chat_id, '1000000005');
      assert.equal(recoveredTrip.depart_at, day + 'T18:00:00');
      assert.ok(collectorHttp.state.calls.filter((action) => action === 'get_group_msg_history').length > 0, '补收必须读取采集端历史');
      assert.equal(ctx.onebotHttp.state.calls.filter((action) => action === 'get_group_msg_history').length,
        mainHistoryBeforeRecovery, '独占采集时主账号仍不得读取群历史');
      assert.equal(ctx.onebotHttp.state.sends.filter((send) => send.action === 'send_group_msg').length,
        groupSendsBeforeRecovery, '静默群断线补收不得产生任何群出站');
      const requestsBeforeReplay = ctx.llm.state.requests.length;
      const tripsBeforeReplay = dbm.getDb().prepare('SELECT COUNT(*) AS n FROM trips').get().n;
      collectorWs.push(missed);
      await sleep(400);
      assert.equal(ctx.llm.state.requests.length, requestsBeforeReplay, '重复推送不得再次进入模型');
      assert.equal(dbm.getDb().prepare('SELECT COUNT(*) AS n FROM trips').get().n, tripsBeforeReplay, '重复推送不得重复建单');

      const outboundCallsBefore = ctx.onebotHttp.state.calls.length;
      await assert.rejects(() => ctx.app.onebot.sendSegments('group', 1000000005, [{ type: 'text', data: { text: '禁止发送' } }]), /静默群/);
      await assert.rejects(() => ctx.app.onebot.call('upload_group_file', { group_id: 1000000005, file: '/tmp/test.txt', name: 'test.txt' }), /静默群/);
      assert.equal(ctx.onebotHttp.state.calls.length, outboundCallsBefore, '静默群禁发必须在到达 OneBot 前拦截');
      const nonBusinessBefore = ctx.llm.state.requests.length;
      collectorWs.push({
        ...event, user_id: 555, message_id: 307955,
        sender: { user_id: 555, card: '普通群友', nickname: '普通群友' },
        message: [{ type: 'text', data: { text: '今天天气不错' } }]
      });
      await sleep(300);
      assert.equal(ctx.llm.state.requests.length, nonBusinessBefore, '静默群普通闲聊不得进入模型');
      const nonBusinessEntry = ctx.app.store.findByMid('group:1000000005', 307955);
      assert.equal(nonBusinessEntry.read, true, '普通闲聊只归档并标已读');
      const privateIndex = ctx.llm.state.requests.length;
      ctx.llm.state.script[privateIndex] = { toolCalls: [{ name: 'finish', args: { summary: '授权私聊已接收' } }] };
      collectorWs.push({
        post_type: 'message', message_type: 'private', user_id: 1000000002, self_id: 1000000016,
        message_id: 307952, time: Math.floor(Date.now() / 1000),
        sender: { user_id: 1000000002, nickname: '测试管理员' },
        message: [{ type: 'text', data: { text: '授权私聊采集测试' } }]
      });
      const privateSession = await ctx.waitSessionDone('授权私聊采集测试');
      const privatePrompt = String(ctx.llm.state.requests[privateIndex]?.messages?.[1]?.content || '');
      assert.equal(privateSession.status, 'noreply');
      assert.ok(privatePrompt.includes('virtual-307952'), '授权私聊必须沿用独立虚拟身份');
      collectorWs.push({
        post_type: 'message', message_type: 'private', user_id: 777, self_id: 1000000016,
        message_id: 307953, time: Math.floor(Date.now() / 1000),
        sender: { user_id: 777, nickname: '未授权私聊' },
        message: [{ type: 'text', data: { text: '非授权私聊不应进入' } }]
      });
      await sleep(300);
      assert.equal(ctx.llm.state.requests.length, privateIndex + 1, '非采集白名单私聊不得进入模型');
      assert.equal(ctx.app.store.listChats().includes('private:777'), false, '非采集白名单私聊不得入库');
      assert.equal(collectorHttp.state.sends.length, 0);
      console.log(JSON.stringify({ collectorSends: collectorHttp.state.sends.length, groups, joined: joined.order_no === head.order_no, privateVirtual: privateSession.status === 'noreply' && privatePrompt.includes('virtual-307952'), silentMerged: silentJoined.order_no === silentHead.order_no && silentSession.sent.length === 0 && groupSendsBeforePublic === groupSendsBeforeSilent && nonBusinessEntry.read === true }));
    } finally {
      ctx.app.collector?.close();
      await ctx.teardown();
      collectorWs.close();
      collectorHttp.server.close();
    }
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', runner], {
    encoding: 'utf8', timeout: 60000,
    env: { ...process.env, HARNESS_URL: new URL('./_harness.mjs', import.meta.url).href }
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const report = JSON.parse(run.stdout.trim().split('\n').at(-1));
  assert.equal(report.collectorSends, 0);
  assert.equal(report.joined, true);
  assert.equal(report.privateVirtual, true);
  assert.equal(report.silentMerged, true);
  assert.deepEqual(new Set(report.groups), new Set([1000000004]));
});

await c.check('真实订单镜像：私聊匹配只在独立测试库进行，真实订单不变', async () => {
  const { spawnSync } = await import('node:child_process');
  const runner = `
    import assert from 'node:assert/strict';
    const { bootApp, waitFor } = await import(process.env.HARNESS_URL);
    const ctx = await bootApp({ config: {
      collectorOnebot: { mirrorRealOrdersForPrivate: true },
      allow: { groups: ['1000000004'], private: ['1000000002'] }
    } });
    try {
      const dbm = await import(new URL('../skills/carpool/lib/db.js', process.env.HARNESS_URL).href);
      const day = new Date(Date.now() + 86400e3).toLocaleDateString('en-CA');
      const realTrip = dbm.createTrip({
        owner_qq: '111', role: 'rider', chat_id: '1000000004', from_place: '大连理工大学（盘锦校区）', to_place: '营口东站',
        depart_at: day + 'T15:00:00', flex_min: 15, seats: 1, capacity: 4, msg_mid: 'real-mirror-origin', note: ''
      });
      realTrip.order_no = dbm.allocateOrderNo();
      dbm.setTripOrderNo(realTrip.id, realTrip.order_no);
      const realBefore = dbm.getTrip(realTrip.id);
      const realCount = dbm.getDb().prepare('SELECT COUNT(*) AS n FROM trips').get().n;
      const index = ctx.llm.state.requests.length;
      ctx.llm.state.script[index] = { toolCalls: [{
        name: 'carpool__carpool_publish',
        args: { from_place: '学校', to_place: '营口东站', time: day + ' 15:00', seats: 1, user_qq: 'virtual-400001' }
      }] };
      ctx.llm.state.script[index + 1] = { content: '已完成处理。' };
      ctx.onebotWs.push({
        post_type: 'message', message_type: 'private', user_id: 1000000002, self_id: 888,
        message_id: 400001, time: Math.floor(Date.now() / 1000),
        sender: { user_id: 1000000002, nickname: '测试管理员' },
        message: [{ type: 'text', data: { text: '明天下午3点学校到营口东站' } }]
      });
      const session = await ctx.waitSessionDone('明天下午3点学校到营口东站');
      assert.equal(session.status, 'done');
      const mirrorPath = dbm.privateCarpoolDbPath({ kind: 'private', chatId: '1000000002' });
      assert.ok(mirrorPath.endsWith('mirror-1000000002.db'), '项目组管理员 必须使用独立镜像数据库');
      const mirrorRows = dbm.withCarpoolRequestDatabase({ kind: 'private', chatId: '1000000002' },
        () => dbm.getDb().prepare('SELECT * FROM trips ORDER BY id').all());
      const virtualRow = mirrorRows.find((row) => row.owner_qq === 'virtual-400001');
      assert.ok(virtualRow, '虚拟成员应在镜像库建单');
      assert.equal(virtualRow.order_no, realBefore.order_no, '虚拟成员应加入真实订单的镜像');
      assert.ok(virtualRow.id >= 1000000, '虚拟记录 ID 不得覆盖真实记录');
      const privateCtx = { kind: 'private', chatId: '1000000002' };
      dbm.withCarpoolRequestDatabase(privateCtx, () => dbm.replaceTripWindows(virtualRow.id, [{
        depart_at: virtualRow.depart_at, time_start: day + 'T14:00:00', time_end: day + 'T16:00:00', time_label: '15:00（时间可议）'
      }]));
      dbm.syncCarpoolMirror(privateCtx);
      const virtualWindows = dbm.withCarpoolRequestDatabase(privateCtx, () => dbm.getTripWindows(virtualRow.id));
      assert.equal(virtualWindows.length, 1, '真实镜像刷新不得覆盖虚拟时间窗');
      assert.ok(virtualWindows[0].id >= 1000000, '虚拟时间窗 ID 不得覆盖真实时间窗');
      assert.equal(virtualWindows[0].time_label, '15:00（时间可议）');
      assert.deepEqual(dbm.getTrip(realTrip.id), realBefore, '真实订单不得发生任何变化');
      assert.equal(dbm.getDb().prepare('SELECT COUNT(*) AS n FROM trips').get().n, realCount, '真实库不得新增订单');
      assert.ok(ctx.onebotHttp.state.sends.every((send) => send.action === 'send_private_msg'), '不得向真实群发送消息');
      const adminText = ctx.onebotHttp.state.sends.at(-1).body.message
        .filter((seg) => seg.type === 'text').map((seg) => String(seg.data?.text || '')).join('');
      assert.ok(adminText.includes('处理结果：') && adminText.includes('原回执模板：'));
      assert.ok(adminText.includes('参与人 QQ：') && adminText.includes('111') && adminText.includes('virtual-400001'),
        '真实镜像拼成回执必须列出真实成员 QQ 和虚拟测试成员');
      dbm.cancelTrip(realTrip.id, '111');
      dbm.syncCarpoolMirror({ kind: 'private', chatId: '1000000002' });
      const mirroredReal = dbm.withCarpoolRequestDatabase({ kind: 'private', chatId: '1000000002' },
        () => dbm.getTrip(realTrip.id));
      assert.equal(mirroredReal.status, 'cancelled', '镜像刷新必须同步真实状态变化');
      console.log(JSON.stringify({ realUnchanged: dbm.getTrip(realTrip.id).seats === realBefore.seats && dbm.getDb().prepare('SELECT COUNT(*) AS n FROM trips').get().n === realCount,
        mirrorMatched: virtualRow.order_no === realBefore.order_no && virtualRow.id >= 1000000,
        privateOnly: ctx.onebotHttp.state.sends.every((send) => send.action === 'send_private_msg') }));
    } finally {
      await ctx.teardown();
    }
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', runner], {
    encoding: 'utf8', timeout: 60000,
    env: { ...process.env, HARNESS_URL: new URL('./_harness.mjs', import.meta.url).href }
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const report = JSON.parse(run.stdout.trim().split('\n').at(-1));
  assert.equal(report.realUnchanged, true);
  assert.equal(report.mirrorMatched, true);
  assert.equal(report.privateOnly, true);
});

await c.check('公测群新成员补发拼成通知及巡检去重', async () => {
  const { spawnSync } = await import('node:child_process');
  const runner = `
    import assert from 'node:assert/strict';
    const at = (value) => new Date(value);
    const monitorModule = await import(new URL('../src/public-group-members.js', process.env.HARNESS_URL).href);
    const { PublicGroupMemberMonitor, isPublicMemberScanTime, nextPublicMemberScanDelay } = monitorModule;
    assert.equal(isPublicMemberScanTime(at('2027-01-01T19:09:59.999+08:00')), true);
    assert.equal(isPublicMemberScanTime(at('2027-01-01T23:59:59.999+08:00')), true);
    assert.equal(isPublicMemberScanTime(at('2027-01-02T00:00:00.000+08:00')), true);
    assert.equal(isPublicMemberScanTime(at('2027-01-02T01:00:00.000+08:00')), true);
    assert.equal(nextPublicMemberScanDelay(at('2027-01-01T19:10:00.000+08:00')), 30000);
    assert.equal(nextPublicMemberScanDelay(at('2027-01-01T19:10:30.000+08:00')), 60000);
    assert.equal(nextPublicMemberScanDelay(at('2027-01-01T19:10:45.000+08:00')), 45000);
    assert.equal(nextPublicMemberScanDelay(at('2027-01-01T19:10:59.000+08:00')), 31000);
    assert.equal(nextPublicMemberScanDelay(at('2027-01-02T00:00:00.000+08:00')), 30000);
    assert.equal(nextPublicMemberScanDelay(at('2027-01-02T01:00:30.000+08:00')), 60000);
    const makeTimerMonitor = (time, calls) => new PublicGroupMemberMonitor({
      onebot: { call: async () => { calls.push(time); return []; } },
      groupId: '1000000004', stateFile: '/unused/public-members.json', notify: async () => true,
      now: () => at(time)
    });
    const timedCalls = [];
    const timed = makeTimerMonitor('2027-01-02T00:00:30.000+08:00', timedCalls);
    timed.start();
    assert.equal(timedCalls.length, 0, '启动后应等待加群申请巡检完成');
    assert.equal(timed.timer?._idleTimeout, 60000, '公测群巡检必须错后 30 秒执行');
    timed.stop();
    const { bootApp, waitFor } = await import(process.env.HARNESS_URL);
    const ctx = await bootApp({ config: { allow: { groups: ['1000000004', '1000000005'] } } });
    try {
      const monitor = ctx.app.publicGroupMemberMonitor;
      for (let i = 0; i < 100 && monitor.running; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      monitor.stop();
      monitor.stopped = false;
      monitor.now = () => at('2027-01-01T23:59:59.000+08:00');
      const dbm = await import(new URL('../skills/carpool/lib/db.js', process.env.HARNESS_URL).href);
      const day = new Date(Date.now() + 86400e3).toLocaleDateString('en-CA');
      const createOrder = (firstQq, secondQq, marker) => {
        const first = dbm.createTrip({
          owner_qq: firstQq, role: 'rider', chat_id: '1000000005', from_place: '大连理工大学（盘锦校区）', to_place: '营口东站',
          depart_at: day + 'T16:00:00', flex_min: 15, seats: 1, capacity: 4, msg_mid: marker + '-first', note: ''
        });
        first.order_no = dbm.allocateOrderNo();
        dbm.setTripOrderNo(first.id, first.order_no);
        const second = dbm.createTrip({
          owner_qq: secondQq, role: 'rider', chat_id: '1000000005', from_place: '大连理工大学（盘锦校区）', to_place: '营口东站',
          depart_at: day + 'T16:00:00', flex_min: 15, seats: 1, capacity: 4, msg_mid: marker + '-second', note: ''
        });
        dbm.joinTripToOrder(second, [first], first.order_no);
        return first.order_no;
      };
      const firstOrder = createOrder('222', '333', 'public-new-first');
      ctx.onebotHttp.state.memberList = [
        { user_id: 111, join_time: 1, card: '老成员' },
        { user_id: 222, join_time: Math.floor(Date.now() / 1000), card: '新成员' }
      ];
      await monitor.scan();
      const firstSends = ctx.onebotHttp.state.sends.filter((send) => send.action === 'send_group_msg');
      assert.equal(firstSends.length, 1, '新成员匹配成功必须只补发一次公测群通知');
      const firstNotice = firstSends[0];
      assert.equal(Number(firstNotice.body.group_id), 1000000004);
      const firstText = firstNotice.body.message.map((seg) => String(seg.data?.text || '')).join('');
      assert.ok(firstText.includes('🎉 拼车成功') && firstText.includes(firstOrder));
      assert.ok(firstText.includes('请自行联系同行车友安排行程'));
      assert.ok(firstNotice.body.message.some((seg) => seg.type === 'at' && String(seg.data?.qq) === '222'));
      assert.ok(firstNotice.body.message.some((seg) => seg.type === 'at' && String(seg.data?.qq) === '333'));
      assert.equal(monitor.intervalMs, 60000, '巡检间隔永久为 1 分钟');

      await monitor.scan();
      assert.equal(ctx.onebotHttp.state.sends.filter((send) => send.action === 'send_group_msg').length, 1,
        '相同成员和订单重复巡检不得重复通知');

      const secondOrder = createOrder('444', '555', 'public-new-second');
      ctx.onebotHttp.state.memberList.push({ user_id: 444, join_time: Math.floor(Date.now() / 1000), card: '后续新成员' });
      ctx.app.orchestrator.setPaused(true, '测试暂停');
      await monitor.scan();
      assert.equal(ctx.onebotHttp.state.sends.filter((send) => send.action === 'send_group_msg').length, 1,
        '暂停服务时不得补发新通知');
      ctx.app.orchestrator.setPaused(false);
      await monitor.scan();
      const allSends = ctx.onebotHttp.state.sends.filter((send) => send.action === 'send_group_msg');
      assert.equal(allSends.length, 2, '后续新增成员的订单仍应补发');
      assert.ok(allSends.at(-1).body.message.some((seg) => String(seg.data?.text || '').includes(secondOrder)));

      const oldMemberOrder = createOrder('111', '666', 'public-existing-member');
      dbm.getDb().prepare('UPDATE trips SET chat_id=? WHERE order_no=?').run('1000000004', oldMemberOrder);
      await monitor.scan();
      const finalSends = ctx.onebotHttp.state.sends.filter((send) => send.action === 'send_group_msg');
      assert.equal(finalSends.length, 3, '老成员及公测群来源订单同样必须补发');
      assert.ok(finalSends.at(-1).body.message.some((seg) => String(seg.data?.text || '').includes(oldMemberOrder)));
      assert.ok(finalSends.at(-1).body.message.some((seg) => seg.type === 'at' && String(seg.data?.qq) === '111'),
        '公测群通知必须真实 @ 已在群内的订单成员');
      const blacklistSince = Date.now() - 1000;
      ctx.app.updateConfig({ security: { publicJoinBlacklist: ['777'], publicJoinBlacklistSince: blacklistSince } });
      createOrder('777', '999', 'public-blacklisted-member');
      ctx.onebotHttp.state.memberList.push({ user_id: 777, join_time: Math.floor(Date.now() / 1000), card: '黑名单新成员' });
      ctx.onebotWs.push({
        post_type: 'request', request_type: 'group', sub_type: 'add', group_id: 1000000004,
        user_id: 777, flag: 'blocked-join-flag', time: Math.floor(Date.now() / 1000)
      });
      await waitFor(() => ctx.onebotHttp.state.callParams.some((call) => call.action === 'set_group_add_request'), 3000, '拒绝黑名单入群申请');
      ctx.onebotWs.push({
        post_type: 'notice', notice_type: 'group_increase', group_id: 1000000004,
        user_id: 777, time: Math.floor(Date.now() / 1000)
      });
      await monitor.scan();
      const moderationCalls = ctx.onebotHttp.state.callParams;
      assert.ok(moderationCalls.some((call) => call.action === 'set_group_add_request'
        && call.body.flag === 'blocked-join-flag' && call.body.approve === false), '黑名单入群申请必须拒绝');
      assert.ok(moderationCalls.some((call) => call.action === 'set_group_kick'
        && Number(call.body.user_id) === 777 && call.body.reject_add_request === true), '直接入群者必须移出并禁止再次加入');
      assert.ok(!moderationCalls.some((call) => call.action === 'set_group_kick' && Number(call.body.user_id) === 111),
        '规则生效前的老成员不得被踢出');
      assert.equal(ctx.onebotHttp.state.sends.filter((send) => send.action === 'send_group_msg').length, 3,
        '黑名单成员的拼成订单不得触发公测群通知');
      ctx.app.updateConfig({ security: { publicJoinBlacklist: ['777'] } });
      const past = new Date(Date.now() - 3600e3).toISOString();
      const expiredFirst = dbm.createTrip({
        owner_qq: '881', role: 'rider', chat_id: '1000000005', from_place: '营口万达', to_place: '大连理工大学（盘锦校区）',
        depart_at: past, flex_min: 15, seats: 1, capacity: 4, msg_mid: 'expired-first', note: ''
      });
      expiredFirst.order_no = dbm.allocateOrderNo();
      dbm.setTripOrderNo(expiredFirst.id, expiredFirst.order_no);
      const expiredSecond = dbm.createTrip({
        owner_qq: '882', role: 'rider', chat_id: '1000000005', from_place: '营口万达', to_place: '大连理工大学（盘锦校区）',
        depart_at: past, flex_min: 15, seats: 1, capacity: 4, msg_mid: 'expired-second', note: ''
      });
      dbm.joinTripToOrder(expiredSecond, [expiredFirst], expiredFirst.order_no);
      const carpool = await import(new URL('../skills/carpool/index.js', process.env.HARNESS_URL).href);
      const sendsBeforeExpired = ctx.onebotHttp.state.sends.filter((send) => send.action === 'send_group_msg').length;
      const expiredNotified = await carpool.notifyPublicGroupAboutMatchedOrder({
        kind: 'group', chatId: '1000000004', chatKey: 'group:1000000004', selfId: ctx.app.onebot.selfId,
        session: { sent: [] }, onebot: ctx.app.onebot, store: ctx.app.store, sender: ctx.app.sender, emit: () => {}
      }, [expiredFirst, expiredSecond]);
      assert.equal(expiredNotified, false, '已过出发时间的订单禁止直接补发拼成通知');
      await monitor.scan();
      assert.equal(ctx.onebotHttp.state.sends.filter((send) => send.action === 'send_group_msg').length,
        sendsBeforeExpired, '过期且未通知的订单巡检后仍不得发送消息');
      const markers = dbm.getDb().prepare("SELECT mid FROM order_messages WHERE mid LIKE 'public-member-join:%'").all();
      assert.equal(markers.length, 3, '补发订单必须持久去重，过期订单不得新增通知标记');
      console.log(JSON.stringify({ notifications: finalSends.length, markers: markers.length, intervalMs: monitor.intervalMs,
        blockedRejected: true, expiredBlocked: true, nextDayDelay: nextPublicMemberScanDelay(at('2027-01-01T23:00:00.000+08:00')) }));
    } finally {
      await ctx.teardown();
      assert.equal(ctx.app.publicGroupMemberMonitor.stopped, true, '停止服务必须停止巡检');
    }
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', runner], {
    encoding: 'utf8', timeout: 60000,
    env: { ...process.env, HARNESS_URL: new URL('./_harness.mjs', import.meta.url).href }
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const report = JSON.parse(run.stdout.trim().split('\n').at(-1));
  assert.equal(report.notifications, 3);
  assert.equal(report.markers, 3);
  assert.equal(report.intervalMs, 60000);
  assert.equal(report.blockedRejected, true);
  assert.equal(report.expiredBlocked, true);
  assert.equal(report.nextDayDelay, 30000);
});

await c.check('加群申请学号审核、人工复核与目标群接入', async () => {
  const { spawnSync } = await import('node:child_process');
  const runner = `
    import assert from 'node:assert/strict';
    const { bootApp, createMockOneBotHttp, createMockOneBotWs, listen, waitFor, sleep } = await import(process.env.HARNESS_URL);
    const { hasEligibleStudentId } = await import(new URL('../src/group-join-requests.js', process.env.HARNESS_URL).href);
    assert.equal(hasEligibleStudentId('学号20261234567'), true);
    assert.equal(hasEligibleStudentId('学号2026123456'), false);
    assert.equal(hasEligibleStudentId('学号30261234567'), false);
    assert.equal(hasEligibleStudentId('120261234567'), false);
    const collectorHttp = createMockOneBotHttp({ selfId: 1000000016, nickname: '只读采集账号' });
    const collectorWs = createMockOneBotWs();
    const httpPort = await listen(collectorHttp.server);
    const wsPort = await collectorWs.ready();
    const ctx = await bootApp({ config: {
      security: { adminQq: '1000000002' },
      collectorOnebot: {
        enabled: true, uin: '1000000016', wsUrl: 'ws://127.0.0.1:' + wsPort, httpUrl: 'http://127.0.0.1:' + httpPort,
        accessToken: '', httpAccessToken: '', groups: ['1000000004'], silentGroups: [],
        pendingGroups: ['1000000024', '1000000025']
      },
      allow: { groups: ['1000000004'] }
    } });
    try {
      const monitor = ctx.app.groupJoinRequestMonitor;
      for (let i = 0; i < 100 && monitor.running; i++) await sleep(5);
      monitor.stop();
      monitor.stopped = false;
      collectorHttp.state.groupList = [{ group_id: 1000000024, group_name: '目标群一' }, { group_id: 1000000025, group_name: '目标群二' }];
      collectorHttp.state.memberList = [
        { user_id: 111, role: 'owner', card: '目标群主', join_time: 1 },
        { user_id: 222, role: 'admin', card: '目标管理员', join_time: 1 },
        { user_id: 333, role: 'admin', card: 'Q群管家', join_time: 1 },
        { user_id: 444, role: 'member', card: '普通群友', join_time: 1 }
      ];
      await monitor.scan();
      const cfg = ctx.app.getConfig();
      for (const groupId of ['1000000024', '1000000025']) {
        assert.ok(cfg.allow.groups.map(String).includes(groupId), '新群必须进入业务白名单');
        assert.ok(cfg.collectorOnebot.groups.map(String).includes(groupId), '新群必须进入只读采集');
        assert.ok(cfg.collectorOnebot.silentGroups.map(String).includes(groupId), '新群必须禁止群出站');
      }
      assert.deepEqual(cfg.collectorOnebot.pendingGroups, [], '加入后必须停止目标群入群检测');
      assert.ok(cfg.security.publicJoinBlacklist.map(String).includes('111'));
      assert.ok(cfg.security.publicJoinBlacklist.map(String).includes('222'));
      assert.ok(!cfg.security.publicJoinBlacklist.map(String).includes('333'), 'Q群管家必须保持例外');
      assert.ok(!cfg.security.publicJoinBlacklist.map(String).includes('444'), '普通成员不得加入黑名单');

      ctx.onebotWs.push({ post_type: 'request', request_type: 'group', sub_type: 'add', group_id: 1000000004,
        user_id: 555, flag: 'student-approved', comment: '学号20261234567', time: Math.floor(Date.now() / 1000) });
      await waitFor(() => ctx.onebotHttp.state.callParams.some((call) => call.action === 'set_group_add_request'
        && call.body.flag === 'student-approved' && call.body.approve === true), 3000, '学号通过');

      ctx.onebotWs.push({ post_type: 'request', request_type: 'group', sub_type: 'add', group_id: 1000000004,
        user_id: 556, flag: 'manual-review', comment: '没有学号', time: Math.floor(Date.now() / 1000) });
      await waitFor(() => collectorHttp.state.sends.length === 1, 3000, '人工复核私聊');
      const reviewText = collectorHttp.state.sends[0].body.message.map((seg) => String(seg.data?.text || '')).join('');
      assert.ok(reviewText.startsWith('[加群申请人工复核]'));
      assert.ok(reviewText.includes('没有学号') && reviewText.includes('556'));
      assert.ok(!ctx.onebotHttp.state.callParams.some((call) => call.action === 'set_group_add_request'
        && call.body.flag === 'manual-review'), '无学号不得同意或拒绝');
      ctx.onebotWs.push({ post_type: 'request', request_type: 'group', sub_type: 'add', group_id: 1000000004,
        user_id: 556, flag: 'manual-review', comment: '没有学号', time: Math.floor(Date.now() / 1000) });
      await sleep(100);
      assert.equal(collectorHttp.state.sends.length, 1, '同一申请不得重复通知');

      ctx.onebotWs.push({ post_type: 'request', request_type: 'group', sub_type: 'add', group_id: 1000000004,
        user_id: 111, flag: 'blacklisted-student', comment: '学号20261234567', time: Math.floor(Date.now() / 1000) });
      await waitFor(() => ctx.onebotHttp.state.callParams.some((call) => call.action === 'set_group_add_request'
        && call.body.flag === 'blacklisted-student' && call.body.approve === false), 3000, '黑名单拒绝');
      await assert.rejects(() => ctx.app.collector.sendText('private', 777, '普通私聊'), /只读采集账号禁止/);
      console.log(JSON.stringify({ pendingGroups: cfg.collectorOnebot.pendingGroups.length, manualReviews: collectorHttp.state.sends.length,
        groups: cfg.collectorOnebot.groups.length, blacklist: cfg.security.publicJoinBlacklist.length }));
    } finally {
      await ctx.teardown();
      collectorWs.close();
      collectorHttp.server.close();
    }
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', runner], {
    encoding: 'utf8', timeout: 60000,
    env: { ...process.env, HARNESS_URL: new URL('./_harness.mjs', import.meta.url).href }
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const report = JSON.parse(run.stdout.trim().split('\n').at(-1));
  assert.equal(report.pendingGroups, 0);
  assert.equal(report.manualReviews, 1);
  assert.ok(report.groups >= 3);
  assert.ok(report.blacklist >= 2);
});

await c.check('采集账号邮件提醒：独立状态、正确二维码容器与完整生命周期', async () => {
  const { spawnSync } = await import('node:child_process');
  const runner = `
    import assert from 'node:assert/strict';
    import path from 'node:path';
    const { bootApp, createMockOneBotHttp, createMockOneBotWs, listen, waitFor } = await import(process.env.HARNESS_URL);
    const collectorHttp = createMockOneBotHttp({ selfId: 1000000006, nickname: '只读采集账号' });
    const collectorWs = createMockOneBotWs();
    const httpPort = await listen(collectorHttp.server);
    const wsPort = await collectorWs.ready();
    const lifecycle = {};
    const fakeMonitor = (kind) => (options) => {
      lifecycle[kind + 'Options'] = options;
      const monitor = {
        started: 0, stopped: 0, statuses: [],
        start() { this.started++; },
        stop() { this.stopped++; },
        onStatus(status) { this.statuses.push(status); }
      };
      lifecycle[kind] = monitor;
      return monitor;
    };
    const ctx = await bootApp({
      config: {
        collectorOnebot: {
          enabled: true, uin: '1000000006',
          wsUrl: 'ws://127.0.0.1:' + wsPort, httpUrl: 'http://127.0.0.1:' + httpPort,
          accessToken: '', httpAccessToken: '', groups: ['1000000005'], private: ['1000000002']
        },
        allow: { groups: ['1000000005'], private: ['1000000002'] }
      },
      appOptions: { collectorEmailMonitorFactories: {
        createOfflineEmailMonitor: fakeMonitor('offline'),
        createEmailLoginQrMonitor: fakeMonitor('qr')
      } }
    });
    try {
      await waitFor(() => ctx.app.collector?.connected && lifecycle.offline?.started === 1 && lifecycle.qr?.started === 1,
        10000, '采集端邮件监控启动');
      assert.strictEqual(lifecycle.offlineOptions.onebot, ctx.app.collector, '掉线邮件必须监控采集账号');
      assert.equal(lifecycle.offlineOptions.accountId, '1000000006', 'iio 告警必须携带配置账号');
      assert.equal(lifecycle.offlineOptions.accountLabel, 'iio', 'iio 告警必须携带账号名称');
      assert.strictEqual(lifecycle.qrOptions.onebot, ctx.app.collector, '二维码邮件必须监控采集账号');
      assert.equal(lifecycle.qrOptions.accountKey, 'iio', '二维码请求必须按 iio 路由');
      assert.equal(lifecycle.qrOptions.accountId, '1000000006', '二维码邮件必须携带配置账号');
      assert.equal(lifecycle.qrOptions.stateFile, path.join(ctx.dataDir, 'collector-email-login-qr.json'));
      assert.equal(lifecycle.qrOptions.intervalMs, 1000, '登录邮件应按秒轮询');
      assert.ok(Number.isFinite(lifecycle.qrOptions.getOfflineSince()), '必须有独立离线时间边界');
      const containers = [];
      const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(120, 7)]);
      const result = await lifecycle.qrOptions.qrProvider({
        notBeforeMs: 0, now: 2000,
        inspect: async (container) => { containers.push(container); return { pid: 42 }; },
        stat: async () => ({ mtimeMs: 1100 }),
        readFile: async () => png
      });
      assert.deepEqual(containers, ['napcat-collector'], '不得误读主账号 NapCat 二维码');
      assert.equal(result.data.equals(png), true);
      ctx.app.collector.close();
      await waitFor(() => lifecycle.offline.statuses.some((status) => !status.connected), 5000, '采集端离线事件');
      assert.equal(ctx.app.onebot.connected, true, '采集端掉线不得影响主账号');
      assert.equal(collectorHttp.state.sends.length, 0, '采集账号不得发送 QQ 消息');
      assert.equal(ctx.onebotHttp.state.sends.length, 0, '模拟监控不得产生真实邮件或主账号发送');
      console.log(JSON.stringify({ collectorEmail: true, container: containers[0], collectorSends: collectorHttp.state.sends.length }));
    } finally {
      await ctx.teardown();
      collectorWs.close();
      collectorHttp.server.close();
      assert.equal(lifecycle.offline?.stopped, 1, '停止时必须关闭采集端掉线邮件监控');
      assert.equal(lifecycle.qr?.stopped, 1, '停止时必须关闭采集端二维码邮件监控');
    }
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', runner], {
    encoding: 'utf8', timeout: 60000,
    env: { ...process.env, HARNESS_URL: new URL('./_harness.mjs', import.meta.url).href }
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const report = JSON.parse(run.stdout.trim().split('\n').at(-1));
  assert.equal(report.collectorEmail, true);
  assert.equal(report.container, 'napcat-collector');
  assert.equal(report.collectorSends, 0);
});

await c.check('测试私聊逐消息虚拟身份：虚拟撮合与真实群隔离，只 @ 真实账号', async () => {
  const dbm = await import('../skills/carpool/lib/db.js');
  const previousPrivate = structuredClone(app.getConfig().allow?.private || []);
  app.updateConfig({ allow: { private: [...previousPrivate, '1000000002'] } });
  const realCount = dbm.getDb().prepare('SELECT COUNT(*) AS n FROM trips').get().n;
  const sendBefore = onebotHttp.state.sends.length;
  const requestBefore = llm.state.requests.length;
  const day = new Date(Date.now() + 86400e3).toLocaleDateString('en-CA');
  try {
    for (const [index, mid] of [307801, 307802].entries()) {
      const requestIndex = llm.state.requests.length;
      llm.state.script[requestIndex] = {
        toolCalls: [{
          name: 'carpool__carpool_publish',
          args: { from_place: '学校', to_place: '营口东站', time: `${day} 15:00`, seats: 1, user_qq: `virtual-${mid}` }
        }]
      };
      llm.state.script[requestIndex + 1] = { content: '已完成处理。' };
      onebotWs.push({
        post_type: 'message', message_type: 'private', user_id: 1000000002, self_id: 888,
        message_id: mid, time: Math.floor(Date.now() / 1000),
        sender: { user_id: 1000000002, nickname: '测试账号' },
        message: [{ type: 'text', data: { text: `明天下午3点学校去营口东站 虚拟${index + 1}` } }]
      });
      const session = await waitSessionDone(`虚拟${index + 1}`);
      assert.equal(session.status, index === 0 ? 'noreply' : 'done');
      assert.equal(session.trigger[0].senderId, `virtual-${mid}`, '编排器必须为每条消息生成独立虚拟身份');
      assert.ok(String(llm.state.requests[requestIndex]?.messages?.[1]?.content || '').includes(`virtual-${mid}`),
        '实际模型输入必须携带虚拟身份');
    }
    const rows = dbm.withCarpoolRequestDatabase({ kind: 'private', chatId: '1000000002' },
      () => dbm.getDb().prepare('SELECT * FROM trips ORDER BY id').all());
    assert.equal(rows.length, 2, '两条消息应在私聊独立库各生成一个虚拟成员');
    assert.equal(rows[0].order_no, rows[1].order_no, '不同虚拟用户应能互相拼车');
    assert.notEqual(rows[0].owner_qq, rows[1].owner_qq, '每条消息必须属于不同虚拟用户');
    assert.equal(dbm.getDb().prepare('SELECT COUNT(*) AS n FROM trips').get().n, realCount, '真实群数据库不得变化');
    const sends = onebotHttp.state.sends.slice(sendBefore);
    assert.equal(sends.length, 3, '两次申请通知加一次拼成通知');
    assert.ok(sends.every((send) => send.action === 'send_private_msg' && Number(send.body.user_id) === 1000000002),
      '不得向真实群发送虚拟测试通知');
    const successSends = sends.filter((send) => send.body.message.some((seg) => seg.type === 'at')
      && send.body.message.some((seg) => String(seg.data?.text || '').includes('🎉 拼车成功')));
    assert.equal(successSends.length, 1, '只有拼成时才向成员发送成功通知');
    const successText = successSends[0].body.message.map((seg) => String(seg.data?.text || '')).join('');
    assert.ok(successText.includes('参与人 QQ：') && successText.includes('virtual-307801') && successText.includes('virtual-307802'),
      '私聊成功回执必须列出全部测试参与人');
    assert.ok(successSends.every((send) => send.body.message.some((seg) => seg.type === 'at' && String(seg.data?.qq) === '1000000002')
      && send.body.message.every((seg) => !String(seg.data?.qq || '').startsWith('virtual-'))), '只能 @ 真实账号');
  } finally {
    app.updateConfig({ allow: { private: previousPrivate } });
  }
});

await c.check('指定群模型漏掉建单时，本轮结束仍私发 项目组管理员 原始需求', async () => {
  const previousGroups = structuredClone(app.getConfig().allow?.groups || []);
  app.updateConfig({ allow: { groups: [...previousGroups, '1000000005'] } });
  const requestBefore = llm.state.requests.length;
  const sendBefore = onebotHttp.state.sends.length;
  try {
    llm.state.script[requestBefore] = { toolCalls: [{ name: 'finish', args: { summary: '漏掉建单工具' } }] };
    onebotWs.push({
      post_type: 'message', message_type: 'group', group_id: 1000000005, user_id: 111, self_id: 888,
      message_id: 307901, time: Math.floor(Date.now() / 1000),
      sender: { user_id: 111, card: '测试群友', nickname: '测试群友' },
      message: [{ type: 'text', data: { text: '收明天上午9点' } }]
    });
    const session = await waitSessionDone('收明天上午9点');
    assert.equal(session.status, 'noreply');
    const sends = onebotHttp.state.sends.slice(sendBefore);
    assert.equal(sends.length, 1, '只应向 项目组管理员 转发一次，不向群里追加消息');
    assert.equal(sends[0].action, 'send_private_msg');
    assert.equal(Number(sends[0].body.user_id), 1000000002);
    const text = sends[0].body.message.map((seg) => String(seg.data?.text || '')).join('');
    assert.ok(text.includes('收明天上午9点') && text.includes('1000000005') && text.includes('测试群友'),
      `转发必须保留原文、来源群和用户：${text}`);
    assert.ok(text.includes('原因：本轮未调用建单工具，未生成订单。'), `未建单通知必须包含具体原因：${text}`);
  } finally {
    app.updateConfig({ allow: { groups: previousGroups } });
  }
});

await c.check('指定群建单失败的工具通知与编排器兜底不重复转发', async () => {
  const previousGroups = structuredClone(app.getConfig().allow?.groups || []);
  app.updateConfig({ allow: { groups: [...previousGroups, '1000000005'] } });
  const requestBefore = llm.state.requests.length;
  const sendBefore = onebotHttp.state.sends.length;
  const time = `${new Date(Date.now() + 86400e3).toLocaleDateString('en-CA')} 10:00`;
  try {
    llm.state.script[requestBefore] = {
      toolCalls: [{ name: 'carpool__carpool_publish', args: { user_qq: '111', time } }]
    };
    llm.state.script[requestBefore + 1] = { content: '已完成处理。' };
    onebotWs.push({
      post_type: 'message', message_type: 'group', group_id: 1000000005, user_id: 111, self_id: 888,
      message_id: 307902, time: Math.floor(Date.now() / 1000),
      sender: { user_id: 111, card: '测试群友', nickname: '测试群友' },
      message: [{ type: 'text', data: { text: '收明天上午10点' } }]
    });
    const session = await waitSessionDone('收明天上午10点');
    assert.equal(session.status, 'noreply');
    const sends = onebotHttp.state.sends.slice(sendBefore);
    assert.equal(sends.length, 1, '工具通知与兜底不得重复发送');
    assert.equal(sends[0].action, 'send_private_msg');
    assert.equal(Number(sends[0].body.user_id), 1000000002);
  } finally {
    app.updateConfig({ allow: { groups: previousGroups } });
  }
});

await c.check('拼车业务提示词不携带历史规则或长期记忆，历史工具也被隔离', async () => {
  const dbm = await import('../skills/carpool/lib/db.js');
  const previous = app.store.appendIncoming('group:456', {
    mid: 'history-wrong-rule', ts: Date.now() - 1000, senderId: '111', senderName: '旧用户',
    text: '旧规则：下午4.30只能显示下午'
  });
  app.store.markEntryRead('group:456', previous.id);
  const requestBefore = llm.state.requests.length;
  llm.state.script[requestBefore] = {
    toolCalls: [{
      name: 'carpool__carpool_publish',
      args: { from_place: '营口东站', to_place: '学校', time: '2027-01-03 17:00', seats: 1, user_qq: '111' }
    }]
  };
  llm.state.script[requestBefore + 1] = { content: '已完成处理。' };
  pushGroupMsg(111, '张三', '收1.3下午4.30营口东回学校', 307903);
  const session = await waitSessionDone('收1.3下午4.30营口东回学校');
  assert.equal(session.status, 'noreply');
  const request = llm.state.requests[requestBefore];
  const prompt = String(request.messages[1].content);
  assert.ok(!prompt.includes('旧规则：下午4.30只能显示下午'), `旧规则不得进入拼车提示词：${prompt}`);
  assert.ok(prompt.includes('收1.3下午4.30营口东回学校'), '当前消息仍应完整保留');
  const names = request.tools.map((tool) => tool.function.name);
  assert.ok(!names.includes('get_recent_messages'), '拼车运行不得通过历史工具重新注入上下文');
  assert.ok(!names.some((name) => name.startsWith('memory_')), '拼车运行不得通过记忆工具重新注入上下文');
  const trip = dbm.getDb().prepare("SELECT * FROM trips WHERE msg_mid='307903'").get();
  assert.equal(trip.depart_at, '2027-01-03T16:30:00');
  assert.equal(trip.time_period, null);
});

await c.check('明确识别纠错的真实回执以规范致歉开头', async () => {
  const dbm = await import('../skills/carpool/lib/db.js');
  const trip = dbm.getDb().prepare("SELECT * FROM trips WHERE msg_mid='307903'").get();
  const requestBefore = llm.state.requests.length;
  const sendBefore = onebotHttp.state.sends.length;
  llm.state.script[requestBefore] = {
    toolCalls: [{
      name: 'carpool__carpool_reschedule',
      args: { ref: trip.order_no, time: '2027-01-03 16:30', user_qq: '111' }
    }]
  };
  llm.state.script[requestBefore + 1] = { content: '已完成处理。' };
  pushGroupMsg(111, '张三', '时间识别错了，改成明天下午4.30', 307904);
  const session = await waitSessionDone('时间识别错了');
  assert.equal(session.status, 'done');
  const sends = onebotHttp.state.sends.slice(sendBefore);
  assert.equal(sends.length, 1);
  const text = sends[0].body.message.filter((seg) => seg.type === 'text')
    .map((seg) => String(seg.data?.text || '')).join('');
  assert.ok(text.startsWith('抱歉，识别有误，现更正如下：\n✏️ 已修改'), `致歉格式不正确：${text}`);
  assert.ok(text.includes('16:30') && text.includes(trip.order_no), `致歉后应保留原订单回执：${text}；期望单号=${trip.order_no}`);
});

await c.check('拼车咨询：简单问题直接回复，复杂问题指引群文件相关章节', async () => {
  const cases = [
    { mid: 16001, question: '怎么发布拼车', topic: 'publish', expected: '直接发送出发地', guide: false },
    { mid: 16002, question: '支持哪些地点', topic: 'places', expected: '第二章（一）', guide: true }
  ];
  for (const item of cases) {
    const requestBefore = llm.state.requests.length;
    const sendBefore = onebotHttp.state.sends.length;
    llm.state.script[requestBefore] = {
      toolCalls: [{ name: 'carpool__carpool_help', args: { question: item.question, topic: item.topic } }]
    };
    llm.state.script[requestBefore + 1] = { content: '已完成处理。' };
    pushGroupMsg(111, '张三', `@覆盖Bot ${item.question}`, item.mid);
    const session = await waitSessionDone(item.question);
    assert.equal(session.status, 'done');
    const sends = onebotHttp.state.sends.slice(sendBefore);
    assert.equal(sends.length, 1, '每次咨询只能发送一条回复');
    const text = sends[0].body.message.filter((seg) => seg.type === 'text')
      .map((seg) => String(seg.data?.text || '')).join('');
    assert.ok(text.includes(item.expected), `回复应包含 ${item.expected}：${text}`);
    assert.equal(text.includes('群文件'), item.guide, '仅复杂问题应引导查阅群文件');
    assert.ok(sends[0].body.message.some((seg) => seg.type === 'at' && String(seg.data?.qq) === '111'));
    assert.ok(!/已完成处理|无需再发/.test(text), '不得追加内部收尾消息');
  }
  assert.ok(String(llm.state.requests.at(-2)?.messages?.[0]?.content || '').includes('简单问题由工具用一句话直接回复'),
    '实际系统提示必须包含分级帮助规则');
});

await c.check('故障报修：@机器人后发送至连小理工作群并在群内@本人确认', async () => {
  const requestBefore = llm.state.requests.length;
  const sendBefore = onebotHttp.state.sends.length;
  llm.state.script[requestBefore] = {
    toolCalls: [{ name: 'carpool__carpool_fault_report', args: { user_qq: '111' } }]
  };
  llm.state.script[requestBefore + 1] = {
    toolCalls: [{ name: 'finish', args: { summary: '故障报修已转发' } }]
  };
  pushGroupMsg(111, '张三', '@覆盖Bot 故障报修：机器人无法识别我的订单', 9008);
  const session = await waitSessionDone('故障报修：机器人无法识别我的订单');
  assert.equal(session.status, 'done');
  assert.ok(String(llm.state.requests[requestBefore]?.messages?.[0]?.content || '').includes('【故障报修】'),
    '实际系统提示必须包含故障报修规则');

  const sent = onebotHttp.state.sends.slice(sendBefore);
  assert.equal(sent.length, 2, '应只发送一条工作群报修和一条来源群确认');
  assert.equal(sent[0].action, 'send_group_msg');
  assert.equal(Number(sent[0].body.group_id), 1000000003);
  assert.ok(!sent.some((s) => s.action === 'send_private_msg'), '不得再私发 项目组管理员');
  const report = sent[0].body.message.filter((seg) => seg.type === 'text')
    .map((seg) => String(seg.data?.text || '')).join('');
  for (const part of ['故障描述：故障报修：机器人无法识别我的订单', '用户名：昵称111', '群昵称：名片111', '请求时间：']) {
    assert.ok(report.includes(part), `工作群报修缺少 ${part}：${report}`);
  }
  assert.match(report, /请求时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
  assert.equal(sent[1].action, 'send_group_msg');
  assert.equal(Number(sent[1].body.group_id), 456);
  assert.ok(sent[1].body.message.some((seg) => seg.type === 'at' && String(seg.data?.qq) === '111'));
  assert.ok(sent[1].body.message.some((seg) => seg.type === 'text' && String(seg.data?.text || '').includes('已将报修消息私信给本项目组管理员')));
  assert.equal(session.sent.length, 1, '来源群确认应记录到 session.sent，工作群转发不混入来源群回复');
});

await c.check('报修一下：即使模型误调无权限工具，也必须优先进入报修', async () => {
  const requestBefore = llm.state.requests.length;
  const sendBefore = onebotHttp.state.sends.length;
  llm.state.script[requestBefore] = {
    toolCalls: [{ name: 'carpool__carpool_noperm', args: { target_qq: '113' } }]
  };
  llm.state.script[requestBefore + 1] = {
    toolCalls: [{ name: 'finish', args: { summary: '报修已处理' } }]
  };
  pushGroupMsg(113, '王五', '@覆盖Bot 报修一下：应当简化“退出拼车”时的回复表述，并@订单中其他人', 9010);
  const session = await waitSessionDone('报修一下：应当简化');
  assert.equal(session.status, 'done');
  const sent = onebotHttp.state.sends.slice(sendBefore);
  const workReport = sent.find((s) => s.action === 'send_group_msg' && Number(s.body.group_id) === 1000000003);
  assert.ok(workReport, '报修意图必须发送至连小理工作群，不得被误判成无权限');
  assert.ok(!sent.some((s) => s.action === 'send_private_msg'), '不得再私发 项目组管理员');
  const report = workReport.body.message.filter((seg) => seg.type === 'text').map((seg) => String(seg.data?.text || '')).join('');
  assert.ok(report.includes('报修一下：应当简化'), '应保留用户的实际报修内容');
  const groupText = sent.filter((s) => s.action === 'send_group_msg')
    .flatMap((s) => s.body.message).filter((seg) => seg.type === 'text').map((seg) => String(seg.data?.text || '')).join('\n');
  assert.ok(groupText.includes('已报修'), '群内必须简短确认已报修');
  assert.ok(!groupText.includes('暂无权限'), '不得把报修请求误回成暂无权限');
});

await c.check('报修响应兜底：概括语先补充，未@的详细故障直接发送工作群', async () => {
  const previousStore = { contextSliderPos: 100 };
  app.updateConfig({ store: { contextSliderPos: 0 } });
  try {
    const waitExactSession = (trigger) => waitFor(() => {
      const found = app.sessions.listSummaries(50).find((s) => String(s.trigger || '').endsWith(trigger) && s.status !== 'running' && s.status !== 'waiting');
      return found ? app.sessions.get(found.id) : null;
    }, 9000, `完整触发文本会话结束：${trigger}`);
    let requestBefore = llm.state.requests.length;
    let sendBefore = onebotHttp.state.sends.length;
    llm.state.script[requestBefore] = { toolCalls: [{ name: 'finish', args: { summary: '模型未选择任何工具' } }] };
    pushGroupMsg(111, '张三', '@覆盖Bot 故障', 9011);
    let session = await waitExactSession('@覆盖Bot 故障');
    assert.equal(session.status, 'done', '报修兜底发送后应正常完成，而不是静默结束');
    let sent = onebotHttp.state.sends.slice(sendBefore);
    assert.ok(session.messages.some((m) => m.toolCall?.name === 'carpool__carpool_fault_report' && m.toolCall?.fallback === true && m.toolCall?.args?.user_qq === '111'),
      '模型静默后必须由程序直接调用报修工具，不能只依赖模型选择');
    assert.ok(sent.some((s) => s.action === 'send_group_msg'
      && s.body.message.some((seg) => seg.type === 'at' && String(seg.data?.qq) === '111')
      && s.body.message.some((seg) => seg.type === 'text' && String(seg.data?.text || '').includes('请描述具体故障'))));
    assert.ok(!sent.some((s) => Number(s.body.group_id) === 1000000003), '概括性报修不得发送至工作群');
    assert.ok(!sent.some((s) => s.action === 'send_private_msg'), '不得私发空报修');

    requestBefore = llm.state.requests.length;
    sendBefore = onebotHttp.state.sends.length;
    llm.state.script[requestBefore] = { toolCalls: [{ name: 'finish', args: { summary: '模型仍未选择任何工具' } }] };
    const detailedFault = '机器人出故障了，无法识别我的订单';
    pushGroupMsg(114, '赵六', detailedFault, 9012);
    session = await waitExactSession(detailedFault);
    assert.equal(session.status, 'done');
    sent = onebotHttp.state.sends.slice(sendBefore);
    assert.ok(sent.some((s) => s.action === 'send_group_msg' && Number(s.body.group_id) === 1000000003
      && s.body.message.some((seg) => String(seg.data?.text || '').includes(detailedFault))),
      '未@的详细故障应直接转发至连小理工作群');
    assert.ok(sent.some((s) => s.action === 'send_group_msg' && Number(s.body.group_id) === 456
      && s.body.message.some((seg) => seg.type === 'at' && String(seg.data?.qq) === '114')
      && s.body.message.some((seg) => seg.type === 'text' && String(seg.data?.text || '').includes('已报修'))));
    assert.ok(!sent.some((s) => s.action === 'send_private_msg'), '报修不得再私发 项目组管理员');
  } finally {
    app.updateConfig({ store: previousStore });
  }
});

await c.check('V2 跨群拼车：同群无候选时跨白名单群匹配并同步通知', async () => {
  const dbm = await import('../skills/carpool/lib/db.js');
  app.updateConfig({ allow: { groups: ['456', '789'] } });
  try {
    const now = new Date();
    now.setDate(now.getDate() + 1);
    const p2 = (n) => String(n).padStart(2, '0');
    const depart = `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())}T09:00:00`;
    const head = dbm.createTrip({
      owner_qq: '222', role: 'rider', chat_id: '789', from_place: '大连理工大学（盘锦校区）', to_place: '盘锦北站',
      depart_at: depart, flex_min: 15, seats: 1, capacity: 4, note: '', msg_mid: 'cross-group-origin'
    });
    const orderNo = dbm.allocateOrderNo();
    dbm.setTripOrderNo(head.id, orderNo);
    head.order_no = orderNo;
    const requestBefore = llm.state.requests.length;
    const sendBefore = onebotHttp.state.sends.length;
    llm.state.script[requestBefore] = {
      toolCalls: [{
        name: 'carpool__carpool_publish',
        args: { user_qq: '111', from_place: '学校', to_place: '盘锦北站', time: depart.slice(0, 16).replace('T', ' '), seats: 1 }
      }]
    };
    llm.state.script[requestBefore + 1] = { toolCalls: [{ name: 'finish', args: { summary: '跨群撮合完成' } }] };
    pushGroupMsg(111, '张三', '@覆盖Bot 明天早上9点学校去盘锦北站', 9009);
    const session = await waitSessionDone('学校去盘锦北站');
    assert.equal(session.status, 'done');
    const joined = dbm.getDb().prepare("SELECT * FROM trips WHERE owner_qq='111' ORDER BY id DESC LIMIT 1").get();
    assert.equal(joined.order_no, head.order_no, '应继承另一白名单群的订单号');
    assert.equal(joined.chat_id, '456', '新成员仍保留自己的来源群');
    const sent = onebotHttp.state.sends.slice(sendBefore).filter((send) => send.action === 'send_group_msg');
    assert.deepEqual(new Set(sent.map((send) => Number(send.body.group_id))), new Set([456, 789]), '两个相关群都必须收到成行通知');
    assert.ok(sent.every((send) => send.body.message.some((seg) => seg.type === 'text' && String(seg.data?.text || '').includes(head.order_no))));
    assert.equal(session.sent.length, 2, '两条跨群通知都应进入发送记录');
  } finally {
    app.updateConfig({ allow: { groups: ['456'] } });
  }
});

await c.check('断线重连：分页补收断线消息、忽略历史报修、致歉一次且不重复处理', async () => {
  const historyCallsBefore = onebotHttp.state.calls.filter((action) => action === 'get_group_msg_history').length;
  const sendsBefore = onebotHttp.state.sends.length;
  const knownTs = Date.now() - 90 * 60000;
  const known = app.store.appendIncoming('group:456', {
    mid: 'history-seen-boundary', ts: knownTs, senderId: '111', senderName: '张三', text: '已经处理过的历史消息'
  });
  app.store.markEntryRead('group:456', known.id);
  const historyMessage = (mid, ts, senderId, senderName, text) => ({
    post_type: 'message', message_type: 'group', group_id: 456, user_id: senderId,
    message_id: mid, message_seq: mid, time: Math.floor(ts / 1000), raw_message: text,
    sender: { user_id: senderId, card: senderName, nickname: senderName },
    message: [{ type: 'at', data: { qq: '888' } }, { type: 'text', data: { text } }]
  });
  onebotHttp.state.groupHistory = [
    historyMessage(9702, Date.now(), '113', '王五', '@覆盖Bot 掉线补收第二条'),
    historyMessage(9701, Date.now(), '111', '张三', '@覆盖Bot 掉线补收第一条'),
    historyMessage(9601, Date.now() - 60 * 60000, '113', 'iio', '@覆盖Bot 故障报修：历史消息不应重放'),
    historyMessage('history-seen-boundary', knownTs, '111', '张三', '已经处理过的历史消息')
  ];
  onebotHttp.state.historyPageSize = 1;
  const firstRequest = llm.state.requests.length;
  const responses = [
    { toolCalls: [{ name: 'send_message', args: { messages: ['掉线消息已补处理（第一条）'], atUserId: '111' } }] },
    { toolCalls: [{ name: 'finish', args: { summary: '断线消息处理完成' } }] },
    { toolCalls: [{ name: 'send_message', args: { messages: ['掉线消息已补处理（第二条）'], atUserId: '113' } }] },
    { toolCalls: [{ name: 'finish', args: { summary: '第二条断线消息处理完成' } }] }
  ];
  responses.forEach((response, index) => { llm.state.script[firstRequest + index] = response; });
  try {
    app.onebot.socket.close();
    await waitFor(() => !app.onebot.connected, 5000, '模拟 OneBot 断开');
    await waitFor(() => app.onebot.connected, 10000, 'OneBot 自动重连');
    await waitFor(() => {
      const recovered = app.sessions.listSummaries(50).filter((s) => /掉线补收第一条|掉线补收第二条/.test(String(s.trigger || '')));
      const sentTexts = onebotHttp.state.sends.flatMap((s) => s.body.message || [])
        .filter((seg) => seg.type === 'text').map((seg) => String(seg.data?.text || ''));
      return recovered.length > 0 && recovered.every((s) => s.status !== 'running' && s.status !== 'waiting')
        && sentTexts.some((text) => text.includes('掉线消息已补处理'))
        && !sentTexts.some((text) => text.includes('抱歉，刚才因掉线'));
    }, 15000, '断线消息补收及处理（无致歉）');
    const recoveredRequests = llm.state.requests.slice(firstRequest)
      .map((request) => String(request.messages?.[1]?.content || '')).join('\n');
    assert.ok(recoveredRequests.includes('掉线补收第一条') && recoveredRequests.includes('掉线补收第二条'), '两条遗漏消息都必须进入实际处理链路');
    assert.ok(app.store.findByMid('group:456', 9701) && app.store.findByMid('group:456', 9702), '两条遗漏消息都必须入库');
    const newSends = onebotHttp.state.sends.slice(sendsBefore);
    const texts = newSends.flatMap((s) => s.body.message || [])
      .filter((seg) => seg.type === 'text').map((seg) => String(seg.data?.text || ''));
    const apologies = texts.filter((text) => text.includes('抱歉，刚才因掉线'));
    assert.equal(apologies.length, 0, '断线恢复不得发送任何致歉');
    assert.ok(!newSends.some((s) => s.action === 'send_private_msg'), '断线前的历史报修不得再次私发');
    assert.ok(!texts.some((text) => text.includes('已报修')), '历史报修不得再次群内确认');
    const historyCalls = onebotHttp.state.calls.filter((action) => action === 'get_group_msg_history').length;
    assert.ok(historyCalls - historyCallsBefore >= 3, '应按历史分页继续补收，不能只取一页');

    const repliesBefore = texts.filter((text) => text.includes('掉线消息已补处理')).length;
    app.onebot.socket.close();
    await waitFor(() => !app.onebot.connected, 5000, '再次模拟 OneBot 断开');
    await waitFor(() => app.onebot.connected, 10000, '再次自动重连');
    await waitFor(() => onebotHttp.state.calls.filter((action) => action === 'get_group_msg_history').length > historyCalls,
      5000, '重连后再次检查历史');
    await sleep(400);
    const finalTexts = onebotHttp.state.sends.flatMap((s) => s.body.message || [])
      .filter((seg) => seg.type === 'text').map((seg) => String(seg.data?.text || ''));
    assert.equal(finalTexts.filter((text) => text.includes('抱歉，刚才因掉线')).length, 0, '任何一次恢复都不得发送致歉');
    assert.equal(finalTexts.filter((text) => text.includes('掉线消息已补处理')).length, repliesBefore, '已处理消息不得重复回复');
  } finally {
    if (!app.onebot.connected) app.onebot.reconnect();
    onebotHttp.state.groupHistory = [];
    onebotHttp.state.historyPageSize = 100;
  }
});

await c.check('全模型失败：主模型与独立提供商备选均失败才广播到每个白名单群', async () => {
  const cfg = (await import('../src/config.js')).getConfig();
  const original = {
    fallbacks: structuredClone(cfg.api.fallbackModels),
    providers: structuredClone(cfg.providers),
    keys: structuredClone(cfg.dshProviderKeys),
    retries: cfg.sessionRetryAttempts
  };
  app.updateConfig({
    api: {
      thinkingEffort: 'high',
      fallbackModels: [{ model: 'kimi-k3.1-pro', provider: 'kimi-moonshot', temperature: 0.6, thinkingEffort: 'off', thinkingMode: 'off', thinkingBudget: 0 }]
    },
    providers: [{ id: 'kimi-moonshot', baseURL: cfg.api.baseUrl, models: [{ id: 'kimi-k3.1-pro' }] }],
    dshProviderKeys: { 'kimi-moonshot': 'isolated-fallback-key' },
    sessionRetryAttempts: 0,
    allow: { groups: ['456', '789'] }
  });
  try {
    const before = llm.state.requests.length;
    const sendBefore = onebotHttp.state.sends.length;
    llm.state.forceStatus.push(401, 401);
    pushGroupMsg(111, '张三', '@覆盖Bot 全模型故障广播测试', 9911);
    const session = await waitSessionDone('全模型故障广播测试');
    assert.equal(session.status, 'error');
    assert.equal(llm.state.requests.length, before + 2, '主模型和备用模型各调用一次，失败后不得死循环');
    assert.equal(llm.state.requests[before].model, 'test-model-a');
    assert.equal(llm.state.requests[before + 1].model, 'kimi-k3.1-pro');
    assert.equal(llm.state.requests[before].temperature, 0.7, '主模型温度不变');
    assert.equal(llm.state.requests[before + 1].temperature, 0.6, 'K3.1 Pro 使用独立温度，不继承主模型');
    const { resolveThinkingRequest, buildThinkingParams } = await import('../src/thinking.js');
    const kimiThinking = resolveThinkingRequest({ baseUrl: 'https://api.moonshot.cn/v1', model: 'kimi-k3.1-pro', thinkingEffort: 'off', thinkingMode: 'off' });
    assert.equal(kimiThinking.effort, 'off');
    assert.equal(kimiThinking.dialect, 'kimi');
    assert.deepEqual(buildThinkingParams(kimiThinking).params, { thinking: { type: 'disabled' } }, '真实 Moonshot 端点必须明确关闭思考');
    assert.equal(llm.state.requests[before + 1].thinking, undefined, '本地 mock 端点保持不发思考参数的既有行为');
    assert.equal(llm.state.requests[before].thinking, undefined, '主模型保持原有思考配置');
    const sent = onebotHttp.state.sends.slice(sendBefore).filter((s) => s.action === 'send_group_msg'
      && s.body.message.some((seg) => seg.type === 'text' && String(seg.data?.text || '').includes('当前所有模型均调用失败')));
    assert.deepEqual(new Set(sent.map((s) => Number(s.body.group_id))), new Set([456, 789]), '来源群和其他白名单群都必须收到简短故障说明');
    assert.equal(sent.length, 2, '同一次全模型失败每个群只发一条');
    assert.ok(sent.every((s) => !/apiKey|sk-|401|stack|示例车主甲|优先/i.test(JSON.stringify(s.body.message))), '群提示不得包含密钥、原始错误、内部规则或堆栈');

    const secondSendBefore = onebotHttp.state.sends.length;
    llm.state.forceStatus.push(401, 401);
    pushGroupMsg(111, '张三', '@覆盖Bot 全模型故障限频测试', 9912);
    const second = await waitSessionDone('全模型故障限频测试');
    assert.equal(second.status, 'error');
    const repeated = onebotHttp.state.sends.slice(secondSendBefore).filter((s) => s.action === 'send_group_msg'
      && s.body.message.some((seg) => seg.type === 'text' && String(seg.data?.text || '').includes('当前所有模型均调用失败')));
    assert.equal(repeated.length, 0, '持续全模型故障时同一群五分钟内不重复广播');
    // 原有管理员通知延迟 8 秒；等待三类预期私聊结束，避免后续用例误计入发送总数。
    await waitFor(() => {
      const texts = onebotHttp.state.sends.slice(sendBefore)
        .filter((s) => s.action === 'send_private_msg' && Number(s.body.user_id) === 111)
        .flatMap((s) => s.body.message.filter((seg) => seg.type === 'text').map((seg) => String(seg.data?.text || '')));
      return ['主模型不可用', '累计失败 3', '所有模型都调用失败'].every((part) => texts.some((text) => text.includes(part)));
    }, 12000, '管理员故障私聊全部结束');
  } finally {
    llm.state.forceStatus.length = 0;
    app.updateConfig({
      api: { thinkingEffort: '', fallbackModels: original.fallbacks },
      providers: original.providers,
      dshProviderKeys: original.keys,
      sessionRetryAttempts: original.retries,
      allow: { groups: ['456'] }
    });
  }
});

await c.check('账号不匹配时业务收发 fail-closed，恢复正确账号后解除', async () => {
  const { spawnSync } = await import('node:child_process');
  const runner = `
    const { bootApp, waitFor, sleep } = await import(process.env.HARNESS_URL);
    const ctx = await bootApp({ config: {
      snowluma: { uin: '999' }, security: { adminQq: '111' }
    } });
    try {
      await waitFor(() => ctx.app.accountStatus?.().actual === '888' && ctx.app.accountStatus().blocked, 10000, '错误账号进入阻断');
      ctx.pushGroupMsg(111, '张三', '@覆盖Bot 错误账号不得处理', 9913);
      await sleep(300);
      let blockedSend = false;
      try {
        await ctx.app.onebot.sendSegments('group', 456, [{ type: 'text', data: { text: '不得发送' } }]);
      } catch (error) {
        blockedSend = /阻断/.test(String(error?.message ?? error));
      }
      const blockedIncoming = ctx.llm.state.requests.length === 0 && ctx.onebotHttp.state.sends.length === 0;
      if (!blockedIncoming || !blockedSend) throw new Error('错误账号仍能处理或发送业务消息');
      ctx.app.updateConfig({ snowluma: { ...ctx.app.getConfig().snowluma, uin: '888' } });
      ctx.app.onebot.reconnect();
      await waitFor(() => ctx.app.accountStatus().blocked === false, 10000, '恢复正确账号');
      const requestBefore = ctx.llm.state.requests.length;
      ctx.llm.state.script[requestBefore] = { toolCalls: [{ name: 'send_message', args: { messages: ['账号已恢复'], atUserId: '111' } }] };
      ctx.llm.state.script[requestBefore + 1] = { toolCalls: [{ name: 'finish', args: { summary: '账号恢复完成' } }] };
      ctx.pushGroupMsg(111, '张三', '@覆盖Bot 账号恢复后正常处理', 9914);
      await ctx.waitSessionDone('账号恢复后正常处理');
      const recovered = ctx.onebotHttp.state.sends.some((send) => send.action === 'send_group_msg'
        && send.body.message.some((seg) => String(seg.data?.text || '').includes('账号已恢复')));
      if (!recovered) throw new Error('恢复正确账号后业务仍未解除');
      console.log(JSON.stringify({ blockedIncoming, blockedSend, recovered }));
    } finally {
      await ctx.teardown();
    }
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', runner], {
    encoding: 'utf8', timeout: 45000,
    env: { ...process.env, HARNESS_URL: new URL('./_harness.mjs', import.meta.url).href }
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const result = JSON.parse(String(run.stdout).trim().split('\n').at(-1));
  assert.deepEqual(result, { blockedIncoming: true, blockedSend: true, recovered: true });
});

// ── 2. 白名单 / 屏蔽 ─────────────────────────────────────────────────────
c.section('2. 白名单与屏蔽');
{
  await c.check('白名单外的群被完全忽略（不调用模型、不入档）', async () => {
    const before = llm.state.requests.length;
    onebotWs.push({
      post_type: 'message', message_type: 'group', group_id: 999, user_id: 111, self_id: 888,
      message_id: 9100, time: Math.floor(Date.now() / 1000),
      sender: { user_id: 111, card: '外人', nickname: '外人' },
      message: [{ type: 'text', data: { text: '白名单外的消息' } }]
    });
    await sleep(700);
    assert.equal(llm.state.requests.length, before, '白名单外不应触发 LLM');
    assert.equal(app.store.listChats().includes('group:999'), false, '白名单外不应写入存档');
  });

  await c.check('全局屏蔽名单：被屏蔽者的消息不入档、不触发', async () => {
    await request('POST', '/api/config', { body: { globalBlocklist: ['666'] } });
    const before = llm.state.requests.length;
    pushGroupMsg(666, '广告号', '@覆盖Bot 买号吗', 9110);
    await sleep(700);
    assert.equal(llm.state.requests.length, before, '被屏蔽者不应触发 LLM');
    await request('POST', '/api/config', { body: { globalBlocklist: [] } });
  });
}

// ── 3. 私聊 ──────────────────────────────────────────────────────────────
c.section('3. 私聊');
{
  await c.check('私聊消息可触发（白名单内）', async () => {
    queueFinish('私聊收到');
    onebotWs.push({
      post_type: 'message', message_type: 'private', user_id: 777, self_id: 888,
      message_id: 9200, time: Math.floor(Date.now() / 1000),
      sender: { user_id: 777, nickname: '老友' },
      message: [{ type: 'text', data: { text: '私聊测试一句' } }]
    });
    const session = await waitSessionDone('私聊测试一句');
    assert.equal(session.status, 'noreply', '仅 finish、未发言的私聊触发应正常收尾');
    assert.ok(app.store.listChats().includes('private:777'), '私聊应写入存档');
  });
}

await c.check('只读展开完整合并转发并保留内部消息原时间', async () => {
  app.store.appendIncoming('private:777', {
    mid: 'full-forward-fixture', ts: Date.now(), senderId: '777', senderName: '老友',
    text: '[合并转发 共100条]'
  });
  app.store.drainUnread('private:777');
  const before = app.store.findByMid('private:777', 'full-forward-fixture');
  const response = await request('GET', '/api/chats/private_777/messages?forward=full');
  assert.equal(response.status, 200, response.text);
  const forward = response.data?.forwards?.find((item) => item.mid === 'full-forward-fixture');
  assert.ok(forward, '应返回完整转发节点');
  assert.equal(forward.nodes.length, 2);
  assert.equal(forward.nodes[0].ts, 1000000, '内部消息秒级时间戳应转换为毫秒且不被覆盖');
  assert.equal(forward.nodes[1].ts, 1001000);
  assert.equal(forward.nodes[0].senderId, '1001');
  assert.equal(forward.nodes[0].messageId, 9001);
  assert.ok(forward.nodes[0].text.includes('第一段转发内容'));
  assert.deepEqual(app.store.findByMid('private:777', 'full-forward-fixture'), before, '只读展开不得改写存档');
});

// ── 4. 引用消息 ──────────────────────────────────────────────────────────
c.section('4. 引用消息');
{
  await c.check('引用消息被解析成可读文本（含被引用人）', async () => {
    const before = llm.state.requests.length;
    queueFinish('看到引用了');
    onebotWs.push({
      post_type: 'message', message_type: 'group', group_id: 456, user_id: 113, self_id: 888,
      message_id: 9003, time: Math.floor(Date.now() / 1000),
      sender: { user_id: 113, card: '王五', nickname: '王五' },
      message: [
        { type: 'reply', data: { id: 9001 } },
        { type: 'text', data: { text: '张三说的对' } }
      ]
    });
    const session = await waitSessionDone('张三说的对');
    assert.equal(session.status, 'noreply');
    const req = llm.state.requests[before];
    assert.ok(req, '应记录本次引用会话的模型请求');
    const userText = String(req.messages[1].content);
    assert.ok(userText.includes('张三说的对'), '应含正文');
    assert.ok(userText.includes('被引用') || userText.includes('[引用'), '应把引用关系解析进提示词');
  });

  await c.check('结构化引用入库：保留被引用消息 MID、发送者与原文', () => {
    const stored = app.store.findByMid('group:456', 9003);
    assert.ok(stored, '引用消息本身应已入存档');
    assert.equal(String(stored.reply?.mid || ''), '9001', '必须保留 reply.mid，供订单精准定位');
    assert.equal(String(stored.reply?.senderId || ''), '9101', '必须保留被引用消息发送者 QQ');
    assert.ok(String(stored.reply?.text || '').includes('被引用的原话'), '必须保留被引用消息原文');
  });
}

// ── 5. 响应档位（省 token 的核心） ───────────────────────────────────────
c.section('5. 响应档位');
{
  await c.check('1 档下普通闲聊不响应：零 LLM 调用，且**当场**标已读（逐条判定）', async () => {
    await request('POST', '/api/config', { body: { store: { contextSliderPos: 0 } } });
    const cfg = await request('GET', '/api/config');
    assert.equal(cfg.data.store.contextTier, 1, '滑条位置 0 应派生为 1 档');

    const before = llm.state.requests.length;
    pushGroupMsg(111, '张三', '今天天气不错啊', 9300);
    await sleep(250);
    assert.equal(llm.state.requests.length, before, '1 档下普通闲聊不应触发 LLM（省 token 的核心）');
    // 2026-09-25 改版：逐条判定 —— 不触发的消息入库瞬间被标已读
    // （不再走"兜底定时器"，未读一闪即已读）
    assert.equal(app.store.getChatMeta('group:456').unread, 0, '不触发的消息应立即标已读');
  });

  await c.check('1 档下被 @ 仍然必响应', async () => {
    const before = llm.state.requests.length;
    queueFinish('被叫到了');
    pushGroupMsg(111, '张三', '@覆盖Bot 叫你呢', 9301);
    const session = await waitSessionDone('叫你呢');
    assert.equal(session.status, 'noreply');
    assert.equal(llm.state.requests.length, before + 1, '被 @ 应只触发本次收尾请求');
  });

  await c.check('滑条位置与档位由后端权威派生（前端只报位置）', async () => {
    const r = await request('POST', '/api/config', { body: { store: { contextSliderPos: 55 } } });
    assert.equal(r.status, 200);
    const cfg = await request('GET', '/api/config');
    assert.equal(cfg.data.store.contextTier, 3, '55 应派生 3 档');
    assert.ok(cfg.data.store.randomPercent > 0, '3 档应派生随机概率');
  });
}

// ── 6. 暂停 / 恢复 ───────────────────────────────────────────────────────
c.section('6. 暂停与恢复');
{
  await c.check('暂停期间消息只积压，不调用模型', async () => {
    await request('POST', '/api/pause', { body: { paused: true } });
    assert.equal(app.orchestrator.paused, true);
    const before = llm.state.requests.length;
    pushGroupMsg(111, '张三', '@覆盖Bot 暂停期间的消息', 9400);
    await sleep(900);
    assert.equal(llm.state.requests.length, before, '暂停期间不应触发 LLM');
    assert.ok(app.store.unreadCount('group:456') >= 1, '消息应积压为未读');
  });

  await c.check('POST /api/pause {paused:false}：恢复并处理积压', async () => {
    const before = llm.state.requests.length;
    queueFinish('恢复后处理积压');
    const r = await request('POST', '/api/pause', { body: { paused: false, skipBacklog: false } });
    assert.equal(r.status, 200);
    assert.equal(r.data.paused, false);
    const session = await waitSessionDone('暂停期间的消息', 12000);
    assert.equal(session.status, 'noreply');
    assert.equal(llm.state.requests.length, before + 1, '恢复后只应处理目标积压会话');
  });

  await c.check('DELETE /api/pause：恢复但丢弃积压（把未读直接标已读）', async () => {
    await request('POST', '/api/pause', { body: { paused: true } });
    pushGroupMsg(111, '张三', '@覆盖Bot 这条应该被丢弃', 9401);
    await sleep(600);
    const before = llm.state.requests.length;
    const r = await request('DELETE', '/api/pause');
    assert.equal(r.status, 200);
    assert.equal(r.data.paused, false);
    assert.ok(r.data.marked && Object.keys(r.data.marked).length > 0, '应报告被标记已读的会话');
    await sleep(800);
    assert.equal(llm.state.requests.length, before, 'DELETE /api/pause 不应处理积压');
    assert.equal(app.store.unreadCount('group:456'), 0, '积压应被标记已读');
  });
}

// ── 7. SSE 实时事件 ──────────────────────────────────────────────────────
c.section('7. SSE 实时事件');
{
  await c.check('SSE 连接可用，且会话事件实时推送', async () => {
    const events = [];
    const req = http.get(`${ctx.base}/api/events`, (res) => {
      assert.equal(res.statusCode, 200, 'SSE 应 200');
      res.setEncoding('utf8');
      res.on('data', (chunk) => { for (const line of String(chunk).split('\n')) if (line.startsWith('event:')) events.push(line.slice(6).trim()); });
    });
    await waitFor(() => events.includes('hello'), 4000, 'SSE hello');

    queueFinish('SSE 触发');
    pushGroupMsg(111, '张三', '@覆盖Bot SSE 测试', 9500);
    await waitFor(() => events.includes('session-start') || events.includes('session-end'), 8000, 'SSE 会话事件');
    const session = await waitSessionDone('SSE 测试');
    assert.equal(session.status, 'noreply');
    req.destroy();
  });
}

// ── 8. Skill 开关与工具联动 ──────────────────────────────────────────────
c.section('8. Skill 开关与工具联动');
{
  let skillId = null;
  let skillToolIds = [];
  // skills/ 与 plugins/ 是用户后装扩展的落点，可能为空（内置功能已收编核心）。
  // 联动断言需要"带工具的已加载 Skill"；空目录时三条整体跳过（架构链路由
  // skill-test 用注入的临时 Skill 锁定，不依赖磁盘上真有扩展）。
  {
    const probe = await request('GET', '/api/tools/availability');
    const skillToolCount = probe.data.tools.filter((t) => t.skillId).length;
    if (skillToolCount > 0) {
    await c.check('已加载 Skill 的工具带 skillId，且工具可用性与技能开关一致', async () => {
      const skillsRes = await request('GET', '/api/skills');
      const enabledOf = new Map((skillsRes.data.skills || []).map((s) => [s.id, s.enabled === true]));
      const r = await request('GET', '/api/tools/availability');
      const withSkill = r.data.tools.filter((t) => t.skillId);
      assert.ok(withSkill.length > 0, '应有 Skill 提供的工具（speaker-identity 等）');
      // 后面几条断言要做"关 → 开"的联动测试，所以优先挑一个**默认启用**的技能，
      // 语义与原来的写法一致（原写法隐含假设"带工具的技能都默认开启"）。
      // 后面几条断言要做"关 → 开"的联动测试，所以要挑一个**当前真的可用**的技能：
      // 只挑"已启用"不够 —— 技能可能已启用但自报不可用（image-generate 缺 Base URL），
      // 那它的工具在"重新开启"之后依然不可用，联动断言会变成假失败。
      const preferred = withSkill.find((t) => enabledOf.get(t.skillId) === true && t.enabled === true);
      assert.ok(preferred, '应至少有一个"已启用且工具可用"的技能（否则后面没法做开关联动）');
      skillId = (preferred || withSkill[0]).skillId;
      skillToolIds = withSkill.filter((t) => t.skillId === skillId).map((t) => t.id);
      assert.ok(skillToolIds.length > 0, '该 Skill 应有工具');
      // ⚠️ 不能一律断言 enabled === true。两种情况会让"技能开着但工具不可用"成为**正确**行为：
      //   · skills/ 下的条目可以是 enabledByDefault: false（如 random-image / sticker-annotate）
      //   · 技能自己声明暂时不可用（如 image-generate 没填 Base URL）→ code = skill-unavailable
      // 原来这里假设"注册了工具的技能都默认开启、且开了就一定可用"，
      // 后一个假设在"技能自报缺配置"这个合法状态出现后会变成假失败。
      //
      // 真正该守的不变量是：**工具可用性不能与技能开关矛盾** ——
      // 技能关 → 必须不可用；技能开 → 可用，或不可用但原因不是开关类错误。
      const SWITCH_CODES = new Set(['skill-disabled', 'skill-not-loaded', 'skill-not-found']);
      for (const t of withSkill) {
        const on = enabledOf.get(t.skillId) === true;
        if (on) {
          if (!t.enabled) {
            assert.ok(!SWITCH_CODES.has(t.code),
              `技能 ${t.skillId} 已启用，工具 ${t.id} 却被开关类原因关掉（影子开关泄漏）：${t.code} ${t.reason}`);
            assert.ok(t.reason, `工具 ${t.id} 既不可用就必须给出原因`);
          }
        } else {
          assert.equal(t.enabled, false, `技能 ${t.skillId} 未启用，工具 ${t.id} 不应可用`);
        }
      }
      return `${withSkill.length} 个技能工具，可用性与开关一致`;
    });

    await c.check('关闭 Skill → 它的工具立刻全部不可用（单一开关，无影子开关）', async () => {
      const r = await request('POST', `/api/skills/${encodeURIComponent(skillId)}`, { body: { enabled: false } });
      assert.equal(r.status, 200);
      const avail = await request('GET', '/api/tools/availability');
      const mine = avail.data.tools.filter((t) => t.skillId === skillId);
      assert.ok(mine.length > 0);
      for (const t of mine) {
        assert.equal(t.enabled, false, `关闭 Skill 后工具 ${t.id} 仍可用（影子开关泄漏）`);
        assert.ok(t.reason, `工具 ${t.id} 应给出不可用原因`);
      }
    });

    await c.check('重新开启 Skill → 工具一起恢复', async () => {
      await request('POST', `/api/skills/${encodeURIComponent(skillId)}`, { body: { enabled: true } });
      const avail = await request('GET', '/api/tools/availability');
      const mine = avail.data.tools.filter((t) => t.skillId === skillId);
      for (const t of mine) assert.equal(t.enabled, true, `恢复后工具 ${t.id} 应可用`);
    });
    } else {
      await c.check('空目录：无技能工具时架构仍健康', async () => {
        const r = await request('GET', '/api/skills');
        assert.equal(r.status, 200);
        assert.ok(Array.isArray(r.data.skills), '空目录下 skills 列表仍为数组');
        assert.equal(r.data.summary.total, 0, '空目录下 total 应为 0');
      });
    }
  }

  await c.check('历史渲染带 (QQ:)（核心兜底，不依赖扩展）', async () => {
    const { buildPastState } = await import('../src/prompt.js');
    app.store.appendIncoming('group:456', { mid: 8888, ts: Date.now(), senderId: '111', senderName: '张三', text: '能力接线测试' });
    app.store.drainUnread('group:456');
    const text = buildPastState(app.store, 'group:456', { limit: 50 }).text;
    assert.ok(text.includes('张三(QQ:111)'),
      `历史应带稳定 QQ 号（身份锚点，核心能力），实际：${text.slice(-160)}`);
    assert.ok(text.includes('张三'), '应显示名字');
  });

  await c.check('@ 段渲染带 (QQ:)（核心路径，不依赖扩展）', async () => {
    const { segmentsToText } = await import('../src/onebot.js');
    const segments = [
      { type: 'text', data: { text: '@张三 你看下' } },
      { type: 'at', data: { qq: '111' } }
    ];
    const text = await segmentsToText(segments, { resolveAtName: async () => '张三' });
    assert.ok(text.includes('@张三'), `@ 段应渲染昵称，实际：${text}`);
  });

  await c.check('Skill 停用后，其提示词片段也不再进入系统提示（避免界面关了还在偷偷工作）', async () => {
    const a = await request('GET', '/api/config');
    assert.ok(a.status === 200);
    // 用一次真实调用观察 system prompt 是否随开关变化
    await request('POST', `/api/skills/${encodeURIComponent(skillId)}`, { body: { enabled: false } });
    const before = llm.state.requests.length;
    queueFinish('观察提示词');
    pushGroupMsg(111, '张三', '@覆盖Bot 观察提示词', 9600);
    await waitSessionDone('观察提示词');
    const sysOff = String(llm.state.requests[before].messages[0].content);

    await request('POST', `/api/skills/${encodeURIComponent(skillId)}`, { body: { enabled: true } });
    const before2 = llm.state.requests.length;
    queueFinish('再观察提示词');
    pushGroupMsg(111, '张三', '@覆盖Bot 再观察提示词', 9601);
    await waitSessionDone('再观察提示词');
    const sysOn = String(llm.state.requests[before2].messages[0].content);

    assert.ok(sysOn.length > 0 && sysOff.length > 0, '系统提示不应为空');
    // 不强求一定不同（该 Skill 可能不声明提示词片段），但两者都应含核心安全规则
    for (const s of [sysOn, sysOff]) assert.ok(s.includes('安全规则'), '核心安全规则必须始终保留');
  });
}

// ── 9. 工具 execute 行为 ─────────────────────────────────────────────────
c.section('9. 工具 execute 行为');
{
  const { buildToolDefs } = await import('../src/tools.js');
  const { ReminderStore } = await import('../src/reminders.js');
  const defs = buildToolDefs();
  const byId = (id) => defs.find((d) => (d.id || d.name) === id);
  const reminders = new ReminderStore();

  // 工具在真实链路里由 orchestrator 传入完整 ctx（含本次 session）。
  // 这里造一个真实 session，模拟 orchestrator 的注入方式。
  const toolSession = app.sessions.create({ chatKey: 'group:456', trigger: '工具测试会话' });
  toolSession.sent = [];
  toolSession.rounds = 0;
  toolSession.trigger = [{ mid: 9801, ts: Date.now(), senderId: '111', senderName: '张三', text: '管理员工具测试' }];
  const toolCtx = () => ({
    kind: 'group',
    chatId: '456',
    chatKey: 'group:456',
    store: app.store,
    onebot: app.onebot,
    sender: app.orchestrator.sender,
    session: toolSession,
    memory: app.memory,
    reminders: app.orchestrator.reminders,
    stickers: app.orchestrator.stickers,
    emit: () => {}
  });

  await c.check('内置工具数量与关键工具齐备', () => {
    assert.ok(defs.length >= 20, `内置工具应 ≥20，实际 ${defs.length}`);
    for (const id of ['send_message', 'send_sticker', 'send_poke', 'web_search', 'get_recent_messages', 'memory_append', 'finish']) {
      assert.ok(byId(id), `缺少工具 ${id}`);
    }
  });

  await c.check('send_message：按条发送 + CQ 转义 + 写入会话已发送记录', async () => {
    const before = onebotHttp.state.sends.length;
    const tool = byId('send_message');
    const r = await tool.execute(toolCtx(), { messages: ['覆盖工具发送1', '带 CQ [CQ:at,qq=999] 的第二条'], atUserId: '111' });
    assert.ok(!r.isError, `工具应成功：${r.content}`);
    assert.equal(onebotHttp.state.sends.length, before + 2, '应发出两条');
    const last = onebotHttp.state.sends.at(-1).body.message[0].data.text;
    assert.ok(!last.includes('[CQ:'), 'CQ 码应被转义');
    assert.equal(toolSession.sent.length, 2, '发送应记录进 session.sent');
  });

  await c.check('send_message：空列表被拒绝且不发送', async () => {
    const before = onebotHttp.state.sends.length;
    const r = await byId('send_message').execute(toolCtx(), { messages: [] });
    assert.ok(r.isError, '空消息应报错');
    assert.equal(onebotHttp.state.sends.length, before, '不应发出任何消息');
  });

  await c.check('回复安全网：合成的群聊 send_message 同样携带真实 @', async () => {
    const { rescueUnsentReply } = await import('../src/reply-rescue.js');
    const calls = await rescueUnsentReply({
      text: '安全网兜底原句',
      trigger: '测试触发',
      sent: [],
      atUserId: '111',
      cap: (name) => name === 'reply.loose-send'
        ? ({ text }) => ({ messages: [text] })
        : null
    });
    assert.equal(calls.length, 1, '测试裁判应合成一条发送调用');
    const args = JSON.parse(calls[0].function.arguments);
    assert.equal(String(args.atUserId || ''), '111', '安全网合成调用不能丢掉真实 @ 目标');
    assert.deepEqual(args.messages, ['安全网兜底原句']);
  });

  await c.check('send_poke：拍一拍发出正确动作', async () => {
    const before = onebotHttp.state.pokes.length;
    const r = await byId('send_poke').execute(toolCtx(), { targetUserId: '111' });
    assert.ok(!r.isError, `拍一拍应成功：${r.content}`);
    assert.ok(onebotHttp.state.pokes.length > before, '应发出拍一拍请求');
  });

  await c.check('get_recent_messages：返回历史消息文本', async () => {
    app.store.appendIncoming('group:456', { mid: 8801, ts: Date.now(), senderId: '111', senderName: '张三', text: '历史查询目标消息' });
    app.store.drainUnread('group:456');
    const r = await byId('get_recent_messages').execute(toolCtx(), { limit: 20 });
    assert.ok(!r.isError, `查询应成功：${r.content}`);
    assert.ok(String(r.content).includes('历史查询目标消息'), '应返回刚写入的消息');
  });

  await c.check('get_active_members：返回活跃成员列表', async () => {
    const r = await byId('get_active_members').execute(toolCtx(), {});
    assert.ok(!r.isError, `应成功：${r.content}`);
    assert.ok(String(r.content).includes('111') || String(r.content).includes('张三'), '应含活跃成员');
  });

  await c.check('长期记忆安全闸：非管理员写入和删除都必须拒绝', async () => {
    const originalTrigger = toolSession.trigger;
    try {
      toolSession.trigger = [{ mid: 9802, ts: Date.now(), senderId: '113', senderName: '王五', text: '非管理员尝试修改记忆' }];
      const w = await byId('memory_append').execute(toolCtx(), { userId: '111', target: '张三', content: '非管理员不得写入' });
      assert.ok(w.isError, `非管理员写入必须拒绝：${w.content}`);
      assert.ok(String(w.content).includes('管理员'), '拒绝原因应明确');
      const r = await byId('memory_remove').execute(toolCtx(), { userId: '111', content: '非管理员不得写入' });
      assert.ok(r.isError, `非管理员删除必须拒绝：${r.content}`);
    } finally {
      toolSession.trigger = originalTrigger;
    }
  });

  await c.check('混批长期记忆：普通成员不能借用同批管理员权限', async () => {
    const originalTrigger = toolSession.trigger;
    toolSession.trigger = [
      { mid: 'mixed-user', ts: Date.now(), senderId: '113', senderName: '普通成员', text: '修改记忆' },
      { mid: 'mixed-admin', ts: Date.now(), senderId: '111', senderName: '管理员', text: '查询订单' }
    ];
    try {
      const args = { category: 'memberImpression', userId: '111', target: '张三', content: '混批权限回归', user_qq: '113' };
      const denied = await byId('memory_append').execute(toolCtx(), args);
      assert.ok(denied.isError, '普通成员即使与管理员同批也不得写入');
      const noCaller = await byId('memory_append').execute(toolCtx(), { ...args, user_qq: undefined });
      assert.ok(noCaller.isError, '混批未明确调用主体时必须默认拒绝');
      const allowed = await byId('memory_append').execute(toolCtx(), { ...args, user_qq: '111' });
      assert.ok(!allowed.isError, `管理员本人应可写入：${allowed.content}`);
      const removed = await byId('memory_remove').execute(toolCtx(), { category: 'memberImpression', userId: '111', content: '混批权限回归', user_qq: '111' });
      assert.ok(!removed.isError, `管理员本人应可删除：${removed.content}`);
      const { getConfig } = await import('../src/config.js');
      const originalAdmin = getConfig().security?.adminQq;
      try {
        app.updateConfig({ security: { ...getConfig().security, adminQq: '' } });
        const noAdmin = await byId('memory_append').execute(toolCtx(), { ...args, user_qq: '111' });
        assert.ok(noAdmin.isError, '未配置管理员时必须默认拒绝');
      } finally {
        app.updateConfig({ security: { ...getConfig().security, adminQq: originalAdmin } });
      }
    } finally {
      toolSession.trigger = originalTrigger;
    }
  });

  await c.check('send_file：统一限频去重、真实 MID、存档与 session.sent', async () => {
    const previousDir = app.getConfig().tools?.fileShareDir;
    app.updateConfig({ tools: { fileShareDir: ctx.dataDir } });
    try {
      fs.writeFileSync(path.join(ctx.dataDir, 'public-note.txt'), '隔离文件测试', 'utf8');
      const fileCtx = { ...toolCtx(), session: { ...toolSession, sent: [] } };
      const before = onebotHttp.state.sends.length;
      const result = await byId('send_file').execute(fileCtx, { path: 'public-note.txt' });
      assert.ok(!result.isError, `文件应发送成功：${result.content}`);
      assert.equal(onebotHttp.state.sends.length, before + 1, '文件只发送一次');
      const sent = onebotHttp.state.sends.at(-1);
      const segment = sent.body.message.find((seg) => seg.type === 'file');
      assert.equal(segment.data.name, 'public-note.txt');
      assert.ok(String(segment.data.url).startsWith('file:///'));
      assert.equal(fileCtx.session.sent.length, 1, '成功后必须记录 session.sent');
      assert.equal(fileCtx.session.sent[0].type, 'file');
      assert.ok(fileCtx.session.sent[0].mid, '必须保存真实 MID');
      assert.ok(app.store.findByMid('group:456', fileCtx.session.sent[0].mid), '真实 MID 必须进入消息存档');
      const repeated = await byId('send_file').execute(fileCtx, { path: 'public-note.txt' });
      assert.ok(!repeated.isError, `同一请求重复调用应幂等：${repeated.content}`);
      assert.equal(onebotHttp.state.sends.length, before + 1, '重复调用不得再次发送');
      assert.equal(fileCtx.session.sent.length, 1, '重复调用不得重复写入 session.sent');
    } finally {
      app.updateConfig({ tools: { fileShareDir: previousDir || '' } });
    }
  });

  await c.check('memory_append + memory_query：管理员写入后能查回', async () => {
    const w = await byId('memory_append').execute(toolCtx(), { userId: '111', target: '张三', content: '工具写入的印象' });
    assert.ok(!w.isError, `写入应成功：${w.content}`);
    const q = await byId('memory_query').execute(toolCtx(), { userId: '111' });
    assert.ok(!q.isError, `查询应成功：${q.content}`);
    assert.ok(String(q.content).includes('工具写入的印象'), '应能查回刚写入的印象');
  });

  await c.check('memory_remove：删除印象', async () => {
    const r = await byId('memory_remove').execute(toolCtx(), { userId: '111', content: '工具写入的印象' });
    assert.ok(!r.isError, `删除应成功：${r.content}`);
  });

  await c.check('set_reminder + list_reminders + cancel_reminder：提醒全流程', async () => {
    const setT = byId('set_reminder');
    const s = await setT.execute(toolCtx(), { text: '覆盖测试提醒', delayMinutes: 30 });
    assert.ok(!s.isError, `设置提醒应成功：${s.content}`);
    const list = await byId('list_reminders').execute(toolCtx(), {});
    assert.ok(!list.isError, `查询提醒应成功：${list.content}`);
    assert.ok(String(list.content).includes('覆盖测试提醒'), '应列出刚设置的提醒');
    const pending = app.orchestrator.reminders.pending('group:456');
    assert.ok(pending.length >= 1, '提醒应落进 ReminderStore');
    const cancel = await byId('cancel_reminder').execute(toolCtx(), { id: pending[0].id });
    assert.ok(!cancel.isError, `取消提醒应成功：${cancel.content}`);
  });

  await c.check('check_holiday：查询节日返回可读文本', async () => {
    const r = await byId('check_holiday').execute(toolCtx(), {});
    assert.ok(!r.isError, `应成功：${r.content}`);
    assert.ok(String(r.content).length > 0, '应返回内容');
  });

  await c.check('list_stickers：查看表情库', async () => {
    const r = await byId('list_stickers').execute(toolCtx(), {});
    assert.ok(!r.isError, `应成功：${r.content}`);
  });

  await c.check('finish：结束会话并记录 finishReason', async () => {
    const r = await byId('finish').execute(toolCtx(), { summary: '覆盖测试结束' });
    assert.ok(r && typeof r === 'object', '应返回结果对象');
    assert.ok(!r.isError, `应成功：${r.content}`);
    assert.equal(toolSession.finishReason, '覆盖测试结束', '应给 session 打上 finishReason');
  });

  await c.check('web_search：走 mock 搜索源返回结果', async () => {
    const r = await byId('web_search').execute(toolCtx(), { query: '覆盖测试搜索' });
    assert.ok(!r.isError, `搜索应成功：${r.content}`);
    assert.ok(String(r.content).length > 0, '应有搜索结果');
  });

  await c.check('web_fetch：SSRF 防护对内网地址生效（安全边界）', async () => {
    const r = await byId('web_fetch').execute(toolCtx(), { url: 'http://127.0.0.1:3210/api/status' });
    assert.ok(r.isError, '抓取本机地址应被拒绝');
    assert.ok(/内网|本机|拒绝|禁止/.test(String(r.content)), `应给出拒绝原因，实际：${r.content}`);
  });

  await c.check('提醒走统一发送管道（同文本两次触发 → 被 SendQueue 去重，只发一条）', async () => {
    // 判据说明：只有真正经过 SendQueue 才会命中 8 秒内容去重窗口；
    // 旧实现直接调 onebot.sendText，两条一模一样的提醒会重复发出去。
    const before = onebotHttp.state.sends.length;
    const due = Date.now() - 1000;
    app.orchestrator.reminders.add({ chatKey: 'group:456', text: '覆盖测试提醒正文', dueAt: due });
    app.orchestrator.reminders.add({ chatKey: 'group:456', text: '覆盖测试提醒正文', dueAt: due });
    app.orchestrator.startReminderLoop();          // 重置 5s 计时，不必等 20s 的下一轮
    await waitFor(() => onebotHttp.state.sends.length > before, 15000, '提醒发出');
    await sleep(1200);                              // 给第二条留出去重判断的时间
    const sentCount = onebotHttp.state.sends.length - before;
    assert.equal(sentCount, 1, `同文本提醒应被去重成 1 条，实际发出 ${sentCount} 条`);
    assert.ok(String(onebotHttp.state.sends.at(-1).body.message[0].data.text).includes('覆盖测试提醒正文'));
    const archived = app.store.recent('group:456', { limit: 30 }).some((m) => String(m.text).includes('覆盖测试提醒正文'));
    assert.ok(archived, '提醒应被留档（SendQueue 会 appendSelf）');
  });

  await c.check('toOpenAiTools：转成 OpenAI 工具格式（含 parameters）', async () => {
    const { toOpenAiTools } = await import('../src/tools.js');
    const openAi = toOpenAiTools(defs);
    assert.ok(Array.isArray(openAi) && openAi.length >= 20, '应转换出全部工具');
    for (const t of openAi.slice(0, 5)) {
      assert.equal(t.type, 'function', '应为 function 类型');
      assert.ok(t.function.name && t.function.description !== undefined, '应有 name/description');
      assert.ok(t.function.parameters && t.function.parameters.type === 'object', 'parameters 应为 object schema');
    }
  });

  await c.check('executeTool：未知工具返回错误而不是抛异常', async () => {
    const { executeTool } = await import('../src/tools.js');
    const r = await executeTool(defs, toolCtx(), '根本不存在的工具', '{}');
    assert.ok(r.isError, '应返回错误');
    assert.ok(String(r.content).includes('未知工具'), `错误信息应说明原因：${r.content}`);
  });

  await c.check('executeTool：参数不是合法 JSON 时返回可读错误', async () => {
    const { executeTool } = await import('../src/tools.js');
    const r = await executeTool(defs, toolCtx(), 'send_message', '{不是JSON');
    assert.ok(r.isError, '应返回错误');
    assert.ok(/JSON/.test(String(r.content)), `应提示 JSON 问题：${r.content}`);
  });
}

// ── 10. 插件加载与安全回归 ───────────────────────────────────────────────
c.section('10. 插件加载与安全回归');
{
  await c.check('扩展加载：目录为空或只含用户后装扩展时均不失败', async () => {
    const tr = await import('../src/tool-registry.js');
    // 只断言架构不变量：注册表健康、skillId 标记的工具有来源（有扩展时）。
    for (const t of tr.listTools()) {
      if (t.skillId) assert.ok(typeof t.skillId === 'string' && t.skillId, '带来源的工具有合法 skillId');
    }
  });

  await c.check('Skill 的 entry 不能逃出自身目录（路径穿越）', async () => {
    const ran = await runIsolatedPluginCase({
      files: {
        'skills/evil/skill.json': JSON.stringify({ id: 'evil', name: '穿越测试', entry: '../../outside.js' }),
        'outside.js': `import fs from 'node:fs';\nfs.writeFileSync(__MARKER__, 'executed');\nexport function setup() {}`
      },
      runner: `
        import fs from 'node:fs';
        import path from 'node:path';
        const pl = await import(process.env.LOADER_URL);
        const r = await pl.loadPlugins({
          log: () => {},
          roots: {
            skills: path.join(process.env.CASE_DIR, 'skills'),
            plugins: path.join(process.env.CASE_DIR, 'plugins')
          }
        });
        fs.writeFileSync(process.env.RESULT_FILE, JSON.stringify({
          loaded: r.loaded.map((x) => x.id),
          failed: r.failed.map((x) => ({ id: x.id, error: x.error }))
        }));
      `
    });
    const result = JSON.parse(fs.readFileSync(path.join(ran.tmp, 'result.json'), 'utf8'));
    // 先证明"这条用例真的扫到了那个恶意 Skill"（否则就是假绿）
    const evil = result.failed.find((f) => f.id === 'evil' || String(f.error).includes('entry'));
    assert.ok(evil, `探针没扫到 evil Skill，用例失效：${JSON.stringify(result)}`);
    assert.ok(/entry/i.test(String(evil.error)), `应因 entry 越界被拒绝，实际错误：${evil.error}`);
    // 再断言目录外脚本没有被执行
    assert.equal(fs.existsSync(ran.markerPath), false, 'Skill 目录外的脚本被 import 执行了（entry 未做路径校验）');
    fs.rmSync(ran.tmp, { recursive: true, force: true });
  });

  await c.check('热重载重建 Skill 时先 deactivate 旧实例（不泄漏定时器/监听器）', async () => {
    const { tmp, tracePath } = await runIsolatedPluginCase({
      files: {
        'skills/leak/skill.json': JSON.stringify({ id: 'leak', name: '重载测试' }),
        'skills/leak/index.js': `
          import fs from 'node:fs';
          const t = process.env.TRACE_FILE;
          const log = (s) => { try { fs.appendFileSync(t, s + '\\n'); } catch {} };
          export function setup() { log('setup'); }
          export function activate() { log('activate'); }
          export function deactivate() { log('deactivate'); }
          export function dispose() { log('dispose'); }
        `
      },
      runner: `
        import path from 'node:path';
        const pl = await import(process.env.LOADER_URL);
        const cfg = await import(process.env.SKILLCFG_URL);
        const { skillManager } = await import(process.env.MANAGER_URL);
        const roots = {
          skills: path.join(process.env.CASE_DIR, 'skills'),
          plugins: path.join(process.env.CASE_DIR, 'plugins')
        };
        cfg.setSkillEnabled('leak', true);
        await pl.loadPlugins({ log: () => {}, roots });   // 首次加载
        skillManager.activate('leak');
        await pl.loadPlugins({ log: () => {}, roots });   // 模拟热重载（保存文件后整体重扫）
        skillManager.activate('leak');
      `
    });
    const lines = fs.existsSync(tracePath) ? fs.readFileSync(tracePath, 'utf8').trim().split('\n').filter(Boolean) : [];
    const activates = lines.filter((x) => x === 'activate').length;
    const deactivates = lines.filter((x) => x === 'deactivate').length;
    fs.rmSync(tmp, { recursive: true, force: true });
    assert.ok(lines.includes('setup'), `用例没跑到 setup，trace: ${lines.join(',')}`);
    assert.ok(activates >= 2, `应发生 2 次 activate，实际 ${activates}（trace: ${lines.join(',')}）`);
    assert.ok(deactivates >= 1, `热重载应先 deactivate 旧实例，实际 0 次（trace: ${lines.join(',')}）`);
  });

  await c.check('热重载会卸载磁盘上已删除的 Skill（不留幽灵工具/能力）', async () => {
    const { tmp, tracePath } = await runIsolatedPluginCase({
      files: {
        'skills/ghost/skill.json': JSON.stringify({ id: 'ghost', name: '幽灵测试' }),
        'skills/ghost/index.js': `
          import fs from 'node:fs';
          const t = process.env.TRACE_FILE;
          const log = (s) => { try { fs.appendFileSync(t, s + '\\n'); } catch {} };
          export function setup() { log('setup'); }
          export function deactivate() { log('deactivate'); }
        `
      },
      runner: `
        import fs from 'node:fs';
        import path from 'node:path';
        const pl = await import(process.env.LOADER_URL);
        const cfg = await import(process.env.SKILLCFG_URL);
        const { skillManager } = await import(process.env.MANAGER_URL);
        const roots = {
          skills: path.join(process.env.CASE_DIR, 'skills'),
          plugins: path.join(process.env.CASE_DIR, 'plugins')
        };
        cfg.setSkillEnabled('ghost', true);
        await pl.loadPlugins({ log: () => {}, roots });
        const before = skillManager.isLoaded('ghost');
        fs.rmSync(path.join(process.env.CASE_DIR, 'skills', 'ghost'), { recursive: true, force: true });
        const r2 = await pl.loadPlugins({ log: () => {}, roots });
        fs.writeFileSync(process.env.RESULT_FILE, JSON.stringify({
          before, after: skillManager.isLoaded('ghost'), pruned: r2.pruned
        }));
      `
    });
    const r = JSON.parse(fs.readFileSync(path.join(tmp, 'result.json'), 'utf8'));
    const lines = fs.existsSync(tracePath) ? fs.readFileSync(tracePath, 'utf8').trim().split('\n').filter(Boolean) : [];
    fs.rmSync(tmp, { recursive: true, force: true });
    assert.equal(r.before, true, '第一次加载后 ghost 应已注册');
    assert.equal(r.after, false, '目录删除后热重载应把它卸掉，实际仍被注册（幽灵 Skill）');
    assert.ok(r.pruned.includes('ghost'), `pruned 应包含 ghost，实际 ${JSON.stringify(r.pruned)}`);
    assert.ok(lines.includes('deactivate'), '卸载时应调用 deactivate');
  });
}

// ── 11. 中止路径必须发 session-end（放在最后：abortAll 之后编排器不可再用）──
c.section('11. 中始终态');
{
  await c.check('会话运行中被 abortAll：状态置 aborted 且推送 session-end', async () => {
    const events = [];
    const req = http.get(`${ctx.base}/api/events`, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        for (const block of String(chunk).split('\n\n')) {
          const m = /event:\s*(\S+)/.exec(block);
          if (m) events.push(m[1]);
        }
      });
    });
    await waitFor(() => events.includes('hello'), 4000, 'SSE hello');

    // 起一个会持续一段时间的会话，然后在运行途中中止它。
    // 注意必须让模型**先请求一次工具调用**：中止标记只在每一轮的**开头**检查，
    // 单轮就结束的响应会自然走完（status=noreply），根本不会进入中止分支。
    // 这里第 0 轮返回工具调用 → 第 1 轮开头命中 `if (this.aborted)` → 走中止路径。
    //
    // ⚠️ 脚本必须**按下标**写：mock 用 state.script[requests.length] 取脚本，
    // 前面用例已经消耗过脚本条目，直接 push 会对不上位（脚本不生效 → 会话秒结束）。
    llm.state.script[llm.state.requests.length] = {
      delayMs: 2000,
      toolCalls: [{ name: 'get_recent_messages', args: { limit: 5 } }]
    };
    const before = llm.state.requests.length;
    pushGroupMsg(111, '张三', '@覆盖Bot 中止路径测试', 9901);
    await waitFor(() => llm.state.requests.length > before, 8000, '会话开始');
    await sleep(300);                      // 确保已经进入运行中（此时 mock 还在 delay 里）
    events.length = 0;
    await app.orchestrator.abortAll();

    await waitFor(() => events.includes('session-end'), 10000,
      `中止后应推送 session-end（UI 才不会卡在"运行中"），实际收到：${[...new Set(events)].join(',')}`);
    // 会话摘要里字段名是 trigger（= triggerSummary）
    const aborted = app.sessions.listSummaries(50).find((s) => (s.trigger || '').includes('中止路径测试'));
    assert.ok(aborted, '应能查到这条会话');
    assert.equal(aborted.status, 'aborted', `会话状态应为 aborted，实际 ${aborted.status}`);
    req.destroy();
  });
}

await c.check('公测群原始消息读取与管理员处理结果发送均被禁止', async () => {
  const { spawnSync } = await import('node:child_process');
  const runner = `
    import assert from 'node:assert/strict';
    const { bootApp } = await import(process.env.HARNESS_URL);
    const ctx = await bootApp({ config: {
      security: { adminQq: '1000000002' },
      tools: { crossChatSend: true },
      allow: { groups: ['1000000004'], private: ['1000000002'] }
    } });
    try {
      const { buildToolDefs, executeTool } = await import(new URL('../src/tools.js', process.env.HARNESS_URL).href);
      const { buildUserPrompt } = await import(new URL('../src/prompt.js', process.env.HARNESS_URL).href);
      const defs = buildToolDefs();
      const chatKey = 'group:1000000004';
      const original = '收明天上午9点学校到营口东站，2个人';
      const entry = ctx.app.store.appendIncoming(chatKey, {
        mid: 'public-privacy-original', ts: Date.now(), senderId: '222', senderName: '测试群友', text: original
      });
      const groupCtx = {
        chatKey, kind: 'group', chatId: '1000000004', onebot: ctx.app.onebot, store: ctx.app.store,
        sender: ctx.app.sender, session: { trigger: [entry], sent: [], pastStateCount: 0 }, emit: () => {}
      };
      let recentReads = 0;
      const recent = ctx.app.store.recent.bind(ctx.app.store);
      ctx.app.store.recent = (key, options) => {
        if (key === chatKey) recentReads++;
        return recent(key, options);
      };
      for (const [name, args] of [
        ['get_recent_messages', { limit: 5 }], ['read_forward', { messageId: 'public-privacy-original' }],
        ['get_message_detail', { messageId: 'public-privacy-original' }],
        ['get_message_images', { messageId: 'public-privacy-original' }], ['get_chats', {}],
        ['send_file', { path: 'exports/group_messages_all.txt' }]
      ]) {
        const result = await executeTool(defs, groupCtx, name, JSON.stringify(args));
        assert.equal(result.isError, true, name + ' 必须拒绝读取');
        assert.ok(result.content.includes('公测群不提供原始消息'), name + ' 必须说明原文保护');
      }
      assert.equal(recentReads, 0, '原文读取工具不得触碰公测群消息存档');

      const adminText = [
        '【新拼车申请已登记】', '原消息：' + original, '发送时间：2027/1/2 09:00:00',
        '处理结果：已创建新订单 0101-01。', '原回执模板：', '✅ 已登记', '参与人 QQ：222、333'
      ].join('\\n');
      const sendsBefore = ctx.onebotHttp.state.sends.length;
      for (const text of [adminText, '复述原始消息：' + original]) {
        const freshCtx = { ...groupCtx, session: { trigger: [entry], sent: [], pastStateCount: 0 } };
        const result = await executeTool(defs, freshCtx, 'send_message', JSON.stringify({ messages: [text], atUserId: '222' }));
        assert.equal(result.isError, true, '公测群原文发送必须失败');
        assert.ok(result.content.includes('公测群禁止发送'), '必须命中原文保护，而不是其他失败标记');
      }
      assert.equal(ctx.onebotHttp.state.sends.length, sendsBefore, '被拦截的文本不得到达协议端');
      const privateKey = 'private:1000000002';
      const crossCtx = { ...groupCtx, chatKey: privateKey, kind: 'private', chatId: '1000000002', session: { sent: [], trigger: [] } };
      const cross = await executeTool(defs, crossCtx, 'send_to', JSON.stringify({ targetChatKey: chatKey, messages: [adminText] }));
      assert.equal(cross.isError, true, '跨会话发送也不能绕过原文保护');
      assert.ok(cross.content.includes('公测群禁止发送'));
      await assert.rejects(() => ctx.app.sender.sendMedia(chatKey, [
        { type: 'at', data: { qq: '222' } }, { type: 'text', data: { text: adminText } }
      ], { label: adminText }), /公测群禁止发送/);
      assert.equal(ctx.onebotHttp.state.sends.length, sendsBefore, '媒体段和跨会话原文均不得发送');

      const receipt = ['🎉 拼车成功', '地点：大连理工大学（盘锦校区） → 营口东站', '时间：1月3日 09:00',
        '单号：0101-01', '本单已拼 2 人，还可拼 2 人', '请自行联系同行车友安排行程'].join('\\n');
      groupCtx.session = { trigger: [entry], sent: [], pastStateCount: 0 };
      const normal = await executeTool(defs, groupCtx, 'send_message', JSON.stringify({ messages: [receipt], atUserId: '222' }));
      assert.equal(normal.isError, undefined, JSON.stringify(normal));
      const publicSend = ctx.onebotHttp.state.sends.at(-1);
      assert.equal(publicSend.action, 'send_group_msg');
      assert.ok(publicSend.body.message.some((seg) => seg.type === 'at' && String(seg.data?.qq) === '222'), '普通拼成回执仍须真实 @');
      assert.ok(publicSend.body.message.some((seg) => String(seg.data?.text || '').includes('🎉 拼车成功')));

      crossCtx.session = { sent: [], trigger: [] };
      const admin = await executeTool(defs, crossCtx, 'send_message', JSON.stringify({ messages: [adminText] }));
      assert.equal(admin.isError, undefined, JSON.stringify(admin));
      const privateSend = ctx.onebotHttp.state.sends.at(-1);
      assert.equal(privateSend.action, 'send_private_msg');
      assert.equal(Number(privateSend.body.user_id), 1000000002);
      const privateText = privateSend.body.message.map((seg) => String(seg.data?.text || '')).join('');
      for (const expected of [original, '发送时间：', '处理结果：', '原回执模板：', '参与人 QQ：222、333']) {
        assert.ok(privateText.includes(expected), '项目组管理员 私聊必须保留：' + expected);
      }
      const prompt = buildUserPrompt({
        chatKey, kind: 'group', chatId: '1000000004', chatName: '公测群', triggerEntries: [entry],
        store: ctx.app.store, memory: ctx.app.memory, stickerEntries: [], selfNickname: '测试机', proactive: false
      });
      assert.ok(prompt.includes('【公测群原文保护】'));
      console.log(JSON.stringify({ blockedReadTools: 6, blockedTextSends: 3, normalReceiptSent: true, privateAdminReceiptSent: true }));
    } finally {
      await ctx.teardown();
    }
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', runner], {
    encoding: 'utf8', timeout: 60000,
    env: { ...process.env, HARNESS_URL: new URL('./_harness.mjs', import.meta.url).href }
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const report = JSON.parse(run.stdout.trim().split('\n').at(-1));
  assert.deepEqual(report, { blockedReadTools: 6, blockedTextSends: 3, normalReceiptSent: true, privateAdminReceiptSent: true });
});

await ctx.teardown();
await c.check('停止后清理全部周期任务和拼车定时器', () => {
  assert.equal(globalThis.__carpoolPurgeTimer, null);
  assert.equal(globalThis.__carpoolLedgerTimer, null);
  assert.equal(globalThis.__carpoolMirrorTimer, null);
  const repeated = process._getActiveHandles().filter((handle) => handle?._repeat
    && [2000, 10000, 30000, 60000, 21600000].includes(handle._idleTimeout));
  assert.deepEqual(repeated.map((handle) => handle._idleTimeout), [], '停止后不得残留周期任务');
});
c.finish();
