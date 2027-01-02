import { q, getSetting, setSetting, getOss, getGatewayMeta, DEFAULT_OSS, getRetention, DEFAULT_RETENTION, applyLogRetention } from './db.js';
import { encrypt, decrypt, verifyPassword, hashPassword, signSession, verifySession, generateApiKey, hashApiKey, maskKey, shortId } from './crypto.js';
import { readJson, readBody, ok, fail, parseCookies, clientIp, dayStart, localDate } from './http.js';
import { testOss } from './oss.js';
import { buildBackup, stageImport, dataDirInfo } from './backup.js';
import { decryptBackup, encryptBackup } from './backup-crypt.js';
import { fetchBalance } from './balance.js';
import { checkForUpdate } from './update.js';
import { autostartStatus, setAutostart } from './autostart.js';
import { clearKeyCache } from './key-cache.js';
import { dashscopeImageUrl, dashscopeImageBody, dashscopeImageToOpenAI, isNativeImage, upstreamErrorText } from './protocol.js';
import { VERSION } from './config.js';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { suggestKind, suggestKinds, MODEL_KINDS } from './model-kind.js';
import { createTask, getTask, refreshTask, storeTaskMedia, costOf, pickMediaUrl } from './media.js';

const COOKIE = 'gw_session';

/* ---------- 会话与登录节流 ---------- */

const loginAttempts = new Map(); // ip -> {count, until}

export function requireAdmin(req, res) {
  const token = parseCookies(req)[COOKIE];
  const session = verifySession(token);
  if (!session || session.role !== 'admin') {
    fail(res, 401, '未登录或会话已过期');
    return false;
  }
  return true;
}

function setHeaderSession(res, token) {
  res.setHeader('Set-Cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 12}`);
}

function setSessionCookie(res, token) {
  res.setHeader('Set-Cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 12}`);
}

/* ---------- 上游通道 ---------- */

const KINDS = new Set(MODEL_KINDS);
/* 通道自己的默认类型只有三种：它决定这个通道主要接什么活 */
const PROVIDER_KINDS = new Set(['chat', 'image', 'video']);

export function normalizeBase(url) {
  let base = String(url || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) base = 'https://' + base;
  return base;
}

/* 上游协议：默认 OpenAI 兼容；dashscope-image 表示图像要走百炼原生多模态端点 */
export const PROTOCOLS = new Set(['openai', 'dashscope-image']);

function normalizeProtocol(value) {
  const v = String(value || '').trim();
  return PROTOCOLS.has(v) ? v : 'openai';
}

export function resolveUrl(baseUrl, suffix) {
  const base = normalizeBase(baseUrl);
  const suffixClean = String(suffix || '').replace(/^\/+/, '');
  if (/\/(v\d+[a-z0-9.]*|api\/v\d+[a-z0-9.]*)$/i.test(base) || base.endsWith('#')) {
    return `${base.replace(/#$/, '')}/${suffixClean}`;
  }
  return `${base}/v1/${suffixClean}`;
}

function authHeaders(provider) {
  const key = decrypt(provider.api_key_enc);
  const headers = { 'Content-Type': 'application/json' };
  if (provider.auth_style === 'header' && provider.auth_header) {
    headers[provider.auth_header] = key;
  } else if (key) {
    headers.Authorization = `Bearer ${key}`;
  }
  try {
    const extra = JSON.parse(provider.extra_headers || '{}');
    for (const [k, v] of Object.entries(extra)) headers[k] = String(v);
  } catch {
    /* 忽略非法 JSON */
  }
  return headers;
}

function publicProvider(row, modelCount = 0) {
  const { api_key_enc, ...rest } = row;
  const key = decrypt(api_key_enc);
  return { ...rest, model_count: modelCount, key_masked: maskKey(key), has_key: Boolean(key) };
}

async function fetchRemoteModels(provider) {
  const url = resolveUrl(provider.base_url, 'models');
  const started = Date.now();
  let res;
  try {
    res = await fetch(url, {
      headers: authHeaders(provider),
      signal: AbortSignal.timeout(Math.min(provider.timeout_ms || 120000, 30000)),
    });
  } catch (err) {
    return { ok: false, latency: Date.now() - started, message: `连不上：${err?.message || err}`, url };
  }
  const latency = Date.now() - started;
  const text = await res.text();
  if (!res.ok) {
    return { ok: false, latency, status: res.status, url, message: `上游返回 ${res.status}：${truncate(text, 240)}` };
  }
  let list = [];
  try {
    const data = JSON.parse(text);
    const arr = data.data || data.models || data.body?.data || [];
    list = arr
      .map((m) => (typeof m === 'string' ? m : m.id || m.name || m.model))
      .filter(Boolean);
  } catch {
    return { ok: false, latency, url, message: '模型列表不是 JSON，确认 Base URL 是否正确' };
  }
  return { ok: true, latency, url, models: [...new Set(list)], message: `拉到 ${list.length} 个模型` };
}

function truncate(text, n) {
  const s = String(text || '').replace(/\s+/g, ' ');
  return s.length > n ? s.slice(0, n) + '…' : s;
}

/* 调试台记账只留「打到哪个地址」，query 里的凭据一律不带 */
function sanitizePath(raw) {
  try {
    const u = new URL(String(raw));
    return `${u.origin}${u.pathname}`;
  } catch {
    return String(raw || '');
  }
}

/* ---------- 路由 ---------- */

export function registerAdmin(router) {
  /* 登录 */
  router.post('/admin/api/login', async (req, res) => {
    const ip = clientIp(req);
    const attempt = loginAttempts.get(ip);
    if (attempt && attempt.until > Date.now()) {
      return fail(res, 429, `尝试过于频繁，请 ${Math.ceil((attempt.until - Date.now()) / 1000)} 秒后再试`);
    }
    let body;
    try {
      body = await readJson(req);
    } catch {
      return fail(res, 400, '请求格式错误');
    }
    const stored = getSetting('admin_password');
    if (!body.password || !verifyPassword(body.password, stored)) {
      const count = (attempt?.count || 0) + 1;
      loginAttempts.set(ip, { count, until: count >= 5 ? Date.now() + 60_000 : 0 });
      return fail(res, 401, '密码不正确');
    }
    loginAttempts.delete(ip);
    setSessionCookie(res, signSession({ role: 'admin', ip }));
    return ok(res, { authenticated: true });
  });

  router.post('/admin/api/setup', async (req, res) => {
    if (getSetting('setup_completed', false) === true) return fail(res, 403, '已经初始化过，请直接登录');
    const body = await readJson(req);
    const password = String(body.password || '');
    if (password.length < 6) return fail(res, 400, '密码至少 6 位');
    setSetting('admin_password', hashPassword(password));
    setSetting('setup_completed', true);
    setHeaderSession(res, signSession({ role: 'admin', ip: clientIp(req) }));
    return ok(res);
  });

  router.post('/admin/api/logout', (req, res) => {
    res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    return ok(res);
  });

  router.get('/admin/api/session', (req, res) => {
    const session = verifySession(parseCookies(req)[COOKIE]);
    const authenticated = Boolean(session && session.role === 'admin');
    return ok(res, {
      authenticated,
      needs_setup: getSetting('setup_completed', false) !== true,
      gateway: getGatewayMeta(),
      version: VERSION,
      update_check: getSetting('update_check', true) !== false,
      kinds: [...PROVIDER_KINDS],
      modelKinds: MODEL_KINDS,
    });
  });

  router.post('/admin/api/password', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const { current, next } = await readJson(req);
    if (!verifyPassword(current, getSetting('admin_password'))) return fail(res, 400, '当前密码不正确');
    if (!next || String(next).length < 6) return fail(res, 400, '新密码至少 6 位');
    setSetting('admin_password', hashPassword(next));
    return ok(res);
  });

  /* 概览 */
  router.get('/admin/api/overview', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const today = dayStart();
    const totals = q.get(
      `SELECT COUNT(*) AS requests,
              SUM(CASE WHEN status BETWEEN 200 AND 299 THEN 1 ELSE 0 END) AS success,
              SUM(total_tokens) AS tokens,
              AVG(latency_ms) AS latency
         FROM logs WHERE ts >= ?`,
      today,
    ) || {};
    const yesterdayStart = today - 86_400_000;
    const yesterday = q.get(
      `SELECT COUNT(*) AS requests, SUM(total_tokens) AS tokens FROM logs WHERE ts >= ? AND ts < ?`,
      yesterdayStart,
      today,
    ) || {};

    const series = [];
    for (let i = 6; i >= 0; i -= 1) {
      const start = today - i * 86_400_000;
      const end = start + 86_400_000;
      const row = q.get(
        `SELECT COUNT(*) AS requests,
                SUM(CASE WHEN status BETWEEN 200 AND 299 THEN 1 ELSE 0 END) AS success,
                SUM(total_tokens) AS tokens
           FROM logs WHERE ts >= ? AND ts < ?`,
        start,
        end,
      );
      series.push({
        date: localDate(start),
        requests: row?.requests || 0,
        success: row?.success || 0,
        tokens: row?.tokens || 0,
      });
    }

    const providers = q.all('SELECT * FROM providers ORDER BY created_at DESC').map((p) => {
      const count = q.get('SELECT COUNT(*) AS c FROM models WHERE provider_id = ?', p.id)?.c || 0;
      return publicProvider(p, count);
    });
    /* 成本优先用落库的实时成本；老日志（0.2.0 之前）没有 cost，就按当前单价补算，
       所以界面仍然写明这是估算值。 */
    const costRow = (from) =>
      q.get(
        `SELECT SUM(CASE WHEN l.cost > 0 THEN l.cost
                         ELSE (l.prompt_tokens * COALESCE(m.input_price, 0) + l.completion_tokens * COALESCE(m.output_price, 0)) / 1000000.0
                    END) AS cost
           FROM logs l
           LEFT JOIN models m ON m.id = (SELECT id FROM models WHERE alias = l.model OR upstream_name = l.model LIMIT 1)
          WHERE l.ts >= ?`,
        from,
      )?.cost || 0;
    const cost = {
      today: Math.round(costRow(today) * 10000) / 10000,
      week: Math.round(costRow(today - 6 * 86_400_000) * 10000) / 10000,
      currency: 'CNY',
      estimated: true,
      note: '按当前模型单价估算',
    };

    const keysCount = q.get('SELECT COUNT(*) AS c FROM api_keys WHERE enabled = 1')?.c || 0;
    const modelsCount = q.get('SELECT COUNT(*) AS c FROM models WHERE enabled = 1')?.c || 0;
    const recent = q.all('SELECT * FROM logs ORDER BY ts DESC LIMIT 8');

    return ok(res, {
      today: {
        requests: totals.requests || 0,
        success: totals.success || 0,
        tokens: totals.tokens || 0,
        latency: Math.round(totals.latency || 0),
      },
      yesterday: { requests: yesterday.requests || 0, tokens: yesterday.tokens || 0 },
      series,
      providers,
      counts: { providers: providers.length, models: modelsCount, keys: keysCount },
      cost,
      recent,
    });
  });

  /* 上游通道 */
  router.get('/admin/api/providers', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const rows = q.all('SELECT * FROM providers ORDER BY created_at DESC').map((p) => {
      const count = q.get('SELECT COUNT(*) AS c FROM models WHERE provider_id = ?', p.id)?.c || 0;
      return publicProvider(p, count);
    });
    return ok(res, { providers: rows });
  });

  router.post('/admin/api/providers', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = await readJson(req);
    const name = String(body.name || '').trim();
    const baseUrl = normalizeBase(body.base_url);
    if (!name) return fail(res, 400, '请填写通道名称');
    if (!baseUrl) return fail(res, 400, '请填写 Base URL');
    if (!PROVIDER_KINDS.has(body.kind)) return fail(res, 400, '通道类型只支持 chat / image / video');
    const id = shortId('p_');
    const ts = Date.now();
    q.run(
      `INSERT INTO providers (id, name, kind, base_url, api_key_enc, auth_style, auth_header, extra_headers, timeout_ms, enabled, note, allow_metadata, protocol, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      name,
      body.kind,
      baseUrl,
      encrypt(String(body.api_key || '')),
      body.auth_style === 'header' ? 'header' : 'bearer',
      String(body.auth_header || ''),
      JSON.stringify(body.extra_headers || {}),
      Number(body.timeout_ms) || 120000,
      body.enabled === false ? 0 : 1,
      String(body.note || ''),
      body.allow_metadata ? 1 : 0,
      normalizeProtocol(body.protocol),
      ts,
      ts,
    );
    return ok(res, { id });
  });

  router.patch('/admin/api/providers/:id', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = await readJson(req);
    const current = q.get('SELECT * FROM providers WHERE id = ?', req.params.id);
    if (!current) return fail(res, 404, '通道不存在');
    const fields = [];
    const values = [];
    const assign = (col, val) => {
      fields.push(`${col} = ?`);
      values.push(val);
    };
    if (body.name !== undefined) assign('name', String(body.name).trim());
    if (body.kind !== undefined) {
      if (!KINDS.has(body.kind)) return fail(res, 400, '通道类型不合法');
      assign('kind', body.kind);
    }
    if (body.base_url !== undefined) assign('base_url', normalizeBase(body.base_url));
    if (body.api_key !== undefined && body.api_key !== '') assign('api_key_enc', encrypt(String(body.api_key)));
    if (body.auth_style !== undefined) assign('auth_style', body.auth_style === 'header' ? 'header' : 'bearer');
    if (body.auth_header !== undefined) assign('auth_header', String(body.auth_header));
    if (body.extra_headers !== undefined) assign('extra_headers', JSON.stringify(body.extra_headers || {}));
    if (body.timeout_ms !== undefined) assign('timeout_ms', Number(body.timeout_ms) || 120000);
    if (body.enabled !== undefined) assign('enabled', body.enabled ? 1 : 0);
    if (body.kind !== undefined) {
      if (!KINDS.has(String(body.kind))) return fail(res, 400, '模型类型不合法');
      assign('kind', String(body.kind));
    }
    if (body.note !== undefined) assign('note', String(body.note));
    if (body.allow_metadata !== undefined) assign('allow_metadata', body.allow_metadata ? 1 : 0);
    if (body.protocol !== undefined) assign('protocol', normalizeProtocol(body.protocol));
    if (body.base_url !== undefined || (body.api_key !== undefined && body.api_key !== '')) {
      /* 换了地址或 Key，之前的「查不了余额」结论作废，界面把「查余额」按钮放回来 */
      assign('balance_unsupported', 0);
    }
    if (body.balance_amount !== undefined) {
      /* 厂商没有余额接口时，允许手动维护一个数（界面上标「手动」） */
      assign('balance_amount', body.balance_amount === '' ? null : Number(body.balance_amount));
      assign('balance_currency', String(body.balance_currency || 'CNY'));
      assign('balance_checked', Date.now());
      assign('balance_note', '手动填写');
    }
    assign('updated_at', Date.now());
    q.run(`UPDATE providers SET ${fields.join(', ')} WHERE id = ?`, ...values, req.params.id);
    return ok(res);
  });

  router.delete('/admin/api/providers/:id', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const row = q.get('SELECT id FROM providers WHERE id = ?', req.params.id);
    if (!row) return fail(res, 404, '通道不存在');
    q.run('DELETE FROM models WHERE provider_id = ?', req.params.id);
    q.run('DELETE FROM providers WHERE id = ?', req.params.id);
    return ok(res);
  });

  router.get('/admin/api/providers/:id/reveal', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const row = q.get('SELECT * FROM providers WHERE id = ?', req.params.id);
    if (!row) return fail(res, 404, '通道不存在');
    return ok(res, { key: decrypt(row.api_key_enc) });
  });

  router.post('/admin/api/providers/:id/test', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const row = q.get('SELECT * FROM providers WHERE id = ?', req.params.id);
    if (!row) return fail(res, 404, '通道不存在');
    const result = await fetchRemoteModels(row);
    q.run(
      'UPDATE providers SET last_status = ?, last_latency = ?, last_checked = ? WHERE id = ?',
      result.ok ? 'ok' : 'fail',
      result.latency,
      Date.now(),
      row.id,
    );
    return ok(res, {
      status: result.ok ? 'ok' : 'fail',
      latency: result.latency,
      message: result.ok ? `连通正常，${result.models.length} 个模型` : result.message,
      url: result.url,
    });
  });

  router.post('/admin/api/providers/:id/discover', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const row = q.get('SELECT * FROM providers WHERE id = ?', req.params.id);
    if (!row) return fail(res, 404, '通道不存在');
    const result = await fetchRemoteModels(row);
    if (!result.ok) return fail(res, 400, result.message || '拉取失败', { url: result.url });
    const existing = new Set(q.all('SELECT upstream_name FROM models WHERE provider_id = ?', row.id).map((m) => m.upstream_name));
    /* 上游只给 id 不给模态，这里按名字推断一次，弹窗里预选正确的类型 */
    const { models: suggested, counts } = suggestKinds(result.models, row.kind);
    return ok(res, {
      models: suggested.map((m) => ({ ...m, imported: existing.has(m.name) })),
      counts,
      provider_kind: row.kind,
      url: result.url,
      latency: result.latency,
    });
  });

  /* 模型 */
  router.get('/admin/api/models', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const rows = q.all(
      `SELECT m.*, p.name AS provider_name, p.enabled AS provider_enabled, p.kind AS provider_kind
         FROM models m JOIN providers p ON p.id = m.provider_id
        ORDER BY m.created_at DESC, m.id DESC`,
    ).map((m) => ({ ...m, backups: safeParse(m.failover, []) }));
    return ok(res, { models: rows });
  });

  router.post('/admin/api/models', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = await readJson(req);
    const provider = q.get('SELECT * FROM providers WHERE id = ?', body.provider_id);
    if (!provider) return fail(res, 400, '通道不存在');
    const names = Array.isArray(body.models) ? body.models : [];
    if (!names.length) return fail(res, 400, '没有要导入的模型');
    const ts = Date.now();
    let added = 0;
    let skipped = 0;
    for (const raw of names) {
      const name = String(typeof raw === 'string' ? raw : raw.name || '').trim();
      if (!name) continue;
      const alias = String((raw && raw.alias) || name).trim();
      const explicit = raw && typeof raw === 'object' ? raw.kind : null;
      const guess = KINDS.has(explicit) ? null : suggestKind(name, provider.kind);
      const kind = KINDS.has(explicit) ? explicit : guess.kind;
      /* 手动指定或名字认得出 = 高置信；认不出先按对话落库，但打上 none，界面会提醒「待确认」 */
      const confidence = KINDS.has(explicit)
        ? String((raw && raw.kind_confidence) || 'manual')
        : guess.confidence;
      const exists = q.get('SELECT id FROM models WHERE alias = ?', alias);
      if (exists) {
        skipped += 1;
        continue;
      }
      q.run(
        `INSERT INTO models (provider_id, upstream_name, alias, kind, enabled, kind_confidence, created_at)
         VALUES (?, ?, ?, ?, 1, ?, ?)`,
        provider.id,
        name,
        alias,
        kind,
        confidence,
        ts,
      );
      added += 1;
    }
    return ok(res, { added, skipped });
  });

  router.patch('/admin/api/models/:id', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = await readJson(req);
    const row = q.get('SELECT * FROM models WHERE id = ?', req.params.id);
    if (!row) return fail(res, 404, '模型不存在');
    const fields = [];
    const values = [];
    const assign = (col, val) => {
      fields.push(`${col} = ?`);
      values.push(val);
    };
    if (body.alias !== undefined && body.alias !== row.alias) {
      const clash = q.get('SELECT id FROM models WHERE alias = ?', String(body.alias));
      if (clash) return fail(res, 400, '别名已被占用');
      assign('alias', String(body.alias).trim());
    }
    if (body.enabled !== undefined) assign('enabled', body.enabled ? 1 : 0);
    if (body.kind !== undefined) {
      if (!KINDS.has(String(body.kind))) return fail(res, 400, '模型类型不合法');
      assign('kind', String(body.kind));
      assign('kind_confidence', 'manual');
    }
    if (body.input_price !== undefined) assign('input_price', Number(body.input_price) || 0);
    if (body.output_price !== undefined) assign('output_price', Number(body.output_price) || 0);
    if (body.upstream_name !== undefined) assign('upstream_name', String(body.upstream_name).trim());
    if (body.failover !== undefined) {
      /* 备用链只留「真实存在、且不是主通道自己」的条目，顺序即切换顺序 */
      const list = Array.isArray(body.failover) ? body.failover : [];
      const cleaned = [];
      for (const raw of list) {
        const providerId = String(raw?.provider_id || '');
        if (!providerId) continue;
        const p = q.get('SELECT id, enabled FROM providers WHERE id = ?', providerId);
        if (!p || !p.enabled) continue;
        /* 同一通道上的模型不能当自己的备用：主通道挂了它也一起挂，切过去等于原地转圈 */
        if (providerId === row.provider_id) continue;
        const upstream = String(raw?.upstream_name || '').trim() || row.upstream_name;
        if (cleaned.some((e) => e.provider_id === providerId && e.upstream_name === upstream)) continue;
        cleaned.push({ provider_id: providerId, upstream_name: upstream });
      }
      assign('failover', JSON.stringify(cleaned));
    }
    if (!fields.length) return ok(res);
    q.run(`UPDATE models SET ${fields.join(', ')} WHERE id = ?`, ...values, req.params.id);
    return ok(res);
  });

  router.delete('/admin/api/models/:id', (req, res) => {
    if (!requireAdmin(req, res)) return;
    q.run('DELETE FROM models WHERE id = ?', req.params.id);
    return ok(res);
  });

  /* 批量操作：94 个模型一个个点太慢，这里一次处理启停 / 删 / 改类型 / 批量定价 */
  router.post('/admin/api/models/batch', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = await readJson(req);
    const action = String(body.action || '');
    const ids = Array.isArray(body.ids) ? body.ids.map((n) => Number(n)).filter((n) => Number.isFinite(n)) : [];

    /* 批量定价支持按通道 + 名字前缀圈定范围，不必先勾选；
       勾选与前缀同时给出时，前缀在勾选范围内再收窄，保证预览与实际改动一致 */
    let targets = ids;
    if (action === 'price') {
      const prefix = String(body.prefix || '').trim();
      if (!targets.length) {
        const rows = q.all(
          `SELECT id, upstream_name, alias FROM models
            WHERE (? = '' OR provider_id = ?)
              AND (? = '' OR alias LIKE ? OR upstream_name LIKE ?)`,
          String(body.provider_id || ''),
          String(body.provider_id || ''),
          prefix,
          `${prefix}%`,
          `${prefix}%`,
        );
        targets = rows.map((r) => r.id);
      } else if (prefix) {
        const placeholders = targets.map(() => '?').join(', ');
        const rows = q.all(
          `SELECT id FROM models
            WHERE id IN (${placeholders}) AND (alias LIKE ? OR upstream_name LIKE ?)`,
          ...targets,
          `${prefix}%`,
          `${prefix}%`,
        );
        targets = rows.map((r) => r.id);
      }
    }
    /* 先干跑：按前缀批量定价最容易一改改到整库，这里先把命中范围回给界面确认。
       干跑放在「有没有对象」的检查之前，命中 0 个也要正常回 affected: 0，不要报错。 */
    if (body.dry_run) {
      if (!targets.length) return ok(res, { affected: 0, sample: [] });
      const placeholders = targets.map(() => '?').join(', ');
      const rows = q.all(`SELECT alias FROM models WHERE id IN (${placeholders}) ORDER BY alias`, ...targets);
      return ok(res, { affected: rows.length, sample: rows.slice(0, 8).map((r) => r.alias) });
    }

    if (!targets.length) return fail(res, 400, '没有要处理的对象');

    const placeholders = targets.map(() => '?').join(', ');
    if (action === 'enable' || action === 'disable') {
      q.run(`UPDATE models SET enabled = ? WHERE id IN (${placeholders})`, action === 'enable' ? 1 : 0, ...targets);
    } else if (action === 'delete') {
      q.run(`DELETE FROM models WHERE id IN (${placeholders})`, ...targets);
    } else if (action === 'kind') {
      if (!KINDS.has(String(body.kind))) return fail(res, 400, '模型类型不合法');
      q.run(
        `UPDATE models SET kind = ?, kind_confidence = 'manual' WHERE id IN (${placeholders})`,
        String(body.kind),
        ...targets,
      );
    } else if (action === 'redetect') {
      /* 按名字重新判一次类型：待确认的模型不用手点，一次刷一遍 */
      const rows = q.all(
        `SELECT id, alias, upstream_name, provider_id FROM models WHERE id IN (${placeholders})`,
        ...targets,
      );
      const providerKinds = new Map(q.all('SELECT id, kind FROM providers').map((p) => [p.id, p.kind]));
      let recognized = 0;
      let pending = 0;
      for (const row of rows) {
        const guess = suggestKind(row.upstream_name || row.alias, providerKinds.get(row.provider_id));
        q.run('UPDATE models SET kind = ?, kind_confidence = ? WHERE id = ?', guess.kind, guess.confidence, row.id);
        if (guess.confidence === 'none') pending += 1;
        else recognized += 1;
      }
      return ok(res, { affected: recognized, pending });
    } else if (action === 'price') {
      q.run(
        `UPDATE models SET input_price = ?, output_price = ? WHERE id IN (${placeholders})`,
        Number(body.input_price) || 0,
        Number(body.output_price) || 0,
        ...targets,
      );
    } else {
      return fail(res, 400, '不支持的操作');
    }
    return ok(res, { affected: targets.length });
  });

  /* 对外 Key */
  router.get('/admin/api/keys', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const rows = q.all('SELECT * FROM api_keys ORDER BY created_at DESC').map((k) => ({
      ...k,
      key_enc: undefined,
      allowed: safeParse(k.allowed, []),
      quota_left: k.quota_tokens ? Math.max(k.quota_tokens - k.used_tokens, 0) : null,
      amount_left: Number(k.quota_amount) > 0 ? Math.max(Number(k.quota_amount) - Number(k.used_amount || 0), 0) : null,
    }));
    return ok(res, { keys: rows });
  });

  router.post('/admin/api/keys', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = await readJson(req);
    const name = String(body.name || '').trim();
    if (!name) return fail(res, 400, '请填写 Key 名称');
    const key = generateApiKey();
    const id = shortId('k_');
    q.run(
      `INSERT INTO api_keys (id, name, key_enc, key_hash, masked, rpm, quota_tokens, quota_amount, expires_at, enabled, allowed, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      id,
      name,
      encrypt(key),
      hashApiKey(key),
      maskKey(key),
      Math.max(Number(body.rpm) || 0, 0),
      Math.max(Number(body.quota_tokens) || 0, 0),
      Math.max(Number(body.quota_amount) || 0, 0),
      body.expires_at ? Number(body.expires_at) : null,
      JSON.stringify(Array.isArray(body.allowed) ? body.allowed : []),
      Date.now(),
    );
    clearKeyCache();
    return ok(res, { id, key });
  });

  router.patch('/admin/api/keys/:id', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = await readJson(req);
    const row = q.get('SELECT * FROM api_keys WHERE id = ?', req.params.id);
    if (!row) return fail(res, 404, 'Key 不存在');
    const fields = [];
    const values = [];
    const assign = (col, val) => {
      fields.push(`${col} = ?`);
      values.push(val);
    };
    if (body.name !== undefined) assign('name', String(body.name).trim());
    if (body.enabled !== undefined) assign('enabled', body.enabled ? 1 : 0);
    if (body.kind !== undefined) {
      if (!KINDS.has(String(body.kind))) return fail(res, 400, '模型类型不合法');
      assign('kind', String(body.kind));
    }
    if (body.rpm !== undefined) assign('rpm', Math.max(Number(body.rpm) || 0, 0));
    if (body.quota_tokens !== undefined) assign('quota_tokens', Math.max(Number(body.quota_tokens) || 0, 0));
    if (body.quota_amount !== undefined) assign('quota_amount', Math.max(Number(body.quota_amount) || 0, 0));
    if (body.expires_at !== undefined) assign('expires_at', body.expires_at ? Number(body.expires_at) : null);
    if (body.allowed !== undefined) assign('allowed', JSON.stringify(body.allowed || []));
    if (body.reset_usage) {
      assign('used_tokens', 0);
      assign('used_amount', 0);
    }
    if (!fields.length) return ok(res);
    q.run(`UPDATE api_keys SET ${fields.join(', ')} WHERE id = ?`, ...values, req.params.id);
    clearKeyCache();
    return ok(res);
  });

  router.get('/admin/api/keys/:id/reveal', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const row = q.get('SELECT * FROM api_keys WHERE id = ?', req.params.id);
    if (!row) return fail(res, 404, 'Key 不存在');
    return ok(res, { key: decrypt(row.key_enc) });
  });

  router.delete('/admin/api/keys/:id', (req, res) => {
    if (!requireAdmin(req, res)) return;
    q.run('DELETE FROM api_keys WHERE id = ?', req.params.id);
    clearKeyCache();
    return ok(res);
  });

  /* ---------- 调试台：用管理会话直接打上游，用来验收通道与模型 ---------- */

  const modelWithProvider = (alias) =>
    q.get(
      `SELECT m.*, p.name AS provider_name, p.base_url, p.api_key_enc, p.auth_style, p.auth_header,
              p.extra_headers, p.timeout_ms, p.enabled AS provider_enabled, p.id AS provider_id, p.protocol
         FROM models m JOIN providers p ON p.id = m.provider_id
        WHERE (m.alias = ? OR m.upstream_name = ?)`,
      String(alias || ''),
      String(alias || ''),
    ) || null;

  function playgroundLog(entry) {
    q.run(
      `INSERT INTO logs (ts, key_id, key_name, provider_id, provider_name, model, kind, status, latency_ms,
                         prompt_tokens, completion_tokens, total_tokens, ip, error, detail, usage_estimated, cost)
       VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      Date.now(),
      '调试台',
      entry.provider_id || null,
      entry.provider_name || null,
      entry.model || null,
      entry.kind || null,
      entry.status || 0,
      Math.round(entry.latency_ms || 0),
      entry.prompt_tokens || 0,
      entry.completion_tokens || 0,
      entry.total_tokens || 0,
      '调试台',
      entry.error ? String(entry.error).slice(0, 500) : null,
      entry.detail || null,
      0,
      Number(entry.cost) || 0,
    );
  }

  const pickUsage = (json) => {
    const usage = json?.usage || {};
    const prompt = Number(usage.prompt_tokens || usage.input_tokens || 0);
    const completion = Number(usage.completion_tokens || usage.output_tokens || 0);
    const total = Number(usage.total_tokens || 0) || prompt + completion;
    return { prompt, completion, total };
  };

  /* 对话：流式与非流式都走这里，把上游原样转给调试台 */
  router.post('/admin/api/playground/chat', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = await readJson(req);
    const model = modelWithProvider(body.alias);
    if (!model) return fail(res, 400, '模型不存在');
    if (!model.provider_enabled) return fail(res, 400, `通道「${model.provider_name}」已停用`);
    const messages = Array.isArray(body.messages) ? body.messages : [];
    if (!messages.length) return fail(res, 400, '至少给一条消息');
    const stream = Boolean(body.stream);
    const payload = { model: model.upstream_name, messages, stream };
    if (body.temperature !== '' && body.temperature !== undefined && body.temperature !== null) {
      payload.temperature = Number(body.temperature);
    }
    if (body.max_tokens) payload.max_tokens = Number(body.max_tokens);
    const url = resolveUrl(model.base_url, 'chat/completions');
    const started = Date.now();
    let upstream;
    try {
      upstream = await fetch(url, {
        method: 'POST',
        headers: authHeaders(model),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(Math.min(model.timeout_ms || 120000, 180000)),
      });
    } catch (err) {
      const message = `连不上上游：${err?.message || err}`;
      playgroundLog({ provider_id: model.provider_id, provider_name: model.provider_name, model: model.alias, kind: 'chat', status: 502, latency_ms: Date.now() - started, error: message, detail: sanitizePath(url) });
      return fail(res, 502, message);
    }
    if (!upstream.ok) {
      const text = await upstream.text().catch(() => '');
      playgroundLog({ provider_id: model.provider_id, provider_name: model.provider_name, model: model.alias, kind: 'chat', status: upstream.status, latency_ms: Date.now() - started, error: text, detail: sanitizePath(url) });
      return fail(res, upstream.status, `上游返回 ${upstream.status}：${upstreamErrorText(upstream.status, text).slice(0, 400)}`);
    }
    if (!stream) {
      const text = await upstream.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* 原样返回 */
      }
      const usage = pickUsage(json);
      playgroundLog({
        provider_id: model.provider_id,
        provider_name: model.provider_name,
        model: model.alias,
        kind: 'chat',
        status: 200,
        latency_ms: Date.now() - started,
        prompt_tokens: usage.prompt,
        completion_tokens: usage.completion,
        total_tokens: usage.total,
        cost: costOf(model, usage.prompt, usage.completion),
        detail: sanitizePath(url),
      });
      return ok(res, { status: 200, json, text, usage, latency: Date.now() - started });
    }

    /* 流式：原样透传 SSE，尾部扫一次 usage 记成本 */
    res.writeHead(200, {
      'Content-Type': upstream.headers.get('content-type') || 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const streamIn = Readable.fromWeb(upstream.body);
    const decoder = new TextDecoder();
    let tail = '';
    streamIn.on('data', (chunk) => {
      tail = (tail + decoder.decode(chunk, { stream: true })).slice(-8192);
      if (!res.write(chunk)) {
        streamIn.pause();
        res.once('drain', () => streamIn.resume());
      }
    });
    streamIn.on('end', () => {
      let usage = { prompt: 0, completion: 0, total: 0 };
      const matches = [...tail.matchAll(/"usage"\s*:\s*\{[^}]*\}/g)];
      if (matches.length) {
        const rawUsage = matches[matches.length - 1][0];
        const pick = (f) => Number((new RegExp(`"${f}"\\s*:\\s*(\\d+)`).exec(rawUsage) || [])[1] || 0);
        usage = { prompt: pick('prompt_tokens'), completion: pick('completion_tokens'), total: 0 };
        usage.total = pick('total_tokens') || usage.prompt + usage.completion;
      }
      playgroundLog({
        provider_id: model.provider_id,
        provider_name: model.provider_name,
        model: model.alias,
        kind: 'chat',
        status: 200,
        latency_ms: Date.now() - started,
        prompt_tokens: usage.prompt,
        completion_tokens: usage.completion,
        total_tokens: usage.total,
        cost: costOf(model, usage.prompt, usage.completion),
        detail: sanitizePath(url),
      });
      res.end();
    });
    streamIn.on('error', () => res.end());
    req.on('close', () => {
      streamIn.removeAllListeners('data');
      streamIn.destroy();
    });
  });

  /* 文生图：出图直接把链接回给界面，顺手留一条任务档 */
  router.post('/admin/api/playground/image', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = await readJson(req);
    const model = modelWithProvider(body.alias);
    if (!model) return fail(res, 400, '模型不存在');
    if (!model.provider_enabled) return fail(res, 400, `通道「${model.provider_name}」已停用`);
    const prompt = String(body.prompt || '').trim();
    if (!prompt) return fail(res, 400, '请填写提示词');
    const payload = { model: model.upstream_name, prompt, n: 1 };
    if (body.size) payload.size = String(body.size);
    /* 百炼图像要走它自己的原生端点：调试台必须和网关代理用同一套翻译，
       否则会出现「客户端能出图、这里一点就 404」 */
    const nativeImage = isNativeImage(model.protocol, 'images/generations');
    const url = nativeImage ? dashscopeImageUrl(model.base_url) : resolveUrl(model.base_url, 'images/generations');
    const sentPayload = nativeImage ? dashscopeImageBody(payload, model.upstream_name) : payload;
    const started = Date.now();
    let upstream;
    try {
      upstream = await fetch(url, {
        method: 'POST',
        headers: authHeaders(model),
        body: JSON.stringify(sentPayload),
        signal: AbortSignal.timeout(Math.min(model.timeout_ms || 120000, 300000)),
      });
    } catch (err) {
      playgroundLog({ provider_id: model.provider_id, provider_name: model.provider_name, model: model.alias, kind: 'image', status: 502, latency_ms: Date.now() - started, error: String(err?.message || err), detail: sanitizePath(url) });
      return fail(res, 502, `连不上上游：${err?.message || err}`);
    }
    const text = await upstream.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* 非 JSON */
    }
    if (!upstream.ok) {
      playgroundLog({ provider_id: model.provider_id, provider_name: model.provider_name, model: model.alias, kind: 'image', status: upstream.status, latency_ms: Date.now() - started, error: text, detail: sanitizePath(url) });
      return fail(res, upstream.status, `上游返回 ${upstream.status}：${upstreamErrorText(upstream.status, text).slice(0, 400)}`);
    }
    /* 原生协议的返回是百炼自己的结构，先翻成 OpenAI 图像格式，后面取图与留档才统一 */
    if (nativeImage && json) json = dashscopeImageToOpenAI(json) || json;
    if (nativeImage && !json) {
      return fail(res, 502, '上游返回的内容无法解析成图片地址，详情见「请求日志」');
    }
    const mediaUrl = pickMediaUrl(json);
    const urls = Array.isArray(json?.data)
      ? json.data.map((d) => d?.url || d?.image_url?.url || d?.b64_json && '（base64 结果）').filter(Boolean)
      : mediaUrl
        ? [mediaUrl]
        : [];
    const taskId = createTask({
      kind: 'image',
      model: model.alias,
      upstream_name: model.upstream_name,
      provider_id: model.provider_id,
      provider_name: model.provider_name,
      key_name: '调试台',
      source: 'playground',
      status: mediaUrl ? 'success' : 'failed',
      media_url: mediaUrl,
      latency_ms: Date.now() - started,
      prompt,
      error: mediaUrl ? '' : '上游没有返回可用的图片地址',
      meta: { suffix: 'images/generations', protocol: nativeImage ? 'dashscope-image' : 'openai' },
    });
    playgroundLog({
      provider_id: model.provider_id,
      provider_name: model.provider_name,
      model: model.alias,
      kind: 'image',
      status: 200,
      latency_ms: Date.now() - started,
      detail: sanitizePath(url),
    });
    return ok(res, { urls, media_url: mediaUrl, task_id: taskId, raw: json, latency: Date.now() - started });
  });

  /* 文生视频：提交异步任务，任务 id 交给「任务记录」页去轮询 */
  router.post('/admin/api/playground/video', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = await readJson(req);
    const model = modelWithProvider(body.alias);
    if (!model) return fail(res, 400, '模型不存在');
    if (!model.provider_enabled) return fail(res, 400, `通道「${model.provider_name}」已停用`);
    const prompt = String(body.prompt || '').trim();
    if (!prompt) return fail(res, 400, '请填写提示词');
    const suffix = String(body.endpoint || 'videos').replace(/^\/+/, '').replace(/^v1\//, '');
    const payload = { model: model.upstream_name, prompt, ...(body.extra && typeof body.extra === 'object' ? body.extra : {}) };
    const url = resolveUrl(model.base_url, suffix);
    const started = Date.now();
    let upstream;
    try {
      upstream = await fetch(url, {
        method: 'POST',
        headers: authHeaders(model),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(Math.min(model.timeout_ms || 120000, 300000)),
      });
    } catch (err) {
      playgroundLog({ provider_id: model.provider_id, provider_name: model.provider_name, model: model.alias, kind: 'video', status: 502, latency_ms: Date.now() - started, error: String(err?.message || err), detail: sanitizePath(url) });
      return fail(res, 502, `连不上上游：${err?.message || err}`);
    }
    const text = await upstream.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* 非 JSON */
    }
    if (!upstream.ok) {
      playgroundLog({ provider_id: model.provider_id, provider_name: model.provider_name, model: model.alias, kind: 'video', status: upstream.status, latency_ms: Date.now() - started, error: text, detail: sanitizePath(url) });
      return fail(res, upstream.status, `上游返回 ${upstream.status}：${text.slice(0, 400)}`);
    }
    const upstreamId = json?.id || json?.task_id || json?.data?.id || json?.task?.id || '';
    const mediaUrl = pickMediaUrl(json);
    const taskId = createTask({
      kind: 'video',
      model: model.alias,
      upstream_name: model.upstream_name,
      provider_id: model.provider_id,
      provider_name: model.provider_name,
      key_name: '调试台',
      source: 'playground',
      status: mediaUrl ? 'success' : upstreamId ? 'queued' : 'failed',
      status_text: String(json?.status || ''),
      upstream_id: upstreamId ? String(upstreamId) : '',
      poll_suffix: upstreamId ? `${suffix}/${upstreamId}` : '',
      media_url: mediaUrl,
      latency_ms: Date.now() - started,
      prompt,
      error: mediaUrl || upstreamId ? '' : '上游没有返回任务 id 或产物地址',
      meta: { suffix },
    });
    playgroundLog({
      provider_id: model.provider_id,
      provider_name: model.provider_name,
      model: model.alias,
      kind: 'video',
      status: 200,
      latency_ms: Date.now() - started,
      detail: sanitizePath(url),
    });
    return ok(res, { task_id: taskId, upstream_id: upstreamId, media_url: mediaUrl, raw: json, latency: Date.now() - started });
  });

  /* ---------- 异步任务与媒体产物 ---------- */

  router.get('/admin/api/tasks', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const url = new URL(req.url, 'http://localhost');
    const limit = Math.min(Number(url.searchParams.get('limit')) || 50, 200);
    const status = url.searchParams.get('status');
    const kind = url.searchParams.get('kind');
    const trash = url.searchParams.get('trash') === '1';
    const where = [trash ? 'deleted_at > 0' : 'deleted_at = 0'];
    const params = [];
    if (status === 'pending') where.push("status IN ('queued','running')");
    else if (status) {
      where.push('status = ?');
      params.push(status);
    }
    if (kind) {
      where.push('kind = ?');
      params.push(kind);
    }
    const rows = q.all(
      `SELECT * FROM media_tasks WHERE ${where.join(' AND ')} ORDER BY ${trash ? 'deleted_at DESC' : 'ts DESC'} LIMIT ?`,
      ...params,
      limit,
    );
    /* 顶部计数只看「还在的」；回收站单独一个数 */
    const counts = q.get(
      `SELECT SUM(CASE WHEN deleted_at = 0 AND status IN ('queued','running') THEN 1 ELSE 0 END) AS pending,
              SUM(CASE WHEN deleted_at = 0 AND status = 'success' THEN 1 ELSE 0 END) AS success,
              SUM(CASE WHEN deleted_at = 0 AND status = 'failed' THEN 1 ELSE 0 END) AS failed,
              SUM(CASE WHEN deleted_at = 0 THEN 1 ELSE 0 END) AS total,
              SUM(CASE WHEN deleted_at > 0 THEN 1 ELSE 0 END) AS trash
         FROM media_tasks`,
    ) || {};
    return ok(res, { tasks: rows, counts, trash, oss_enabled: Boolean(getOss().enabled) });
  });

  router.post('/admin/api/tasks/:id/refresh', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const result = await refreshTask(req.params.id);
    if (!result.ok) return fail(res, 400, result.message || '刷新失败');
    return ok(res, { task: result.task, message: result.message });
  });

  router.post('/admin/api/tasks/:id/store', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const result = await storeTaskMedia(req.params.id);
    if (!result.ok) return fail(res, 400, result.message || '转存失败');
    return ok(res, { url: result.url, task: getTask(req.params.id) });
  });

  /* 产物下载：由网关本地中转一次，文件名和 Content-Disposition 我们自己定。
     桌面壳把「外链导航」交给系统浏览器，图片链接一被导航就会变成静默下载；
     所以预览只管预览，真要落盘就走这个接口，用户点哪个存哪个 */
  router.get('/admin/api/tasks/:id/download', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const task = getTask(req.params.id);
    if (!task) return fail(res, 404, '任务不存在');
    const source = task.stored_url || task.media_url;
    if (!source) return fail(res, 400, '这条任务还没有产物');
    try {
      const upstream = await fetch(source, { signal: AbortSignal.timeout(60000) });
      if (!upstream.ok) return fail(res, 502, `取产物失败：${upstream.status}`);
      const type = upstream.headers.get('content-type') || (task.kind === 'video' ? 'video/mp4' : 'image/png');
      const ext = type.includes('mp4') || type.includes('video') ? 'mp4' : type.includes('jpeg') ? 'jpg' : type.includes('webp') ? 'webp' : 'png';
      const name = `${task.kind}-${task.id}-${new Date(task.ts).toISOString().slice(0, 10)}.${ext}`;
      res.writeHead(200, {
        'Content-Type': type,
        'Content-Disposition': `attachment; filename="${name}"`,
        'Content-Length': upstream.headers.get('content-length') || '',
        'Cache-Control': 'no-store',
      });
      const body = Buffer.from(await upstream.arrayBuffer());
      return res.end(body);
    } catch (err) {
      return fail(res, 502, `取产物失败：${err?.message || err}`);
    }
  });

  /* 删除先进回收站：只打时间戳，产物和 OSS 里的文件都不动，随时能还原 */
  router.delete('/admin/api/tasks', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = await readJson(req).catch(() => ({}));
    const ids = Array.isArray(body.ids) ? body.ids.map((n) => Number(n)).filter((n) => Number.isFinite(n)) : [];
    const now = Date.now();
    if (ids.length) {
      const placeholders = ids.map(() => '?').join(', ');
      const before = q.get(`SELECT COUNT(*) AS c FROM media_tasks WHERE deleted_at = 0 AND id IN (${placeholders})`, ...ids)?.c || 0;
      q.run(`UPDATE media_tasks SET deleted_at = ? WHERE deleted_at = 0 AND id IN (${placeholders})`, now, ...ids);
      return ok(res, { moved: before });
    }
    const before = q.get('SELECT COUNT(*) AS c FROM media_tasks WHERE deleted_at = 0')?.c || 0;
    q.run('UPDATE media_tasks SET deleted_at = ? WHERE deleted_at = 0', now);
    return ok(res, { moved: before });
  });

  router.post('/admin/api/tasks/:id/restore', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const task = getTask(req.params.id);
    if (!task) return fail(res, 404, '任务不存在');
    q.run('UPDATE media_tasks SET deleted_at = 0 WHERE id = ?', Number(req.params.id));
    return ok(res, { restored: 1 });
  });

  /* 真正抹掉：只对已经在回收站里的记录生效，避免误点到「永久删除」把还在的记录删了 */
  router.post('/admin/api/tasks/purge', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = await readJson(req).catch(() => ({}));
    const ids = Array.isArray(body.ids) ? body.ids.map((n) => Number(n)).filter((n) => Number.isFinite(n)) : [];
    if (ids.length) {
      const placeholders = ids.map(() => '?').join(', ');
      const before = q.get(`SELECT COUNT(*) AS c FROM media_tasks WHERE deleted_at > 0 AND id IN (${placeholders})`, ...ids)?.c || 0;
      q.run(`DELETE FROM media_tasks WHERE deleted_at > 0 AND id IN (${placeholders})`, ...ids);
      return ok(res, { removed: before });
    }
    const before = q.get('SELECT COUNT(*) AS c FROM media_tasks WHERE deleted_at > 0')?.c || 0;
    q.run('DELETE FROM media_tasks WHERE deleted_at > 0');
    return ok(res, { removed: before });
  });

  /* 日志 */
  router.get('/admin/api/logs', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const url = new URL(req.url, 'http://localhost');
    const limit = Math.min(Number(url.searchParams.get('limit')) || 50, 200);
    const status = url.searchParams.get('status');
    const kw = url.searchParams.get('q');
    const where = [];
    const params = [];
    if (status === 'error') where.push('status >= 400');
    if (status === 'ok') where.push('status BETWEEN 200 AND 299');
    if (kw) {
      where.push('(model LIKE ? OR key_name LIKE ? OR provider_name LIKE ?)');
      params.push(`%${kw}%`, `%${kw}%`, `%${kw}%`);
    }
    const sql = `SELECT * FROM logs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ts DESC LIMIT ?`;
    const rows = q.all(sql, ...params, limit);
    return ok(res, { logs: rows });
  });

  router.delete('/admin/api/logs', (req, res) => {
    if (!requireAdmin(req, res)) return;
    q.run('DELETE FROM logs');
    return ok(res);
  });

  /* 上游余额 */
  router.post('/admin/api/providers/:id/balance', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const row = q.get('SELECT * FROM providers WHERE id = ?', req.params.id);
    if (!row) return fail(res, 404, '通道不存在');
    const result = await fetchBalance(row);
    if (result.ok) {
      q.run(
        `UPDATE providers SET balance_amount = ?, balance_currency = ?, balance_checked = ?, balance_note = ?, balance_unsupported = 0 WHERE id = ?`,
        result.amount,
        result.currency,
        Date.now(),
        result.detail || result.note || '',
        row.id,
      );
    } else if (result.supported === false) {
      /* 记下来：这台通道查不了余额，界面不再亮「查余额」按钮，也不当红色故障 */
      q.run(
        'UPDATE providers SET balance_checked = ?, balance_note = ?, balance_unsupported = 1 WHERE id = ?',
        Date.now(),
        result.message || '上游不支持余额查询',
        row.id,
      );
    } else {
      q.run('UPDATE providers SET balance_checked = ?, balance_note = ? WHERE id = ?', Date.now(), result.message || '', row.id);
    }
    return ok(res, { result });
  });

  /* 重启网关：把当前进程原样拉起一份新的，再退出老的 */
  router.post('/admin/api/restart', (req, res) => {
    if (!requireAdmin(req, res)) return;
    ok(res, { restarting: true });
    setTimeout(() => {
      try {
        const child = spawn(process.execPath, process.argv.slice(1), {
          detached: true,
          stdio: 'ignore',
          env: process.env,
          cwd: process.cwd(),
        });
        child.unref();
      } catch (err) {
        console.error('[gateway] 重启失败', err.message);
      }
      process.exit(0);
    }, 300);
  });

  /* 备份与恢复：口令可选，给了就出 .zip.enc，不给还是普通 .zip */
  router.post('/admin/api/backup', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    let body = {};
    try {
      body = await readJson(req);
    } catch {
      body = {};
    }
    const password = String(body.password || '');
    const { filename, buffer, manifest } = buildBackup();
    if (!password) {
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Content-Length': buffer.length,
        'Cache-Control': 'no-store',
      });
      return res.end(buffer);
    }
    const sealed = encryptBackup(buffer, password);
    const encName = `${filename}.enc`;
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${encName}"`,
      'Content-Length': sealed.length,
      'Cache-Control': 'no-store',
      'X-Backup-Encrypted': '1',
    });
    console.log(`[admin] 导出加密备份 ${encName}（v${manifest.version}）`);
    res.end(sealed);
  });

  router.get('/admin/api/backup', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const { filename, buffer } = buildBackup();
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': buffer.length,
      'Cache-Control': 'no-store',
    });
    res.end(buffer);
  });

  router.post('/admin/api/backup/import', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    let buf;
    try {
      buf = await readBody(req, 256 * 1024 * 1024);
    } catch (err) {
      return fail(res, 413, err.message || '文件过大');
    }
    /* 加密备份的口令走请求头（base64），避免出现在 URL 与访问日志里 */
    let password = '';
    const rawPw = String(req.headers['x-backup-password'] || '');
    if (rawPw) {
      try {
        password = Buffer.from(rawPw, 'base64').toString('utf8');
      } catch {
        password = '';
      }
    }
    try {
      const plain = decryptBackup(buf, password);
      const result = stageImport(plain);
      return ok(res, { ...result, needs_restart: true, decrypted: plain !== buf });
    } catch (err) {
      return fail(res, err.status || 400, err.message || '导入失败');
    }
  });

  /* 设置 */
  /* 版本更新：控制台启动时会静默问一次，用户也可以手动点检查 */
  router.get('/admin/api/update', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    return ok(res, await checkForUpdate());
  });

  router.post('/admin/api/update/check', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    return ok(res, await checkForUpdate({ force: true }));
  });

  router.get('/admin/api/settings', (req, res) => {
    if (!requireAdmin(req, res)) return;
    return ok(res, {
      gateway: getGatewayMeta(),
      oss: maskOss(getOss()),
      default_oss: maskOss(DEFAULT_OSS),
      retention: getRetention(),
      default_retention: DEFAULT_RETENTION,
      storage: { ...dataDirInfo(), log_rows: q.get('SELECT COUNT(*) AS c FROM logs')?.c || 0 },
      update: { check: getSetting('update_check', true) !== false },
      autostart: autostartStatus(),
      version: VERSION,
    });
  });

  /* 开机自启动：开关直接落到系统的自启项上，状态也直接读系统 */
  router.post('/admin/api/autostart', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = await readJson(req);
    try {
      return ok(res, { autostart: setAutostart(Boolean(body.enabled)) });
    } catch (err) {
      return fail(res, 400, err.message);
    }
  });

  router.put('/admin/api/settings', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = await readJson(req);
    if (body.update && body.update.check !== undefined) setSetting('update_check', Boolean(body.update.check));
    if (body.gateway) {
      if (body.gateway.name !== undefined) setSetting('gateway_name', String(body.gateway.name).trim() || 'ModelGate');
      if (body.gateway.public_base !== undefined) setSetting('public_base', String(body.gateway.public_base).trim());
    }
    let retention;
    if (body.retention) {
      const days = Math.max(0, Math.min(Number(body.retention.days) || 0, 3650));
      const rows = Math.max(0, Math.min(Number(body.retention.rows) || 0, 50_000_000));
      setSetting('log_retention', { days, rows });
      retention = { days, rows, removed: applyLogRetention() };
    } else if (body.oss) {
      const current = getOss();
      const next = { ...current, ...body.oss };
      // 掩码回传时保留原值
      if (body.oss.access_key === MASK) next.access_key = current.access_key;
      if (body.oss.secret_key === MASK) next.secret_key = current.secret_key;
      next.enabled = Boolean(next.enabled);
      next.auto_transfer = Boolean(next.auto_transfer);
      setSetting('oss', next);
    }
    return ok(res, retention ? { retention } : {});
  });

  router.get('/admin/api/settings/oss/reveal', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const oss = getOss();
    return ok(res, { access_key: oss.access_key, secret_key: oss.secret_key });
  });

  router.post('/admin/api/settings/oss/test', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = await readJson(req);
    const stored = getOss();
    const candidate = {
      ...stored,
      ...(body.oss || {}),
    };
    if (candidate.access_key === MASK) candidate.access_key = stored.access_key;
    if (candidate.secret_key === MASK) candidate.secret_key = stored.secret_key;
    const result = await testOss(candidate);
    return ok(res, { result });
  });
}

const MASK = '__KEEP__';

function maskOss(oss) {
  return {
    ...oss,
    access_key: oss.access_key ? MASK : '',
    secret_key: oss.secret_key ? MASK : '',
  };
}

function safeParse(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}
