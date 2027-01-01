import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { DB_FILE } from './config.js';
import { hashPassword } from './crypto.js';

export const db = new DatabaseSync(DB_FILE);

db.exec('PRAGMA journal_mode = WAL;');
/* 并发写撞上 WAL 单写者时先等一下，不要直接把 SQLITE_BUSY 抛给调用方 */
db.exec('PRAGMA busy_timeout = 3000;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS providers (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  kind          TEXT NOT NULL,              -- chat | image | video
  base_url      TEXT NOT NULL,
  api_key_enc   TEXT NOT NULL DEFAULT '',
  auth_style    TEXT NOT NULL DEFAULT 'bearer',   -- bearer | header
  auth_header   TEXT NOT NULL DEFAULT '',
  extra_headers TEXT NOT NULL DEFAULT '{}',
  timeout_ms    INTEGER NOT NULL DEFAULT 120000,
  enabled       INTEGER NOT NULL DEFAULT 1,
  note          TEXT NOT NULL DEFAULT '',
  last_status   TEXT NOT NULL DEFAULT 'unknown',  -- ok | fail | unknown
  last_latency  INTEGER,
  last_checked  INTEGER,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS models (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_id   TEXT NOT NULL,
  upstream_name TEXT NOT NULL,
  alias         TEXT NOT NULL UNIQUE,
  kind          TEXT NOT NULL,
  enabled       INTEGER NOT NULL DEFAULT 1,
  input_price   REAL NOT NULL DEFAULT 0,   -- 元 / 百万 token
  output_price  REAL NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  FOREIGN KEY (provider_id) REFERENCES providers(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS api_keys (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  key_enc      TEXT NOT NULL,
  key_hash     TEXT NOT NULL UNIQUE,
  masked       TEXT NOT NULL,
  rpm          INTEGER NOT NULL DEFAULT 0,      -- 0 = 不限
  quota_tokens INTEGER NOT NULL DEFAULT 0,      -- 0 = 不限
  used_tokens  INTEGER NOT NULL DEFAULT 0,
  expires_at   INTEGER,
  enabled      INTEGER NOT NULL DEFAULT 1,
  allowed      TEXT NOT NULL DEFAULT '[]',      -- 空数组 = 全部模型
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER
);

CREATE TABLE IF NOT EXISTS logs (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  ts                INTEGER NOT NULL,
  key_id            TEXT,
  key_name          TEXT,
  provider_id       TEXT,
  provider_name     TEXT,
  model             TEXT,
  kind              TEXT,
  status            INTEGER NOT NULL DEFAULT 0,
  latency_ms        INTEGER NOT NULL DEFAULT 0,
  prompt_tokens     INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens      INTEGER NOT NULL DEFAULT 0,
  ip                TEXT,
  error             TEXT,
  detail            TEXT
);

CREATE INDEX IF NOT EXISTS idx_logs_ts ON logs(ts DESC);
CREATE INDEX IF NOT EXISTS idx_models_provider ON models(provider_id);

/* 图像 / 视频这类异步任务的留档：提交、状态、产物地址都在这里，任务页直接看 */
CREATE TABLE IF NOT EXISTS media_tasks (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  ts            INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  kind          TEXT NOT NULL DEFAULT 'video',   -- image | video
  model         TEXT NOT NULL DEFAULT '',
  upstream_name TEXT NOT NULL DEFAULT '',
  provider_id   TEXT NOT NULL DEFAULT '',
  provider_name TEXT NOT NULL DEFAULT '',
  key_name      TEXT NOT NULL DEFAULT '',
  source        TEXT NOT NULL DEFAULT 'api',     -- api | playground
  status        TEXT NOT NULL DEFAULT 'queued',  -- queued | running | success | failed
  status_text   TEXT NOT NULL DEFAULT '',
  upstream_id   TEXT NOT NULL DEFAULT '',
  poll_suffix   TEXT NOT NULL DEFAULT '',
  latency_ms    INTEGER NOT NULL DEFAULT 0,
  media_url     TEXT NOT NULL DEFAULT '',
  stored_url    TEXT NOT NULL DEFAULT '',
  prompt        TEXT NOT NULL DEFAULT '',
  error         TEXT NOT NULL DEFAULT '',
  meta          TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_tasks_ts ON media_tasks(ts DESC);
`);

/* ---------- 版本化迁移：新用户建库即最新，老用户按 version 逐步升级 ---------- */

export const SCHEMA_VERSION = 9;

function tableColumns(table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}

function addColumnIfMissing(table, column, definition) {
  if (tableColumns(table).includes(column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

/* 迁移前先留一份快照：改表是最容易踩的一次，出事能原地回退 */
function snapshotBeforeMigrate(fromVersion) {
  try {
    const dir = path.join(path.dirname(DB_FILE), 'migrations');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const target = path.join(dir, `gateway.v${fromVersion}.${stamp}.db`);
    /* VACUUM INTO 拿到的是包含 WAL 的一致快照，比直接拷 .db 文件安全 */
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
    /* 只留最近 5 份，别把磁盘塞满 */
    const olds = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith(`gateway.v${fromVersion}.`) && f.endsWith('.db'))
      .sort();
    for (const f of olds.slice(0, Math.max(0, olds.length - 5))) fs.rmSync(path.join(dir, f), { force: true });
    console.log(`[migrate] 迁移前快照：${target}`);
  } catch (err) {
    /* 快照失败不阻断迁移，但要留痕 */
    console.error('[migrate] 迁移前快照失败', err?.message || err);
  }
}

function migrate() {
  const current = Number(db.prepare('PRAGMA user_version').get().user_version) || 0;
  if (current > 0 && current < SCHEMA_VERSION) snapshotBeforeMigrate(current);

  /* v1：上面那段 CREATE TABLE IF NOT EXISTS 已经把基础表建好，老库也天然满足 */
  if (current < 1) {
    db.exec('PRAGMA user_version = 1');
  }

  /* v2：上游通道的余额快照（各家余额接口格式不同，统一落这四列） */
  if (current < 2) {
    addColumnIfMissing('providers', 'balance_amount', 'REAL');
    addColumnIfMissing('providers', 'balance_currency', "TEXT NOT NULL DEFAULT ''");
    addColumnIfMissing('providers', 'balance_checked', 'INTEGER');
    addColumnIfMissing('providers', 'balance_note', "TEXT NOT NULL DEFAULT ''");
    db.exec('PRAGMA user_version = 2');
  }

  /* v3：上游下线了余额接口的通道，记住「查不了」，界面就不再当故障报错 */
  if (current < 3) {
    addColumnIfMissing('providers', 'balance_unsupported', 'INTEGER NOT NULL DEFAULT 0');
    db.exec('PRAGMA user_version = 3');
  }

  /* v4：记住模型类型是怎么来的（自动识别 / 认不出 / 手动改过），界面据此标「待确认」 */
  if (current < 4) {
    addColumnIfMissing('models', 'kind_confidence', "TEXT NOT NULL DEFAULT 'high'");
    db.exec('PRAGMA user_version = 4');
  }

  /* v5：用量是上游回的、还是流式没抠到 usage 后估算的，分开记账，避免看数时误判 */
  if (current < 5) {
    addColumnIfMissing('logs', 'usage_estimated', 'INTEGER NOT NULL DEFAULT 0');
    db.exec('PRAGMA user_version = 5');
  }

  /* v6：通道级「放行去元数据/保留地址」开关，默认关；只在用户显式打开时才放行 */
  if (current < 6) {
    addColumnIfMissing('providers', 'allow_metadata', 'INTEGER NOT NULL DEFAULT 0');
    db.exec('PRAGMA user_version = 6');
  }

  /* v7：0.2.0 —— 模型挂备用通道、每次请求落成本、密钥可按金额限额、异步任务留档 */
  if (current < 7) {
    addColumnIfMissing('models', 'failover', "TEXT NOT NULL DEFAULT '[]'");
    addColumnIfMissing('logs', 'cost', 'REAL NOT NULL DEFAULT 0');
    addColumnIfMissing('api_keys', 'quota_amount', 'REAL NOT NULL DEFAULT 0');
    addColumnIfMissing('api_keys', 'used_amount', 'REAL NOT NULL DEFAULT 0');
    db.exec('PRAGMA user_version = 7');
  }

  /* v8：0.2.4 —— 通道可以声明「上游原生协议」，比如百炼的 Qwen-Image 只走原生多模态端点，
     OpenAI 的 /images/generations 在它那里根本不存在，得由网关做一次请求/响应翻译 */
  if (current < 8) {
    addColumnIfMissing('providers', 'protocol', "TEXT NOT NULL DEFAULT 'openai'");
    db.exec('PRAGMA user_version = 8');
  }

  /* v9：0.2.7 —— 任务记录的删除先进回收站（只标记，不立刻抹掉），可以还原 */
  if (current < 9) {
    addColumnIfMissing('media_tasks', 'deleted_at', 'INTEGER NOT NULL DEFAULT 0');
    db.exec('PRAGMA user_version = 9');
  }
}

migrate();

export const q = {
  all: (sql, ...params) => db.prepare(sql).all(...params),
  get: (sql, ...params) => db.prepare(sql).get(...params),
  run: (sql, ...params) => db.prepare(sql).run(...params),
  exec: (sql) => db.exec(sql),
};

/* ---------- settings ---------- */

export function getSetting(key, fallback = null) {
  const row = q.get('SELECT value FROM settings WHERE key = ?', key);
  if (!row) return fallback;
  try {
    return JSON.parse(row.value);
  } catch {
    return row.value;
  }
}

export function setSetting(key, value) {
  q.run(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    key,
    JSON.stringify(value),
  );
}

export const DEFAULT_OSS = {
  enabled: false,
  provider: 'aliyun',
  endpoint: '',
  bucket: '',
  region: '',
  access_key: '',
  secret_key: '',
  cdn_domain: '',
  prefix: 'gateway/',
  auto_transfer: false,
};

export function getOss() {
  return { ...DEFAULT_OSS, ...(getSetting('oss', {}) || {}) };
}

export function getGatewayMeta() {
  return {
    name: getSetting('gateway_name', 'ModelGate'),
    public_base: getSetting('public_base', ''),
  };
}

/* ---------- 日志保留策略 ---------- */

export const DEFAULT_RETENTION = { days: 30, rows: 100000 };

export function getRetention() {
  return { ...DEFAULT_RETENTION, ...(getSetting('log_retention', {}) || {}) };
}

/** 按「保留天数 + 最大条数」清理日志，返回清掉的条数 */
export function applyLogRetention() {
  const { days, rows } = getRetention();
  let removed = 0;
  if (days > 0) {
    const cutoff = Date.now() - days * 86_400_000;
    removed += Number(q.run('DELETE FROM logs WHERE ts < ?', cutoff).changes || 0);
  }
  if (rows > 0) {
    const keepFrom = q.get('SELECT id FROM logs ORDER BY id DESC LIMIT 1 OFFSET ?', rows);
    if (keepFrom) removed += Number(q.run('DELETE FROM logs WHERE id <= ?', keepFrom.id).changes || 0);
  }
  return removed;
}

/* ---------- 首次启动 ---------- */

export function ensureInit(defaultPassword) {
  const has = q.get("SELECT value FROM settings WHERE key = 'admin_password'");
  if (!has) {
    setSetting('admin_password', hashPassword(defaultPassword));
    setSetting('setup_completed', false);
    setSetting('gateway_name', 'ModelGate');
    if (getSetting('setup_completed', null) === null) setSetting('setup_completed', false);
    setSetting('public_base', '');
    setSetting('oss', DEFAULT_OSS);
  }
}
