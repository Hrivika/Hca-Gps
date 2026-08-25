'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const config = require('./config');

// node:sqlite is stable enough for production use here but still prints an
// experimental notice on every boot. Keep the console clean.
const emit = process.emitWarning;
process.emitWarning = (warning, ...rest) => {
  const text = typeof warning === 'string' ? warning : warning && warning.message;
  if (text && text.includes('SQLite is an experimental feature')) return;
  return emit.call(process, warning, ...rest);
};
const { DatabaseSync } = require('node:sqlite');

fs.mkdirSync(config.dataDir, { recursive: true });
fs.mkdirSync(config.uploadDir, { recursive: true });
fs.mkdirSync(config.releaseDir, { recursive: true });

const db = new DatabaseSync(config.dbFile);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');
db.exec('PRAGMA busy_timeout = 5000');

db.exec(`
CREATE TABLE IF NOT EXISTS managers (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'manager',   -- owner | manager
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS staff (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  code         TEXT NOT NULL UNIQUE,               -- short login id, e.g. RJ01
  name         TEXT NOT NULL,
  phone        TEXT,
  vehicle      TEXT,
  pin_hash     TEXT NOT NULL,
  active       INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,                        -- manager | staff
  subject_id INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);

-- A shift is an on-duty period. Tracking only happens inside a shift, which
-- keeps the system lawful and makes staff far more willing to accept it.
CREATE TABLE IF NOT EXISTS shifts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  staff_id     INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  started_at   TEXT NOT NULL,
  ended_at     TEXT,
  start_lat    REAL, start_lng REAL,
  end_lat      REAL, end_lng REAL,
  distance_m   REAL NOT NULL DEFAULT 0,
  on_break     INTEGER NOT NULL DEFAULT 0,
  break_since  TEXT,
  break_seconds INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_shifts_staff ON shifts(staff_id, started_at DESC);

CREATE TABLE IF NOT EXISTS pings (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  staff_id   INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  shift_id   INTEGER REFERENCES shifts(id) ON DELETE CASCADE,
  recorded_at TEXT NOT NULL,                       -- device clock (ISO)
  received_at TEXT NOT NULL DEFAULT (datetime('now')),
  lat        REAL NOT NULL,
  lng        REAL NOT NULL,
  accuracy_m REAL,
  speed_kmh  REAL,
  heading    REAL,
  altitude   REAL,
  battery    INTEGER,
  is_moving  INTEGER NOT NULL DEFAULT 0,
  distance_m REAL NOT NULL DEFAULT 0,              -- distance from previous kept ping
  suspect    TEXT                                  -- teleport | mock | null
);
CREATE INDEX IF NOT EXISTS idx_pings_staff_time ON pings(staff_id, recorded_at);
CREATE INDEX IF NOT EXISTS idx_pings_shift ON pings(shift_id, recorded_at);

-- Detected stationary periods, classified into productive vs unexplained.
CREATE TABLE IF NOT EXISTS stops (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  staff_id    INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  shift_id    INTEGER REFERENCES shifts(id) ON DELETE CASCADE,
  lat         REAL NOT NULL,
  lng         REAL NOT NULL,
  started_at  TEXT NOT NULL,
  ended_at    TEXT,
  seconds     INTEGER NOT NULL DEFAULT 0,
  kind        TEXT NOT NULL DEFAULT 'unexplained', -- customer | depot | break | unexplained
  task_id     INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
  geofence_id INTEGER REFERENCES geofences(id) ON DELETE SET NULL,
  note        TEXT
);
CREATE INDEX IF NOT EXISTS idx_stops_staff ON stops(staff_id, started_at DESC);

CREATE TABLE IF NOT EXISTS tasks (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  reference     TEXT,                              -- invoice / order no
  customer      TEXT NOT NULL,
  phone         TEXT,
  address       TEXT,
  lat           REAL, lng REAL,
  notes         TEXT,
  amount        REAL,
  staff_id      INTEGER REFERENCES staff(id) ON DELETE SET NULL,
  sequence      INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'pending',   -- pending|assigned|started|arrived|delivered|failed
  due_by        TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  started_at    TEXT,
  arrived_at    TEXT,
  completed_at  TEXT,
  completed_lat REAL, completed_lng REAL,
  distance_from_customer_m REAL,                   -- how far from the address it was marked done
  receiver_name TEXT,
  failure_reason TEXT,
  proof_photo   TEXT,
  signature     TEXT
);
CREATE INDEX IF NOT EXISTS idx_tasks_staff ON tasks(staff_id, status);
CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at DESC);

CREATE TABLE IF NOT EXISTS task_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id    INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  status     TEXT NOT NULL,
  at         TEXT NOT NULL DEFAULT (datetime('now')),
  lat        REAL, lng REAL,
  by_staff   INTEGER REFERENCES staff(id) ON DELETE SET NULL,
  detail     TEXT
);
CREATE INDEX IF NOT EXISTS idx_task_events ON task_events(task_id, at);

CREATE TABLE IF NOT EXISTS geofences (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  name      TEXT NOT NULL,
  kind      TEXT NOT NULL DEFAULT 'depot',         -- depot | zone | restricted
  lat       REAL NOT NULL,
  lng       REAL NOT NULL,
  radius_m  REAL NOT NULL DEFAULT 150,
  alert_on  TEXT NOT NULL DEFAULT 'none',          -- none | enter | exit | both
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS alerts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  staff_id   INTEGER REFERENCES staff(id) ON DELETE CASCADE,
  type       TEXT NOT NULL,                        -- idle|offline|gap|geofence|speeding|teleport|late|failed_delivery
  severity   TEXT NOT NULL DEFAULT 'warn',         -- info | warn | high
  message    TEXT NOT NULL,
  lat        REAL, lng REAL,
  ref_id     INTEGER,                              -- stop/task id the alert belongs to
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  seen_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_alerts_time ON alerts(created_at DESC);

-- How each driver's phone is set up. A phone with background location switched
-- off will stop reporting the moment it goes in a pocket, and a manager needs
-- to know that before the round starts rather than after it.
CREATE TABLE IF NOT EXISTS devices (
  staff_id                 INTEGER PRIMARY KEY REFERENCES staff(id) ON DELETE CASCADE,
  platform                 TEXT,
  manufacturer             TEXT,
  model                    TEXT,
  os_version               TEXT,
  sdk_int                  INTEGER,
  app_version              TEXT,
  location_permission      INTEGER NOT NULL DEFAULT 0,
  background_permission    INTEGER NOT NULL DEFAULT 0,
  notifications_permission INTEGER NOT NULL DEFAULT 1,
  location_services        INTEGER NOT NULL DEFAULT 0,
  battery_unrestricted     INTEGER NOT NULL DEFAULT 0,
  needs_autostart          INTEGER NOT NULL DEFAULT 0,
  service_running          INTEGER NOT NULL DEFAULT 0,
  queued                   INTEGER NOT NULL DEFAULT 0,
  last_error               TEXT,
  reported_at              TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Published app builds. The web layer is versioned by content hash and needs
-- no row here; this is for the APKs, which carry native changes.
CREATE TABLE IF NOT EXISTS releases (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  kind         TEXT NOT NULL DEFAULT 'apk',
  version_code INTEGER NOT NULL,
  version_name TEXT NOT NULL,
  filename     TEXT NOT NULL,
  sha256       TEXT NOT NULL,
  size         INTEGER NOT NULL,
  notes        TEXT,
  mandatory    INTEGER NOT NULL DEFAULT 0,
  enabled      INTEGER NOT NULL DEFAULT 1,
  uploaded_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_releases_code ON releases(kind, version_code);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);

/* ------------------------------------------------------------------ *
 * Small query helpers
 * ------------------------------------------------------------------ */
const all = (sql, ...args) => db.prepare(sql).all(...args);
const get = (sql, ...args) => db.prepare(sql).get(...args);
const run = (sql, ...args) => db.prepare(sql).run(...args);

/* ------------------------------------------------------------------ *
 * Migrations
 *
 * CREATE TABLE IF NOT EXISTS leaves existing databases untouched, so columns
 * added after a deployment need adding explicitly.
 * ------------------------------------------------------------------ */
function addColumnIfMissing(table, column, definition) {
  const exists = all(`PRAGMA table_info(${table})`).some((c) => c.name === column);
  if (!exists) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

// Lets a repeated condition (a phone with the same fault) be reported once.
addColumnIfMissing('alerts', 'dedupe_key', 'TEXT');
// Which web bundle each phone is actually running.
addColumnIfMissing('devices', 'web_version', 'TEXT');
addColumnIfMissing('devices', 'version_code', 'INTEGER');
db.exec('CREATE INDEX IF NOT EXISTS idx_alerts_dedupe ON alerts(staff_id, dedupe_key, created_at)');

/* ------------------------------------------------------------------ *
 * Settings (tracking thresholds, editable from the dashboard)
 * ------------------------------------------------------------------ */
function seedSettings() {
  const stmt = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [key, value] of Object.entries(config.defaults)) stmt.run(key, String(value));
}
seedSettings();

function settings() {
  const out = { ...config.defaults };
  for (const row of all('SELECT key, value FROM settings')) {
    const n = Number(row.value);
    out[row.key] = Number.isFinite(n) && row.value.trim() !== '' ? n : row.value;
  }
  return out;
}

function setSetting(key, value) {
  run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    key, String(value));
}

/* ------------------------------------------------------------------ *
 * Session secret: persisted so tokens survive a restart.
 * ------------------------------------------------------------------ */
function sessionSecret() {
  if (config.sessionSecret) return config.sessionSecret;
  const row = get("SELECT value FROM settings WHERE key = '__secret'");
  if (row) return row.value;
  const secret = crypto.randomBytes(32).toString('hex');
  setSetting('__secret', secret);
  return secret;
}

module.exports = { db, all, get, run, settings, setSetting, sessionSecret, addColumnIfMissing };
