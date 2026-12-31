import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { db } from './db.js';
import { DATA_DIR, SECRET_FILE, DB_FILE, IMPORT_PENDING_DIR, VERSION } from './config.js';
import { zipSync, unzipSync } from './zip.js';

/**
 * 备份格式（modelgate-backup-*.zip）：
 *   gateway.db   一致快照（VACUUM INTO，含 WAL 内容）
 *   .secret      主密钥，丢了它库里的上游 Key 全部解不开，所以必须一起打包
 *   manifest.json 版本与来源信息，导入时做校验与提示
 */

export function buildBackup() {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-backup-'));
  const snapshot = path.join(tmpDir, 'gateway.db');
  db.exec(`VACUUM INTO '${snapshot.replace(/'/g, "''")}'`);

  const entries = [{ name: 'gateway.db', data: fs.readFileSync(snapshot) }];
  if (fs.existsSync(SECRET_FILE)) {
    entries.push({ name: '.secret', data: fs.readFileSync(SECRET_FILE) });
  }
  const manifest = {
    product: 'ModelGate',
    version: VERSION,
    schema: Number(db.prepare('PRAGMA user_version').get().user_version) || 0,
    created_at: new Date().toISOString(),
    contains: ['gateway.db', '.secret'],
    note: '恢复时必须同时导入 gateway.db 与 .secret，否则已加密的上游密钥无法解密。',
  };
  entries.push({ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') });

  fs.rmSync(tmpDir, { recursive: true, force: true });
  return { filename: `modelgate-backup-${stamp}.zip`, buffer: zipSync(entries), manifest };
}

/**
 * 把上传的 zip 落到 import-pending/，重启后由 config 在打开数据库前替换。
 * 不在运行中直接换库/换密钥，避免读到「新库 + 旧密钥」的半截状态。
 */
export function stageImport(buffer) {
  let files;
  try {
    files = unzipSync(buffer);
  } catch (err) {
    throw Object.assign(new Error(`备份文件无法解析：${err.message}`), { status: 400 });
  }
  const backupDb = files.get('gateway.db');
  const backupSecret = files.get('.secret');
  if (!backupDb) throw Object.assign(new Error('备份里没有 gateway.db'), { status: 400 });
  if (!backupSecret) throw Object.assign(new Error('备份里没有 .secret，导入后上游密钥会全部失效，已中止'), { status: 400 });

  /* 粗校验：SQLite 文件头 */
  const header = backupDb.subarray(0, 16).toString('utf8');
  if (!header.startsWith('SQLite format 3')) {
    throw Object.assign(new Error('gateway.db 不是有效的 SQLite 文件'), { status: 400 });
  }

  fs.rmSync(IMPORT_PENDING_DIR, { recursive: true, force: true });
  fs.mkdirSync(IMPORT_PENDING_DIR, { recursive: true });
  fs.writeFileSync(path.join(IMPORT_PENDING_DIR, 'gateway.db'), backupDb, { mode: 0o600 });
  fs.writeFileSync(path.join(IMPORT_PENDING_DIR, '.secret'), backupSecret, { mode: 0o600 });

  let manifest = null;
  const raw = files.get('manifest.json');
  if (raw) {
    try {
      manifest = JSON.parse(raw.toString('utf8'));
    } catch {
      manifest = null;
    }
  }
  return { staged: true, size: backupDb.length, manifest };
}

export function dataDirInfo() {
  const files = ['gateway.db', '.secret'];
  return {
    dir: DATA_DIR,
    db: DB_FILE,
    files: files.filter((f) => fs.existsSync(path.join(DATA_DIR, f))),
  };
}
