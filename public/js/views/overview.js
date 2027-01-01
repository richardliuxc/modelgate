import { api, icon, esc, fmtNum, fmtInt, fmtMs, timeAgo, KIND_LABEL, KIND_ICON } from '../core.js';

export default async function render(el, ctx) {
  const data = await api('/admin/api/overview');
  const { today, yesterday, series, providers, counts, recent, cost } = data;

  const successRate = today.requests ? Math.round((today.success / today.requests) * 1000) / 10 : null;
  const reqDelta = yesterday.requests ? ((today.requests - yesterday.requests) / yesterday.requests) * 100 : null;
  const tokenDelta = yesterday.tokens ? ((today.tokens - yesterday.tokens) / yesterday.tokens) * 100 : null;

  const maxReq = Math.max(1, ...series.map((s) => s.requests));
  /* 自用小流量下花钱很少，两位小数会全变 0.00，少于 1 元时多给一位 */
  const money = (v) => {
    const n = Number(v || 0);
    if (!n) return '0.00';
    return n < 1 ? n.toFixed(3) : n.toFixed(2);
  };

  el.innerHTML = `
  <div class="grid grid-4" style="margin-bottom:16px">
    <div class="card kpi">
      <div class="label">${icon('bolt')} 今日请求</div>
      <div class="value">${fmtInt(today.requests)}<small>次</small></div>
      <div class="foot">${
        /* 跨日时今日还是 0，这时候算出来的 -100% 会满眼红字，看着像网关挂了，改成中性提示 */
        !today.requests
          ? '<span class="muted">今日暂无请求</span>'
          : reqDelta === null
            ? '<span class="muted">昨天没有记录</span>'
            : `<span class="delta ${reqDelta >= 0 ? 'up' : 'down'}">${reqDelta >= 0 ? '↑' : '↓'} ${Math.abs(reqDelta).toFixed(1)}%</span><span>较昨日</span>`
      }</div>
    </div>
    <div class="card kpi">
      <div class="label">${icon('check')} 成功率</div>
      <div class="value">${successRate === null ? '—' : successRate + '<small>%</small>'}</div>
      <div class="foot"><span class="muted">${fmtInt(today.success)} / ${fmtInt(today.requests)} 成功</span></div>
    </div>
    <div class="card kpi">
      <div class="label">${icon('clock')} 平均延迟</div>
      <div class="value">${today.latency ? fmtMs(today.latency) : '—'}</div>
      <div class="foot"><span class="muted">从网关到上游的往返</span></div>
    </div>
    <div class="card kpi">
      <div class="label">${icon('cube')} 今日 Token</div>
      <div class="value">${fmtNum(today.tokens)}</div>
      <div class="foot">${
        !today.tokens
          ? '<span class="muted">按上游返回的 usage 统计</span>'
          : tokenDelta === null
            ? '<span class="muted">昨天没有记录</span>'
            : `<span class="delta ${tokenDelta >= 0 ? 'up' : 'down'}">${tokenDelta >= 0 ? '↑' : '↓'} ${Math.abs(tokenDelta).toFixed(1)}%</span><span>较昨日</span>`
      }</div>
    </div>
  </div>

  <div class="grid" style="grid-template-columns:minmax(0,1.55fr) minmax(0,1fr);margin-bottom:16px">
    <div class="card">
      <div class="card-head">
        <h2>近 7 日请求</h2>
        <span class="sub">每天 00:00 截止</span>
        <div class="actions"><span class="tag">${fmtInt(series.reduce((a, b) => a + b.requests, 0))} 次</span></div>
      </div>
      <div class="card-body">
        <div class="chart">
          ${series
            .map(
              (s) => `
            <div class="bar-col" title="${s.date} · ${s.requests} 次 · ${fmtNum(s.tokens)} token">
              <div class="bar-val">${s.requests || ''}</div>
              <div class="bar" style="height:${Math.max((s.requests / maxReq) * 100, s.requests ? 6 : 2)}%"></div>
              <div class="bar-label">${s.date.slice(5)}</div>
            </div>`,
            )
            .join('')}
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <h2>接入概况</h2>
        <div class="actions"><a class="btn sm ghost" href="#/providers">管理通道 ${icon('external')}</a></div>
      </div>
      <div class="card-body" style="display:flex;flex-direction:column;gap:14px">
        <div class="row" style="gap:10px">
          <div style="flex:1"><div class="small muted">上游通道</div><div style="font-size:20px;font-weight:640" class="tnum">${counts.providers}</div></div>
          <div style="flex:1"><div class="small muted">在暴露模型</div><div style="font-size:20px;font-weight:640" class="tnum">${counts.models}</div></div>
          <div style="flex:1"><div class="small muted">有效密钥</div><div style="font-size:20px;font-weight:640" class="tnum">${counts.keys}</div></div>
        </div>
        <div class="divider"></div>
        <div class="row" style="gap:10px;align-items:baseline">
          <div><div class="small muted">今日成本</div><div style="font-size:20px;font-weight:640" class="tnum">¥${money(cost?.today)}</div></div>
          <div><div class="small muted">近 7 日</div><div style="font-size:20px;font-weight:640" class="tnum">¥${money(cost?.week)}</div></div>
          <span class="spacer"></span>
          <span class="small muted">按当前模型单价估算</span>
        </div>
        <div class="divider"></div>
        <div style="display:flex;flex-direction:column;gap:9px">
          ${
            providers.length
              ? providers
                  .slice(0, 4)
                  .map(
                    (p) => `
                <div class="row" style="gap:9px">
                  <span class="dot ${p.last_status === 'ok' ? 'ok' : p.last_status === 'fail' ? 'fail' : 'unknown'}"></span>
                  <span style="font-size:12.5px;font-weight:550">${esc(p.name)}</span>
                  <span class="tag">${KIND_LABEL[p.kind] || p.kind}</span>
                  <span class="spacer"></span>
                  <span class="small muted tnum">${p.model_count} 个模型</span>
                </div>`,
                  )
                  .join('')
              : `<div class="empty" style="padding:18px 6px">${icon('server')}<h3>还没有上游通道</h3><p>先添加一个，再拉取它的模型列表。</p><a class="btn sm primary" href="#/providers">添加通道</a></div>`
          }
        </div>
      </div>
    </div>
  </div>

  <div class="card">
    <div class="card-head">
      <h2>最近请求</h2>
      <div class="actions"><a class="btn sm ghost" href="#/logs">全部日志 ${icon('external')}</a></div>
    </div>
    ${
      recent.length
        ? `<div class="table-wrap"><table class="data">
        <thead><tr><th>时间</th><th>模型</th><th>密钥</th><th>状态</th><th class="num">耗时</th><th class="num">Token</th></tr></thead>
        <tbody>${recent
          .map(
            (r) => `<tr>
              <td class="muted tnum">${timeAgo(r.ts)}</td>
              <td><span class="cell-main">${esc(r.model || '—')}</span><div class="cell-sub">${esc(r.provider_name || '')}</div></td>
              <td class="muted">${esc(r.key_name || '—')}</td>
              <td><span class="tag ${r.status >= 200 && r.status < 300 ? 'green' : 'red'}">${r.status}</span></td>
              <td class="num muted">${fmtMs(r.latency_ms)}</td>
              <td class="num">${fmtInt(r.total_tokens)}</td>
            </tr>`,
          )
          .join('')}</tbody></table></div>`
        : `<div class="empty">${icon('list')}<h3>还没有请求</h3><p>配好通道和密钥后，用 curl 打一次 /v1/chat/completions 就会出现在这里。</p></div>`
    }
  </div>`;
}
