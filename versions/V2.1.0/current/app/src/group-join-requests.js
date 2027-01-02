import fs from 'node:fs';
import path from 'node:path';

export const JOIN_REVIEW_INTERVAL_MS = 60000;

export function hasEligibleStudentId(text) {
  return /(?<!\d)20\d{9}(?!\d)/.test(String(text || ''));
}

export class GroupJoinRequestMonitor {
  constructor({ onebot, collector, groupId, stateFile, getConfig, updateConfig, onJoined, notifyReview,
    log = () => {}, intervalMs = JOIN_REVIEW_INTERVAL_MS, isPaused = () => false }) {
    this.onebot = onebot;
    this.collector = collector;
    this.groupId = String(groupId);
    this.stateFile = stateFile;
    this.getConfig = getConfig;
    this.updateConfig = updateConfig;
    this.onJoined = onJoined;
    this.notifyReview = notifyReview;
    this.log = log;
    this.intervalMs = intervalMs;
    this.isPaused = isPaused;
    this.running = false;
    this.stopped = false;
    this.timer = null;
    this.state = { requests: {} };
    try {
      const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (saved.requests && typeof saved.requests === 'object') this.state.requests = saved.requests;
    } catch {  }
  }

  save() {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    const temporary = `${this.stateFile}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(this.state), { mode: 0o600 });
    fs.renameSync(temporary, this.stateFile);
  }

  async handleRequest(event) {
    if (String(event?.group_id || '') !== this.groupId) return false;
    const flag = String(event.flag || `${event.user_id}:${event.time || Date.now()}`);
    if (this.state.requests[flag]) return true;
    const request = {
      flag,
      groupId: this.groupId,
      userId: String(event.user_id || ''),
      comment: String(event.comment || ''),
      status: 'pending',
      ts: Number(event.time) * 1000 || Date.now()
    };
    this.state.requests[flag] = request;
    try {
      const blacklist = (this.getConfig().security?.publicJoinBlacklist || []).map(String);
      if (blacklist.includes(request.userId)) {
        await this.onebot.call('set_group_add_request', {
          flag, approve: false, reason: '该账号已被管理员列入禁止入群名单'
        });
        request.status = 'rejected';
      } else if (hasEligibleStudentId(request.comment)) {
        await this.onebot.call('set_group_add_request', { flag, approve: true });
        request.status = 'approved';
      } else {
        await this.notifyReview(request);
        request.status = 'manual';
      }
    } catch (error) {
      request.error = String(error?.message || error);
      this.log('[join-review] 处理加群申请失败:', request.error);
    }
    this.save();
    return true;
  }

  async scanPendingGroups() {
    const pending = (this.getConfig().collectorOnebot?.pendingGroups || []).map(String);
    if (!pending.length) return;
    const groups = await this.collector.call('get_group_list');
    const joined = new Set((Array.isArray(groups) ? groups : []).map((group) => String(group.group_id)));
    for (const groupId of pending) {
      if (!joined.has(groupId)) continue;
      const members = await this.collector.call('get_group_member_list', { group_id: Number(groupId) });
      if (!Array.isArray(members)) continue;
      await this.onJoined(groupId, members);
    }
  }

  async scan() {
    if (this.stopped || this.running || this.isPaused()) return;
    this.running = true;
    try {
      await this.scanPendingGroups();
      let changed = false;
      for (const request of Object.values(this.state.requests)) {
        if (request.status !== 'pending') continue;
        try {
          await this.notifyReview(request);
          request.status = 'manual';
          delete request.error;
          changed = true;
        } catch (error) {
          request.error = String(error?.message || error);
          this.log('[join-review] 人工复核通知重试失败:', request.error);
        }
      }
      if (changed) this.save();
    } catch (error) {
      this.log('[join-review] 巡检失败:', error?.message || error);
    } finally {
      this.running = false;
    }
  }

  schedule(delay = this.intervalMs) {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(async () => {
      this.timer = null;
      await this.scan();
      this.schedule();
    }, delay);
    this.timer.unref?.();
  }

  start() {
    if (this.stopped) return;
    this.scan().catch((error) => this.log('[join-review] 首次巡检失败:', error?.message || error));
    this.schedule();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
