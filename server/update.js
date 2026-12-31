/**
 * 版本更新检查：只看 GitHub Releases 里有没有比自己更新的安装包。
 *
 * 设计取舍：
 * - 走服务端而不是浏览器直连，一是避开 CORS，二是这里可以缓存结果，
 *   一台机器几十次刷新页面也不会把 GitHub 打爆；
 * - 检查失败的代价必须极低：超时 6 秒、失败缓存 10 分钟、界面只提示不报错，
 *   断网、内网、被墙都不该影响网关本身干活；
 * - 只认「有 dmg 附件的 Release」才直接给下载链接，只有 tag 没有包时退回 Releases 页，
 *   免得用户点了下载拿到 404。
 */
import { VERSION } from './config.js';
import { getSetting, setSetting } from './db.js';

const REPO = process.env.MODELGATE_UPDATE_REPO || 'richardliuxc/modelgate';
const API_BASE = (process.env.MODELGATE_UPDATE_API || 'https://api.github.com').replace(/\/+$/, '');
const CACHE_KEY = 'update_cache';
const OK_TTL = 6 * 60 * 60 * 1000; // 查到结果缓存 6 小时
const FAIL_TTL = 10 * 60 * 1000; // 没查到缓存 10 分钟，别每个页面刷新都去试
const TIMEOUT = 6000;

export const RELEASES_PAGE = `https://github.com/${REPO}/releases`;

/** v0.1.8 / 0.1.8 / v0.2.0-beta.1 → [0,1,8]，认不出的返回 null */
function parseVersion(raw) {
  const m = String(raw || '')
    .trim()
    .replace(/^v/i, '')
    .match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function isNewer(latest, current = VERSION) {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] > b[i]) return true;
    if (a[i] < b[i]) return false;
  }
  return false;
}

async function getJson(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': `ModelGate/${VERSION}`,
      },
    });
    if (res.status === 404) return { notFound: true };
    if (!res.ok) throw new Error(`GitHub 返回 ${res.status}`);
    return { data: await res.json() };
  } finally {
    clearTimeout(timer);
  }
}

/* 只留前几行更新说明，界面上不铺一大段 */
function trimNotes(text) {
  const plain = String(text || '')
    .replace(/\r/g, '')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/\*\*/g, '')
    .trim();
  return plain.length > 320 ? `${plain.slice(0, 320)}…` : plain;
}

/**
 * 查一次最新版本。
 * @returns {{current:string,latest:string|null,has_update:boolean,url:string,page:string,notes:string,source:string,checked_at:number,error?:string,cached?:boolean}}
 */
export async function checkForUpdate({ force = false } = {}) {
  const cache = getSetting(CACHE_KEY, null);
  if (!force && cache && cache.data && Date.now() - cache.at < (cache.data.error ? FAIL_TTL : OK_TTL)) {
    return { ...cache.data, cached: true };
  }

  const base = { current: VERSION, latest: null, has_update: false, url: RELEASES_PAGE, page: RELEASES_PAGE, notes: '' };
  try {
    const release = await getJson(`${API_BASE}/repos/${REPO}/releases/latest`);
    let result;
    if (release.data) {
      const tag = release.data.tag_name || release.data.name || '';
      const dmg = (release.data.assets || []).find((a) => /\.dmg$/i.test(a.name || ''));
      result = {
        ...base,
        latest: tag.replace(/^v/i, ''),
        has_update: isNewer(tag),
        url: dmg ? dmg.browser_download_url : release.data.html_url || RELEASES_PAGE,
        page: release.data.html_url || RELEASES_PAGE,
        notes: trimNotes(release.data.body),
        source: dmg ? 'release-dmg' : 'release',
        checked_at: Date.now(),
      };
    } else {
      /* 还没发过 Release（只有 tag）时，至少能告诉用户仓库里已经有新版本 */
      const tags = await getJson(`${API_BASE}/repos/${REPO}/tags?per_page=1`);
      const tag = Array.isArray(tags.data) && tags.data[0] ? tags.data[0].name : '';
      result = {
        ...base,
        latest: tag.replace(/^v/i, '') || null,
        has_update: isNewer(tag),
        source: 'tag',
        checked_at: Date.now(),
      };
    }
    setSetting(CACHE_KEY, { at: Date.now(), data: result });
    return result;
  } catch (err) {
    /* 查不到不算故障：界面只显示「暂时没连上更新服务」，不打扰用户 */
    const failed = { ...base, error: err.name === 'AbortError' ? '连接 GitHub 超时' : err.message, checked_at: Date.now() };
    setSetting(CACHE_KEY, { at: Date.now(), data: failed });
    return failed;
  }
}

/** 后台预热：启动后静默查一次，别让用户第一次打开就等网络 */
export function warmUpdateCache() {
  setTimeout(() => {
    checkForUpdate().catch(() => {});
  }, 4000).unref?.();
}

export const UPDATE_REPO = REPO;
