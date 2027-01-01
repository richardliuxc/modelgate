import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { PORT, HOST, DATA_DIR, VERSION, IS_LOOPBACK } from './config.js';
import { ensureInit, q, getSetting, getRetention, applyLogRetention } from './db.js';
import { createRouter, sendJson, fail, serveStatic } from './http.js';
import { registerAdmin } from './admin.js';
import { registerGateway } from './gateway.js';
import { warmUpdateCache } from './update.js';
import { acquireInstance } from './instance.js';
import { healAutostart } from './autostart.js';

/* 首次启动：生成管理密码，落在 data/.admin-pass，只在控制台提示一次 */
const passFile = path.join(DATA_DIR, '.admin-pass');
let initialPassword = '';
if (!fs.existsSync(passFile)) {
  initialPassword = crypto.randomBytes(6).toString('base64url');
  fs.writeFileSync(passFile, initialPassword, { mode: 0o600 });
  ensureInit(initialPassword);
} else {
  ensureInit(fs.readFileSync(passFile, 'utf8').trim());
}

const router = createRouter();
/* 启动后静默查一次新版本，用户打开控制台时结果已经在缓存里 */
warmUpdateCache();
registerAdmin(router);
registerGateway(router);

router.get('/admin/api/health', (req, res) =>
  ok(res, { status: 'ok', version: VERSION, uptime: Math.round(process.uptime()), name: getSetting('gateway_name', 'ModelGate') }),
);

/* 端口探测用：不需要登录，只回「这是哪个网关、跑在哪个端口、数据目录在哪」 */
router.get('/admin/api/ping', (req, res) =>
  ok(res, { app: 'modelgate', version: VERSION, port: PORT, host: HOST, loopback: IS_LOOPBACK, data_dir: DATA_DIR, uptime: Math.round(process.uptime()) }),
);

function ok(res, data) {
  sendJson(res, 200, { ok: true, ...data });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  /* 对外 API 的 CORS：浏览器端也能直连网关 */
  if (pathname.startsWith('/v1/')) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-API-Key');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }
  }

  const route = router.match(req.method, pathname);
  if (route) {
    try {
      req.params = route.params || {};
      await route.handler(req, res, req.params);
    } catch (err) {
      console.error('[route]', req.method, pathname, err);
      if (!res.headersSent) {
        fail(res, err.status || 500, err.message || '服务器内部错误');
      } else {
        res.end();
      }
    }
    return;
  }

  if (pathname.startsWith('/admin/api/') || pathname.startsWith('/v1/')) {
    return fail(res, 404, '接口不存在');
  }

  if (!serveStatic(req, res, pathname)) {
    fail(res, 404, '页面不存在');
  }
});

server.headersTimeout = 0;
server.requestTimeout = 0;

/* 日志保留：启动时清一次，之后每 6 小时清一次 */
function runRetention() {
  try {
    const { days, rows } = getRetention();
    if (!days && !rows) return;
    const removed = applyLogRetention();
    if (removed) console.log(`[gateway] 日志保留策略已清理 ${removed} 条历史记录`);
  } catch (err) {
    console.error('[gateway] 日志清理失败', err.message);
  }
}
runRetention();
setInterval(runRetention, 6 * 60 * 60 * 1000).unref();

/* 桌面版被移动位置后，把开机自启项指向新路径（用户没开自启就不动它） */
if (process.env.MODELGATE_DESKTOP === '1') {
  try {
    const healed = healAutostart();
    if (healed.changed) console.log(`[gateway] 开机自启项已修正到 ${healed.target}`);
  } catch (err) {
    console.error('[gateway] 自启项检查失败', err.message);
  }
}

/* 同一份数据只允许一个网关进程写；撞上了就把已有地址交代清楚、自己退出 */
const instance = await acquireInstance(DATA_DIR, PORT, VERSION);
if (!instance.ok) {
  const busy = instance.existing || {};
  console.log(`已有网关在跑：http://127.0.0.1:${busy.port}（v${busy.version}），本实例不再监听，也不会动数据。`);
  console.log(`MODELGATE_EXISTING PORT=${busy.port}`);
  process.exit(0);
}

server.listen(PORT, HOST, () => {
  console.log(`ModelGate ${VERSION} 已启动  http://${IS_LOOPBACK ? '127.0.0.1' : HOST}:${PORT}`);
  if (!IS_LOOPBACK) {
    console.log('────────────────────────────────────────');
    console.log(`注意：正在监听 ${HOST}，管理端将可从网络访问。`);
    console.log('请务必确认已设置强密码，并用反向代理 + HTTPS 只暴露 /v1/ 接口。');
    console.log('────────────────────────────────────────');
  }
  console.log(`SQLite: ${path.join(DATA_DIR, 'gateway.db')}`);  if (initialPassword) {
    console.log('────────────────────────────────────────');
    console.log(`首次启动，管理密码：${initialPassword}`);
    console.log(`已保存到 ${passFile}（可在控制台里改）`);
    console.log('────────────────────────────────────────');
  }
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(`收到 ${sig}，关闭网关`);
    instance.release?.();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
process.on('exit', () => instance.release?.());
