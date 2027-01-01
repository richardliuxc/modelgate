import { api, icon, esc, toast, fmtInt, fmtMs, fmtTime, timeAgo, confirmDialog } from '../core.js';

/* 任务记录：图像 / 视频这类异步任务的提交、状态、产物都在这。
   典型用途是「哪条视频任务卡住了」「转存到 OSS 成功了吗」。 */
export default async function render(el, ctx) {
  let filter = 'all';
  let kindFilter = '';
  let data = await api('/admin/api/tasks?limit=80');

  el.innerHTML = `
    <div class="row" style="margin-bottom:16px;flex-wrap:wrap;gap:10px">
      <div class="segmented" id="tk-filter">
        <button data-filter="all" class="on">全部<i class="seg-count" id="c-all"></i></button>
        <button data-filter="pending">进行中<i class="seg-count" id="c-pending"></i></button>
        <button data-filter="success">已完成<i class="seg-count" id="c-success"></i></button>
        <button data-filter="failed">失败<i class="seg-count" id="c-failed"></i></button>
      </div>
      <div class="segmented" id="tk-kind">
        <button data-kind="" class="on">全部类型</button>
        <button data-kind="image">图像</button>
        <button data-kind="video">视频</button>
      </div>
      <span class="spacer"></span>
      <button class="btn" id="tk-refresh-pending">${icon('refresh')}刷新进行中</button>
      <button class="btn" id="tk-reload">${icon('refresh')}重新加载</button>
      <button class="btn danger" id="tk-clear">${icon('trash')}清空</button>
    </div>
    <div class="card">
      <div class="card-head">
        <h2>任务记录</h2>
        <span class="sub" id="tk-sub"></span>
        <div class="actions"><span class="tag" id="tk-oss"></span></div>
      </div>
      <div id="tk-body"></div>
    </div>`;

  const statusTag = (t) => {
    const tone = t.status === 'success' ? 'green' : t.status === 'failed' ? 'red' : 'blue';
    const label = { queued: '排队中', running: '生成中', success: '已完成', failed: '失败' }[t.status] || t.status;
    return `<span class="tag ${tone}">${esc(label)}${t.status_text ? ` · ${esc(t.status_text)}` : ''}</span>`;
  };

  const mediaCell = (t) => {
    const url = t.stored_url || t.media_url;
    if (!url) return '<span class="muted small">—</span>';
    if (t.kind === 'video') {
      return `<video class="task-thumb" src="${esc(url)}" controls preload="metadata"></video>
        <div class="cell-sub"><a href="${esc(url)}" target="_blank" rel="noopener">打开原片</a></div>`;
    }
    return `<a href="${esc(url)}" target="_blank" rel="noopener"><img class="task-thumb" src="${esc(url)}" loading="lazy" alt="产物" /></a>`;
  };

  const draw = () => {
    document.getElementById('c-all').textContent = data.counts?.total || 0;
    document.getElementById('c-pending').textContent = data.counts?.pending || 0;
    document.getElementById('c-success').textContent = data.counts?.success || 0;
    document.getElementById('c-failed').textContent = data.counts?.failed || 0;
    document.getElementById('tk-oss').textContent = data.oss_enabled ? '对象存储已启用' : '对象存储未启用';
    document.getElementById('tk-oss').className = `tag ${data.oss_enabled ? 'green' : ''}`;
    document.getElementById('tk-sub').textContent = `${data.tasks.length} 条 · 最近在前`;

    const rows = data.tasks.filter((t) => {
      if (kindFilter && t.kind !== kindFilter) return false;
      if (filter === 'pending') return t.status === 'queued' || t.status === 'running';
      if (filter === 'success') return t.status === 'success';
      if (filter === 'failed') return t.status === 'failed';
      return true;
    });

    const host = document.getElementById('tk-body');
    if (!rows.length) {
      host.innerHTML = `<div class="empty">${icon('film')}<h3>还没有任务记录</h3><p>用调试台出图 / 提交视频任务，或让业务侧调用 /v1/images、/v1/videos，都会落在这里。</p></div>`;
      return;
    }

    host.innerHTML = `<div class="table-wrap"><table class="data">
      <thead><tr>
        <th>提交时间</th><th>类型</th><th>模型 / 通道</th><th>状态</th>
        <th class="num">耗时</th><th>产物</th><th></th>
      </tr></thead>
      <tbody>${rows
        .map(
          (t) => `<tr>
        <td class="tnum muted">${fmtTime(t.ts)}<div class="cell-sub">${timeAgo(t.ts)}</div></td>
        <td><span class="tag ${t.kind === 'video' ? 'violet' : 'accent'}">${t.kind === 'video' ? '视频' : '图像'}</span></td>
        <td>
          <div class="cell-main mono">${esc(t.model)}</div>
          <div class="cell-sub">${esc(t.provider_name)}${t.key_name ? ` · ${esc(t.key_name)}` : ''}${t.source === 'playground' && t.key_name !== '调试台' ? ' · 调试台' : ''}</div>
        </td>
        <td>
          ${statusTag(t)}
          ${t.upstream_id ? `<div class="cell-sub mono">${esc(t.upstream_id)}</div>` : ''}
          ${t.error ? `<div class="cell-sub" style="color:var(--danger)" title="${esc(t.error)}">${esc(t.error.slice(0, 60))}</div>` : ''}
        </td>
        <td class="num muted">${t.latency_ms ? fmtMs(t.latency_ms) : '—'}</td>
        <td class="task-media">${mediaCell(t)}</td>
        <td>
          <div class="row-actions">
            ${
              t.poll_suffix
                ? `<button class="icon-btn" data-refresh="${t.id}" title="向上游刷新状态">${icon('refresh')}</button>`
                : ''
            }
            ${
              t.media_url && data.oss_enabled && !t.stored_url
                ? `<button class="icon-btn" data-store="${t.id}" title="转存到对象存储">${icon('upload')}</button>`
                : ''
            }
            <button class="icon-btn danger" data-del="${t.id}" title="删除这条记录">${icon('trash')}</button>
          </div>
        </td>
      </tr>`,
        )
        .join('')}</tbody></table></div>`;

    host.querySelectorAll('[data-refresh]').forEach((btn) => btn.addEventListener('click', () => refreshOne(btn.dataset.refresh)));
    host.querySelectorAll('[data-store]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          const res = await api(`/admin/api/tasks/${btn.dataset.store}/store`, { method: 'POST' });
          toast('已转存到对象存储');
          data = await api('/admin/api/tasks?limit=80');
          draw();
          return res;
        } catch (err) {
          toast(err.message, 'err');
          btn.disabled = false;
        }
      }),
    );
    host.querySelectorAll('[data-del]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        await api('/admin/api/tasks', { method: 'DELETE', body: { ids: [Number(btn.dataset.del)] } });
        data = await api('/admin/api/tasks?limit=80');
        draw();
        toast('记录已删除');
      }),
    );
  };

  const refreshOne = async (id, silent) => {
    try {
      const res = await api(`/admin/api/tasks/${id}/refresh`, { method: 'POST' });
      if (!silent) toast(res.message || '已刷新');
      return res;
    } catch (err) {
      if (!silent) toast(err.message, 'err');
      return null;
    }
  };

  document.querySelectorAll('#tk-filter [data-filter]').forEach((btn) =>
    btn.addEventListener('click', () => {
      filter = btn.dataset.filter;
      document.querySelectorAll('#tk-filter [data-filter]').forEach((b) => b.classList.toggle('on', b === btn));
      draw();
    }),
  );
  document.querySelectorAll('#tk-kind [data-kind]').forEach((btn) =>
    btn.addEventListener('click', () => {
      kindFilter = btn.dataset.kind;
      document.querySelectorAll('#tk-kind [data-kind]').forEach((b) => b.classList.toggle('on', b === btn));
      draw();
    }),
  );

  document.getElementById('tk-reload').addEventListener('click', async () => {
    data = await api('/admin/api/tasks?limit=80');
    draw();
    toast('已重新加载');
  });

  document.getElementById('tk-refresh-pending').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const pending = data.tasks.filter((t) => t.poll_suffix && (t.status === 'queued' || t.status === 'running'));
    if (!pending.length) return toast('没有可刷新的进行中任务');
    btn.disabled = true;
    let done = 0;
    let moved = 0;
    for (const t of pending) {
      const res = await refreshOne(t.id, true);
      if (res) {
        done += 1;
        if (res.task?.status === 'success') moved += 1;
      }
    }
    data = await api('/admin/api/tasks?limit=80');
    draw();
    btn.disabled = false;
    toast(`已刷新 ${done} 条，其中 ${moved} 条完成`);
  });

  document.getElementById('tk-clear').addEventListener('click', async () => {
    const sure = await confirmDialog({
      title: '清空任务记录',
      message: '只删这里的留档，上游已经生成好的产物和 OSS 里的文件都不会动。',
      confirmText: '清空',
      danger: true,
    });
    if (!sure) return;
    const res = await api('/admin/api/tasks', { method: 'DELETE', body: {} });
    data = await api('/admin/api/tasks?limit=80');
    draw();
    toast(`已清空 ${res.removed || 0} 条记录`);
  });

  draw();
}
