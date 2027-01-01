import { Readable } from 'node:stream';
import { kindLabel } from './model-kind.js';
import { q, getOss } from './db.js';
import { decrypt, hashApiKey } from './crypto.js';
import { readBody, sendJson, fail, clientIp } from './http.js';
import { resolveUrl } from './admin.js';
import { transferUrl } from './oss.js';
import { costOf, createTask, pickMediaUrl } from './media.js';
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
  if (Number(row.quota_amount) > 0 && Number(row.used_amount || 0) >= Number(row.quota_amount)) {
    return { error: { status: 429, message: 'API Key 金额额度已用完', code: 'quota_amount_exceeded' } };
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
              p.allow_metadata, p.protocol
         FROM models m JOIN providers p ON p.id = m.provider_id
        WHERE (m.alias = ? OR m.upstream_name = ?)`,
      name,
      name,
    ) || null
  );
}

/* ---------- 备用通道 ---------- */

/* 主通道后面挂的备用链：数组顺序就是切换顺序，通道停用/删掉的会在这里被跳过 */
export function parseFailover(text) {
  try {
    const list = JSON.parse(text || '[]');
    return Array.isArray(list) ? list.filter((e) => e && e.provider_id) : [];
  } catch {
    return [];
  }
}

export function candidatesFor(model) {
  const chain = [
    {
      provider_id: model.provider_id,
      provider_name: model.provider_name,
      base_url: model.base_url,
      api_key_enc: model.api_key_enc,
      auth_style: model.auth_style,
      auth_header: model.auth_header,
      extra_headers: model.extra_headers,
      timeout_ms: model.timeout_ms,
      provider_enabled: model.provider_enabled,
      allow_metadata: model.allow_metadata,
      protocol: model.protocol,
      upstream_name: model.upstream_name,
      role: 'primary',
    },
  ];
  for (const entry of parseFailover(model.failover)) {
    const p = q.get('SELECT * FROM providers WHERE id = ?', entry.provider_id);
    if (!p || !p.enabled) continue;
    /* 同一条通道不参与切流：主通道失败时它大概率也失败，而且容易配成自环 */
    if (p.id === model.provider_id) continue;
    chain.push({
      provider_id: p.id,
      provider_name: p.name,
      base_url: p.base_url,
      api_key_enc: p.api_key_enc,
      auth_style: p.auth_style,
      auth_header: p.auth_header,
      extra_headers: p.extra_headers,
      timeout_ms: p.timeout_ms,
      provider_enabled: p.enabled,
      allow_metadata: p.allow_metadata,
      protocol: p.protocol,
      upstream_name: entry.upstream_name || model.upstream_name,
      role: 'backup',
    });
  }
  return chain;
}

/* ---------- 上游原生协议：百炼 Qwen-Image ---------- */

/* 百炼的文生图不在 OpenAI 兼容层里：兼容模式 /images/generations 对它直接 404，
   必须打原生多模态端点，由网关把 OpenAI 请求翻译过去、再把结果翻译回来 */
function dashscopeImageUrl(baseUrl) {
  try {
    return `${new URL(baseUrl).origin}/api/v1/services/aigc/multimodal-generation/generation`;
  } catch {
    return '';
  }
}

function dashscopeImageBody(payload, upstreamName) {
  const text = String(payload.prompt ?? payload.input?.prompt ?? '').trim();
  const content = [{ text }];
  /* 参考图：OpenAI 用 image / image2 / image3 数组，百炼是 content 里并列的 image 项 */
  const refs = [payload.image, payload.image2, payload.image3]
    .flatMap((v) => (Array.isArray(v) ? v : [v]))
    .filter((v) => typeof v === 'string' && v.trim());
  for (const ref of refs) content.push({ image: ref });

  const params = {};
  if (payload.size) params.size = String(payload.size).replace(/[x×]/g, '*');
  if (payload.n) params.n = Number(payload.n) || 1;
  if (payload.negative_prompt) params.negative_prompt = String(payload.negative_prompt);
  if (payload.seed !== undefined) params.seed = Number(payload.seed);
  if (payload.prompt_extend !== undefined) params.prompt_extend = Boolean(payload.prompt_extend);
  if (payload.watermark !== undefined) params.watermark = Boolean(payload.watermark);

  return {
    model: upstreamName,
    input: { messages: [{ role: 'user', content }] },
    parameters: params,
  };
}

/* 把百炼的返回翻成 OpenAI 图像格式；异步任务（task_id）原样交代清楚，别假装有图 */
function dashscopeImageToOpenAI(json) {
  const output = json?.output || {};
  if (output.task_id) {
    return {
      created: Math.floor(Date.now() / 1000),
      object: 'image.generation.task',
      task_id: output.task_id,
      status: output.task_status || 'PENDING',
      data: [],
      note: '这是百炼的异步任务模型：结果为 task_id，需要到上游 /api/v1/tasks/{task_id} 轮询取图',
    };
  }
  const items = [];
  for (const choice of output.choices || []) {
    for (const part of choice?.message?.content || []) {
      if (part && part.type === 'image' && part.image) items.push({ url: part.image });
    }
  }
  if (!items.length) return null;
  return { created: Math.floor(Date.now() / 1000), data: items };
}

/* 这些状态说明「这台上游现在指望不上」，而不是「请求本身写错了」：值得换备用再试一次 */
const FAILOVER_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);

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
                         prompt_tokens, completion_tokens, total_tokens, ip, error, detail, usage_estimated, cost)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      Number(entry.cost) || 0,
    );
  } catch (err) {
    console.error('[log] 写入失败', err?.message);
  }
}

/* 图像 / 视频响应留档：有产物就直接成功，给了任务 id 就记成待查询 */
function mediaKindOf(model, suffix) {
  if (model.kind === 'image' || /^images?\b/.test(suffix)) return 'image';
  if (model.kind === 'video' || /^(videos?|contents)\b/.test(suffix)) return 'video';
  return '';
}

function recordMediaTask({ model, provider, suffix, json, prompt, keyName, started, source = 'api' }) {
  try {
    const kind = mediaKindOf(model, suffix);
    if (!kind) return;
    const mediaUrl = pickMediaUrl(json);
    const upstreamId = json?.id || json?.task_id || json?.data?.id || json?.task?.id || '';
    const base = {
      kind,
      model: model.alias,
      upstream_name: provider.upstream_name,
      provider_id: provider.provider_id,
      provider_name: provider.provider_name,
      key_name: keyName,
      source,
      latency_ms: Date.now() - started,
      prompt,
      meta: { suffix },
    };
    if (mediaUrl) {
      createTask({ ...base, status: 'success', status_text: String(json?.status || ''), media_url: mediaUrl });
    } else if (upstreamId) {
      createTask({
        ...base,
        status: 'queued',
        status_text: String(json?.status || ''),
        upstream_id: String(upstreamId),
        poll_suffix: `${suffix}/${upstreamId}`,
      });
    }
  } catch (err) {
    console.error('[task] 留档失败', err?.message);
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

/* 额度扣减：条件 UPDATE 保证「检查 + 累加」是一条原子语句，并发不会一起越过额度线；
   token 与金额两条额度线同时记，任一条越线就不落账并把缓存打到上限 */
function addUsage(key, total, cost = 0) {
  const amount = Number(cost) || 0;
  if (!key || (!total && !amount)) return;
  try {
    const res = q.run(
      `UPDATE api_keys SET used_tokens = used_tokens + ?, used_amount = used_amount + ?, last_used_at = ?
        WHERE id = ?
          AND (quota_tokens = 0 OR used_tokens + ? <= quota_tokens)
          AND (quota_amount = 0 OR used_amount + ? <= quota_amount)`,
      total,
      amount,
      Date.now(),
      key.id,
      total,
      amount,
    );
    const cached = key.__hash ? getCachedKey(key.__hash) : null;
    if (cached) {
      if (res.changes === 0) {
        if (Number(cached.quota_tokens) > 0) cached.used_tokens = Number(cached.quota_tokens);
        if (Number(cached.quota_amount) > 0) cached.used_amount = Number(cached.quota_amount);
      } else {
        cached.used_tokens = Number(cached.used_tokens || 0) + total;
        cached.used_amount = Number(cached.used_amount || 0) + amount;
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

    if (!model) {
      return gatewayError(res, 400, '该接口需要在请求体里带 model 字段，或先在该网关登记模型', 'model_required', 'invalid_request_error');
    }

    const query = new URL(req.url, 'http://localhost').search;
    const wantStream = Boolean(payload.stream);
    const chain = candidatesFor(model);

    /* 主通道失败就顺着备用链往下试：只在「还没往外写任何字节」时切换，
       客户端已收到的内容不会被打断，也不会收到两份回答 */
    let provider = null;
    let upstream = null;
    let url = '';
    let nativeImageHit = false;
    let lastError = null;
    const attempts = [];

    for (let i = 0; i < chain.length; i += 1) {
      const cand = chain[i];
      const target = resolveUrl(cand.base_url, suffix) + query;
      const blocked = blockedHostReason(target);
      if (blocked && !cand.allow_metadata) {
        lastError = { status: 403, code: 'upstream_blocked', message: `已拦截指向 ${blocked} 的上游请求；确实要访问可在通道设置里显式放行` };
        attempts.push({ provider: cand.provider_name, error: `拦截：${blocked}` });
        continue;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), cand.timeout_ms || 120000);
      const nativeImage = cand.protocol === 'dashscope-image' && /(^|\/)images\/generations$/.test(suffix);
      const bodyBuf = Buffer.from(JSON.stringify(nativeImage ? dashscopeImageBody(payload, cand.upstream_name) : { ...payload, model: cand.upstream_name }));
      try {
        const resp = await fetch(nativeImage ? dashscopeImageUrl(cand.base_url) : target, {
          method: req.method,
          headers: upstreamHeaders(cand, { Accept: req.headers.accept || 'application/json' }),
          body: bodyBuf,
          signal: controller.signal,
        });
        clearTimeout(timer);
        /* 上游「现在不行」而不是「这次请求写错了」：换下一条再试 */
        if (!resp.ok && FAILOVER_STATUS.has(resp.status) && i < chain.length - 1) {
          const text = await resp.text().catch(() => '');
          attempts.push({ provider: cand.provider_name, status: resp.status, error: text.slice(0, 160) });
          lastError = {
            status: resp.status,
            code: resp.status === 429 ? 'upstream_rate_limited' : 'upstream_unavailable',
            message: `上游 ${cand.provider_name} 返回 ${resp.status}${text ? `：${text.slice(0, 200)}` : ''}`,
            text,
            contentType: resp.headers.get('content-type') || 'application/json',
          };
          continue;
        }
        provider = cand;
        upstream = resp;
        url = nativeImage ? dashscopeImageUrl(cand.base_url) : target;
        nativeImageHit = nativeImage;
        break;
      } catch (err) {
        clearTimeout(timer);
        const aborted = err?.name === 'AbortError' || err?.name === 'TimeoutError';
        const message = aborted
          ? `上游 ${cand.provider_name} 超时（${Math.round((cand.timeout_ms || 120000) / 1000)}s）`
          : `连不上上游 ${cand.provider_name}：${err?.message || err}`;
        attempts.push({ provider: cand.provider_name, error: message });
        lastError = { status: 502, code: aborted ? 'upstream_timeout' : 'upstream_unreachable', message, unreachable: true };
      }
    }

    const attemptNote = attempts.length ? `尝试：${attempts.map((a) => (a.status ? `${a.provider} ${a.status}` : a.provider)).join(' → ')}` : '';

    if (!upstream) {
      const status = lastError?.status || 502;
      writeLog({
        key_id: auth.key.id,
        key_name: auth.key.name,
        provider_id: model.provider_id,
        provider_name: attempts[0]?.provider || model.provider_name,
        model: model.alias,
        kind: model.kind,
        status,
        latency_ms: Date.now() - started,
        ip: clientIp(req),
        error: lastError?.message || '上游不可用',
        detail: attemptNote,
      });
      return gatewayError(res, status, lastError?.message || '上游不可用', lastError?.code || 'upstream_unreachable');
    }

    /* 切过通道就在记账里留痕：日志里能看到「本来打谁、最后落在谁」 */
    const switched = provider.provider_id !== model.provider_id;
    const detailNote = [sanitizeUrl(url), switched ? `已切换到备用通道 ${provider.provider_name}` : '', attemptNote]
      .filter(Boolean)
      .join(' | ');

    const contentType = upstream.headers.get('content-type') || 'application/json';

    /* 失败：把上游错误原样交回去，同时记账 */
    if (!upstream.ok) {
      const text = await upstream.text().catch(() => '');
      writeLog({
        key_id: auth.key.id,
        key_name: auth.key.name,
        provider_id: provider.provider_id,
        provider_name: provider.provider_name,
        model: model.alias,
        kind: model.kind,
        status: upstream.status,
        latency_ms: Date.now() - started,
        ip: clientIp(req),
        error: text.slice(0, 500),
        detail: detailNote,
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
        /* 走的是百炼原生图像协议：先把返回翻成 OpenAI 图像格式，后面的转存/留档才有 data 可用 */
        if (nativeImageHit) {
          const converted = dashscopeImageToOpenAI(json);
          if (converted) {
            for (const k of Object.keys(json)) delete json[k];
            Object.assign(json, converted);
            text = JSON.stringify(json);
          }
        }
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
        if (nativeImageHit) text = JSON.stringify(json);
        /* 图像 / 视频：产物和异步任务都留一条档，任务页能直接看到图和片 */
        recordMediaTask({ model, provider, suffix, json, prompt: payload.prompt, keyName: auth.key.name, started });
      } catch {
        /* 上游返回的不是 JSON，按原文透传 */
      }
      const cost = costOf(model, usage.prompt, usage.completion);
      writeLog({
        key_id: auth.key.id,
        key_name: auth.key.name,
        provider_id: provider.provider_id,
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
        cost,
        detail: detailNote,
      });
      addUsage(auth.key, usage.total || 1, cost);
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
      const cost = costOf(model, usage.prompt, usage.completion);
      writeLog({
        key_id: auth.key.id,
        key_name: auth.key.name,
        provider_id: provider.provider_id,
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
        cost,
        detail: detailNote,
      });
      addUsage(auth.key, usage.total || 1, cost);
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
          provider_id: provider.provider_id,
          provider_name: provider.provider_name,
          model: model.alias,
          kind: model.kind,
          status: 499,
          latency_ms: Date.now() - started,
          total_tokens: 0,
          ip: clientIp(req),
          error: '客户端提前断开',
          detail: detailNote,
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
