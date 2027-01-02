import fs from 'node:fs';
import path from 'node:path';

export const PUBLIC_MEMBER_SCAN_INTERVAL_MS = 60000;
export const PUBLIC_MEMBER_SCAN_PHASE_MS = 30000;

export function isPublicMemberScanTime() {
  return true;
}

export function nextPublicMemberScanDelay(now = new Date(), intervalMs = PUBLIC_MEMBER_SCAN_INTERVAL_MS) {
  const phase = Math.min(PUBLIC_MEMBER_SCAN_PHASE_MS, intervalMs);
  const delay = ((phase - new Date(now).getTime()) % intervalMs + intervalMs) % intervalMs;
  return delay > 0 ? delay : intervalMs;
}

export class PublicGroupMemberMonitor {
  constructor({ onebot, groupId, stateFile, notify, log = () => {}, intervalMs = PUBLIC_MEMBER_SCAN_INTERVAL_MS,
    isPaused = () => false, now = () => new Date(), blacklist = () => new Set(), blacklistSince = () => 0 }) {
    this.onebot = onebot;
    this.groupId = String(groupId);
    this.isPaused = isPaused;
    this.stateFile = stateFile;
    this.notify = notify;
    this.log = log;
    this.intervalMs = intervalMs;
    this.now = now;
    this.blacklist = blacklist;
    this.blacklistSince = blacklistSince;
    this.timer = null;
    this.running = false;
    this.stopped = false;
    this.state = { members: [] };
    try {
      const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      this.state.members = Array.isArray(saved.members) ? saved.members.map(String) : [];
    } catch {  }
  }

  async scan() {
    if (this.stopped || this.running || this.isPaused() || !isPublicMemberScanTime(this.now())) return;
    this.running = true;
    try {
      const result = await this.onebot.call('get_group_member_list', { group_id: Number(this.groupId) });
      if (!Array.isArray(result) || !result.length) return;
      const blocked = this.blacklist();
      const since = this.blacklistSince();
      const members = [];
      for (const member of result) {
        const qq = String(member.user_id || '');
        const joinMs = Number(member.join_time) * 1000;
        if (since > 0 && blocked.has(qq) && joinMs >= since) {
          try {
            await this.onebot.call('set_group_kick', {
              group_id: Number(this.groupId), user_id: Number(qq), reject_add_request: true
            });
            this.log(`[public-blacklist] 巡检移出 ${qq} 并禁止再次加入`);
          } catch (error) {
            this.log('[public-blacklist] 巡检移出失败:', error?.message || error);
          }
          continue;
        }
        members.push(member);
      }
      const publicQqs = new Set(members.map((member) => String(member.user_id || '')).filter(Boolean));
      await this.notifyMatchedOrders(publicQqs);
      this.state.members = [...publicQqs];
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const temporary = `${this.stateFile}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify(this.state), { mode: 0o600 });
      fs.renameSync(temporary, this.stateFile);
    } catch (error) {
      this.log('[public-members] 巡检失败:', error?.message || error);
    } finally {
      this.running = false;
    }
  }

  async notifyMatchedOrders(publicQqs) {
    const { getDb, ALIVE_TRIP_SQL } = await import('../skills/carpool/lib/db.js');
    const db = getDb();
    const rows = db.prepare(`SELECT * FROM trips WHERE status='open' AND order_no IS NOT NULL AND ${ALIVE_TRIP_SQL} ORDER BY id`).all();
    const orders = new Map();
    for (const trip of rows) {
      const orderNo = String(trip.order_no);
      if (!orders.has(orderNo)) orders.set(orderNo, []);
      orders.get(orderNo).push(trip);
    }
    for (const [orderNo, members] of orders) {
      if (members.length < 2 || !members.some((member) => publicQqs.has(String(member.owner_qq)))) continue;
      const alreadyNotified = db.prepare('SELECT 1 AS found FROM order_messages WHERE order_no=? AND chat_id=? LIMIT 1')
        .get(orderNo, this.groupId);
      if (alreadyNotified) continue;
      try {
        await this.notify(members);
      } catch (error) {
        this.log('[public-members] 补发失败:', error?.message || error);
      }
    }
  }

  schedule(delay = nextPublicMemberScanDelay(this.now(), this.intervalMs)) {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(async () => {
      this.timer = null;
      await this.scan().catch((error) => this.log('[public-members] 定时巡检失败:', error?.message || error));
      this.schedule();
    }, delay);
    this.timer.unref?.();
  }

  start() {
    if (this.stopped) return;
    this.schedule();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
