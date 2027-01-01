import { Readable } from 'node:stream';
import { kindLabel } from './model-kind.js';
import { q, getOss } from './db.js';
import { decrypt, hashApiKey } from './crypto.js';
import { readBody, sendJson, fail, clientIp } from './http.js';
import { resolveUrl } from './admin.js';
import { transferUrl } from './oss.js';
import { getCachedKey, putCachedKey } from './key-cache.js';

/* 请求体上限按端点分档：护栏是「一个进程别被单个大请求顶爆内存」，
   所以聊天类给 8MB，图片/音频/视频类给 32MB（base64 素材本来就大），其余 4MB。 */
function bodyLimitFor(suffix) {
  if (/^(chat\/completions|responses|completions|embeddings|messages)/.test(suffix)) return 8 * 1024 * 1024;
  if (/^(images|image|audio|videos|video|music|files)/.test(suffix)) return 32 * 1024 * 1024;
  return 4 * 1024 * 1024;
}

/* 上游地址体检：自用环境常见「上游就在本机/局域网」（ollama、one-api、自建中转），
   所以 loopback 与私网一律放行；只默认拦掉云元数据段和保留段，通道里可显式放行。 */
const BLOCKED_HOSTS = [
  [/^169\.254\./, '169.254.0.0/16 云元数据地址段'],
  [/^0\./, '0.0.0.0/8 保留地址段'],
];

function blockedHostReason(url) {
  let host = '';
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return '上游地址不是合法 URL';
  }
  for (const [pattern, label] of BLOCKED_HOSTS) {
    if (pattern.test(host)) return label;
  }
  return '';
}

/* ---------- 限流（进程内） ---------- */

const rpmBuckets = new Map();

function hitRpm(keyId, rpm) {
  if (!rpm) return { ok: true };
  const now = Date.now();
  const bucket = (rpmBuckets.get(keyId) || []).filter((t) => now - t < 60_000);
  if (bucket.length >= rpm) {
    rpmBuckets.set(keyId, bucket);
    return { ok: false, retryAfter: Math.ceil((60_000 - (now - bucket[0])) / 1000) };
  }
  bucket.push(now);
  rpmBuckets.set(keyId, bucket);
  return { ok: true };
}

/* ---------- 鉴权 ---------- */

/* Key 行缓存：每个请求都要按 key_hash 查一次库，长连接一多就是纯开销。
   缓存 10 秒；管理端改 Key 时清缓存，不必等 TTL。 */

function lookupKey(hash) {
  const cached = getCachedKey(hash);
  if (cached) return cached;
  const row = q.get('SELECT * FROM api_keys WHERE key_hash = ?', hash) || null;
  putCachedKey(hash, row);
  return row;
}

function bearerToken(req) {
  const raw = req.headers.authorization || '';
  if (raw.toLowerCase().startsWith('bearer ')) return raw.slice(7).trim();
  return req.headers['x-api-key'] ? String(req.headers['x-api-key']).trim() : '';
}

function authenticate(req) {
  const token = bearerToken(req);
  if (!token) return { error: { status: 401, message: '缺少 API Key（Authorization: Bearer sk-gw-…）', code: 'missing_key' } };
  const hash = hashApiKey(token);
  const row = lookupKey(hash);
  if (!row) return { error: { status: 401, message: 'API Key 无效', code: 'invalid_key' } };
  if (!row.enabled) return { error: { status: 403, message: 'API Key 已停用', code: 'key_disabled' } };
  if (row.expires_at && row.expires_at < Date.now()) {
    return { error: { status: 403, message: 'API Key 已过期', code: 'key_expired' } };
  }
  if (row.quota_tokens && row.used_tokens >= row.quota_tokens) {
    return { error: { status: 429, message: 'API Key 额度已用完', code: 'quota_exceeded' } };
  }
  const limited = hitRpm(row.id, row.rpm);
  if (!limited.ok) {
    return { error: { status: 429, message: `请求过快，${limited.retryAfter} 秒后重试`, code: 'rate_limited' } };
  }
  /* 把命中的 hash 挂在行上，额度回写缓存时不用再把明文 Key 传一圈 */
  row.__hash = hash;
  return { key: row, allowed: safeArr(row.allowed) };
}

function safeArr(text) {
  try {
    const v = JSON.parse(text);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/* ---------- 模型解析 ---------- */

function findModel(name) {
  if (!name) return null;
  return (
    q.get(
      `SELECT m.*, p.name AS provider_name, p.base_url, p.api_key_enc, p.auth_style, p.auth_header,
              p.extra_headers, p.timeout_ms, p.enabled AS provider_enabled, p.id AS provider_id,
              p.allow_metadata
         FROM models m JOIN providers p ON p.id = m.provider_id
        WHERE (m.alias = ? OR m.upstream_name = ?)`,
      name,
      name,
    ) || null
  );
}

function gatewayError(res, status, message, code, type = 'gateway_error') {
  sendJson(res, status, { error: { message, type, code } });
}

/* ---------- 上游请求 ---------- */

function upstreamHeaders(provider, extra = {}) {
  const key = decrypt(provider.api_key_enc);
  const headers = { 'Content-Type': 'application/json' };
  if (provider.auth_style === 'header' && provider.auth_header) {
    headers[provider.auth_header] = key;
  } else if (key) {
    headers.Authorization = `Bearer ${key}`;
  }
  if (!provider.auth_style || provider.auth_style !== 'header') {
    // 保留自定义头
  }
  try {
    const custom = JSON.parse(provider.extra_headers || '{}');
    for (const [k, v] of Object.entries(custom)) headers[k] = String(v);
  } catch {
    /* ignore */
  }
  return { ...headers, ...extra };
}

function writeLog(entry) {
  try {
    q.run(
      `INSERT INTO logs (ts, key_id, key_name, provider_id, provider_name, model, kind, status, latency_ms,
                         prompt_tokens, completion_tokens, total_tokens, ip, error, detail, usage_estimated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      Date.now(),
      entry.key_id || null,
      entry.key_name || null,
      entry.provider_id || null,
      entry.provider_name || null,
      entry.model || null,
      entry.kind || null,
      entry.status || 0,
      Math.round(entry.latency_ms || 0),
      entry.prompt_tokens || 0,
      entry.completion_tokens || 0,
      entry.total_tokens || 0,
      entry.ip || null,
      entry.error || null,
      entry.detail ? String(entry.detail).slice(0, 2000) : null,
      entry.usage_estimated ? 1 : 0,
    );
  } catch (err) {
    console.error('[log] 写入失败', err?.message);
  }
}

/* 落库的 URL 做脱敏：路径和错误摘要留着排查用，query 里的凭据类参数一律抹掉 */
const SECRET_QUERY = /^(key|api_key|apikey|access_token|token|secret|password|sig|signature|key_id)$/i;

export function sanitizeUrl(raw) {
  try {
    const url = new URL(String(raw));
    for (const name of [...url.searchParams.keys()]) {
      if (SECRET_QUERY.test(name)) url.searchParams.set(name, '***');
    }
    return url.toString();
  } catch {
    return String(raw || '');
  }
}

/* 额度扣减：条件 UPDATE 保证「检查 + 累加」是一条原子语句，并发不会一起越过额度线 */
function addUsage(key, total) {
  if (!key || !total) return;
  try {
    const res = q.run(
      `UPDATE api_keys SET used_tokens = used_tokens + ?, last_used_at = ?
        WHERE id = ? AND (quota_tokens = 0 OR used_tokens + ? <= quota_tokens)`,
      total,
      Date.now(),
      key.id,
      total,
    );
    const cached = key.__hash ? getCachedKey(key.__hash) : null;
    if (cached) {
      if (res.changes === 0 && Number(cached.quota_tokens) > 0) {
        /* 这一笔已经超出额度、没记进去：把缓存打到额度上限，下一次直接 429，
           而不是让调用方一直「成功」而账上永远不涨 */
        cached.used_tokens = Number(cached.quota_tokens);
      } else {
        cached.used_tokens = Number(cached.used_tokens || 0) + total;
      }
    }
  } catch (err) {
    console.error('[usage] 累加失败', err?.message);
  }
}

/* 从 SSE 文本里抠 usage */
function scanUsage(text) {
  const matches = [...text.matchAll(/"usage"\s*:\s*\{[^}]*\}/g)];
  if (!matches.length) return null;
  const raw = matches[matches.length - 1][0];
  const pick = (field) => Number((new RegExp(`"${field}"\\s*:\\s*(\\d+)`).exec(raw) || [])[1] || 0);
  const prompt = pick('prompt_tokens');
  const completion = pick('completion_tokens');
  const total = pick('total_tokens') || prompt + completion;
  return { prompt, completion, total };
}

const KIND_ENTRY = {
  image: '/v1/images/generations',
  video: '各家的视频任务接口（如 /v1/videos）',
  embedding: '/v1/embeddings',
  audio: '/v1/audio/speech',
  rerank: '上游自己的重排接口',
};

export function registerGateway(router) {
  /* 模型清单 */
  router.get('/v1/models', (req, res) => {
    const auth = authenticate(req);
    if (auth.error) return gatewayError(res, auth.error.status, auth.error.message, auth.error.code, 'auth_error');
    const rows = q.all(
      `SELECT m.alias, m.upstream_name, m.kind, m.created_at, p.name AS provider_name
         FROM models m JOIN providers p ON p.id = m.provider_id
        WHERE m.enabled = 1 AND p.enabled = 1 ORDER BY m.alias`,
    );
    const list = rows
      .filter((r) => !auth.allowed.length || auth.allowed.includes(r.alias))
      .map((r) => ({
        id: r.alias,
        object: 'model',
        created: Math.floor((r.created_at || Date.now()) / 1000),
        owned_by: r.provider_name,
        kind: r.kind,
      }));
    sendJson(res, 200, { object: 'list', data: list });
  });

  /* 通用代理入口 */
  const proxy = async (req, res, pathname) => {
    const started = Date.now();
    const auth = authenticate(req);
    if (auth.error) return gatewayError(res, auth.error.status, auth.error.message, auth.error.code, 'auth_error');

    let raw;
    const suffixForLimit = pathname.replace(/^\/+/, '').replace(/^v1\//, '');
    try {
      raw = await readBody(req, bodyLimitFor(suffixForLimit));
    } catch (err) {
      return gatewayError(res, 413, err.message, 'body_too_large');
    }

    let payload = {};
    try {
      payload = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    } catch {
      return gatewayError(res, 400, '请求体不是合法 JSON', 'invalid_json', 'invalid_request_error');
    }

    const suffix = pathname.replace(/^\/+/, '').replace(/^v1\//, '');
    const model = findModel(payload.model);
    const viaSuffix = /(^|\/)chat\/completions$/.test(suffix) || /(^|\/)responses$/.test(suffix);
    const isChatLike = viaSuffix || suffix === 'embeddings';

    if (!model && isChatLike) {
      return gatewayError(res, 404, `模型 ${payload.model || '（未指定）'} 不存在或未启用`, 'model_not_found', 'invalid_request_error');
    }
    if (model) {
      if (!model.enabled) return gatewayError(res, 403, `模型 ${payload.model} 已停用`, 'model_disabled', 'invalid_request_error');
      if (!model.provider_enabled) return gatewayError(res, 503, `模型 ${payload.model} 的上游通道已停用`, 'provider_disabled');
      if (auth.allowed.length && !auth.allowed.includes(model.alias)) {
        return gatewayError(res, 403, `当前 API Key 无权使用模型 ${model.alias}`, 'model_forbidden', 'permission_error');
      }
      /* 类型对不上就直接说清楚，别把上游一句 400 丢给调用方 */
      if ((viaSuffix || suffix === 'embeddings') && model.kind !== 'chat' && !(suffix === 'embeddings' && model.kind === 'embedding')) {
        const entry = KIND_ENTRY[model.kind] || '对应的专用接口';
        return gatewayError(
          res,
          400,
          `模型 ${model.alias} 在模型库里的类型是「${kindLabel(model.kind)}」，要走 ${entry}，不能用 ${suffix} 调用。` +
            '如果上游确实支持用这个接口，把「模型库」里该模型的类型改回「对话」即可。',
          'model_kind_mismatch',
          'invalid_request_error',
        );
      }
      if (payload.model !== model.upstream_name) payload.model = model.upstream_name;
    }

    const provider = model
      ? {
          ...model,
          id: model.provider_id,
        }
      : null;

    if (!provider) {
      return gatewayError(res, 400, '该接口需要在请求体里带 model 字段，或先在该网关登记模型', 'model_required', 'invalid_request_error');
    }

    const query = new URL(req.url, 'http://localhost').search;
    const url = resolveUrl(provider.base_url, suffix) + query;
    const blocked = blockedHostReason(url);
    if (blocked && !provider.allow_metadata) {
      return gatewayError(
        res,
        403,
        `已拦截指向 ${blocked} 的上游请求；确实要访问可在通道设置里显式放行`,
        'upstream_blocked',
        'invalid_request_error',
      );
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), provider.timeout_ms || 120000);
    const wantStream = Boolean(payload.stream);

    let upstream;
    try {
      upstream = await fetch(url, {
        method: req.method,
        headers: upstreamHeaders(provider, { Accept: req.headers.accept || 'application/json' }),
        body: raw.length ? raw : undefined,
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      const aborted = err?.name === 'AbortError' || err?.name === 'TimeoutError';
      const message = aborted ? `上游超时（${Math.round((provider.timeout_ms || 120000) / 1000)}s）` : `连不上上游：${err?.message || err}`;
      writeLog({
        key_id: auth.key.id,
        key_name: auth.key.name,
        provider_id: provider.id,
        provider_name: provider.provider_name,
        model: model.alias,
        kind: model.kind,
        status: 502,
        latency_ms: Date.now() - started,
        ip: clientIp(req),
        error: message,
        detail: sanitizeUrl(url),
      });
      return gatewayError(res, 502, message, aborted ? 'upstream_timeout' : 'upstream_unreachable');
    }
    clearTimeout(timer);

    const contentType = upstream.headers.get('content-type') || 'application/json';

    /* 失败：把上游错误原样交回去，同时记账 */
    if (!upstream.ok) {
      const text = await upstream.text().catch(() => '');
      writeLog({
        key_id: auth.key.id,
        key_name: auth.key.name,
        provider_id: provider.id,
        provider_name: provider.provider_name,
        model: model.alias,
        kind: model.kind,
        status: upstream.status,
        latency_ms: Date.now() - started,
        ip: clientIp(req),
        error: text.slice(0, 500),
        detail: sanitizeUrl(url),
      });
      res.writeHead(upstream.status, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
      return res.end(text);
    }

    /* 非流式 JSON：解析 usage 并（可选）转存媒体 */
    if (!wantStream && contentType.includes('application/json')) {
      let text = await upstream.text();
      let usage = { prompt: 0, completion: 0, total: 0, estimated: true };
      try {
        const json = JSON.parse(text);
        if (json.usage) {
          usage = {
            prompt: Number(json.usage.prompt_tokens || json.usage.input_tokens || 0),
            completion: Number(json.usage.completion_tokens || json.usage.output_tokens || 0),
            total: Number(json.usage.total_tokens || 0),
            estimated: false,
          };
          if (!usage.total) usage.total = usage.prompt + usage.completion;
        }
        const oss = getOss();
        if (oss.enabled && oss.auto_transfer && Array.isArray(json.data)) {
          for (const item of json.data) {
            const url = item.url || item.image_url?.url;
            if (url && /^https?:\/\//.test(url)) {
              try {
                const stored = await transferUrl(oss, url, oss.prefix || 'gateway/', 8000);
                if (item.url) item.url = stored;
                if (item.image_url?.url) item.image_url.url = stored;
              } catch (err) {
                console.error('[oss] 转存失败', err?.message);
              }
            }
          }
          text = JSON.stringify(json);
        }
      } catch {
        /* 上游返回的不是 JSON，按原文透传 */
      }
      writeLog({
        key_id: auth.key.id,
        key_name: auth.key.name,
        provider_id: provider.id,
        provider_name: provider.provider_name,
        model: model.alias,
        kind: model.kind,
        status: upstream.status,
        latency_ms: Date.now() - started,
        prompt_tokens: usage.prompt,
        completion_tokens: usage.completion,
        total_tokens: usage.total,
        ip: clientIp(req),
        usage_estimated: usage.estimated,
        detail: sanitizeUrl(url),
      });
      addUsage(auth.key, usage.total || 1);
      res.writeHead(upstream.status, {
        'Content-Type': contentType,
        'Cache-Control': 'no-store',
      });
      return res.end(text);
    }

    /* 流式：逐块透传 + 尾部扫描 usage */
    res.writeHead(upstream.status, {
      'Content-Type': contentType || 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const decoder = new TextDecoder();
    let tail = '';
    let total = 0;
    let closed = false;
    let ended = false;
    const body = Readable.fromWeb(upstream.body);
    /* 背压：客户端读得慢就暂停上游，drain 了再续，别把整段回答堆在进程内存里 */
    body.on('data', (chunk) => {
      if (closed) return;
      total += chunk.length;
      const text = decoder.decode(chunk, { stream: true });
      tail = (tail + text).slice(-8192);
      if (!res.write(chunk)) {
        body.pause();
        res.once('drain', () => {
          if (!closed) body.resume();
        });
      }
    });
    body.on('end', () => {
      ended = true;
      if (closed) return;
      const scanned = scanUsage(tail);
      const usage = scanned ? { ...scanned, estimated: false } : { prompt: 0, completion: 0, total: 0, estimated: true };
      writeLog({
        key_id: auth.key.id,
        key_name: auth.key.name,
        provider_id: provider.id,
        provider_name: provider.provider_name,
        model: model.alias,
        kind: model.kind,
        status: upstream.status,
        latency_ms: Date.now() - started,
        prompt_tokens: usage.prompt,
        completion_tokens: usage.completion,
        total_tokens: usage.total,
        ip: clientIp(req),
        usage_estimated: usage.estimated,
        detail: sanitizeUrl(url),
      });
      addUsage(auth.key, usage.total || 1);
      res.end();
    });
    body.on('error', (err) => {
      console.error('[stream] 中断', err?.message);
      if (!closed) res.end();
    });
    /* 客户端断开：停上游、清监听，别留半开流 */
    const cleanup = () => {
      if (closed) return;
      closed = true;
      body.removeAllListeners('data');
      body.destroy();
      /* 已经读到内容但没读完就断开，也记一条，便于排查「回答突然断了」 */
      if (!ended && total > 0) {
        writeLog({
          key_id: auth.key.id,
          key_name: auth.key.name,
          provider_id: provider.id,
          provider_name: provider.provider_name,
          model: model.alias,
          kind: model.kind,
          status: 499,
          latency_ms: Date.now() - started,
          total_tokens: 0,
          ip: clientIp(req),
          error: '客户端提前断开',
          detail: sanitizeUrl(url),
        });
      }
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  };

  router.post('/v1/chat/completions', (req, res) => proxy(req, res, 'chat/completions'));
  router.post('/v1/images/generations', (req, res) => proxy(req, res, 'images/generations'));
  router.post('/v1/embeddings', (req, res) => proxy(req, res, 'embeddings'));
  router.post('/v1/responses', (req, res) => proxy(req, res, 'responses'));
  router.post('/v1/audio/speech', (req, res) => proxy(req, res, 'audio/speech'));

  /* 其余 /v1/* 一律走通用代理（视频任务、文件、以及各家自定义端点） */
  router.post('/v1/:a', (req, res, params) => proxy(req, res, params.a));
  router.post('/v1/:a/:b', (req, res, params) => proxy(req, res, `${params.a}/${params.b}`));
  router.post('/v1/:a/:b/:c', (req, res, params) => proxy(req, res, `${params.a}/${params.b}/${params.c}`));
  router.get('/v1/:a/:b', (req, res, params) => {
    /* 视频任务查询这类 GET 也透传，但需带 model 查询参数才能定位通道 */
    return fail(res, 400, '该查询接口需要 model 参数，暂未开放 GET 透传', { hint: '视频任务状态请直接到上游查询' });
  });
}
