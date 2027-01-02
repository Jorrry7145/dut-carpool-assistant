import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { sendOfflineEmailAuto } from './offline-email.js';

const execFileAsync = promisify(execFile);
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LOGIN_REQUEST_PATTERN = /二维码|登录|登陆|扫码|扫一扫|qr\s*code|qrcode|login/i;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const LOGIN_ACCOUNT_PATTERNS = Object.freeze([
  { key: 'iio', pattern: /iio(?:登录|登陆)(?:二维码)?/i },
  { key: 'carpool', pattern: /拼车助手(?:登录|登陆)(?:二维码)?/ },
]);

export function isLoginQrRequest(message, requesterEmail, accountKey = '') {
  const sender = String(message?.from || '').trim().toLowerCase();
  const expected = String(requesterEmail || '').trim().toLowerCase();
  if (!EMAIL_PATTERN.test(expected) || sender !== expected) return false;
  const raw = `${String(message?.subject || '')}\n${String(message?.text || '')}`;
  const text = raw.normalize('NFKC').replace(/\s+/g, '');
  const targeted = LOGIN_ACCOUNT_PATTERNS.filter((account) => account.pattern.test(text));
  if (targeted.length) return targeted.some((account) => account.key === accountKey);
  return LOGIN_REQUEST_PATTERN.test(raw);
}

export function createImapEmailFetcher({ scriptPath = fileURLToPath(new URL('../scripts/email_login_qr.py', import.meta.url)), python = process.env.QQBOT_PYTHON || 'python3' } = {}) {
  const run = async (args) => {
    const { stdout } = await execFileAsync(python, [scriptPath, ...args], {
      env: process.env,
      encoding: 'utf8',
      maxBuffer: 5 * 1024 * 1024,
      timeout: 30000,
    });
    return JSON.parse(stdout);
  };
  return {
    async maxUid() {
      return Number((await run(['maxuid'])).maxUid) || 0;
    },
    async fetchAfter(uid) {
      return (await run(['fetch', '--after-uid', String(Math.max(0, Number(uid) || 0))])).messages || [];
    },
  };
}

export async function readNapcatLoginQr({
  container = process.env.NAPCAT_CONTAINER || 'napcat',
  notBeforeMs = 0,
  now = Date.now(),
  maxAgeMs = 10 * 60 * 1000,
  inspect = async () => {
    const { stdout } = await execFileAsync('docker', ['inspect', container], { encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 10000 });
    return { pid: Number(JSON.parse(stdout)[0]?.State?.Pid) || 0 };
  },
  stat = fs.promises.stat,
  readFile = fs.promises.readFile,
} = {}) {
  const { pid } = await inspect(container);
  if (!pid) throw new Error('NapCat 容器进程不可用');
  const qrPath = `/proc/${pid}/root/app/napcat/cache/qrcode.png`;
  const metadata = await stat(qrPath);
  if (!Number.isFinite(metadata.mtimeMs) || metadata.mtimeMs < Number(notBeforeMs || 0) - 2000) {
    throw new Error('NapCat 尚未生成本次离线后的新二维码');
  }
  if (now - metadata.mtimeMs > maxAgeMs) throw new Error('NapCat 二维码已过期');
  const data = await readFile(qrPath);
  if (data.length < 100 || data.length > 2 * 1024 * 1024 || !data.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('NapCat 二维码文件无效');
  }
  return { data, mtimeMs: metadata.mtimeMs };
}

export function createNapcatQrProvider({
  container = process.env.NAPCAT_CONTAINER || 'napcat',
  reader = readNapcatLoginQr,
  restartContainer = async (name) => execFileAsync('docker', ['restart', name], { encoding: 'utf8', timeout: 30000 }),
  restartCooldownMs = 5 * 60 * 1000,
  waitForQrMs = 60000,
  pollMs = 1000,
  log = () => {},
} = {}) {
  let active = null;
  let lastRestartAt = 0;
  let lastRequestUid = '';
  return async (options = {}) => {
    if (active) return active;
    const force = options.forceRefresh === true;
    const requestUid = String(options.requestUid || '');
    let firstError = null;
    if (!force) {
      try {
        return await reader({ ...options, container });
      } catch (error) {
        firstError = error;
      }
    }
    if (force && requestUid && requestUid === lastRequestUid && Date.now() - lastRestartAt < restartCooldownMs) {
      return reader({
        ...options,
        container,
        notBeforeMs: lastRestartAt,
        now: Date.now(),
      });
    }
    if (!force && Date.now() - lastRestartAt < restartCooldownMs) throw firstError;
    if (requestUid) lastRequestUid = requestUid;
    lastRestartAt = Date.now();
    const startedAt = lastRestartAt;
    active = (async () => {
      log(`[email-qr] ${container} 收到登录请求，刷新对应账号二维码`);
      await restartContainer(container);
      const deadline = Date.now() + waitForQrMs;
      let lastError = firstError;
      while (Date.now() <= deadline) {
        try {
          return await reader({
            ...options,
            container,
            notBeforeMs: Math.max(Number(options.notBeforeMs) || 0, startedAt),
            now: Date.now(),
          });
        } catch (error) {
          lastError = error;
          await new Promise((resolve) => setTimeout(resolve, pollMs));
        }
      }
      throw new Error(`${container} 新二维码生成超时：${lastError?.message || lastError}`);
    })();
    try {
      return await active;
    } finally {
      active = null;
    }
  };
}

export function createEmailLoginQrMonitor({
  onebot,
  getConfig,
  log = () => {},
  stateFile,
  getOfflineSince = () => 0,
  fetcher = createImapEmailFetcher(),
  qrProvider = readNapcatLoginQr,
  sendEmail = sendOfflineEmailAuto,
  intervalMs = 10000,
  accountKey = 'carpool',
  accountLabel = '大工同行拼车助手',
  accountId = '',
} = {}) {
  let stopped = false;
  let checking = false;
  let interval = null;
  let confirmTimer = null;
  let state = { initialized: false, lastUid: 0 };
  try {
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    state = { initialized: saved.initialized === true, lastUid: Math.max(0, Number(saved.lastUid) || 0) };
  } catch { /* 首次启动 */ }

  const saveState = () => {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const temp = `${stateFile}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(temp, stateFile);
  };

  const requesterEmail = () => {
    const cfg = getConfig();
    const custom = String(cfg.notify?.loginQrRequesterEmail || '').trim().toLowerCase();
    if (custom) return custom;
    const qq = String(cfg.security?.adminQq || '').trim();
    return /^\d{5,12}$/.test(qq) ? `${qq}@qq.com` : '';
  };

  const check = async () => {
    if (stopped || checking || getConfig().notify?.emailLoginQrEnabled === false) return;
    const recipient = requesterEmail();
    if (!EMAIL_PATTERN.test(recipient)) return;
    checking = true;
    try {
      if (!state.initialized) {
        state = { initialized: true, lastUid: await fetcher.maxUid() };
        saveState();
      }
      const messages = (await fetcher.fetchAfter(state.lastUid)).sort((a, b) => Number(a.uid) - Number(b.uid));
      for (const message of messages) {
        const uid = Number(message.uid) || 0;
        if (!uid || uid <= state.lastUid) continue;
        if (isLoginQrRequest(message, recipient, accountKey)) {
          const qr = await qrProvider({ notBeforeMs: Number(getOfflineSince()) || 0, forceRefresh: true, requestUid: uid });
          await sendEmail({
            to: recipient,
            subject: `【大工同行】${accountLabel}登录二维码`,
            text: `已根据你的登录请求刷新 ${accountLabel}（QQ:${onebot.selfId || accountId || '未知'}）的 QQ 登录二维码。\n附件是本次请求后生成的新二维码。请在手机邮箱中保存附件，再打开手机 QQ 的扫码功能，从相册选择图片并确认登录。\n二维码有时效，如需重新获取，请再次发送对应账号的登录请求。`,
            attachments: [{ filename: accountKey === 'iio' ? 'iio-login-qrcode.png' : 'napcat-login-qrcode.png', contentType: 'image/png', data: qr.data }],
          });
          log(`[email-qr] 已向管理员发送 ${accountLabel} 的 NapCat 登录二维码（邮件 UID ${uid}）`);
        }
        state.lastUid = uid;
        saveState();
      }
    } finally {
      checking = false;
    }
  };

  const run = () => {
    void check().catch((error) => log(`[email-qr] 处理失败：${error?.message ?? error}`));
  };

  return {
    start() {
      if (interval) return;
      stopped = false;
      run();
      interval = setInterval(run, Math.max(1000, Number(intervalMs) || 10000));
      interval.unref?.();
    },
    onStatus(status) {
      if (stopped || status?.connected) return;
      if (confirmTimer) clearTimeout(confirmTimer);
      confirmTimer = setTimeout(run, 1000);
      confirmTimer.unref?.();
    },
    stop() {
      stopped = true;
      if (interval) clearInterval(interval);
      if (confirmTimer) clearTimeout(confirmTimer);
      interval = null;
      confirmTimer = null;
    },
    checkNow: check,
  };
}
