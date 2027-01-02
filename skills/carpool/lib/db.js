

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AsyncLocalStorage } from 'node:async_hooks';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = process.env.CARPOOL_DB_PATH
  ? path.resolve(process.env.CARPOOL_DB_PATH)
  : path.join(DATA_DIR, 'carpool.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });



export const PERIOD_RULES = Object.freeze({
  早上: { startHour: 6, endHour: 10, anchorHour: 8 },
  上午: { startHour: 6, endHour: 10, anchorHour: 8 },
  早晨: { startHour: 6, endHour: 10, anchorHour: 8 },
  中午: { startHour: 11, endHour: 12, anchorHour: 12 },
  下午: { startHour: 13, endHour: 17, anchorHour: 17 },
  傍晚: { startHour: 13, endHour: 17, anchorHour: 17 },
  晚上: { startHour: 17, endHour: 23, anchorHour: 20 },
  今晚: { startHour: 17, endHour: 23, anchorHour: 20 },
  明晚: { startHour: 17, endHour: 23, anchorHour: 20 },
  全天: { startHour: 0, endHour: 24, anchorHour: 8 }
});


export const ALIVE_TRIP_SQL = `(
  (trips.time_end IS NOT NULL AND strftime('%s', trips.time_end) > strftime('%s','now'))
  OR (trips.time_end IS NULL AND datetime(trips.depart_at, printf('+%d minutes', COALESCE(NULLIF(trips.flex_min, 0), 15))) > datetime('now','localtime'))
  OR EXISTS (
    SELECT 1 FROM trip_windows tw
    WHERE tw.trip_id=trips.id AND (
      (tw.time_end IS NOT NULL AND strftime('%s', tw.time_end) > strftime('%s','now'))
      OR (tw.time_end IS NULL AND datetime(tw.depart_at, printf('+%d minutes', COALESCE(NULLIF(trips.flex_min, 0), 15))) > datetime('now','localtime'))
    )
  )
)`;

const requestDatabase = new AsyncLocalStorage();
const databases = new Map();

export function privateCarpoolDbDir() {
  return process.env.CARPOOL_PRIVATE_DB_DIR || path.join(process.env.QQ_AGENT_DATA_DIR || DATA_DIR, 'private');
}

export function privateCarpoolDbPath(ctx) {
  if (ctx?.kind !== 'private') return null;
  const qq = String(ctx.chatId || '').replace(/\D/g, '') || 'unknown';
  const mirrored = process.env.CARPOOL_MIRROR_REAL_ORDERS === '1' && qq === '1000000002';
  return path.join(privateCarpoolDbDir(), `${mirrored ? 'mirror-' : ''}${qq}.db`);
}

export function withCarpoolRequestDatabase(ctx, callback) {
  const privatePath = privateCarpoolDbPath(ctx);
  return privatePath ? requestDatabase.run(privatePath, callback) : callback();
}

export function syncCarpoolMirror(ctx) {
  if (process.env.CARPOOL_MIRROR_REAL_ORDERS !== '1' || ctx?.kind !== 'private' || String(ctx.chatId) !== '1000000002') {
    return { synced: false, trips: 0 };
  }
  const targetPath = privateCarpoolDbPath(ctx);
  if (path.resolve(targetPath) === path.resolve(DB_PATH)) throw new Error('真实库与测试镜像库不能相同');
  const source = getDbAt(DB_PATH);
  const target = getDbAt(targetPath);
  const sourceTrips = source.prepare('SELECT * FROM trips').all();
  const sourceIds = new Set(sourceTrips.map((trip) => Number(trip.id)));
  target.exec('BEGIN IMMEDIATE');
  try {
    target.exec('CREATE TABLE IF NOT EXISTS _mirror_trip_ids (id INTEGER PRIMARY KEY)');
    for (const table of ['trips', 'trip_windows', 'messages', 'order_messages']) {
      const rows = source.prepare(`SELECT * FROM ${table}`).all();
      if (!rows.length) continue;
      const columns = Object.keys(rows[0]);
      const statement = target.prepare(`INSERT OR REPLACE INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`);
      for (const row of rows) statement.run(...columns.map((column) => row[column] ?? null));
    }
    for (const table of ['trips', 'trip_windows']) {
      const maxSourceId = Number(source.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM ${table}`).get().id) || 0;
      const currentSequence = Number(target.prepare('SELECT seq FROM sqlite_sequence WHERE name=?').get(table)?.seq) || 0;
      const sequence = Math.max(currentSequence, maxSourceId + 1000000);
      target.prepare('INSERT INTO sqlite_sequence (name, seq) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name=?)').run(table, sequence, table);
      target.prepare('UPDATE sqlite_sequence SET seq=? WHERE name=?').run(sequence, table);
    }
    for (const row of source.prepare('SELECT day, n FROM order_seq').all()) {
      target.prepare(`INSERT INTO order_seq (day, n) VALUES (?, ?)
        ON CONFLICT(day) DO UPDATE SET n=MAX(order_seq.n, excluded.n, 900)`).run(row.day, row.n);
    }
    const stale = target.prepare('SELECT id FROM _mirror_trip_ids').all().map((row) => Number(row.id)).filter((id) => !sourceIds.has(id));
    for (const id of stale) {
      target.prepare('DELETE FROM trip_windows WHERE trip_id=?').run(id);
      target.prepare('DELETE FROM matches WHERE trip_id=? OR partner_trip_id=?').run(id, id);
      target.prepare('DELETE FROM order_messages WHERE trip_id=?').run(id);
      target.prepare('DELETE FROM trips WHERE id=?').run(id);
      target.prepare('DELETE FROM _mirror_trip_ids WHERE id=?').run(id);
    }
    const mark = target.prepare('INSERT OR IGNORE INTO _mirror_trip_ids (id) VALUES (?)');
    for (const id of sourceIds) mark.run(id);
    target.exec('COMMIT');
    return { synced: true, trips: sourceTrips.length, deleted: stale.length, path: targetPath };
  } catch (error) {
    try { target.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}

export function closeCarpoolDatabases() {
  for (const database of databases.values()) {
    try { database.close(); } catch { /* 已关闭 */ }
  }
  databases.clear();
}

export function getDb() {
  return getDbAt(requestDatabase.getStore() || DB_PATH);
}

function getDbAt(filePath) {
  const key = path.resolve(filePath);
  if (databases.has(key)) return databases.get(key);
  fs.mkdirSync(path.dirname(key), { recursive: true });
  const db = new DatabaseSync(key);
  databases.set(key, db);
  db.exec(`
    PRAGMA journal_mode = WAL;

    CREATE TABLE IF NOT EXISTS users (
      qq TEXT PRIMARY KEY,
      nickname TEXT,
      college TEXT,
      campus TEXT,
      contact TEXT,              -- 联系方式（用户自愿登记，明文由双方自行交换，V1 不加密存）
      consent_version TEXT,      -- 隐私政策版本
      consent_at TEXT,           -- 同意时间（ISO）
      status TEXT DEFAULT 'active',
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS trips (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_qq TEXT NOT NULL,
      role TEXT NOT NULL,               -- 'driver' 车主 / 'rider' 求带
      from_place TEXT NOT NULL,
      to_place TEXT NOT NULL,
      depart_at TEXT NOT NULL,          -- ISO datetime
      flex_min INTEGER DEFAULT 0,       -- 时间弹性（分钟）
      seats INTEGER DEFAULT 1,          -- 本次发布的人数（1=3 → 1）
      capacity INTEGER DEFAULT 4,       -- 本单最多接纳几人（1=3 → 4；1=2 → 3）
      note TEXT,
      source_text TEXT,
      status TEXT DEFAULT 'open',       -- open / matched / done / cancelled
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS matches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trip_id INTEGER NOT NULL,
      owner_qq TEXT NOT NULL,
      partner_qq TEXT NOT NULL,
      partner_trip_id INTEGER,
      matched_at TEXT DEFAULT (datetime('now','localtime')),
      confirmed INTEGER DEFAULT 0,
      UNIQUE(trip_id, partner_qq)
    );

    CREATE TABLE IF NOT EXISTS match_exclusions (
      owner_qq TEXT NOT NULL,
      order_no TEXT NOT NULL,
      from_place TEXT NOT NULL,
      to_place TEXT NOT NULL,
      depart_at TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now','localtime')),
      PRIMARY KEY (owner_qq, order_no, from_place, to_place, depart_at)
    );
    CREATE INDEX IF NOT EXISTS idx_match_exclusions_lookup
      ON match_exclusions(owner_qq, order_no, from_place, to_place, depart_at);

    CREATE TABLE IF NOT EXISTS credit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      qq TEXT NOT NULL,
      delta INTEGER,
      reason TEXT,
      trip_id INTEGER,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reporter_qq TEXT NOT NULL,
      target_qq TEXT NOT NULL,
      type TEXT,
      content TEXT,
      status TEXT DEFAULT 'open',
      handler TEXT,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS consents (
      qq TEXT PRIMARY KEY,
      version TEXT NOT NULL,
      agreed_at TEXT,
      revoked_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_trips_match ON trips(from_place, to_place, status, depart_at);
    CREATE INDEX IF NOT EXISTS idx_trips_owner ON trips(owner_qq, status);

    CREATE TABLE IF NOT EXISTS messages (
      mid TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      sender_qq TEXT NOT NULL,
      sender_name TEXT,
      text TEXT,
      ts INTEGER NOT NULL,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages(ts);

    -- 一名成员只有一条 trips 记录；多个备选时间独立保存，人数绝不按窗口重复累计。
    CREATE TABLE IF NOT EXISTS trip_windows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trip_id INTEGER NOT NULL,
      depart_at TEXT NOT NULL,
      time_period TEXT,
      time_start TEXT,
      time_end TEXT,
      time_label TEXT,
      seq INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now','localtime')),
      UNIQUE(trip_id, depart_at, time_label)
    );
    CREATE INDEX IF NOT EXISTS idx_trip_windows_trip ON trip_windows(trip_id, seq, id);
    CREATE INDEX IF NOT EXISTS idx_trip_windows_alive ON trip_windows(depart_at);

    -- 机器人订单回执的真实 OneBot MID → 订单号；引用回执时无需靠文本猜单。
    CREATE TABLE IF NOT EXISTS order_messages (
      mid TEXT PRIMARY KEY,
      chat_id TEXT,
      order_no TEXT NOT NULL,
      trip_id INTEGER,
      ts INTEGER NOT NULL,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_order_messages_order ON order_messages(order_no);
  `);

  const tripCols = db.prepare(`PRAGMA table_info(trips)`).all().map(c => c.name);
  if (!tripCols.includes('msg_mid')) db.exec(`ALTER TABLE trips ADD COLUMN msg_mid TEXT`);
  if (!tripCols.includes('source_text')) db.exec(`ALTER TABLE trips ADD COLUMN source_text TEXT`);
  db.exec(`UPDATE trips SET source_text=(SELECT messages.text FROM messages WHERE messages.mid=trips.msg_mid)
    WHERE source_text IS NULL AND EXISTS (SELECT 1 FROM messages WHERE messages.mid=trips.msg_mid)`);



  if (!tripCols.includes('order_no')) db.exec(`ALTER TABLE trips ADD COLUMN order_no TEXT`);

  if (!tripCols.includes('capacity')) db.exec(`ALTER TABLE trips ADD COLUMN capacity INTEGER DEFAULT 4`);
  for (const column of ['time_period', 'time_start', 'time_end', 'time_label']) {
    if (!tripCols.includes(column)) db.exec(`ALTER TABLE trips ADD COLUMN ${column} TEXT`);
  }
  if (!tripCols.includes('chat_id')) {
    db.exec(`ALTER TABLE trips ADD COLUMN chat_id TEXT`);
    db.exec(`UPDATE trips SET chat_id=(SELECT messages.chat_id FROM messages WHERE messages.mid=trips.msg_mid) WHERE chat_id IS NULL`);
    db.exec(`UPDATE trips SET chat_id='1000000004' WHERE chat_id IS NULL OR chat_id=''`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_trips_chat ON trips(chat_id, status)`);




  db.exec(`
    CREATE TABLE IF NOT EXISTS order_seq (
      day TEXT PRIMARY KEY,
      n INTEGER NOT NULL DEFAULT 0
    );
  `);
  return db;
}



export function ensureUser(qq) {
  const d = getDb();
  let u = d.prepare('SELECT * FROM users WHERE qq=?').get(qq);
  if (!u) {
    d.prepare('INSERT INTO users (qq) VALUES (?)').run(qq);
    u = d.prepare('SELECT * FROM users WHERE qq=?').get(qq);
  }
  return u;
}

export function recordConsent(qq, version) {
  const d = getDb();
  const now = new Date().toISOString();
  d.prepare(`
    INSERT INTO consents (qq, version, agreed_at, revoked_at) VALUES (?,?,?,NULL)
    ON CONFLICT(qq) DO UPDATE SET version=excluded.version, agreed_at=excluded.agreed_at, revoked_at=NULL
  `).run(qq, version, now);
  d.prepare(`UPDATE users SET consent_version=?, consent_at=? WHERE qq=?`).run(version, now, qq);
}


export function getTripWindows(tripOrId) {
  const d = getDb();
  const trip = typeof tripOrId === 'object' && tripOrId
    ? tripOrId
    : d.prepare('SELECT * FROM trips WHERE id=?').get(Number(tripOrId));
  const tripId = Number(trip?.id ?? tripOrId);
  if (!Number.isFinite(tripId)) return [];
  const rows = d.prepare(`SELECT * FROM trip_windows WHERE trip_id=? ORDER BY seq, id`).all(tripId);
  if (rows.length) return rows;

  if (!trip?.depart_at) return [];
  return [{
    trip_id: tripId,
    depart_at: trip.depart_at,
    time_period: trip.time_period ?? null,
    time_start: trip.time_start ?? null,
    time_end: trip.time_end ?? null,
    time_label: trip.time_label ?? null,
    seq: 0
  }];
}

export function replaceTripWindows(tripId, windows) {
  const d = getDb();
  const id = Number(tripId);
  if (!Number.isFinite(id)) throw new Error('无效的行程 ID');
  const seen = new Set();
  const rows = (Array.isArray(windows) ? windows : []).filter((w) => {
    if (!w?.depart_at || Number.isNaN(new Date(w.depart_at).getTime())) return false;
    const key = `${w.depart_at}|${w.time_label || ''}|${w.time_start || ''}|${w.time_end || ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  d.exec('SAVEPOINT replace_trip_windows');
  try {
    d.prepare('DELETE FROM trip_windows WHERE trip_id=?').run(id);
    const ins = d.prepare(`INSERT INTO trip_windows
      (trip_id, depart_at, time_period, time_start, time_end, time_label, seq)
      VALUES (?,?,?,?,?,?,?)`);
    rows.forEach((w, i) => ins.run(
      id, w.depart_at, w.time_period ?? null, w.time_start ?? null,
      w.time_end ?? null, w.time_label ?? null, i
    ));
    d.exec('RELEASE SAVEPOINT replace_trip_windows');
  } catch (e) {
    try { d.exec('ROLLBACK TO SAVEPOINT replace_trip_windows'); } catch {  }
    try { d.exec('RELEASE SAVEPOINT replace_trip_windows'); } catch {  }
    throw e;
  }
  return getTripWindows(id);
}

export function recordOrderMessage({ mid, chat_id = '', order_no, trip_id = null, ts = Date.now() }) {
  if (!mid || !order_no) return false;
  try {
    getDb().prepare(`INSERT INTO order_messages (mid, chat_id, order_no, trip_id, ts)
      VALUES (?,?,?,?,?)
      ON CONFLICT(mid) DO UPDATE SET chat_id=excluded.chat_id,
        order_no=excluded.order_no, trip_id=excluded.trip_id, ts=excluded.ts`)
      .run(String(mid), String(chat_id || ''), String(order_no), trip_id ?? null, Number(ts) || Date.now());
    return true;
  } catch { return false; }
}

export function findOrderByMessageMid(mid) {
  if (!mid) return null;
  return getDb().prepare('SELECT * FROM order_messages WHERE mid=?').get(String(mid));
}

export function findOpenTripsByOrderNo(orderNo) {
  const no = String(orderNo || '').trim();
  if (!no) return [];
  return getDb().prepare(`SELECT * FROM trips WHERE order_no=? AND status='open' ORDER BY id`).all(no);
}

export function createTrip(t) {
  const d = getDb();
  const r = d.prepare(`
    INSERT INTO trips (owner_qq, role, from_place, to_place, depart_at, flex_min, seats, note, source_text, status, msg_mid, capacity, time_period, time_start, time_end, time_label, chat_id)
    VALUES (?,?,?,?,?,?,?,?,?,'open',?,?,?,?,?,?,?)
  `).run(t.owner_qq, t.role, t.from_place, t.to_place, t.depart_at, t.flex_min, t.seats, t.note, t.source_text ?? null, t.msg_mid ?? null, t.capacity ?? 4, t.time_period ?? null, t.time_start ?? null, t.time_end ?? null, t.time_label ?? null, t.chat_id ?? null);
  const row = d.prepare('SELECT * FROM trips WHERE id=?').get(r.lastInsertRowid);
  replaceTripWindows(row.id, Array.isArray(t.windows) && t.windows.length ? t.windows : [row]);
  return row;
}


export function logMessage(m) {
  if (!m?.mid) return;
  const d = getDb();
  try {
    d.prepare(`INSERT OR IGNORE INTO messages (mid, chat_id, sender_qq, sender_name, text, ts) VALUES (?,?,?,?,?,?)`)
      .run(String(m.mid), String(m.chat_id || ''), String(m.sender_qq || ''), m.sender_name ?? null, m.text ?? null, Number(m.ts) || Date.now());
  } catch {  }
}

export function getMessageByMid(mid) {
  return getDb().prepare('SELECT * FROM messages WHERE mid=?').get(String(mid));
}

export function findOpenTripByMsgMid(mid) {
  return getDb().prepare(`SELECT * FROM trips WHERE msg_mid=? AND status='open'`).get(String(mid));
}










export function getOrderRowsByMatches(tripId) {
  const d = getDb();
  const startId = Number(tripId);
  if (!Number.isFinite(startId)) return [];
  const seen = new Set();
  const queue = [startId];
  const out = [];
  while (queue.length) {
    const id = queue.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    const row = d.prepare('SELECT * FROM trips WHERE id=?').get(id);
    if (row) out.push(row);
    let links = [];
    try {
      links = d.prepare('SELECT trip_id, partner_trip_id FROM matches WHERE trip_id=? OR partner_trip_id=?').all(id, id);
    } catch { links = []; }
    for (const l of links) {
      for (const n of [Number(l.trip_id), Number(l.partner_trip_id)]) {
        if (Number.isFinite(n) && !seen.has(n)) queue.push(n);
      }
    }
  }
  return out.sort((a, b) => a.id - b.id);
}

export function getOrderMembers(trip) {
  if (!trip) return [];


  const linked = getOrderRowsByMatches(trip.id).filter((r) => r.status === 'open');
  if (linked.length) return linked;

  return trip.status === 'open' ? [trip] : [];
}





export function matchTrip(trip, maxFlexMin = 60) {
  const d = getDb();
  const rows = d.prepare(`
    SELECT * FROM trips
    WHERE status='open' AND ${ALIVE_TRIP_SQL} AND from_place=? AND to_place=? AND owner_qq != ?
  `).all(trip.from_place, trip.to_place, trip.owner_qq);
  const t0 = new Date(trip.depart_at).getTime();
  const flex = Math.min(Math.max(trip.flex_min || 0, 0), maxFlexMin);
  const winOf = (r) => {
    const w = PERIOD_RULES[r.time_period];
    if (!w) return null;
    const d = new Date(r.depart_at);
    const a = new Date(d); a.setHours(w.startHour, 0, 0, 0);
    const b = new Date(d); b.setHours(w.endHour === 24 ? 23 : w.endHour, 59, 0, 0);
    return [a.getTime(), b.getTime()];
  };
  return rows.filter(r => {
    const wa = winOf(trip), wb = winOf(r);

    if (wa || wb) {
      if (wa && wb) return wa[0] <= wb[1] && wb[0] <= wa[1];
      const w = wa || wb; const tExact = wa ? new Date(r.depart_at).getTime() : t0;
      return tExact >= w[0] && tExact <= w[1];
    }
    const dt = Math.abs(new Date(r.depart_at).getTime() - t0) / 60000;

    const bothFlex = Math.max(flex, Math.min(Math.max(r.flex_min || 0, 0), maxFlexMin));
    return dt <= bothFlex;
  });
}

export function listOpenTrips({ from_place, to_place } = {}) {
  const d = getDb();


  if (from_place && to_place) {
    return d.prepare(`SELECT * FROM trips WHERE status='open' AND ${ALIVE_TRIP_SQL} AND from_place=? AND to_place=? ORDER BY depart_at`).all(from_place, to_place);
  }
  return d.prepare(`SELECT * FROM trips WHERE status='open' AND ${ALIVE_TRIP_SQL} ORDER BY depart_at`).all();
}

export function listMyTrips(qq) {
  const d = getDb();
  return d.prepare(`SELECT * FROM trips WHERE owner_qq=? AND status != 'cancelled' ORDER BY created_at DESC`).all(qq);
}

export function getTrip(id) {
  return getDb().prepare('SELECT * FROM trips WHERE id=?').get(id);
}

export function isTripExcludedFromOrder(trip, orderNo) {
  const no = String(orderNo || '').trim();
  if (!trip || !no) return false;
  const windows = getTripWindows(trip).filter((window) => window?.depart_at);
  if (!windows.length) return false;
  const placeholders = windows.map(() => '?').join(',');
  const row = getDb().prepare(`SELECT 1 AS blocked FROM match_exclusions
    WHERE owner_qq=? AND order_no=? AND from_place=? AND to_place=?
      AND depart_at IN (${placeholders}) LIMIT 1`).get(
    String(trip.owner_qq), no, trip.from_place, trip.to_place,
    ...windows.map((window) => String(window.depart_at))
  );
  return Boolean(row?.blocked);
}

export function cancelTrip(id, qq) {
  const d = getDb();
  d.exec('BEGIN IMMEDIATE');
  try {
    const trip = d.prepare('SELECT * FROM trips WHERE id=? AND owner_qq=? AND status=\'open\'').get(id, qq);
    if (!trip) {
      d.exec('ROLLBACK');
      return false;
    }
    const others = getOrderMembers(trip).filter((member) => member.id !== trip.id);
    if (others.length) {
      const no = trip.order_no || orderNo(trip);
      const statement = d.prepare(`INSERT OR IGNORE INTO match_exclusions
        (owner_qq, order_no, from_place, to_place, depart_at) VALUES (?,?,?,?,?)`);
      for (const window of getTripWindows(trip)) {
        if (window.depart_at) statement.run(String(qq), no, trip.from_place, trip.to_place, window.depart_at);
      }
    }
    const r = d.prepare(`UPDATE trips SET status='cancelled' WHERE id=? AND owner_qq=?`).run(id, qq);
    d.exec('COMMIT');
    return r.changes > 0;
  } catch (error) {
    try { d.exec('ROLLBACK'); } catch {  }
    throw error;
  }
}

export function setTripStatus(id, status) {
  getDb().prepare('UPDATE trips SET status=? WHERE id=?').run(status, id);
}










export function nextOrderSeq(day) {
  const d = getDb();
  const key = String(day || '');
  if (!key) return 1;
  try {


    const has = d.prepare('SELECT COUNT(*) AS c FROM order_seq WHERE day=?').get(key);
    if (!Number(has?.c)) {
      let base = 0;
      try {
        const mx = d.prepare(`SELECT MAX(CAST(substr(order_no, 6) AS INTEGER)) AS m FROM trips WHERE order_no LIKE ?`).get(`${key}-%`);
        base = Number(mx?.m) || 0;
      } catch { base = 0; }
      d.prepare('INSERT INTO order_seq (day, n) VALUES (?, ?)').run(key, base);
    }
    d.prepare(`INSERT INTO order_seq (day, n) VALUES (?, 1)
      ON CONFLICT(day) DO UPDATE SET n = n + 1`).run(key);
    const row = d.prepare('SELECT n FROM order_seq WHERE day=?').get(key);
    return Number(row?.n) || 1;
  } catch {

    try {
      const r = d.prepare(`SELECT COUNT(*) AS n FROM trips WHERE date(created_at)=date('now','localtime')`).get();
      return (Number(r?.n) || 0) + 1;
    } catch { return 1; }
  }
}


export function allocateOrderNo(at = new Date()) {
  const d = at instanceof Date ? at : new Date(at);
  const mmdd = `${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  for (let attempt = 0; attempt < 10000; attempt++) {
    const candidate = `${mmdd}-${String(nextOrderSeq(mmdd)).padStart(2, '0')}`;
    const exists = getDb().prepare('SELECT 1 AS used FROM trips WHERE order_no=? LIMIT 1').get(candidate);
    if (!exists) return candidate;
  }
  throw new Error('订单号分配失败：已达到本日安全上限');
}


export function splitTripToNewOrder(me, changes = {}) {
  const d = getDb();
  d.exec('BEGIN IMMEDIATE');
  try {
    const current = d.prepare(`SELECT * FROM trips WHERE id=? AND status='open'`).get(me.id);
    if (!current) throw new Error('原订单已变化，请刷新后重试');
    const row = { ...current, ...changes, msg_mid: null };
    const r = d.prepare(`
      INSERT INTO trips (owner_qq, role, from_place, to_place, depart_at, flex_min, seats, note, source_text, status, msg_mid, capacity, time_period, time_start, time_end, time_label, chat_id)
      VALUES (?,?,?,?,?,?,?,?,?,'open',NULL,?,?,?,?,?,?)
    `).run(
      row.owner_qq, row.role || 'rider', row.from_place, row.to_place, row.depart_at,
      Number(row.flex_min) || 15, Number(row.seats) || 1, row.note || null, row.source_text ?? null,
      Number(row.capacity) || 4, row.time_period ?? null, row.time_start ?? null,
      row.time_end ?? null, row.time_label ?? null, row.chat_id ?? null
    );
    const newId = Number(r.lastInsertRowid);
    const timeChanged = ['depart_at', 'time_period', 'time_start', 'time_end', 'time_label']
      .some((k) => Object.prototype.hasOwnProperty.call(changes, k));

    const nextWindows = timeChanged ? [row] : getTripWindows(current.id);
    replaceTripWindows(newId, nextWindows);
    const no = allocateOrderNo();
    const marked = d.prepare(`UPDATE trips SET status='cancelled' WHERE id=? AND status='open'`).run(me.id);
    if (marked.changes !== 1) throw new Error('原订单状态更新失败');
    const numbered = d.prepare('UPDATE trips SET order_no=? WHERE id=?').run(no, newId);
    if (numbered.changes !== 1) throw new Error('新订单号写入失败');
    d.exec('COMMIT');
    return d.prepare('SELECT * FROM trips WHERE id=?').get(newId);
  } catch (e) {
    try { d.exec('ROLLBACK'); } catch {  }
    throw e;
  }
}


export function joinTripToOrder(trip, others, orderNo) {
  const d = getDb();
  d.exec('BEGIN IMMEDIATE');
  try {
    const ins = d.prepare('INSERT INTO matches (trip_id, owner_qq, partner_qq, partner_trip_id) VALUES (?,?,?,?)');
    for (const m of others) ins.run(trip.id, trip.owner_qq, m.owner_qq, m.id);
    const r = d.prepare('UPDATE trips SET order_no=? WHERE id=? AND status=\'open\'').run(String(orderNo), trip.id);
    if (r.changes !== 1) throw new Error('加入订单时订单号写入失败');
    d.prepare('DELETE FROM match_exclusions WHERE owner_qq=?').run(String(trip.owner_qq));
    d.exec('COMMIT');
    return d.prepare('SELECT * FROM trips WHERE id=?').get(trip.id);
  } catch (e) {
    try { d.exec('ROLLBACK'); } catch {  }
    throw e;
  }
}

export function setTripOrderNo(id, orderNo) {
  const no = String(orderNo || '').trim();
  if (!no) return;
  try {
    getDb().prepare('UPDATE trips SET order_no=? WHERE id=?').run(no, id);
  } catch {  }
}

export function addMatch(m) {
  const d = getDb();
  try {
    d.prepare(`INSERT INTO matches (trip_id, owner_qq, partner_qq, partner_trip_id) VALUES (?,?,?,?)`)
      .run(m.trip_id, m.owner_qq, m.partner_qq, m.partner_trip_id ?? null);
    return true;
  } catch { return false; }
}





export function getRouteClusters(from_place, to_place, { aliveOnly = true } = {}) {
  const d = getDb();
  const alive = aliveOnly ? `AND ${ALIVE_TRIP_SQL}` : '';
  const trips = d.prepare(`SELECT * FROM trips WHERE status='open' ${alive} AND from_place=? AND to_place=?`).all(from_place, to_place);
  if (!trips.length) return [];
  const ids = trips.map(t => t.id);
  const q = ids.map(() => '?').join(',');
  const edges = d.prepare(`SELECT trip_id, partner_trip_id FROM matches WHERE trip_id IN (${q}) OR partner_trip_id IN (${q})`).all(...ids, ...ids);

  const parent = new Map(ids.map(id => [id, id]));
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };
  for (const e of edges) {
    if (e.partner_trip_id && parent.has(e.trip_id) && parent.has(e.partner_trip_id)) union(e.trip_id, e.partner_trip_id);
  }
  const groups = new Map();
  for (const t of trips) {
    const root = find(t.id);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(t);
  }
  return [...groups.values()].map(members => {

    const sorted = members.slice().sort((a, b) => a.id - b.id);
    return {
      members: sorted,
      totalSeats: sorted.reduce((s, t) => s + (t.seats || 1), 0),




      displayDepart: (sorted.find((m) => !m.time_period) || sorted[0])?.depart_at ?? null,
      earliestDepart: sorted[0]?.depart_at ?? null,

      hasTimeConflict: new Set(sorted.map(t => t.depart_at)).size > 1
    };
  });
}
