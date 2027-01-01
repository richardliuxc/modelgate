import { api, icon, esc, toast, fmtInt, fmtMs, fmtTime, timeAgo, confirmDialog, modal, copyText } from '../core.js';

/* ---------- 产物预览 / 下载 / 外链 ---------- */

const productUrlOf = (t) => t.stored_url || t.media_url;

/* 下载走网关自己的接口：文件名和 Content-Disposition 由网关给，
   桌面壳不用把外链交给系统浏览器，也就不会出现「点一下直接飞进下载目录」 */
async function downloadTask(id, btn) {
  if (btn) btn.disabled = true;
  try {
    const res = await fetch(`/admin/api/tasks/${id}/download`, { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`下载失败：${res.status}`);
    const blob = await res.blob();
    const disposition = res.headers.get('content-disposition') || '';
    const nameMatch = /filename="?([^";]+)"?/.exec(disposition);
    const name = nameMatch ? nameMatch[1] : `modelgate-${id}`;
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 4000);
    toast('已开始下载');
  } catch (err) {
    toast(err.message, 'err', 4000);
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* 「外链」是显式动作：交给系统浏览器打开，桌面上点预览不会走到这里 */
function openExternal(url) {
  if (!url) return;
  window.open(url, '_blank', 'noopener');
}

/* 应用内灯箱：图片可缩放、可切上一张/下一张、能复制链接和下载；视频给播放器 */
function openLightbox(items, start) {
  let index = Math.max(0, Math.min(start, items.length - 1));
  let zoom = 1;

  const renderBody = () => {
    const t = items[index];
    const url = productUrlOf(t);
    if (!url) return '<div class="empty"><p>这条任务还没有产物</p></div>';
    if (t.kind === 'video') {
      return `<div class="lb-stage">
        <video class="lb-video" src="${esc(url)}" controls autoplay playsinline></video>
      </div>`;
    }
    return `<div class="lb-stage"><img class="lb-image" src="${esc(url)}" alt="产物" style="transform:scale(${zoom})" /></div>`;
  };

  /* 底部两层：第一行元数据单行铺开（以前挤在窄列里被压成竖排），第二行操作按钮 */
  const renderFoot = () => {
    const t = items[index];
    const isVideo = t.kind === 'video';
    const meta = [t.model, t.provider_name, fmtTime(t.ts), t.stored_url ? '已转存对象存储' : '']
      .filter(Boolean)
      .join(' · ');
    const multi = items.length > 1;
    return `<div class="lb-foot">
      <div class="lb-meta" title="${esc(meta)}">${esc(meta)}</div>
      <div class="lb-actions">
        ${multi ? `<button class="btn" data-lb-prev title="上一张（←）" aria-label="上一张" ${index === 0 ? 'disabled' : ''}>${icon('chevron-left')}上一张</button>
        <button class="btn" data-lb-next title="下一张（→）" aria-label="下一张" ${index === items.length - 1 ? 'disabled' : ''}>下一张${icon('chevron-right')}</button>` : ''}
        ${isVideo ? '' : `<span class="lb-zoom-wrap">
          <button class="icon-btn" data-lb-zoom-out title="缩小（也可用滚轮）" aria-label="缩小">${icon('zoom-out')}</button>
          <span class="lb-zoom" data-lb-zoom>100%</span>
          <button class="icon-btn" data-lb-zoom-in title="放大（也可用滚轮）" aria-label="放大">${icon('zoom-in')}</button>
        </span>`}
        <button class="btn" data-lb-copy title="复制这张产物的对外链接">${icon('copy')}复制链接</button>
        <button class="btn" data-lb-external title="用系统浏览器打开原图">${icon('external')}浏览器打开</button>
        <button class="btn primary" data-lb-download title="保存到本机">${icon('download')}下载</button>
      </div>
      <div class="lb-hint">${multi ? '← / → 切换图片 · ' : ''}Esc 关闭${isVideo ? '' : ' · 滚轮缩放'}</div>
    </div>`;
  };

  const close = modal({
    title: items.length > 1 ? `产物预览 · ${index + 1}/${items.length}` : '产物预览',
    sub: '',
    wide: true,
    body: renderBody(),
    foot: renderFoot(),
    onMount(panel) {
      /* 灯箱自己一套底部布局：两层堆叠，遮罩加深 */
      panel.querySelector('.modal-foot')?.classList.add('lb-wrap');
      panel.closest('.overlay')?.classList.add('lb-overlay');
      const stage = panel.querySelector('.lb-stage');
      const image = panel.querySelector('.lb-image');
      const zoomLabel = panel.querySelector('[data-lb-zoom]');
      const applyZoom = (next) => {
        zoom = Math.min(4, Math.max(0.25, next));
        if (image) image.style.transform = `scale(${zoom})`;
        if (zoomLabel) zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
      };
      stage.addEventListener('wheel', (e) => {
        if (!image) return;
        e.preventDefault();
        applyZoom(zoom + (e.deltaY < 0 ? 0.15 : -0.15));
      }, { passive: false });
      panel.querySelector('[data-lb-zoom-in]')?.addEventListener('click', () => applyZoom(zoom + 0.25));
      panel.querySelector('[data-lb-zoom-out]')?.addEventListener('click', () => applyZoom(zoom - 0.25));
      /* 复制给行内反馈，不只看 toast */
      const copyBtn = panel.querySelector('[data-lb-copy]');
      copyBtn?.addEventListener('click', async () => {
        const ok = await copyText(productUrlOf(items[index]), '产物外链已复制');
        if (!ok || !copyBtn.isConnected) return;
        const original = copyBtn.innerHTML;
        copyBtn.innerHTML = `${icon('check')}已复制`;
        copyBtn.classList.add('done');
        setTimeout(() => {
          if (!copyBtn.isConnected) return;
          copyBtn.innerHTML = original;
          copyBtn.classList.remove('done');
        }, 1400);
      });
      panel.querySelector('[data-lb-external]')?.addEventListener('click', () => openExternal(productUrlOf(items[index])));
      panel.querySelector('[data-lb-download]')?.addEventListener('click', (e) => downloadTask(items[index].id, e.currentTarget));
      panel.querySelector('[data-lb-prev]')?.addEventListener('click', () => {
        index = Math.max(0, index - 1);
        zoom = 1;
        close();
        openLightbox(items, index);
      });
      panel.querySelector('[data-lb-next]')?.addEventListener('click', () => {
        index = Math.min(items.length - 1, index + 1);
        zoom = 1;
        close();
        openLightbox(items, index);
      });
      /* 键盘左右翻、Esc 关闭 */
      const onKey = (e) => {
        if (e.key === 'ArrowLeft' && index > 0) {
          index -= 1;
          zoom = 1;
          close();
          openLightbox(items, index);
          document.removeEventListener('keydown', onKey);
        } else if (e.key === 'ArrowRight' && index < items.length - 1) {
          index += 1;
          zoom = 1;
          close();
          openLightbox(items, index);
          document.removeEventListener('keydown', onKey);
        } else if (e.key === 'Escape') {
          close();
          document.removeEventListener('keydown', onKey);
        }
      };
      document.addEventListener('keydown', onKey);
    },
  });
}

/* 任务记录：图像 / 视频这类异步任务的提交、状态、产物都在这。
   典型用途是「哪条视频任务卡住了」「转存到 OSS 成功了吗」。 */
export default async function render(el, ctx) {
  let filter = 'all';
  let kindFilter = '';
  const inTrash = () => filter === 'trash';
  const load = async () => api(`/admin/api/tasks?limit=80${inTrash() ? '&trash=1' : ''}`);
  let data = await load();

  el.innerHTML = `
    <div class="row" style="margin-bottom:16px;flex-wrap:wrap;gap:10px">
      <div class="segmented" id="tk-filter">
        <button data-filter="all" class="on">全部<i class="seg-count" id="c-all"></i></button>
        <button data-filter="pending">进行中<i class="seg-count" id="c-pending"></i></button>
        <button data-filter="success">已完成<i class="seg-count" id="c-success"></i></button>
        <button data-filter="failed">失败<i class="seg-count" id="c-failed"></i></button>
        <button data-filter="trash" title="已删除的记录先放这里，可以还原">回收站<i class="seg-count" id="c-trash"></i></button>
      </div>
      <div class="segmented" id="tk-kind">
        <button data-kind="" class="on">全部类型</button>
        <button data-kind="image">图像</button>
        <button data-kind="video">视频</button>
      </div>
      <span class="spacer"></span>
      <button class="btn" id="tk-copy-all" title="复制当前筛选下所有产物的外链，一行一个">${icon('copy')}复制全部链接</button>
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

  /* 缩略图只做「预览」：以前是 <a target="_blank">，桌面壳会把外链导航交给系统浏览器，
     图片链接一到浏览器就静默落到下载目录。现在点击开应用内预览，下载单独一个按钮 */
  const mediaCell = (t) => {
    const url = t.stored_url || t.media_url;
    if (!url) return '<span class="muted small">—</span>';
    if (t.kind === 'video') {
      return `<button type="button" class="thumb-btn" data-preview="${t.id}" title="点击预览播放（不会下载）">
          <video class="task-thumb" src="${esc(url)}#t=0.1" preload="metadata" muted></video>
          <span class="thumb-badge">${icon('film')}播放</span>
        </button>`;
    }
    return `<button type="button" class="thumb-btn" data-preview="${t.id}" title="点击预览大图（不会下载）">
        <img class="task-thumb" src="${esc(url)}" loading="lazy" alt="产物" />
        <span class="thumb-badge">${icon('eye')}预览</span>
      </button>`;
  };

  const productUrl = (t) => t.stored_url || t.media_url;

  const visibleRows = () =>
    data.tasks.filter((t) => {
      if (kindFilter && t.kind !== kindFilter) return false;
      if (inTrash()) return true;
      if (filter === 'pending') return t.status === 'queued' || t.status === 'running';
      if (filter === 'success') return t.status === 'success';
      if (filter === 'failed') return t.status === 'failed';
      return true;
    });

  const draw = () => {
    document.getElementById('c-all').textContent = data.counts?.total || 0;
    document.getElementById('c-pending').textContent = data.counts?.pending || 0;
    document.getElementById('c-success').textContent = data.counts?.success || 0;
    document.getElementById('c-failed').textContent = data.counts?.failed || 0;
    document.getElementById('c-trash').textContent = data.counts?.trash || 0;
    document.getElementById('tk-oss').textContent = data.oss_enabled ? '对象存储已启用' : '对象存储未启用';
    document.getElementById('tk-oss').className = `tag ${data.oss_enabled ? 'green' : ''}`;
    document.getElementById('tk-sub').textContent = inTrash()
      ? `${data.tasks.length} 条 · 删除时间在前`
      : `${data.tasks.length} 条 · 最近在前`;
    const clearBtn = document.getElementById('tk-clear');
    clearBtn.innerHTML = inTrash() ? `${icon('trash')}清空回收站` : `${icon('trash')}清空`;
    clearBtn.title = inTrash() ? '彻底删掉回收站里的记录，删了就找不回来' : '记录移入回收站，可以还原';

    const rows = visibleRows();

    const host = document.getElementById('tk-body');
    if (!rows.length) {
      host.innerHTML = inTrash()
        ? `<div class="empty">${icon('trash')}<h3>回收站是空的</h3><p>删掉的记录会先放这里，随时能还原；确认不要了再清空。</p></div>`
        : `<div class="empty">${icon('film')}<h3>还没有任务记录</h3><p>用调试台出图 / 提交视频任务，或让业务侧调用 /v1/images、/v1/videos，都会落在这里。</p></div>`;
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
              productUrl(t)
                ? `<button class="icon-btn" data-preview="${t.id}" title="预览（不下载）" aria-label="预览">${icon('eye')}</button>
                   <button class="icon-btn" data-download="${t.id}" title="下载到本机（另存为文件）" aria-label="下载">${icon('download')}</button>
                   <button class="icon-btn" data-copy="${t.id}" title="复制产物外链" aria-label="复制外链">${icon('copy')}</button>
                   <button class="icon-btn" data-external="${t.id}" title="用系统浏览器打开原图 / 原片" aria-label="外部打开">${icon('external')}</button>`
                : ''
            }
            ${
              !inTrash() && t.poll_suffix
                ? `<button class="icon-btn" data-refresh="${t.id}" title="向上游刷新状态" aria-label="刷新状态">${icon('refresh')}</button>`
                : ''
            }
            ${
              !inTrash() && t.media_url && data.oss_enabled && !t.stored_url
                ? `<button class="icon-btn" data-store="${t.id}" title="转存到对象存储" aria-label="转存到对象存储">${icon('upload')}</button>`
                : ''
            }
            ${
              inTrash()
                ? `<button class="icon-btn" data-restore="${t.id}" title="还原这条记录" aria-label="还原">${icon('refresh')}</button>
                   <button class="icon-btn danger" data-purge="${t.id}" title="永久删除（找不回来）" aria-label="永久删除">${icon('trash')}</button>`
                : `<button class="icon-btn danger" data-del="${t.id}" title="移入回收站（可还原，不动上游产物）" aria-label="移入回收站">${icon('trash')}</button>`
            }
          </div>
        </td>
      </tr>`,
        )
        .join('')}</tbody></table></div>`;

    const previewable = rows.filter((t) => productUrl(t));
    host.querySelectorAll('[data-preview]').forEach((btn) =>
      btn.addEventListener('click', () => {
        const id = Number(btn.dataset.preview);
        const idx = previewable.findIndex((t) => t.id === id);
        openLightbox(previewable, idx < 0 ? 0 : idx);
      }),
    );
    host.querySelectorAll('[data-download]').forEach((btn) =>
      btn.addEventListener('click', () => downloadTask(Number(btn.dataset.download), btn)),
    );
    host.querySelectorAll('[data-copy]').forEach((btn) =>
      btn.addEventListener('click', () => {
        const t = data.tasks.find((x) => x.id === Number(btn.dataset.copy));
        copyText(productUrl(t) || '', '产物外链已复制');
      }),
    );
    host.querySelectorAll('[data-external]').forEach((btn) =>
      btn.addEventListener('click', () => {
        const t = data.tasks.find((x) => x.id === Number(btn.dataset.external));
        if (t) openExternal(productUrl(t));
      }),
    );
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
        const id = Number(btn.dataset.del);
        const row = data.tasks.find((x) => x.id === id);
        const sure = await confirmDialog({
          title: '移入回收站',
          message: `这条记录会先放进回收站，随时能还原。上游已经生成好的产物和对象存储里的文件都不会动。${row?.model ? `（${row.model}）` : ''}`,
          confirmText: '移入回收站',
          danger: true,
        });
        if (!sure) return;
        try {
          await api('/admin/api/tasks', { method: 'DELETE', body: { ids: [id] } });
          data = await load();
          draw();
          toast('已移入回收站');
        } catch (err) {
          toast(err.message, 'err');
        }
      }),
    );
    host.querySelectorAll('[data-restore]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        try {
          await api(`/admin/api/tasks/${btn.dataset.restore}/restore`, { method: 'POST' });
          data = await load();
          draw();
          toast('已还原到任务记录');
        } catch (err) {
          toast(err.message, 'err');
        }
      }),
    );
    host.querySelectorAll('[data-purge]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        const id = Number(btn.dataset.purge);
        const row = data.tasks.find((x) => x.id === id);
        const sure = await confirmDialog({
          title: '永久删除这条记录',
          message: `删掉以后找不回来，回收站里也不会再有。${row?.model ? `（${row.model}）` : ''}已经在对象存储里的产物文件不会被删除。`,
          confirmText: '永久删除',
          danger: true,
        });
        if (!sure) return;
        try {
          await api('/admin/api/tasks/purge', { method: 'POST', body: { ids: [id] } });
          data = await load();
          draw();
          toast('已永久删除');
        } catch (err) {
          toast(err.message, 'err');
        }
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
    btn.addEventListener('click', async () => {
      filter = btn.dataset.filter;
      document.querySelectorAll('#tk-filter [data-filter]').forEach((b) => b.classList.toggle('on', b === btn));
      try {
        data = await load();
      } catch (err) {
        toast(err.message, 'err');
      }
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

  document.getElementById('tk-copy-all').addEventListener('click', async () => {
    const links = visibleRows()
      .map((t) => productUrl(t))
      .filter(Boolean);
    if (!links.length) return toast('当前筛选下没有可复制的产物链接', 'err');
    const unique = [...new Set(links)];
    await copyText(unique.join('\n'), `已复制 ${unique.length} 条产物链接`);
  });

  document.getElementById('tk-reload').addEventListener('click', async () => {
    data = await load();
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

  /* 清空：普通视图是「全部移入回收站」，回收站视图才是真删（再确认一次） */
  document.getElementById('tk-clear').addEventListener('click', async () => {
    if (inTrash()) {
      const sure = await confirmDialog({
        title: '清空回收站',
        message: '回收站里的记录会被彻底删除，之后再也找不回来。对象存储里已经转存的产物文件不会被删除。',
        confirmText: '全部删掉',
        danger: true,
      });
      if (!sure) return;
      const res = await api('/admin/api/tasks/purge', { method: 'POST', body: {} });
      data = await load();
      draw();
      toast(`回收站已清空（${res.removed || 0} 条）`);
      return;
    }
    const sure = await confirmDialog({
      title: '清空任务记录',
      message: '所有记录会先移入回收站，随时能还原；上游已经生成好的产物和对象存储里的文件都不会动。',
      confirmText: '全部移入回收站',
      danger: true,
    });
    if (!sure) return;
    const res = await api('/admin/api/tasks', { method: 'DELETE', body: {} });
    data = await load();
    draw();
    toast(`已移入回收站 ${res.moved || 0} 条`);
  });

  draw();
}
