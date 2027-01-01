/* ModelGate 控制台 · 基础能力：请求、提示、弹窗、格式化 */

export async function api(path, options = {}) {
  const opts = { method: options.method || 'GET', headers: {} };
  if (options.body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(options.body);
  }
  const res = await fetch(path, opts);
  let data = null;
  try {
    data = await res.json();
  } catch {
    throw new Error(`服务器返回异常（${res.status}）`);
  }
  if (!res.ok || data.ok === false) {
    const err = new Error(data.error || `请求失败（${res.status}）`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

export const icon = (name, size) =>
  `<svg${size ? ` style="width:${size}px;height:${size}px"` : ''}><use href="#i-${name}"></use></svg>`;

export const esc = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/* ---------- 提示 ---------- */

export function toast(message, type = 'ok', ms = 2600) {
  const host = document.getElementById('toasts');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.innerHTML = `${icon(type === 'ok' ? 'check' : 'alert')}<div>${esc(message)}</div>`;
  host.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    el.style.transition = 'all .18s';
    setTimeout(() => el.remove(), 200);
  }, ms);
}

export async function copyText(text, label = '已复制') {
  const value = String(text ?? '');
  if (!value) {
    toast('没有可复制的内容', 'err');
    return false;
  }
  /* 先用异步剪贴板；桌面壳里偶尔没有权限或被拦截，退回选中复制；
     两条都不行就把内容放进输入框让用户自己按 ⌘C，别静默失败 */
  try {
    await navigator.clipboard.writeText(value);
    toast(label);
    return true;
  } catch {
    /* 继续走兜底 */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, value.length);
    const ok = document.execCommand('copy');
    ta.remove();
    if (ok) {
      toast(label);
      return true;
    }
  } catch {
    /* 落到最后的提示 */
  }
  const close = promptDialog({ title: '复制链接', message: '自动复制被系统拦下了，内容已选中，按 ⌘C / Ctrl+C 即可。', label: '内容', value, confirmText: '关闭' });
  return false;
}

/* ---------- 弹窗 ---------- */

export function closeModal() {
  document.querySelectorAll('.overlay').forEach((n) => n.remove());
}

export function modal({ title, sub = '', body = '', foot = '', wide = false, onMount }) {
  closeModal();
  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  overlay.innerHTML = `
    <div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">
      <div class="modal-head">
        <div>
          <h3>${esc(title)}</h3>
          ${sub ? `<div class="sub">${esc(sub)}</div>` : ''}
        </div>
        <button class="icon-btn close" data-close aria-label="关闭">${icon('x')}</button>
      </div>
      <div class="modal-body">${body}</div>
      ${foot ? `<div class="modal-foot">${foot}</div>` : ''}
    </div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay || e.target.closest('[data-close]')) close();
  });
  onMount?.(overlay.querySelector('.modal'), close);
  return close;
}

export function drawer({ title, sub = '', body = '', foot = '', onMount }) {
  closeModal();
  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  const panel = document.createElement('div');
  panel.className = 'drawer';
  panel.innerHTML = `
    <div class="drawer-head">
      <div>
        <h3>${esc(title)}</h3>
        ${sub ? `<div class="sub small muted">${esc(sub)}</div>` : ''}
      </div>
      <button class="icon-btn close" data-close>${icon('x')}</button>
    </div>
    <div class="drawer-body">${body}</div>
    ${foot ? `<div class="drawer-foot">${foot}</div>` : ''}`;
  overlay.appendChild(panel);
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay || e.target.closest('[data-close]')) close();
  });
  onMount?.(panel, close);
  return close;
}

export function confirmDialog({ title, message, confirmText = '确认', danger = false }) {
  return new Promise((resolve) => {
    modal({
      title,
      body: `<div class="small" style="color:var(--text-2);line-height:1.7">${esc(message)}</div>`,
      foot: `<span class="left"></span>
             <button class="btn" data-cancel>取消</button>
             <button class="btn ${danger ? 'danger' : 'primary'}" data-ok>${esc(confirmText)}</button>`,
      onMount(root, close) {
        root.querySelector('[data-cancel]').onclick = () => {
          close();
          resolve(false);
        };
        root.querySelector('[data-ok]').onclick = () => {
          close();
          resolve(true);
        };
      },
    });
  });
}

/* 需要一个输入值时用它：返回字符串，取消返回 null */
export function promptDialog({ title, message = '', label = '', placeholder = '', value = '', confirmText = '确定', type = 'text' }) {
  return new Promise((resolve) => {
    modal({
      title,
      body: `<div class="small" style="color:var(--text-2);line-height:1.7">${esc(message)}</div>
             <div class="field" style="margin-top:12px">
               <label>${esc(label)}</label>
               <input class="input" data-input type="${type}" placeholder="${esc(placeholder)}" value="${esc(value)}" />
             </div>`,
      foot: `<span class="left"></span>
             <button class="btn" data-cancel>取消</button>
             <button class="btn primary" data-ok>${esc(confirmText)}</button>`,
      onMount(root, close) {
        const input = root.querySelector('[data-input]');
        setTimeout(() => input.focus(), 30);
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') root.querySelector('[data-ok]').click();
        });
        root.querySelector('[data-cancel]').onclick = () => {
          close();
          resolve(null);
        };
        root.querySelector('[data-ok]').onclick = () => {
          close();
          resolve(input.value);
        };
      },
    });
  });
}

/* ---------- 格式化 ---------- */

export function fmtNum(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 10_000) return `${(v / 10_000).toFixed(2)}万`;
  if (v >= 1000) return v.toLocaleString('zh-CN');
  return String(v);
}

export function fmtInt(n) {
  return Number(n || 0).toLocaleString('zh-CN');
}

export function fmtMs(ms) {
  const v = Number(ms || 0);
  if (v >= 1000) return `${(v / 1000).toFixed(1)}s`;
  return `${Math.round(v)}ms`;
}

export function timeAgo(ts) {
  if (!ts) return '—';
  const diff = Date.now() - Number(ts);
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  return new Date(Number(ts)).toLocaleDateString('zh-CN');
}

export function fmtTime(ts) {
  if (!ts) return '—';
  const d = new Date(Number(ts));
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getMonth() + 1}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function fmtDate(ts) {
  if (!ts) return '—';
  const d = new Date(Number(ts));
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export const KIND_LABEL = { chat: '对话', image: '图像', video: '视频', embedding: '向量', audio: '语音', rerank: '重排' };
export const KIND_ICON = { chat: 'chat', image: 'image', video: 'film', embedding: 'layers', audio: 'wave', rerank: 'sort' };
/* 通道自己的类型只有三种，模型可以有六种 */
export const PROVIDER_KINDS = ['chat', 'image', 'video'];
export const MODEL_KINDS = ['chat', 'image', 'video', 'embedding', 'audio', 'rerank'];
export const KIND_TONE = { chat: 'blue', image: 'accent', video: 'violet', embedding: '', audio: '', rerank: '' };
