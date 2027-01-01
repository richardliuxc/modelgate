import { api, icon, esc, toast, modal, confirmDialog, fmtInt, fmtMs, fmtTime, KIND_LABEL } from '../core.js';

export default async function render(el, ctx) {
  let status = 'all';
  let keyword = '';

  el.innerHTML = `
    <div class="row" style="margin-bottom:16px;gap:10px;flex-wrap:wrap">
      <div class="segmented" id="status-filter">
        <button data-status="all" class="on">全部</button>
        <button data-status="ok">成功</button>
        <button data-status="error">失败</button>
      </div>
      <div class="search-wrap">
        <span class="ico">${icon('search')}</span>
        <input class="input" id="kw" placeholder="搜模型 / 密钥 / 通道" style="width:230px" />
      </div>
      <span class="spacer"></span>
      <button class="btn sm ghost" id="refresh">${icon('refresh')}刷新</button>
      <button class="btn sm danger" id="clear">${icon('trash')}清空日志</button>
    </div>
    <div class="card">
      <div class="card-head"><h2>调用记录</h2><span class="sub" id="log-count"></span></div>
      <div id="log-table"></div>
    </div>`;

  const draw = async () => {
    const host = document.getElementById('log-table');
    let data;
    try {
      data = await api(`/admin/api/logs?limit=100&status=${status}&q=${encodeURIComponent(keyword)}`);
    } catch (err) {
      host.innerHTML = `<div class="empty">${icon('alert')}<h3>读取失败</h3><p>${esc(err.message)}</p></div>`;
      return;
    }
    const logs = data.logs;
    document.getElementById('log-count').textContent = `${logs.length} 条（最多 100）`;
    if (!logs.length) {
      host.innerHTML = `<div class="empty">${icon('list')}<h3>没有记录</h3><p>网关还没有收到符合筛选条件的调用。</p></div>`;
      return;
    }
    host.innerHTML = `<div class="table-wrap"><table class="data">
      <thead><tr><th>时间</th><th>模型</th><th>类型</th><th>密钥</th><th>状态</th><th class="num">耗时</th><th class="num">Token</th><th></th></tr></thead>
      <tbody>${logs
        .map(
          (l) => `<tr data-log="${l.id}" style="cursor:pointer">
          <td class="muted tnum" style="white-space:nowrap">${fmtTime(l.ts)}</td>
          <td><span class="cell-main mono">${esc(l.model || '—')}</span><div class="cell-sub">${esc(l.provider_name || '')}</div></td>
          <td><span class="tag">${KIND_LABEL[l.kind] || l.kind || '—'}</span></td>
          <td class="small muted">${esc(l.key_name || '—')}</td>
          <td><span class="tag ${l.status >= 200 && l.status < 300 ? 'green' : 'red'}">${l.status || '—'}</span></td>
          <td class="num muted">${fmtMs(l.latency_ms)}</td>
          <td class="num">${fmtInt(l.total_tokens)}${l.usage_estimated ? ' <span class="tag">估</span>' : ''}</td>
          <td class="cell-ico"><span>${icon('external')}</span></td>
        </tr>`,
        )
        .join('')}</tbody></table></div>`;

    host.querySelectorAll('[data-log]').forEach((tr) => {
      tr.addEventListener('click', () => showDetail(logs.find((l) => String(l.id) === tr.dataset.log)));
    });
  };

  document.querySelectorAll('#status-filter [data-status]').forEach((btn) => {
    btn.addEventListener('click', () => {
      status = btn.dataset.status;
      document.querySelectorAll('#status-filter [data-status]').forEach((b) => b.classList.toggle('on', b === btn));
      draw();
    });
  });
  let timer = null;
  document.getElementById('kw').addEventListener('input', (e) => {
    keyword = e.target.value.trim();
    clearTimeout(timer);
    timer = setTimeout(draw, 250);
  });
  document.getElementById('refresh').addEventListener('click', draw);
  document.getElementById('clear').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: '清空全部调用记录',
      message: '日志用于排查和用量统计，清空后今日概览数据会归零，且不可恢复。',
      confirmText: '清空',
      danger: true,
    });
    if (!ok) return;
    await api('/admin/api/logs', { method: 'DELETE' });
    toast('日志已清空');
    draw();
  });

  await draw();
}

function showDetail(l) {
  if (!l) return;
  modal({
    title: '请求详情',
    sub: `#${l.id} · ${fmtTime(l.ts)}`,
    body: `
      <div class="kv">
        <div class="k">模型</div><div class="v mono">${esc(l.model || '—')}</div>
        <div class="k">上游通道</div><div class="v">${esc(l.provider_name || '—')}</div>
        <div class="k">类型</div><div class="v">${KIND_LABEL[l.kind] || l.kind || '—'}</div>
        <div class="k">密钥</div><div class="v">${esc(l.key_name || '—')}</div>
        <div class="k">状态码</div><div class="v"><span class="tag ${l.status >= 200 && l.status < 300 ? 'green' : 'red'}">${l.status}</span></div>
        <div class="k">耗时</div><div class="v">${fmtMs(l.latency_ms)}</div>
        <div class="k">Token</div><div class="v">输入 ${fmtInt(l.prompt_tokens)} · 输出 ${fmtInt(l.completion_tokens)} · 合计 ${fmtInt(l.total_tokens)}${
          l.usage_estimated ? '<span class="small muted">（上游没回 usage，按估算记）</span>' : ''
        }</div>
        <div class="k">来源 IP</div><div class="v mono">${esc(l.ip || '—')}</div>
        <div class="k">上游地址</div><div class="v mono small">${esc(l.detail || '—')}</div>
      </div>
      ${l.error ? `<div class="field"><label>错误内容</label><pre class="snippet" style="max-height:220px;white-space:pre-wrap">${esc(l.error)}</pre></div>` : ''}`,
    foot: `<span class="left"></span><button class="btn primary" data-close>关闭</button>`,
  });
}
