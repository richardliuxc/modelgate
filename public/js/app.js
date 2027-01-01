import { api, icon, esc, toast } from './core.js';
import pageOverview from './views/overview.js';
import pageProviders from './views/providers.js';
import pageModels from './views/models.js';
import pageKeys from './views/keys.js';
import pageLogs from './views/logs.js';
import pagePlayground from './views/playground.js';
import pageTasks from './views/tasks.js';
import pageSettings from './views/settings.js';
import pageDocs from './views/docs.js';

const app = document.getElementById('app');

const state = {
  meta: null,
  route: 'overview',
};

const ROUTES = {
  overview: { title: '概览', sub: '网关运行状态与今日用量', icon: 'gauge', group: '运行', render: pageOverview },
  logs: { title: '请求日志', sub: '每一次调用的去向、耗时与消耗', icon: 'list', group: '运行', render: pageLogs },
  tasks: { title: '任务记录', sub: '图像 / 视频异步任务的状态与产物', icon: 'film', group: '运行', render: pageTasks },
  playground: { title: '调试台', sub: '不切终端，直接测对话、出图与视频任务', icon: 'terminal', group: '运行', render: pagePlayground },
  providers: { title: '上游通道', sub: '接入国内外的对话、图像、视频模型服务', icon: 'server', group: '接入', render: pageProviders },
  models: { title: '模型库', sub: '上游模型如何向上游、下游暴露', icon: 'cube', group: '接入', render: pageModels },
  keys: { title: '对外密钥', sub: '发给应用或同事的 sk-gw Key 及额度', icon: 'key', group: '接入', render: pageKeys },
  settings: { title: '设置', sub: '网关信息、对象存储与管理密码', icon: 'sliders', group: '系统', render: pageSettings },
  docs: { title: '接入文档', sub: 'OpenAI 兼容调用示例', icon: 'book', group: '系统', render: pageDocs },
};

const GROUPS = ['运行', '接入', '系统'];

function navHtml() {
  return GROUPS.map((group) => {
    const items = Object.entries(ROUTES)
      .filter(([, r]) => r.group === group)
      .map(
        ([key, r]) => `<a class="nav-item" href="#/${key}" data-route="${key}">${icon(r.icon)}<span>${r.title}</span></a>`,
      )
      .join('');
    return `<div class="nav-group"><div class="nav-label">${group}</div>${items}</div>`;
  }).join('');
}

export function baseUrl() {
  const pub = state.meta?.gateway?.public_base;
  if (pub) return pub.replace(/\/+$/, '');
  return `${location.protocol}//${location.host}`;
}

function shellHtml() {
  const name = state.meta?.gateway?.name || 'ModelGate';
  return `
  <div class="shell">
    <aside class="sidebar" id="sidebar">
      <div class="brand">
        <div class="brand-mark">
          <svg width="18" height="18" viewBox="0 0 32 32"><path d="M9 23V10l7 7 7-7v13" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linejoin="round" stroke-linecap="round"/></svg>
        </div>
        <div class="brand-text">
          <span class="brand-name">${esc(name)}</span>
          <span class="brand-sub">Model Gateway</span>
        </div>
      </div>
      ${navHtml()}
      <div class="sidebar-foot">
        <div class="status-pill" id="side-status"><span class="dot ok"></span><span>网关运行中</span></div>
        <div class="side-user">
          <div class="avatar">AD</div>
          <div>
            <div style="font-weight:600">管理员</div>
            <div class="small muted">v${esc(state.meta?.version || '')}</div>
          </div>
          <button class="icon-btn" id="btn-logout" title="退出登录">${icon('logout')}</button>
        </div>
      </div>
    </aside>
    <div class="main">
      <header class="topbar">
        <button class="icon-btn menu-toggle" id="menu-toggle">${icon('menu')}</button>
        <div>
          <h1 id="page-title">概览</h1>
          <p class="page-sub" id="page-sub"></p>
        </div>
        <div class="topbar-actions">
          <span class="chip-addr" id="gateway-addr" title="网关调用地址">${esc(baseUrl())}/v1</span>
          <button class="btn sm" id="btn-copy-addr">${icon('copy')}复制地址</button>
        </div>
      </header>
      <div class="update-bar" id="expose-bar" hidden></div>
      <div class="update-bar" id="update-bar" hidden></div>
      <main class="content" id="page"></main>
    </div>
  </div>`;
}

function loginHtml() {
  const setup = Boolean(state.meta?.needs_setup);
  return `
  <div class="login-wrap">
    <div class="login-card">
      <div class="brand">
        <div class="brand-mark">
          <svg width="18" height="18" viewBox="0 0 32 32"><path d="M9 23V10l7 7 7-7v13" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linejoin="round" stroke-linecap="round"/></svg>
        </div>
        <div class="brand-text">
          <span class="brand-name">${esc(state.meta?.gateway?.name || 'ModelGate')}</span>
          <span class="brand-sub">Model Gateway</span>
        </div>
      </div>
      <div>
        <div class="login-title">${setup ? '第一次打开，先设个密码' : '登录控制台'}</div>
        <div class="login-sub">${
          setup ? '这个密码只存在本机的 SQLite 里，用来保护控制台' : '配置上游通道、签发对外 Key、查看用量'
        }</div>
      </div>
      <form id="login-form" style="display:flex;flex-direction:column;gap:12px">
        <div class="field">
          <label for="pw">${setup ? '设置管理密码（至少 6 位）' : '管理密码'}</label>
          <input class="input" id="pw" type="password" autocomplete="${setup ? 'new-password' : 'current-password'}" required />
        </div>
        ${
          setup
            ? `<div class="field">
                 <label for="pw2">再输一次</label>
                 <input class="input" id="pw2" type="password" autocomplete="new-password" required />
               </div>`
            : ''
        }
        <div id="login-error" class="small" style="color:var(--danger);display:none"></div>
        <button class="btn primary block" type="submit">${setup ? '设置并进入' : '进入控制台'}</button>
      </form>
      <div class="small muted" style="line-height:1.6;border-top:1px solid var(--line);padding-top:12px">
        网关只在本机运行：上游 Key 与对外 Key 都用 AES-256 加密落在本地 SQLite，数据目录可从菜单「打开数据目录」查看。
      </div>
    </div>
  </div>`;
}

async function boot() {
  try {
    state.meta = await api('/admin/api/session');
  } catch {
    app.innerHTML = `<div class="login-wrap"><div class="login-card"><div class="login-title">网关无响应</div><div class="small muted">确认服务已启动后刷新页面。</div></div></div>`;
    return;
  }
  if (!state.meta.authenticated) renderLogin();
  else renderShell();
}

function renderLogin() {
  app.innerHTML = loginHtml();
  const form = document.getElementById('login-form');
  const error = document.getElementById('login-error');
  const setup = Boolean(state.meta?.needs_setup);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = form.querySelector('button');
    const password = document.getElementById('pw').value;
    if (setup) {
      const again = document.getElementById('pw2').value;
      if (password !== again) {
        error.style.display = 'block';
        error.textContent = '两次输入的密码不一致';
        return;
      }
    }
    btn.disabled = true;
    btn.textContent = setup ? '初始化中…' : '验证中…';
    try {
      if (setup) await api('/admin/api/setup', { method: 'POST', body: { password } });
      else await api('/admin/api/login', { method: 'POST', body: { password } });
      state.meta = await api('/admin/api/session');
      renderShell();
    } catch (err) {
      error.style.display = 'block';
      error.textContent = err.message;
      btn.disabled = false;
      btn.textContent = setup ? '设置并进入' : '进入控制台';
    }
  });
  document.getElementById('pw').focus();
}

function renderShell() {
  app.innerHTML = shellHtml();
  document.getElementById('btn-logout').addEventListener('click', async () => {
    await api('/admin/api/logout', { method: 'POST' }).catch(() => {});
    state.meta = await api('/admin/api/session').catch(() => ({ authenticated: false }));
    renderLogin();
  });
  document.getElementById('btn-copy-addr').addEventListener('click', async () => {
    await navigator.clipboard.writeText(baseUrl());
    toast('网关地址已复制');
  });
  document.getElementById('menu-toggle').addEventListener('click', () => {
    document.getElementById('sidebar').classList.toggle('open');
  });
  window.addEventListener('hashchange', route);
  route();
  checkUpdateBar();
  checkExposure();
}

/* 监听地址不是本机时，管理端就是「谁都能访问」的状态，顶栏必须一直提醒 */
async function checkExposure() {
  const bar = document.getElementById('expose-bar');
  if (!bar) return;
  try {
    const ping = await api('/admin/api/ping');
    if (ping.loopback) return;
    bar.hidden = false;
    bar.classList.add('danger');
    bar.innerHTML = `<span>${icon('alert')}</span><div><b>这个网关正监听 ${esc(ping.host || '0.0.0.0')}，管理端对整个网络开放。</b>
      <span class="small">只在内网自用就把它限制回 127.0.0.1；真要对外，请在前面套一层反向代理 + HTTPS，只暴露 /v1/ 接口。</span></div>`;
  } catch {
    /* 拿不到就静默，别在控制台里刷错误 */
  }
}

const UPDATE_SKIP_KEY = 'mg-update-skip';

/* 启动时静默问一次有没有新版本；断网、内网、被墙都不打扰用户 */
async function checkUpdateBar() {
  const bar = document.getElementById('update-bar');
  if (!bar) return;
  if (state.meta?.update_check === false) return;
  let info;
  try {
    info = await api('/admin/api/update');
  } catch {
    return;
  }
  if (!info || !info.has_update || !info.latest) return;
  if (localStorage.getItem(UPDATE_SKIP_KEY) === info.latest) return;

  const dmg = info.source === 'release-dmg';
  bar.innerHTML = `
    <span class="update-dot"></span>
    <span class="update-text">
      <b>新版本 ${esc(info.latest)}</b>
      <span class="update-sub">${dmg ? '安装包已发布，下载后覆盖安装即可，数据不会丢' : '已有新版本，去 Releases 页看看这次改了什么'}</span>
    </span>
    <span class="spacer"></span>
    <a class="btn sm primary" href="${esc(info.url)}" target="_blank" rel="noopener">去下载</a>
    <button class="btn sm" data-update-notes>更新说明</button>
    <button class="icon-btn" data-update-close title="不再提示这个版本">${icon('x')}</button>`;
  bar.hidden = false;

  bar.querySelector('[data-update-close]').addEventListener('click', () => {
    localStorage.setItem(UPDATE_SKIP_KEY, info.latest);
    bar.hidden = true;
  });
  const notes = bar.querySelector('[data-update-notes]');
  if (notes) {
    notes.addEventListener('click', () => {
      const box = bar.querySelector('.update-notes');
      if (box) {
        box.remove();
        return;
      }
      const pre = document.createElement('div');
      pre.className = 'update-notes';
      pre.textContent = info.notes || '这个版本没有附更新说明，点「去下载」看完整发布页。';
      bar.appendChild(pre);
    });
  }
}

async function route() {
  /* 支持 #/models?provider=xx 这种带参数的页内跳转（通道卡片上的模型数就是入口） */
  const raw = location.hash.replace(/^#\/?/, '') || 'overview';
  const [key, queryPart] = raw.split('?');
  const query = new URLSearchParams(queryPart || '');
  const target = ROUTES[key] ? key : 'overview';
  state.route = target;
  const conf = ROUTES[target];

  document.querySelectorAll('.nav-item').forEach((el) => {
    el.classList.toggle('active', el.dataset.route === target);
  });
  document.getElementById('page-title').textContent = conf.title;
  document.getElementById('page-sub').textContent = conf.sub;
  document.getElementById('sidebar')?.classList.remove('open');

  const page = document.getElementById('page');
  page.innerHTML = `<div class="card"><div class="card-body"><div class="skeleton" style="height:120px;border-radius:10px;background:rgba(255,255,255,.03)"></div></div></div>`;
  try {
    await conf.render(page, { state, baseUrl, refresh: route, query });
  } catch (err) {
    if (err.status === 401) {
      state.meta = { ...state.meta, authenticated: false };
      renderLogin();
      return;
    }
    page.innerHTML = `<div class="card"><div class="empty">${icon('alert')}<h3>加载失败</h3><p>${esc(err.message)}</p></div></div>`;
  }
}

boot();
