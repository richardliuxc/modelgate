/**
 * 上游余额查询。
 *
 * 各家余额接口格式完全不统一，也没有统一标准，所以这里按「域名 + 路径」做适配：
 *   DeepSeek     GET /user/balance
 *   Moonshot     GET /v1/users/me/balance
 *   SiliconFlow  GET /v1/user/info
 *   OpenRouter   GET /api/v1/credits
 * 其余厂商（火山方舟、通义百炼、OpenAI、Anthropic 等）没有可用的公开余额接口，
 * 直接返回 unsupported，界面上给「手动填写」入口，不假装能查。
 */

import { decrypt } from './crypto.js';

const ADAPTERS = [
  {
    id: 'deepseek',
    match: (host, name) => host.includes('deepseek') || name.includes('deepseek') || name.includes('深度求索'),
    url: (base) => rootOf(base) + '/user/balance',
    parse: (data) => {
      const infos = Array.isArray(data?.balance_infos) ? data.balance_infos : [];
      const cny = infos.find((i) => i.currency === 'CNY') || infos[0];
      if (!cny) return null;
      return {
        amount: Number(cny.total_balance),
        currency: cny.currency || 'CNY',
        note: data.is_available === false ? '账户不可用' : '',
        detail: `充值 ${cny.topped_up_balance ?? '-'} / 赠送 ${cny.granted_balance ?? '-'}`,
      };
    },
  },
  {
    id: 'moonshot',
    match: (host, name) => host.includes('moonshot') || name.includes('moonshot') || name.includes('kimi'),
    url: (base) => rootOf(base) + '/v1/users/me/balance',
    parse: (data) => {
      const d = data?.data || data;
      if (d?.available_balance == null) return null;
      return {
        amount: Number(d.available_balance),
        currency: 'CNY',
        note: '',
        detail: `现金 ${d.cash_balance ?? '-'} / 代金券 ${d.voucher_balance ?? '-'}`,
      };
    },
  },
  {
    id: 'siliconflow',
    match: (host, name) => host.includes('siliconflow') || name.includes('siliconflow') || name.includes('硅基'),
    url: (base) => rootOf(base) + '/v1/user/info',
    parse: (data) => {
      const d = data?.data || data;
      if (d?.balance == null && d?.totalBalance == null) return null;
      return {
        amount: Number(d.balance ?? d.totalBalance),
        currency: 'CNY',
        note: '',
        detail: `充值 ${d.chargeBalance ?? '-'} / 赠送 ${d.totalBalance ?? '-'}`,
      };
    },
  },
  {
    id: 'openrouter',
    match: (host, name) => host.includes('openrouter') || name.includes('openrouter'),
    url: (base) => rootOf(base) + '/api/v1/credits',
    parse: (data) => {
      const d = data?.data || data;
      if (d?.total_credits == null) return null;
      return {
        amount: Number(d.total_credits) - Number(d.total_usage || 0),
        currency: 'USD',
        note: '',
        detail: `总额 ${d.total_credits} / 已用 ${d.total_usage ?? 0}`,
      };
    },
  },
];

function rootOf(baseUrl) {
  try {
    const u = new URL(baseUrl);
    return `${u.protocol}//${u.host}`;
  } catch {
    return String(baseUrl || '').replace(/\/+$/, '');
  }
}

export function adapterFor(baseUrl, name = '') {
  let host = '';
  try {
    host = new URL(baseUrl).host.toLowerCase();
  } catch {
    host = String(baseUrl || '').toLowerCase();
  }
  const lower = String(name || '').toLowerCase();
  return ADAPTERS.find((a) => a.match(host, lower)) || null;
}

export async function fetchBalance(provider) {
  const adapter = adapterFor(provider.base_url, provider.name);
  if (!adapter) {
    return {
      ok: false,
      supported: false,
      message: '该厂商没有公开的余额接口，可在通道详情里手动填写余额',
    };
  }
  const key = decrypt(provider.api_key_enc);
  if (!key) return { ok: false, supported: true, message: '通道还没有配置 API Key' };

  const url = adapter.url(provider.base_url);
  const headers = { Accept: 'application/json' };
  if (provider.auth_style === 'header' && provider.auth_header) headers[provider.auth_header] = key;
  else headers.Authorization = `Bearer ${key}`;

  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
    const text = await res.text();
    if (!res.ok) {
      /* 404 / 410 / 405 基本就是「厂商下线了这个接口」，不是配置错了，也不该当故障报错 */
      const gone = [404, 405, 410, 501].includes(res.status) || /deprecated|no longer available|not\s*supported|unsupported|下线|已废弃/i.test(text);
      if (gone) {
        return {
          ok: false,
          supported: false,
          deprecated: true,
          adapter: adapter.id,
          message: `上游已下线余额接口（${res.status}），改为手动记录余额`,
          detail: text.slice(0, 300),
        };
      }
      return { ok: false, supported: true, adapter: adapter.id, message: `余额接口返回 ${res.status}：${text.slice(0, 160)}` };
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return { ok: false, supported: true, adapter: adapter.id, message: '余额接口返回的不是 JSON' };
    }
    const parsed = adapter.parse(data);
    if (!parsed || !Number.isFinite(parsed.amount)) {
      return { ok: false, supported: true, adapter: adapter.id, message: '返回结构不认识，可能是厂商改了接口，可改用手动记录' };
    }
    return { ok: true, supported: true, adapter: adapter.id, ...parsed };
  } catch (err) {
    return { ok: false, supported: true, adapter: adapter.id, message: `查询失败：${err?.message || err}` };
  }
}
