import fs from 'node:fs';
import path from 'node:path';

const timestamp = (value) => Math.max(0, Number(value) || 0);

export function loadOfflineRecovery(file) {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      lastOfflineAt: timestamp(state?.lastOfflineAt),
      lastOnlineAt: timestamp(state?.lastOnlineAt),
      lastActiveAt: timestamp(state?.lastActiveAt)
    };
  } catch {
    return { lastOfflineAt: 0, lastOnlineAt: 0, lastActiveAt: 0 };
  }
}

export function saveOfflineRecovery(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(temporary, file);
}

export function offlineRecoverySince(state, fallback) {
  const offlineAt = timestamp(state?.lastOfflineAt);
  const onlineAt = timestamp(state?.lastOnlineAt);
  const activeAt = timestamp(state?.lastActiveAt);
  if (offlineAt && offlineAt >= onlineAt) return offlineAt;
  return activeAt || onlineAt || Math.max(0, Number(fallback) || 0);
}
