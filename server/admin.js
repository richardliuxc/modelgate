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
import { VERSION } from './config.js';
import { spawn } from 'node:child_process';
import { suggestKind, suggestKinds, MODEL_KINDS } from './model-kind.js';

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
    /* 成本按「日志里的 token × 模型当前单价」现算，不落表：调价后历史会自动跟着变，
       所以界面必须写明这是估算值。 */
    const costRow = (from) =>
      q.get(
        `SELECT SUM((l.prompt_tokens * COALESCE(m.input_price, 0) + l.completion_tokens * COALESCE(m.output_price, 0)) / 1000000.0) AS cost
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
      `INSERT INTO providers (id, name, kind, base_url, api_key_enc, auth_style, auth_header, extra_headers, timeout_ms, enabled, note, allow_metadata, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
    );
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
      `INSERT INTO api_keys (id, name, key_enc, key_hash, masked, rpm, quota_tokens, expires_at, enabled, allowed, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      id,
      name,
      encrypt(key),
      hashApiKey(key),
      maskKey(key),
      Math.max(Number(body.rpm) || 0, 0),
      Math.max(Number(body.quota_tokens) || 0, 0),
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
    if (body.expires_at !== undefined) assign('expires_at', body.expires_at ? Number(body.expires_at) : null);
    if (body.allowed !== undefined) assign('allowed', JSON.stringify(body.allowed || []));
    if (body.reset_usage) assign('used_tokens', 0);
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
