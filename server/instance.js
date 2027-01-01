/* 单实例：同一个数据目录只让一个网关进程写
 *
 * 桌面版和命令行版可能同时被拉起来，两个进程各自跑在 8812 / 8813 上、却写同一个
 * gateway.db，SQLite 会争锁、日志和额度统计也会串。这里用数据目录里的一把锁文件挡掉：
 *
 * - 启动时先读 instance.lock，里面记着上次的 pid + 端口；
 * - pid 还活着、端口上的网关也应答了 → 判定「已经有网关在跑」，本进程只报地址不监听；
 * - pid 已经没了（崩溃 / kill -9）→ 视为陈旧锁，直接覆盖。
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

function lockPath(dataDir) {
  return path.join(dataDir, 'instance.lock');
}

function readLock(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || !raw.pid) return null;
    return raw;
  } catch {
    return null;
  }
}

/* pid 还活着吗（发 0 号信号只探存在性，不真发信号） */
function alive(pid) {
  if (!pid || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/* 端口上那个进程是不是我们的网关 */
function ping(port, timeout = 900) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/admin/api/ping', timeout },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          try {
            const data = JSON.parse(body);
            resolve(data && data.app === 'modelgate' ? data : null);
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
  });
}

/* 扫一段端口，找已经在跑的网关（桌面版启动时用来附着） */
export async function findRunning(ports = [], dataDir = '') {
  for (const port of ports) {
    const info = await ping(port);
    if (!info) continue;
    if (dataDir && info.data_dir && path.resolve(info.data_dir) !== path.resolve(dataDir)) continue;
    return { port, ...info };
  }
  return null;
}

/**
 * 抢数据目录的锁。返回 { ok: true } 表示可以继续启动监听；
 * 返回 { ok: false, existing } 表示已有网关在跑，本进程应该退出。
 */
export async function acquireInstance(dataDir, port, version) {
  const file = lockPath(dataDir);
  const prev = readLock(file);
  if (prev && prev.pid && prev.pid !== process.pid && alive(prev.pid)) {
    const info = await ping(prev.port);
    if (info) return { ok: false, existing: { pid: prev.pid, port: prev.port, version: info.version } };
  }
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, port, version, started_at: new Date().toISOString() }), {
      mode: 0o600,
    });
  } catch (err) {
    console.error('[gateway] 写实例锁失败（不影响运行）', err.message);
  }

  const release = () => {
    try {
      const cur = readLock(file);
      if (cur && cur.pid === process.pid) fs.rmSync(file, { force: true });
    } catch {
      /* 退出路径上别再抛错 */
    }
  };
  return { ok: true, release };
}
