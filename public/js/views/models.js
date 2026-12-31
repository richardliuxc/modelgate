import { api, icon, esc, toast, modal, confirmDialog, fmtInt, KIND_LABEL, KIND_ICON, KIND_TONE, MODEL_KINDS, copyText, drawer } from '../core.js';

/* 模型库里「类型没认出来」的会被标成待确认，单独给一个筛选入口 */
const PENDING = 'pending';

export default async function render(el, ctx) {
  const [{ models }, { providers }] = await Promise.all([api('/admin/api/models'), api('/admin/api/providers')]);
  let kindFilter = 'all';
  let keyword = '';
  let providerFilter = '';
  const selected = new Set();

  const kindOptions = ['all', ...MODEL_KINDS, PENDING];

  el.innerHTML = `
    <div class="row" style="margin-bottom:16px;gap:10px;flex-wrap:wrap">
      <div class="segmented" id="kind-filter">
        ${kindOptions
          .map(
            (k) =>
              `<button data-kind="${k}" class="${k === 'all' ? 'on' : ''}">${
                k === 'all' ? '全部' : k === PENDING ? '待确认' : KIND_LABEL[k]
              }</button>`,
          )
          .join('')}
      </div>
      <div class="search-wrap">
        <span class="ico">${icon('search')}</span>
        <input class="input" id="kw" placeholder="搜别名 / 上游模型名" style="width:200px" />
      </div>
      <select class="select" id="provider-filter" style="width:180px">
        <option value="">全部通道</option>
        ${providers.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}
      </select>
      <span class="spacer"></span>
      <button class="btn" id="bulk-price">${icon('wallet')}批量定价</button>
      <button class="btn" id="manual-add">${icon('plus')}手动登记</button>
    </div>

    <div class="bulk-bar" id="bulk-bar" hidden>
      <span class="bulk-count" id="bulk-count"></span>
      <button class="btn xs" data-bulk="enable">启用</button>
      <button class="btn xs" data-bulk="disable">停用</button>
      <select class="select xs" id="bulk-kind">
        <option value="">改类型…</option>
        ${MODEL_KINDS.map((k) => `<option value="${k}">${KIND_LABEL[k]}</option>`).join('')}
      </select>
      <button class="btn xs danger" data-bulk="delete">删除</button>
      <span class="spacer"></span>
      <button class="btn xs" id="bulk-clear">取消选择</button>
    </div>

    <div class="card">
      <div class="card-head">
        <h2>模型库</h2>
        <span class="sub" id="model-count"></span>
      </div>
      <div id="model-table"></div>
    </div>`;

  const filtered = () =>
    models.filter((m) => {
      const hitKind =
        kindFilter === 'all' || (kindFilter === PENDING ? m.kind_confidence === 'none' : m.kind === kindFilter);
      const hitProvider = !providerFilter || m.provider_id === providerFilter;
      const hitKw =
        !keyword || m.alias.toLowerCase().includes(keyword) || m.upstream_name.toLowerCase().includes(keyword);
      return hitKind && hitProvider && hitKw;
    });

  const syncBulk = () => {
    const bar = document.getElementById('bulk-bar');
    const count = document.getElementById('bulk-count');
    if (!selected.size) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    count.textContent = `已选 ${selected.size} 个`;
  };

  const draw = () => {
    const list = filtered();
    document.getElementById('model-count').textContent = `${list.length} / ${models.length} 个模型`;
    const host = document.getElementById('model-table');
    if (!list.length) {
      host.innerHTML = `<div class="empty">${icon('cube')}<h3>没有匹配的模型</h3><p>去「上游通道」点“拉取模型”，或在这里手动登记一个。</p></div>`;
      syncBulk();
      return;
    }
    const allChecked = list.every((m) => selected.has(m.id));
    host.innerHTML = `<div class="table-wrap"><table class="data">
      <thead><tr>
        <th class="pick"><input type="checkbox" class="cb" id="pick-all" ${allChecked ? 'checked' : ''} /></th>
        <th>对外模型名</th><th>类型</th><th>上游通道</th><th>上游模型名</th>
        <th class="num">输入单价</th><th class="num">输出单价</th><th>状态</th><th></th>
      </tr></thead>
      <tbody>${list
        .map(
          (m) => `<tr class="${selected.has(m.id) ? 'picked' : ''}">
        <td class="pick"><input type="checkbox" class="cb" data-pick="${m.id}" ${selected.has(m.id) ? 'checked' : ''} /></td>
        <td>
          <div class="cell-main mono">${esc(m.alias)}</div>
          ${m.alias !== m.upstream_name ? `<div class="cell-sub">别名</div>` : ''}
        </td>
        <td>
          <span class="tag ${KIND_TONE[m.kind] || ''}">${icon(KIND_ICON[m.kind] || 'cube')}${KIND_LABEL[m.kind] || m.kind}</span>
          ${
            m.kind_confidence === 'none'
              ? `<span class="tag pending" title="名字里没认出模态，先按对话处理；确认后可在编辑里改类型">待确认</span>`
              : ''
          }
        </td>
        <td>
          <div style="font-size:12.5px">${esc(m.provider_name)}</div>
          ${m.provider_enabled ? '' : '<div class="cell-sub" style="color:var(--danger)">通道已停用</div>'}
        </td>
        <td class="mono small muted">${esc(m.upstream_name)}</td>
        <td class="num small muted">${m.input_price ? '¥' + m.input_price : '—'}</td>
        <td class="num small muted">${m.output_price ? '¥' + m.output_price : '—'}</td>
        <td>
          <label class="switch">
            <input type="checkbox" data-toggle="${m.id}" ${m.enabled ? 'checked' : ''} />
            <span class="track"></span>
          </label>
        </td>
        <td>
          <div class="row-actions">
            <button class="icon-btn" data-copy="${esc(m.alias)}" title="复制模型名">${icon('copy')}</button>
            <button class="icon-btn" data-edit="${m.id}" title="编辑">${icon('edit')}</button>
            <button class="icon-btn danger" data-del="${m.id}" title="删除">${icon('trash')}</button>
          </div>
        </td>
      </tr>`,
        )
        .join('')}</tbody></table></div>`;

    document.getElementById('pick-all').addEventListener('change', (e) => {
      list.forEach((m) => (e.target.checked ? selected.add(m.id) : selected.delete(m.id)));
      draw();
    });
    host.querySelectorAll('[data-pick]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const id = Number(cb.dataset.pick);
        if (cb.checked) selected.add(id);
        else selected.delete(id);
        cb.closest('tr').classList.toggle('picked', cb.checked);
        syncBulk();
      });
    });
    host.querySelectorAll('[data-toggle]').forEach((cb) => {
      cb.addEventListener('change', async () => {
        try {
          await api(`/admin/api/models/${cb.dataset.toggle}`, { method: 'PATCH', body: { enabled: cb.checked } });
          const target = models.find((m) => String(m.id) === cb.dataset.toggle);
          if (target) target.enabled = cb.checked ? 1 : 0;
          toast(cb.checked ? '已在网关暴露该模型' : '已停止暴露该模型');
        } catch (err) {
          cb.checked = !cb.checked;
          toast(err.message, 'err');
        }
      });
    });
    host.querySelectorAll('[data-copy]').forEach((btn) => {
      btn.addEventListener('click', () => copyText(btn.dataset.copy, '模型名已复制'));
    });
    host.querySelectorAll('[data-edit]').forEach((btn) => {
      btn.addEventListener('click', () => editModel(models.find((m) => String(m.id) === btn.dataset.edit), ctx, draw));
    });
    host.querySelectorAll('[data-del]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const m = models.find((x) => String(x.id) === btn.dataset.del);
        const okDel = await confirmDialog({
          title: `删除模型「${m.alias}」`,
          message: '删除后经过网关的该模型请求会直接返回 model_not_found。',
          confirmText: '删除',
          danger: true,
        });
        if (!okDel) return;
        await api(`/admin/api/models/${m.id}`, { method: 'DELETE' });
        toast('模型已删除');
        ctx.refresh();
      });
    });
    syncBulk();
  };

  document.querySelectorAll('#kind-filter [data-kind]').forEach((btn) => {
    btn.addEventListener('click', () => {
      kindFilter = btn.dataset.kind;
      document.querySelectorAll('#kind-filter [data-kind]').forEach((b) => b.classList.toggle('on', b === btn));
      draw();
    });
  });
  document.getElementById('kw').addEventListener('input', (e) => {
    keyword = e.target.value.trim().toLowerCase();
    draw();
  });
  document.getElementById('provider-filter').addEventListener('change', (e) => {
    providerFilter = e.target.value;
    draw();
  });
  document.getElementById('manual-add').addEventListener('click', () => manualAdd(providers, ctx));
  document.getElementById('bulk-price').addEventListener('click', () => bulkPrice(providers, selected, ctx));
  document.getElementById('bulk-clear').addEventListener('click', () => {
    selected.clear();
    draw();
  });

  /* 批量动作 */
  document.querySelectorAll('[data-bulk]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const action = btn.dataset.bulk;
      if (!selected.size) return toast('先勾选模型', 'err');
      const ids = [...selected];
      if (action === 'delete') {
        const okDel = await confirmDialog({
          title: `删除 ${ids.length} 个模型`,
          message: '删除后经过网关的这些请求会返回 model_not_found，上游通道本身不受影响。',
          confirmText: '删除',
          danger: true,
        });
        if (!okDel) return;
      }
      try {
        const res = await api('/admin/api/models/batch', { method: 'POST', body: { ids, action } });
        toast(`已处理 ${res.affected} 个模型`);
        selected.clear();
        ctx.refresh();
      } catch (err) {
        toast(err.message, 'err');
      }
    });
  });
  document.getElementById('bulk-kind').addEventListener('change', async (e) => {
    const kind = e.target.value;
    e.target.value = '';
    if (!kind) return;
    if (!selected.size) return toast('先勾选模型', 'err');
    try {
      const res = await api('/admin/api/models/batch', {
        method: 'POST',
        body: { ids: [...selected], action: 'kind', kind },
      });
      toast(`已把 ${res.affected} 个模型改成「${KIND_LABEL[kind]}」`);
      selected.clear();
      ctx.refresh();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  draw();
}

/* 批量定价：勾选了就只改勾选的，没勾选可以按通道 + 名字前缀圈定 */
function bulkPrice(providers, selected, ctx) {
  modal({
    title: '批量定价',
    sub: selected.size ? `将对已勾选的 ${selected.size} 个模型生效` : '没勾选模型时，按通道 + 名字前缀圈定范围',
    body: `
      <div class="form-grid">
        <div class="field">
          <label>只改这个通道</label>
          <select class="select" name="provider_id">
            <option value="">全部通道</option>
            ${providers.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label>名字以这个开头（可留空）</label>
          <input class="input mono" name="prefix" placeholder="如 Qwen/ 或 Pro/" />
        </div>
        <div class="field">
          <label>输入单价（元 / 百万 token）</label>
          <input class="input tnum" name="input_price" type="number" step="0.01" min="0" value="0" />
        </div>
        <div class="field">
          <label>输出单价（元 / 百万 token）</label>
          <input class="input tnum" name="output_price" type="number" step="0.01" min="0" value="0" />
        </div>
      </div>
      <div class="hint">单价只用于成本估算与统计展示，不会影响上游实际计费。</div>`,
    foot: `<span class="left"></span><button class="btn" data-close>取消</button><button class="btn primary" data-save>应用</button>`,
    onMount(panel, close) {
      panel.querySelector('[data-save]').addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        const body = {
          action: 'price',
          input_price: Number(panel.querySelector('[name=input_price]').value) || 0,
          output_price: Number(panel.querySelector('[name=output_price]').value) || 0,
        };
        if (selected.size) {
          body.ids = [...selected];
        } else {
          body.provider_id = panel.querySelector('[name=provider_id]').value;
          body.prefix = panel.querySelector('[name=prefix]').value.trim();
        }
        try {
          const res = await api('/admin/api/models/batch', { method: 'POST', body });
          close();
          selected.clear();
          toast(`已更新 ${res.affected} 个模型的单价`);
          ctx.refresh();
        } catch (err) {
          toast(err.message, 'err');
          btn.disabled = false;
        }
      });
    },
  });
}

function editModel(m, ctx, draw) {
  modal({
    title: '编辑模型',
    sub: `${m.provider_name} · 上游名 ${m.upstream_name}`,
    body: `
      <div class="form-grid">
        <div class="field full">
          <label>对外模型名（别名）</label>
          <input class="input mono" name="alias" value="${esc(m.alias)}" />
          <div class="hint">调用方在 <span class="code">model</span> 字段里填这个名字；多个上游的同名模型可以用别名区分。</div>
        </div>
        <div class="field full">
          <label>上游模型名</label>
          <input class="input mono" name="upstream_name" value="${esc(m.upstream_name)}" />
        </div>
        <div class="field">
          <label>模型类型</label>
          <select class="select" name="kind">
            ${MODEL_KINDS.map((k) => `<option value="${k}" ${m.kind === k ? 'selected' : ''}>${KIND_LABEL[k]}</option>`).join('')}
          </select>
          <div class="hint">决定 <span class="code">/v1/models</span> 里报的类型，也决定该走哪个接口。</div>
        </div>
        <div class="field">
          <label>输入单价（元 / 百万 token）</label>
          <input class="input tnum" name="input_price" type="number" step="0.01" min="0" value="${m.input_price || 0}" />
        </div>
        <div class="field">
          <label>输出单价（元 / 百万 token）</label>
          <input class="input tnum" name="output_price" type="number" step="0.01" min="0" value="${m.output_price || 0}" />
        </div>
      </div>
      <div class="hint">单价只用于估算成本展示，网关不会改动上游计费。</div>`,
    foot: `<span class="left"></span><button class="btn" data-close>取消</button><button class="btn primary" data-save>保存</button>`,
    onMount(panel, close) {
      panel.querySelector('[data-save]').addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          await api(`/admin/api/models/${m.id}`, {
            method: 'PATCH',
            body: {
              alias: panel.querySelector('[name=alias]').value.trim(),
              upstream_name: panel.querySelector('[name=upstream_name]').value.trim(),
              kind: panel.querySelector('[name=kind]').value,
              input_price: Number(panel.querySelector('[name=input_price]').value) || 0,
              output_price: Number(panel.querySelector('[name=output_price]').value) || 0,
            },
          });
          close();
          toast('模型已更新');
          ctx.refresh();
        } catch (err) {
          toast(err.message, 'err');
          btn.disabled = false;
        }
      });
    },
  });
}

function manualAdd(providers, ctx) {
  if (!providers.length) {
    toast('先添加一条上游通道', 'err');
    return;
  }
  modal({
    title: '手动登记模型',
    sub: '上游不开放 /models 时用这个入口',
    body: `
      <div class="form-grid">
        <div class="field full">
          <label>所属通道</label>
          <select class="select" name="provider_id">
            ${providers.map((p) => `<option value="${p.id}">${esc(p.name)}（${KIND_LABEL[p.kind]}）</option>`).join('')}
          </select>
        </div>
        <div class="field full">
          <label>上游模型名</label>
          <input class="input mono" name="name" placeholder="如 doubao-seed-1-6-250615" />
        </div>
        <div class="field">
          <label>对外别名</label>
          <input class="input mono" name="alias" placeholder="留空则同上" />
        </div>
        <div class="field">
          <label>类型</label>
          <select class="select" name="kind">
            <option value="">自动识别</option>
            ${MODEL_KINDS.map((k) => `<option value="${k}">${KIND_LABEL[k]}</option>`).join('')}
          </select>
          <div class="hint">留空则按模型名识别，认不出来会标成「待确认」。</div>
        </div>
      </div>`,
    foot: `<span class="left"></span><button class="btn" data-close>取消</button><button class="btn primary" data-save>登记</button>`,
    onMount(panel, close) {
      panel.querySelector('[data-save]').addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        const name = panel.querySelector('[name=name]').value.trim();
        if (!name) return toast('请填写上游模型名', 'err');
        btn.disabled = true;
        try {
          const body = {
            provider_id: panel.querySelector('[name=provider_id]').value,
            models: [
              {
                name,
                alias: panel.querySelector('[name=alias]').value.trim() || name,
                kind: panel.querySelector('[name=kind]').value || undefined,
              },
            ],
          };
          const res = await api('/admin/api/models', { method: 'POST', body });
          close();
          toast(res.added ? '模型已登记' : '该别名已存在');
          ctx.refresh();
        } catch (err) {
          toast(err.message, 'err');
          btn.disabled = false;
        }
      });
    },
  });
}
