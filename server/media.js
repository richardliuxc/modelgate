import { q, getOss } from './db.js';
import { transferUrl } from './oss.js';
import { resolveUrl } from './admin.js';
import { decrypt } from './crypto.js';

/**
 * 图像 / 视频这类「产物型」调用的公共部分：
 * 成本换算、从上游响应里挑产物地址、任务留档、异步任务刷新与转存。
 */

/* 单价是「元 / 百万 token」，一次请求的成本按 prompt / completion 分别计价 */
export function costOf(model, prompt, completion) {
  if (!model) return 0;
  const inPrice = Number(model.input_price || 0);
  const outPrice = Number(model.output_price || 0);
  const cost = (Number(prompt || 0) / 1_000_000) * inPrice + (Number(completion || 0) / 1_000_000) * outPrice;
  return Math.round(cost * 1_000_000) / 1_000_000;
}

/* 各家返回形态不一：OpenAI 的 data[].url、火山/可灵的 content.video_url、还有直接给 url 的 */
export function pickMediaUrl(json) {
  if (!json || typeof json !== 'object') return '';
  const looksUrl = (v) => typeof v === 'string' && /^https?:\/\//.test(v);
  const fromList = (list) => {
    if (!Array.isArray(list)) return '';
    for (const item of list) {
      if (!item) continue;
      if (looksUrl(item.url)) return item.url;
      if (looksUrl(item.image_url?.url)) return item.image_url.url;
      if (looksUrl(item.video_url)) return item.video_url;
      const nested = pickMediaUrl(item);
      if (nested) return nested;
    }
    return '';
  };
  for (const key of ['data', 'output', 'videos', 'images', 'content', 'result']) {
    const found = fromList(json[key]) || pickMediaUrl(json[key]);
    if (found) return found;
  }
  for (const key of ['url', 'video_url', 'image_url', 'file_url', 'download_url']) {
    const value = json[key];
    if (looksUrl(value)) return value;
    if (looksUrl(value?.url)) return value.url;
  }
  return '';
}

/* 上游给的任务状态归一：只关心「还在跑 / 成功 / 失败」三档 */
export function normalizeStatus(status, json) {
  const raw = String(status || json?.status || json?.state || '').toLowerCase();
  if (!raw) return 'running';
  if (/(success|succeed|completed|complete|done|finished|ready|succeeded)/.test(raw)) return 'success';
  if (/(fail|error|cancel|expired|rejected|blocked)/.test(raw)) return 'failed';
  return 'running';
}

export function statusLabel(task) {
  const map = { queued: '排队中', running: '生成中', success: '已完成', failed: '失败' };
  const base = map[task.status] || task.status || '—';
  return task.status_text ? `${base} · ${task.status_text}` : base;
}

export function createTask(entry) {
  const now = Date.now();
  try {
    const res = q.run(
      `INSERT INTO media_tasks (ts, updated_at, kind, model, upstream_name, provider_id, provider_name, key_name, source,
                                status, status_text, upstream_id, poll_suffix, latency_ms, media_url, stored_url, prompt, error, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      now,
      now,
      entry.kind || 'video',
      entry.model || '',
      entry.upstream_name || '',
      entry.provider_id || '',
      entry.provider_name || '',
      entry.key_name || '',
      entry.source || 'api',
      entry.status || 'queued',
      entry.status_text || '',
      entry.upstream_id ? String(entry.upstream_id) : '',
      entry.poll_suffix || '',
      Math.round(entry.latency_ms || 0),
      entry.media_url || '',
      '',
      String(entry.prompt || '').slice(0, 4000),
      entry.error ? String(entry.error).slice(0, 1000) : '',
      JSON.stringify(entry.meta || {}),
    );
    return Number(res.lastInsertRowid || 0);
  } catch (err) {
    console.error('[task] 写入失败', err?.message);
    return 0;
  }
}

export function getTask(id) {
  return q.get('SELECT * FROM media_tasks WHERE id = ?', Number(id)) || null;
}

function providerOf(task) {
  return q.get('SELECT * FROM providers WHERE id = ?', task.provider_id) || null;
}

function headersFor(provider) {
  const key = decrypt(provider.api_key_enc);
  const headers = { 'Content-Type': 'application/json' };
  if (provider.auth_style === 'header' && provider.auth_header) headers[provider.auth_header] = key;
  else if (key) headers.Authorization = `Bearer ${key}`;
  try {
    const extra = JSON.parse(provider.extra_headers || '{}');
    for (const [k, v] of Object.entries(extra)) headers[k] = String(v);
  } catch {
    /* 忽略非法 JSON */
  }
  return headers;
}

/* 刷新一条异步任务：拿 poll_suffix 回上游问一次，成功就把产物地址落下来 */
export async function refreshTask(id) {
  const task = getTask(id);
  if (!task) return { ok: false, message: '任务不存在' };
  if (!task.poll_suffix) return { ok: false, message: '这条任务没有可查询的上游地址（提交时上游没给 id）' };
  const provider = providerOf(task);
  if (!provider) return { ok: false, message: '上游通道已被删除' };
  const url = resolveUrl(provider.base_url, task.poll_suffix);
  const started = Date.now();
  let res;
  try {
    res = await fetch(url, { headers: headersFor(provider), signal: AbortSignal.timeout(Math.min(provider.timeout_ms || 120000, 60000)) });
  } catch (err) {
    q.run('UPDATE media_tasks SET updated_at = ?, error = ? WHERE id = ?', Date.now(), String(err?.message || err).slice(0, 500), task.id);
    return { ok: false, message: `连不上上游：${err?.message || err}` };
  }
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON 原样留着排查 */
  }
  if (!res.ok) {
    q.run(
      'UPDATE media_tasks SET updated_at = ?, status = ?, error = ?, latency_ms = ? WHERE id = ?',
      Date.now(),
      'failed',
      text.slice(0, 500),
      Date.now() - started,
      task.id,
    );
    return { ok: false, message: `上游返回 ${res.status}：${text.slice(0, 200)}` };
  }
  const status = normalizeStatus(json?.status || json?.state, json);
  const url2 = pickMediaUrl(json);
  const rawStatus = String(json?.status || json?.state || '');
  q.run(
    `UPDATE media_tasks SET updated_at = ?, status = ?, status_text = ?, media_url = ?, latency_ms = ?, error = ?
      WHERE id = ?`,
    Date.now(),
    status === 'success' && !url2 ? 'running' : status,
    rawStatus,
    url2 || task.media_url,
    Date.now() - started,
    '',
    task.id,
  );
  return { ok: true, task: getTask(task.id), message: status === 'success' ? '任务已完成' : `上游状态：${rawStatus || '进行中'}` };
}

/* 产物转存到用户自己的 OSS：只改库里的 stored_url，原链接不动 */
export async function storeTaskMedia(id) {
  const task = getTask(id);
  if (!task) return { ok: false, message: '任务不存在' };
  if (!task.media_url) return { ok: false, message: '还没有产物地址，先刷新任务状态' };
  const oss = getOss();
  if (!oss.enabled) return { ok: false, message: '还没启用对象存储' };
  try {
    const stored = await transferUrl(oss, task.media_url, oss.prefix || 'gateway/', 60_000);
    q.run('UPDATE media_tasks SET stored_url = ?, updated_at = ? WHERE id = ?', stored, Date.now(), task.id);
    return { ok: true, url: stored };
  } catch (err) {
    return { ok: false, message: `转存失败：${err?.message || err}` };
  }
}
