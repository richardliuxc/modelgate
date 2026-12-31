import { api, icon, esc, toast, modal, confirmDialog, copyText, fmtInt, fmtDate, timeAgo, KIND_LABEL, MODEL_KINDS } from '../core.js';

export default async function render(el, ctx) {
  const [{ keys }, { models }] = await Promise.all([api('/admin/api/keys'), api('/admin/api/models')]);

  el.innerHTML = `
    <div class="row" style="margin-bottom:16px">
      <div class="section-title">
        <h2>密钥</h2>
        <span class="sub">${keys.length} 个 · 只显示掩码，完整 Key 可随时复制</span>
      </div>
      <div class="spacer"></div>
      <button class="btn primary" id="add-key" ${models.length ? '' : 'disabled title="先导入模型"'}>${icon('plus')}签发密钥</button>
    </div>
    ${
      keys.length
        ? `<div class="grid" style="grid-template-columns:repeat(auto-fill,minmax(360px,1fr))">${keys.map((k) => keyCard(k)).join('')}</div>`
        : `<div class="card"><div class="empty">${icon('key')}<h3>还没有对外密钥</h3><p>签发一个 sk-gw Key 给你的应用，额度、频率、可用模型都能单独设。</p></div></div>`
    }`;

  el.querySelector('#add-key')?.addEventListener('click', () => openCreate(models, ctx));

  el.querySelectorAll('[data-act]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const k = keys.find((x) => x.id === btn.dataset.id);
      const act = btn.dataset.act;
      if (act === 'reveal') {
        const res = await api(`/admin/api/keys/${k.id}/reveal`);
        copyText(res.key, '完整 Key 已复制');
      }
      if (act === 'edit') openEdit(k, models, ctx);
      if (act === 'delete') {
        const okDel = await confirmDialog({
          title: `删除密钥「${k.name}」`,
          message: '删除后使用该 Key 的调用会立即返回 401，且不可恢复。',
          confirmText: '删除密钥',
          danger: true,
        });
        if (!okDel) return;
        await api(`/admin/api/keys/${k.id}`, { method: 'DELETE' });
        toast('密钥已删除');
        ctx.refresh();
      }
    });
  });

  el.querySelectorAll('[data-toggle]').forEach((cb) => {
    cb.addEventListener('change', async () => {
      try {
        await api(`/admin/api/keys/${cb.dataset.toggle}`, { method: 'PATCH', body: { enabled: cb.checked } });
        toast(cb.checked ? '密钥已启用' : '密钥已停用');
        ctx.refresh();
      } catch (err) {
        cb.checked = !cb.checked;
        toast(err.message, 'err');
      }
    });
  });
}

function keyCard(k) {
  const used = Number(k.used_tokens) || 0;
  const quota = Number(k.quota_tokens) || 0;
  const pct = quota ? Math.min(100, (used / quota) * 100) : 0;
  const expired = k.expires_at && k.expires_at < Date.now();
  const disabled = !k.enabled;
  return `
  <div class="card" style="opacity:${disabled || expired ? 0.62 : 1}">
    <div style="padding:15px 16px 13px;display:flex;flex-direction:column;gap:10px">
      <div class="row" style="gap:9px">
        <div class="avatar" style="background:rgba(242,169,59,.1)">${icon('key')}</div>
        <div style="min-width:0">
          <div style="font-weight:620;display:flex;gap:7px;align-items:center">${esc(k.name)}
            ${disabled ? '<span class="tag">停用</span>' : ''}
            ${expired ? '<span class="tag red">已过期</span>' : ''}
          </div>
          <div class="small muted mono">${esc(k.masked)}</div>
        </div>
        <span class="spacer"></span>
        <label class="switch"><input type="checkbox" data-toggle="${k.id}" ${k.enabled ? 'checked' : ''}/><span class="track"></span></label>
      </div>
      <div style="display:flex;flex-direction:column;gap:6px">
        <div class="row small muted" style="gap:6px">
          <span>用量</span>
          <span class="spacer"></span>
          <span class="tnum">${fmtInt(used)}${quota ? ' / ' + fmtInt(quota) : ' / 不限'} token</span>
        </div>
        <div class="meter"><span style="width:${quota ? pct : Math.min(100, used ? 8 : 0)}%;opacity:${quota ? 1 : 0.5}"></span></div>
      </div>
      <div class="row small muted" style="gap:14px;flex-wrap:wrap">
        <span>频率 <b style="color:var(--text-2)">${k.rpm ? k.rpm + ' 次/分' : '不限'}</b></span>
        <span>模型 <b style="color:var(--text-2)">${k.allowed.length ? k.allowed.length + ' 个白名单' : '全部'}</b></span>
        <span>最近 <b style="color:var(--text-2)">${k.last_used_at ? timeAgo(k.last_used_at) : '未使用'}</b></span>
        ${k.expires_at ? `<span>到期 <b style="color:var(--text-2)">${fmtDate(k.expires_at)}</b></span>` : ''}
      </div>
    </div>
    <div class="row" style="padding:9px 12px;border-top:1px solid var(--line);gap:4px">
      <button class="btn xs" data-act="reveal" data-id="${k.id}">${icon('copy')}复制完整 Key</button>
      <span class="spacer"></span>
      <button class="icon-btn" data-act="edit" data-id="${k.id}" title="编辑">${icon('edit')}</button>
      <button class="icon-btn danger" data-act="delete" data-id="${k.id}" title="删除">${icon('trash')}</button>
    </div>
  </div>`;
}

/* 选模型：模型一多纯滚动找不着，这里给搜索 + 分组吸顶 + 分组全选，
   已停用的模型也标出来——白名单里挂着停用模型，对外其实调不通 */
function modelsPicker(models, selected) {
  const groups = MODEL_KINDS.map((kind) => ({ kind, list: models.filter((m) => m.kind === kind) })).filter(
    (g) => g.list.length,
  );
  return `<div class="pick-box">
    <div class="pick-tools">
      <span class="ico">${icon('search')}</span>
      <input class="input" id="pick-search" placeholder="搜模型名 / 上游通道" />
      <span class="pick-count" id="pick-count">已选 0 个</span>
      <button class="btn xs" type="button" id="pick-clear">清空</button>
    </div>
    <div class="pick-list" id="pick-list">
      ${groups
        .map((g) => {
          const off = g.list.filter((m) => !m.enabled).length;
          return `<div class="pick-group" data-group="${g.kind}">
            <div class="pick-head">
              <span>${KIND_LABEL[g.kind]} · <i>${g.list.length}</i>${off ? `<em>含 ${off} 个已停用</em>` : ''}</span>
              <span class="spacer"></span>
              <button class="btn xs" type="button" data-group-all="${g.kind}">全选本组</button>
            </div>
            ${g.list
              .map(
                (m) => `<label class="pick-row ${m.enabled ? '' : 'off'}" title="${
                  m.enabled ? esc(m.upstream_name) : '模型库已停用该模型，对外暂不可用'
                }">
                  <input type="checkbox" data-model="${esc(m.alias)}" ${selected.includes(m.alias) ? 'checked' : ''} />
                  <span class="name">${esc(m.alias)}</span>
                  ${m.enabled ? '' : '<span class="tag">已停用</span>'}
                  <span class="spacer"></span>
                  <span class="tag">${esc(m.provider_name)}</span>
                </label>`,
              )
              .join('')}
          </div>`;
        })
        .join('')}
      <div class="pick-empty" hidden>没有匹配的模型，换个关键词试试。</div>
    </div>
  </div>`;
}

/* 选模型面板的交互：搜索过滤、分组全选/反选、已选计数（含已停用提示） */
function initPicker(panel) {
  const list = panel.querySelector('#pick-list');
  if (!list) return;
  const countEl = panel.querySelector('#pick-count');
  const boxes = () => [...list.querySelectorAll('[data-model]')];

  const disabledSelected = () =>
    [...list.querySelectorAll('.pick-row.off')].filter((row) => row.querySelector('[data-model]').checked).length;

  const sync = () => {
    const on = boxes().filter((b) => b.checked).length;
    const off = disabledSelected();
    countEl.textContent = `已选 ${on} 个${off ? `（其中 ${off} 个已停用）` : ''}`;
  };

  panel.querySelector('#pick-search').addEventListener('input', (e) => {
    const kw = e.target.value.trim().toLowerCase();
    let visibleGroups = 0;
    list.querySelectorAll('.pick-group').forEach((g) => {
      let shown = 0;
      g.querySelectorAll('.pick-row').forEach((row) => {
        const name = row.querySelector('.name').textContent.toLowerCase();
        const prov = row.querySelector('.tag:last-child').textContent.toLowerCase();
        const hit = !kw || name.includes(kw) || prov.includes(kw);
        row.hidden = !hit;
        if (hit) shown += 1;
      });
      g.hidden = shown === 0;
      if (shown) visibleGroups += 1;
      /* 搜索时在分组头标出命中数量，避免和分组总数量混淆 */
      const headTitle = g.querySelector('.pick-head > span:first-child');
      if (headTitle) {
        if (!headTitle.dataset.orig) headTitle.dataset.orig = headTitle.innerHTML;
        headTitle.innerHTML = kw ? `${headTitle.dataset.orig.replace(/\s*·\s*匹配 \d+$/, '')} · 匹配 ${shown}` : headTitle.dataset.orig;
      }
      const all = g.querySelector('[data-group-all]');
      if (all) all.textContent = '全选本组';
    });
    const empty = list.querySelector('.pick-empty');
    if (empty) empty.hidden = visibleGroups > 0;
  });

  panel.querySelector('#pick-clear').addEventListener('click', () => {
    boxes().forEach((b) => (b.checked = false));
    sync();
  });

  list.querySelectorAll('[data-group-all]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const group = btn.closest('.pick-group');
      const rows = [...group.querySelectorAll('.pick-row')].filter((row) => !row.hidden);
      const allOn = rows.length && rows.every((row) => row.querySelector('[data-model]').checked);
      rows.forEach((row) => (row.querySelector('[data-model]').checked = !allOn));
      btn.textContent = allOn ? '全选本组' : '取消本组';
      sync();
    });
  });

  boxes().forEach((b) => b.addEventListener('change', sync));
  sync();
}

function openCreate(models, ctx) {
  modal({
    title: '签发对外密钥',
    sub: '生成 sk-gw- 开头的 Key，调用方用它访问 /v1/*',
    wide: true,
    body: `
      <div class="form-grid">
        <div class="field full">
          <label>名称</label>
          <input class="input" name="name" placeholder="比如：小画星球 · 生产环境" />
        </div>
        <div class="field">
          <label>额度（token，0 = 不限）</label>
          <input class="input tnum" name="quota" type="number" min="0" step="100000" value="0" />
        </div>
        <div class="field">
          <label>频率限制（次/分，0 = 不限）</label>
          <input class="input tnum" name="rpm" type="number" min="0" step="10" value="0" />
        </div>
        <div class="field full">
          <label>过期时间（留空 = 永久）</label>
          <input class="input" name="expires" type="date" />
        </div>
        <div class="field full">
          <label>可用模型</label>
          <div class="hint" style="margin-bottom:6px">不勾选 = 可以使用全部已暴露模型。</div>
          ${modelsPicker(models, [])}
        </div>
      </div>`,
    foot: `<span class="left">完整 Key 只在这里展示一次？不会，随时可复制。</span>
           <button class="btn" data-close>取消</button>
           <button class="btn primary" data-save>签发</button>`,
    onMount(panel, close) {
      initPicker(panel);
      panel.querySelector('[data-save]').addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        const name = panel.querySelector('[name=name]').value.trim();
        if (!name) return toast('请填写名称', 'err');
        const allowed = [...panel.querySelectorAll('[data-model]:checked')].map((cb) => cb.dataset.model);
        const expiresVal = panel.querySelector('[name=expires]').value;
        btn.disabled = true;
        try {
          const res = await api('/admin/api/keys', {
            method: 'POST',
            body: {
              name,
              quota_tokens: Number(panel.querySelector('[name=quota]').value) || 0,
              rpm: Number(panel.querySelector('[name=rpm]').value) || 0,
              expires_at: expiresVal ? new Date(`${expiresVal}T23:59:59`).getTime() : null,
              allowed,
            },
          });
          close();
          showKey(res.key, name);
          ctx.refresh();
        } catch (err) {
          toast(err.message, 'err');
          btn.disabled = false;
        }
      });
    },
  });
}

function showKey(key, name) {
  modal({
    title: '密钥已生成',
    sub: name,
    body: `
      <div class="field">
        <label>完整 Key</label>
        <div class="row" style="gap:8px">
          <input class="input mono" value="${esc(key)}" readonly />
          <button class="btn" data-copy>${icon('copy')}复制</button>
        </div>
        <div class="hint">把它填到调用方的 <span class="code">OPENAI_API_KEY</span>，<span class="code">OPENAI_BASE_URL</span> 指向本网关。</div>
      </div>
      <pre class="snippet"><span class="cmt"># 先验证一下</span>
curl ${location.origin}/v1/models \\
  -H <span class="str">"Authorization: Bearer ${esc(key)}"</span></pre>`,
    foot: `<span class="left">关闭后仍可在列表里复制</span><button class="btn primary" data-close>完成</button>`,
    onMount(panel, close) {
      panel.querySelector('[data-copy]').addEventListener('click', () => copyText(key, 'Key 已复制'));
    },
  });
}

function openEdit(k, models, ctx) {
  modal({
    title: '编辑密钥',
    sub: k.masked,
    wide: true,
    body: `
      <div class="form-grid">
        <div class="field full">
          <label>名称</label>
          <input class="input" name="name" value="${esc(k.name)}" />
        </div>
        <div class="field">
          <label>额度（token，0 = 不限）</label>
          <input class="input tnum" name="quota" type="number" min="0" value="${k.quota_tokens}" />
        </div>
        <div class="field">
          <label>频率限制（次/分）</label>
          <input class="input tnum" name="rpm" type="number" min="0" value="${k.rpm}" />
        </div>
        <div class="field full">
          <label>可用模型</label>
          <div class="hint" style="margin-bottom:6px">不勾选 = 可以使用全部已暴露模型；标「已停用」的模型在模型库里是关掉的，勾了对外也调不通。</div>
          ${modelsPicker(models, k.allowed)}
        </div>
      </div>`,
    foot: `<span class="left"></span><button class="btn" data-close>取消</button><button class="btn primary" data-save>保存</button>`,
    onMount(panel, close) {
      initPicker(panel);
      panel.querySelector('[data-save]').addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          await api(`/admin/api/keys/${k.id}`, {
            method: 'PATCH',
            body: {
              name: panel.querySelector('[name=name]').value.trim(),
              quota_tokens: Number(panel.querySelector('[name=quota]').value) || 0,
              rpm: Number(panel.querySelector('[name=rpm]').value) || 0,
              allowed: [...panel.querySelectorAll('[data-model]:checked')].map((cb) => cb.dataset.model),
            },
          });
          close();
          toast('密钥已更新');
          ctx.refresh();
        } catch (err) {
          toast(err.message, 'err');
          btn.disabled = false;
        }
      });
    },
  });
}
