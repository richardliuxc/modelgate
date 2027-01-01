import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = process.env.GATEWAY_DATA_DIR
  ? path.join(process.env.GATEWAY_DATA_DIR, 'data')
  : path.join(ROOT, 'data');
export const PUBLIC_DIR = path.join(ROOT, 'public');
export const DB_FILE = path.join(DATA_DIR, 'gateway.db');
export const SECRET_FILE = path.join(DATA_DIR, '.secret');

fs.mkdirSync(DATA_DIR, { recursive: true });

/**
 * 备份导入落地：导入接口先把文件放进 data/import-pending/，
 * 下次启动时在「打开数据库、加载主密钥」之前完成替换，
 * 避免出现「新库配旧密钥」导致已存上游 Key 全部解不开。
 */
export const IMPORT_PENDING_DIR = path.join(DATA_DIR, 'import-pending');

function applyPendingImport() {
  if (!fs.existsSync(IMPORT_PENDING_DIR)) return;
  const pendingDb = path.join(IMPORT_PENDING_DIR, 'gateway.db');
  const pendingSecret = path.join(IMPORT_PENDING_DIR, '.secret');
  if (!fs.existsSync(pendingDb)) {
    fs.rmSync(IMPORT_PENDING_DIR, { recursive: true, force: true });
    return;
  }
  const keepDir = path.join(DATA_DIR, `replaced-${Date.now()}`);
  fs.mkdirSync(keepDir, { recursive: true });
  for (const f of ['gateway.db', 'gateway.db-wal', 'gateway.db-shm', '.secret']) {
    const from = path.join(DATA_DIR, f);
    if (fs.existsSync(from)) fs.renameSync(from, path.join(keepDir, f));
  }
  fs.copyFileSync(pendingDb, path.join(DATA_DIR, 'gateway.db'));
  if (fs.existsSync(pendingSecret)) fs.copyFileSync(pendingSecret, SECRET_FILE);
  try {
    fs.chmodSync(SECRET_FILE, 0o600);
  } catch {
    /* 某些文件系统不支持，忽略 */
  }
  fs.rmSync(IMPORT_PENDING_DIR, { recursive: true, force: true });
  console.log(`[gateway] 已应用备份导入，原有数据保留在 ${keepDir}`);
}

applyPendingImport();

/** 网关主密钥：首次启动生成，落在 data/.secret（600），用于加密上游 Key 与签名会话 */
export function loadSecret() {
  if (process.env.GATEWAY_SECRET) return Buffer.from(process.env.GATEWAY_SECRET, 'hex');
  if (fs.existsSync(SECRET_FILE)) {
    const raw = fs.readFileSync(SECRET_FILE, 'utf8').trim();
    if (raw.length >= 32) return Buffer.from(raw, 'hex');
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(SECRET_FILE, key.toString('hex'), { mode: 0o600 });
  return key;
}

export const PORT = Number(process.env.PORT || 8812);
/**
 * 默认只监听回环地址：开源用户常年在公网机器上直接启动，
 * 管理端裸奔的代价太大。要对外提供服务必须显式设置 HOST。
 */
export const HOST = process.env.HOST || '127.0.0.1';
export const IS_LOOPBACK = ['127.0.0.1', 'localhost', '::1'].includes(HOST);
export const VERSION = '0.1.10';
export const MIN_NODE_MAJOR = 26;

/** 启动自检：版本不够就给中文指引后退出，而不是抛一段看不懂的堆栈 */
export function assertRuntime() {
  const major = Number(process.versions.node.split('.')[0]);
  if (major >= MIN_NODE_MAJOR) return;
  console.error('────────────────────────────────────────');
  console.error(`ModelGate 需要 Node.js ${MIN_NODE_MAJOR}+，当前是 ${process.versions.node}。`);
  if (major >= 22) {
    console.error('Node 22 的 node:sqlite 还是实验特性，要么加参数启动：');
    console.error('  node --experimental-sqlite server/index.js');
    console.error('要么升级到 Node 26（官方预编译包里已内置运行时，无需自己装）。');
  } else {
    console.error('Node 20 及更早版本没有 node:sqlite，请升级到 Node 26。');
  }
  console.error('────────────────────────────────────────');
  process.exit(1);
}

assertRuntime();
