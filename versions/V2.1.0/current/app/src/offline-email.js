import { spawn } from 'node:child_process';
import tls from 'node:tls';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function buildOfflineEmail({ to, from = 'noreply@kondius.cn', subject, text, now = Date.now(), attachments = [] }) {
  const recipient = String(to || '').trim();
  const sender = String(from || '').trim();
  if (!EMAIL_PATTERN.test(recipient)) throw new Error('邮件接收地址无效');
  if (!EMAIL_PATTERN.test(sender)) throw new Error('邮件发送地址无效');
  const encode = (value) => Buffer.from(String(value), 'utf8').toString('base64');
  const wrapBase64 = (value) => value.match(/.{1,76}/g)?.join('\r\n') || '';
  const body = wrapBase64(encode(text));
  const domain = sender.split('@')[1];
  const common = [
    `From: QQ Agent <${sender}>`,
    `To: ${recipient}`,
    `Subject: =?UTF-8?B?${encode(subject)}?=`,
    'MIME-Version: 1.0',
    `Date: ${new Date(now).toUTCString()}`,
    `Message-ID: <offline-${now}-${process.pid}@${domain}>`,
  ];
  if (!attachments.length) {
    return [
      ...common.slice(0, 4),
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      ...common.slice(4),
      '',
      body,
      ''
    ].join('\r\n');
  }
  const boundary = `----qq-agent-${now}-${process.pid}`;
  const lines = [
    ...common.slice(0, 4),
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    ...common.slice(4),
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    body,
  ];
  for (const attachment of attachments) {
    const filename = String(attachment?.filename || 'attachment.bin').replace(/[^A-Za-z0-9._-]/g, '_');
    const contentType = String(attachment?.contentType || 'application/octet-stream').replace(/[\r\n;]/g, '');
    const data = Buffer.from(attachment?.data || '');
    if (!data.length || data.length > 5 * 1024 * 1024) throw new Error('邮件附件为空或超过大小限制');
    lines.push(
      `--${boundary}`,
      `Content-Type: ${contentType}; name="${filename}"`,
      `Content-Disposition: attachment; filename="${filename}"`,
      'Content-Transfer-Encoding: base64',
      '',
      wrapBase64(data.toString('base64')),
    );
  }
  lines.push(`--${boundary}--`, '');
  return lines.join('\r\n');
}

export function sendOfflineEmail(options, spawnImpl = spawn) {
  const message = buildOfflineEmail(options);
  return new Promise((resolve, reject) => {
    const child = spawnImpl('/usr/sbin/sendmail', ['-t'], { stdio: ['pipe', 'ignore', 'pipe'] });
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已退出 */ }
      reject(new Error('本机邮件服务处理超时'));
    }, 15000);
    timer.unref?.();
    let stderr = '';
    child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ queued: true });
      else reject(new Error(`sendmail 退出码 ${code}${stderr ? `：${stderr.slice(0, 200)}` : ''}`));
    });
    child.stdin.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.stdin.end(message);
  });
}

export function sendOfflineEmailSmtp(options, connectImpl = tls.connect) {
  const host = String(options.host || process.env.QQBOT_SMTP_HOST || 'smtp.qq.com').trim();
  const port = Number(options.port || process.env.QQBOT_SMTP_PORT || 465);
  const username = String(options.username || process.env.QQBOT_SMTP_USER || '').trim();
  const password = String(options.password || process.env.QQBOT_SMTP_PASS || '');
  const from = String(options.from || username).trim();
  if (!EMAIL_PATTERN.test(username) || !password) return Promise.reject(new Error('SMTP 发件账号或授权码未配置'));
  if (from !== username) return Promise.reject(new Error('SMTP 发件地址必须与认证账号一致'));
  if (!/^[A-Za-z0-9.-]+$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.reject(new Error('SMTP 服务器配置无效'));
  }
  const message = buildOfflineEmail({ ...options, from });
  const recipient = String(options.to || '').trim();
  return new Promise((resolve, reject) => {
    let settled = false;
    let buffer = '';
    let responseLines = [];
    let step = 0;
    const socket = connectImpl({ host, port, servername: host, rejectUnauthorized: true });
    const commands = [
      { code: 220 },
      { code: 250, data: 'EHLO qq-agent.local\r\n' },
      { code: 334, data: 'AUTH LOGIN\r\n' },
      { code: 334, data: `${Buffer.from(username, 'utf8').toString('base64')}\r\n` },
      { code: 235, data: `${Buffer.from(password, 'utf8').toString('base64')}\r\n` },
      { code: 250, data: `MAIL FROM:<${from}>\r\n` },
      { code: 250, data: `RCPT TO:<${recipient}>\r\n` },
      { code: 354, data: 'DATA\r\n' },
      { code: 250, data: `${message.replace(/\r\n\./g, '\r\n..')}.\r\n` },
      { code: 221, data: 'QUIT\r\n' },
    ];
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { socket.destroy(); } catch { /* 连接已关闭 */ }
      reject(error);
    };
    const finish = () => {
      settled = true;
      cleanup();
      socket.end();
      resolve({ queued: true, delivered: true, transport: 'smtp' });
    };
    const onError = (error) => fail(error);
    const onClose = () => fail(new Error('SMTP 连接提前关闭'));
    const onData = (chunk) => {
      buffer += String(chunk);
      const lines = buffer.split('\r\n');
      buffer = lines.pop();
      for (const line of lines) {
        if (!line) continue;
        responseLines.push(line);
        if (!/^\d{3} /.test(line)) continue;
        const code = Number(line.slice(0, 3));
        const response = responseLines.join(' / ').slice(0, 240);
        responseLines = [];
        const command = commands[step];
        if (!command || code !== command.code) {
          fail(new Error(`SMTP 响应异常（${code || '未知'}）：${response}`));
          return;
        }
        if (step === commands.length - 1) {
          finish();
          return;
        }
        step++;
        socket.write(commands[step].data);
      }
    };
    const timer = setTimeout(() => fail(new Error('SMTP 邮件发送超时')), 20000);
    timer.unref?.();
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

export function sendOfflineEmailAuto(options, spawnImpl = spawn, connectImpl = tls.connect) {
  if (process.env.QQBOT_SMTP_USER && process.env.QQBOT_SMTP_PASS) {
    return sendOfflineEmailSmtp(options, connectImpl);
  }
  return sendOfflineEmail(options, spawnImpl);
}

export function createOfflineEmailMonitor({ onebot, getConfig, log = () => {}, sendEmail = sendOfflineEmailAuto, intervalMs = 15000, confirmDelayMs = 2000, cooldownMs = 600000, accountId = '', accountLabel = '拼车助手' }) {
  let stopped = false;
  let checking = false;
  let failures = 0;
  let alerted = false;
  let lastSentAt = 0;
  let interval = null;
  let confirmTimer = null;

  const recipient = () => {
    const cfg = getConfig();
    const custom = String(cfg.notify?.offlineEmail || '').trim();
    if (custom) return custom;
    const qq = String(cfg.security?.adminQq || '').trim();
    return /^\d{5,12}$/.test(qq) ? `${qq}@qq.com` : '';
  };

  const notify = async () => {
    if (alerted || Date.now() - lastSentAt < cooldownMs) return;
    const to = recipient();
    if (!to) return;
    await sendEmail({
      to,
      subject: `【大工同行】${accountLabel}离线告警`,
      text: `${accountLabel}当前无法正常连接或登录 QQ。\n掉线账号：${accountLabel}（QQ:${onebot.selfId || accountId || '未知'}）\n发现时间：${new Date().toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' })}\n请检查 OneBot 与 QQ 状态；如需重新登录，请回复「${accountLabel === 'iio' ? 'iio' : '拼车助手'}登录二维码」获取对应账号的二维码。`
    });
    alerted = true;
    lastSentAt = Date.now();
    log('[email] 掉线告警邮件已提交发送通道');
  };

  const check = async () => {
    if (stopped || checking || getConfig().notify?.offlineEmailEnabled === false || !recipient()) return;
    checking = true;
    try {
      let offline = !onebot.connected;
      if (!offline) {
        try {
          const status = await onebot.call('get_status', {}, 10000);
          offline = !status?.online || !status?.good;
        } catch {
          offline = true;
        }
      }
      if (!offline) {
        failures = 0;
        alerted = false;
        return;
      }
      failures++;
      if (failures >= 2 && !alerted) {
        try { await notify(); } catch (error) { log(`[email] 告警投递失败：${error?.message ?? error}`); }
      }
    } finally {
      checking = false;
    }
  };

  return {
    start() {
      if (interval) return;
      stopped = false;
      interval = setInterval(() => { void check(); }, Math.max(10, Number(intervalMs) || 15000));
      interval.unref?.();
    },
    onStatus(status) {
      if (stopped) return;
      if (status?.connected) {
        failures = 0;
        if (confirmTimer) clearTimeout(confirmTimer);
        confirmTimer = null;
        return;
      }
      failures = Math.max(failures, 1);
      if (confirmTimer) clearTimeout(confirmTimer);
      confirmTimer = setTimeout(() => {
        confirmTimer = null;
        void check();
      }, Math.max(0, Number(confirmDelayMs) || 2000));
    },
    stop() {
      stopped = true;
      if (interval) clearInterval(interval);
      if (confirmTimer) clearTimeout(confirmTimer);
      interval = null;
      confirmTimer = null;
    }
  };
}
