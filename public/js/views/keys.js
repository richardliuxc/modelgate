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
        /* 完整 Key 等于一把可以对外调用的凭据，复制前先让用户确认这次操作 */
        const sure = await confirmDialog({
          title: `复制密钥「${k.name}」的完整 Key`,
          message: '完整 Key 可以直接调用网关，复制后会留在剪贴板里，可能被其他应用读到。只在需要配置客户端时复制。',
          confirmText: '复制',
        });
        if (!sure) return;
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
  const amountQuota = Number(k.quota_amount) || 0;
  const amountUsed = Number(k.used_amount) || 0;
  const amountPct = amountQuota ? Math.min(100, (amountUsed / amountQuota) * 100) : 0;
  const money = (v) => (Number(v) < 1 && Number(v) > 0 ? Number(v).toFixed(3) : Number(v).toFixed(2));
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
      ${
        amountQuota
          ? `<div style="display:flex;flex-direction:column;gap:6px">
              <div class="row small muted" style="gap:6px">
                <span>金额</span>
                <span class="spacer"></span>
                <span class="tnum">¥${money(amountUsed)} / ¥${money(amountQuota)}</span>
              </div>
              <div class="meter"><span style="width:${amountPct}%"></span></div>
            </div>`
          : ''
      }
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

/* 选模型：模型一多纯滚动找不着，这里给搜索 + 类型多选 + 上游筛选 + 分组吸顶 + 分组全选，
   已停用的模型也标出来——白名单里挂着停用模型，对外其实调不通 */
function modelsPicker(models, selected) {
  const groups = MODEL_KINDS.map((kind) => ({ kind, list: models.filter((m) => m.kind === kind) })).filter(
    (g) => g.list.length,
  );
  const providers = [...new Set(models.map((m) => m.provider_name).filter(Boolean))].sort();
  const countOf = (kind) => models.filter((m) => m.kind === kind).length;
  return `<div class="pick-box">
    <div class="pick-tools">
      <span class="ico">${icon('search')}</span>
      <input class="input" id="pick-search" placeholder="搜模型名 / 上游模型名" />
      <button class="btn xs pick-count-btn" type="button" id="pick-only-selected" title="只看当前已勾选的模型">已选 0 个</button>
      <button class="btn xs" type="button" id="pick-clear">清空</button>
    </div>
    <div class="pick-filters">
      <div class="pick-kinds" id="pick-kinds">
        <button class="pk on" type="button" data-kind="all">全部<i>${models.length}</i></button>
        ${MODEL_KINDS.map(
          (kind) =>
            `<button class="pk" type="button" data-kind="${kind}">${KIND_LABEL[kind]}<i>${countOf(kind)}</i></button>`,
        ).join('')}
      </div>
      <span class="spacer"></span>
      ${
        providers.length > 1
          ? `<select class="select pick-upstream" id="pick-provider" title="按上游通道筛选">
              <option value="">全部通道</option>
              ${providers.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('')}
            </select>`
          : ''
      }
      <button class="pk pk-toggle" type="button" id="pick-hide-off" title="隐藏模型库里已停用的模型">隐藏已停用</button>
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
                (m) => `<label class="pick-row ${m.enabled ? '' : 'off'}" data-kind="${g.kind}" data-enabled="${
                  m.enabled ? '1' : '0'
                }" data-name="${esc(m.alias.toLowerCase())}" data-provider="${esc(
                  m.provider_name || '',
                )}" data-upstream="${esc(m.upstream_name || '')}" title="${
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

/* 选模型面板的交互：搜索、类型多选（可与关键词叠加）、按上游筛、隐藏停用、
   分组全选（默认跳过已停用）、只看已选（快速核对最终放行了哪些） */
function initPicker(panel) {
  const list = panel.querySelector('#pick-list');
  if (!list) return;
  const searchEl = panel.querySelector('#pick-search');
  const countBtn = panel.querySelector('#pick-only-selected');
  const providerEl = panel.querySelector('#pick-provider');
  const hideOffBtn = panel.querySelector('#pick-hide-off');
  const kindBtns = [...panel.querySelectorAll('#pick-kinds .pk')];
  const emptyEl = list.querySelector('.pick-empty');

  const boxes = () => [...list.querySelectorAll('[data-model]')];

  let kinds = new Set(); /* 空集合 = 全部 */
  let onlySelected = false;
  let hideOff = false;

  const hit = (row) => {
    const kw = searchEl.value.trim().toLowerCase();
    if (kw) {
      const hay = `${row.dataset.name} ${row.dataset.provider} ${row.dataset.upstream}`.toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    if (kinds.size && !kinds.has(row.dataset.kind)) return false;
    if (providerEl && providerEl.value && row.dataset.provider !== providerEl.value) return false;
    if (hideOff && row.dataset.enabled !== '1') return false;
    if (onlySelected && !row.querySelector('[data-model]').checked) return false;
    return true;
  };

  /* 分组按钮文案跟着当前可见行的勾选状态走 */
  const syncGroupBtns = () => {
    list.querySelectorAll('.pick-group').forEach((g) => {
      const btn = g.querySelector('[data-group-all]');
      if (!btn) return;
      const visible = [...g.querySelectorAll('.pick-row')].filter((row) => !row.hidden);
      const enabledRows = visible.filter((row) => row.dataset.enabled === '1');
      const allOn = enabledRows.length > 0 && enabledRows.every((row) => row.querySelector('[data-model]').checked);
      btn.textContent = allOn ? '取消本组' : '全选本组';
    });
  };

  const syncCount = () => {
    const all = boxes();
    const on = all.filter((b) => b.checked).length;
    const off = all.filter((b) => b.checked && b.closest('.pick-row').dataset.enabled !== '1').length;
    countBtn.textContent = onlySelected
      ? `只看已选 · ${on} 个`
      : `已选 ${on} 个${off ? `（其中 ${off} 个已停用）` : ''}`;
    countBtn.classList.toggle('on', onlySelected);
  };

  /* 过滤：按关键词 / 类型 / 上游 / 停用 / 已选 一起收，分组标题顺带标出命中数 */
  const apply = () => {
    let visible = 0;
    list.querySelectorAll('.pick-group').forEach((g) => {
      let shown = 0;
      g.querySelectorAll('.pick-row').forEach((row) => {
        const ok = hit(row);
        row.hidden = !ok;
        if (ok) shown += 1;
      });
      g.hidden = shown === 0;
      visible += shown;
      const head = g.querySelector('.pick-head > span:first-child');
      if (head) {
        if (!head.dataset.orig) head.dataset.orig = head.innerHTML;
        const filtering = Boolean(searchEl.value.trim() || kinds.size || (providerEl && providerEl.value) || hideOff || onlySelected);
        head.innerHTML = filtering
          ? `${head.dataset.orig.replace(/\s*·\s*匹配 \d+$/, '')} · 匹配 ${shown}`
          : head.dataset.orig;
      }
    });
    if (emptyEl) {
      emptyEl.textContent = onlySelected ? '还没有勾选任何模型，取消「只看已选」再挑。' : '没有匹配的模型，换个条件试试。';
      emptyEl.hidden = visible > 0;
    }
    syncGroupBtns();
    syncCount();
  };

  /* 类型标签：可多选叠加，「全部」清空其他；取消到空自动回到「全部」 */
  const syncKindBtns = () => {
    kindBtns.forEach((btn) => {
      const isAll = btn.dataset.kind === 'all';
      btn.classList.toggle('on', isAll ? kinds.size === 0 : kinds.has(btn.dataset.kind));
    });
  };

  kindBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const kind = btn.dataset.kind;
      if (kind === 'all') {
        kinds = new Set();
      } else if (kinds.has(kind)) {
        kinds.delete(kind);
      } else {
        kinds.add(kind);
      }
      syncKindBtns();
      apply();
    });
  });

  searchEl.addEventListener('input', apply);
  providerEl?.addEventListener('change', apply);

  hideOffBtn.addEventListener('click', () => {
    hideOff = !hideOff;
    hideOffBtn.classList.toggle('on', hideOff);
    apply();
  });

  countBtn.addEventListener('click', () => {
    onlySelected = !onlySelected;
    apply();
  });

  panel.querySelector('#pick-clear').addEventListener('click', () => {
    boxes().forEach((b) => (b.checked = false));
    apply();
  });

  list.querySelectorAll('[data-group-all]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const group = btn.closest('.pick-group');
      const visible = [...group.querySelectorAll('.pick-row')].filter((row) => !row.hidden);
      /* 全选只挑「可见 + 启用」的，避免一次把已停用的模型也塞进白名单 */
      const enabledRows = visible.filter((row) => row.dataset.enabled === '1');
      const allOn = enabledRows.length > 0 && enabledRows.every((row) => row.querySelector('[data-model]').checked);
      (allOn ? visible : enabledRows).forEach((row) => {
        row.querySelector('[data-model]').checked = !allOn;
      });
      apply();
    });
  });

  boxes().forEach((b) => b.addEventListener('change', apply));
  apply();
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
        <div class="field">
          <label>金额限额（元，0 = 不限）</label>
          <input class="input tnum" name="amount" type="number" min="0" step="1" value="0" />
          <div class="hint">按模型单价换算成本累计；模型没填单价时金额不会涨，只用 token 额度。</div>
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
              quota_amount: Number(panel.querySelector('[name=amount]')?.value) || 0,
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
        <div class="field">
          <label>金额限额（元，0 = 不限）</label>
          <input class="input tnum" name="amount" type="number" min="0" step="1" value="${Number(k.quota_amount) || 0}" />
          <div class="hint">已用 ¥${(Number(k.used_amount) || 0).toFixed(3)}，改小不会追溯，只会让下一次调用直接 429。</div>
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
              quota_amount: Number(panel.querySelector('[name=amount]')?.value) || 0,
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
