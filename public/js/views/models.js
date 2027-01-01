import { api, icon, esc, toast, modal, confirmDialog, fmtInt, KIND_LABEL, KIND_ICON, KIND_TONE, MODEL_KINDS, copyText, drawer } from '../core.js';

/* 模型库里「类型没认出来」的会被标成待确认，单独给一个筛选入口 */
const PENDING = 'pending';

export default async function render(el, ctx) {
  const [{ models }, { providers }] = await Promise.all([api('/admin/api/models'), api('/admin/api/providers')]);
  let kindFilter = 'all';
  let keyword = '';
  /* 从通道卡片的「模型 N」跳过来时带上 provider，直接只看这条通道 */
  const presetProvider = ctx.query?.get('provider') || '';
  let providerFilter = providers.some((p) => String(p.id) === presetProvider) ? presetProvider : '';
  const selected = new Set();

  const kindOptions = ['all', ...MODEL_KINDS, PENDING];

  /* 每个档位带计数：94 个模型时，光看标签不知道「待确认」里到底几个 */
  const counts = { all: models.length, [PENDING]: 0 };
  for (const k of MODEL_KINDS) counts[k] = 0;
  for (const m of models) {
    if (m.kind_confidence === 'none') counts[PENDING] += 1;
    else if (counts[m.kind] !== undefined) counts[m.kind] += 1;
  }
  const tabLabel = (k) => (k === 'all' ? '全部' : k === PENDING ? '待确认' : KIND_LABEL[k]);

  el.innerHTML = `
    <div class="row" style="margin-bottom:16px;gap:10px;flex-wrap:wrap">
      <div class="segmented" id="kind-filter">
        ${kindOptions
          .map(
            (k) =>
              `<button data-kind="${k}" class="${k === 'all' ? 'on' : ''}"${
                k === PENDING && counts[PENDING] ? ' data-alert="1"' : ''
              }>${tabLabel(k)}<i class="seg-count">${counts[k] || 0}</i></button>`,
          )
          .join('')}
      </div>
      <div class="search-wrap">
        <span class="ico">${icon('search')}</span>
        <input class="input" id="kw" placeholder="搜别名 / 上游模型名" style="width:200px" />
      </div>
      <select class="select" id="provider-filter" style="width:180px">
        <option value="">全部通道</option>
        ${providers.map((p) => `<option value="${esc(p.id)}" ${String(p.id) === providerFilter ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
      </select>
      <span class="spacer"></span>
      <button class="btn" id="bulk-price">${icon('wallet')}批量定价</button>
      <button class="btn" id="manual-add">${icon('plus')}手动登记</button>
    </div>

    <div class="hint-bar" id="pending-bar" hidden>
      <span id="pending-text"></span>
      <span class="spacer"></span>
      <button class="btn xs" id="pending-redict">按名字重新识别</button>
      <button class="btn xs danger" id="pending-del">全部删除</button>
    </div>

    <div class="bulk-bar" id="bulk-bar" hidden>
      <span class="bulk-count" id="bulk-count"></span>
      <button class="btn xs" data-bulk="enable">启用</button>
      <button class="btn xs" data-bulk="disable">停用</button>
      <button class="btn xs" data-bulk="redetect">重新识别类型</button>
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
    const pendingBar = document.getElementById('pending-bar');
    if (kindFilter === PENDING && counts[PENDING]) {
      pendingBar.hidden = false;
      document.getElementById('pending-text').innerHTML =
        `这 <b>${counts[PENDING]}</b> 个模型的模态没认出来，先按对话落库。点「按名字重新识别」重判一遍，或直接在上面改类型。`;
    } else {
      pendingBar.hidden = true;
    }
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
          ${
            m.backups?.length
              ? `<div class="cell-sub" title="主通道失败时按顺序切换：\n${esc(
                  m.backups
                    .map(
                      (b, i) =>
                        `备用 ${i + 1} · ${providers.find((p) => String(p.id) === String(b.provider_id))?.name || '通道已删除'} · ${b.upstream_name}`,
                    )
                    .join('\n'),
                )}">已配备选 ${m.backups.length}</div>`
              : ''
          }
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
      btn.addEventListener('click', () =>
        editModel(models.find((m) => String(m.id) === btn.dataset.edit), ctx, draw, models),
      );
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
  document.getElementById('bulk-price').addEventListener('click', () => bulkPrice(providers, models, selected, ctx));
  document.getElementById('bulk-clear').addEventListener('click', () => {
    selected.clear();
    draw();
  });

  /* 待确认的两个一键动作：只针对「没认出模态」的那些，不碰其它模型 */
  const pendingIds = () => models.filter((m) => m.kind_confidence === 'none').map((m) => m.id);
  document.getElementById('pending-redict').addEventListener('click', async () => {
    const ids = pendingIds();
    if (!ids.length) return;
    try {
      const res = await api('/admin/api/models/batch', { method: 'POST', body: { ids, action: 'redetect' } });
      toast(res.pending ? `识别出 ${res.affected} 个，还有 ${res.pending} 个没认出来` : `已识别 ${res.affected} 个模型`);
      ctx.refresh();
    } catch (err) {
      toast(err.message, 'err');
    }
  });
  document.getElementById('pending-del').addEventListener('click', async () => {
    const ids = pendingIds();
    if (!ids.length) return;
    const okDel = await confirmDialog({
      title: `删除 ${ids.length} 个待确认模型`,
      message: '这些模型的名字里没认出模态，多为脏数据或非标准条目。删除后经过网关的请求会返回 model_not_found。',
      confirmText: '删除',
      danger: true,
    });
    if (!okDel) return;
    try {
      const res = await api('/admin/api/models/batch', { method: 'POST', body: { ids, action: 'delete' } });
      toast(`已删除 ${res.affected} 个模型`);
      ctx.refresh();
    } catch (err) {
      toast(err.message, 'err');
    }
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
        if (action === 'redetect') {
          toast(res.pending ? `识别出 ${res.affected} 个，还有 ${res.pending} 个没认出来` : `已识别 ${res.affected} 个模型`);
        } else {
          toast(`已处理 ${res.affected} 个模型`);
        }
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

/* 批量定价：勾选了就只改勾选的，没勾选可以按通道 + 名字前缀圈定；
   改之前先把命中范围干跑一遍回显，避免劈头改到整库 */
function bulkPrice(providers, models, selected, ctx) {
  const round2 = (n) => Math.round(n * 100) / 100;
  modal({
    title: '批量定价',
    sub: selected.size ? `将对已勾选的 ${selected.size} 个模型生效` : '没勾选模型时，按通道 + 名字前缀圈定范围',
    wide: true,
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
          <label>基准输入单价（元 / 百万 token）</label>
          <input class="input tnum" name="base_in" type="number" step="0.01" min="0" value="0" />
        </div>
        <div class="field">
          <label>基准输出单价（元 / 百万 token）</label>
          <input class="input tnum" name="base_out" type="number" step="0.01" min="0" value="0" />
        </div>
        <div class="field">
          <label>上浮比例（%），0 = 按基准价</label>
          <input class="input tnum" name="markup" type="number" step="1" value="0" />
        </div>
        <div class="field">
          <label>最终单价</label>
          <div class="price-final" id="price-final">¥0.00 / ¥0.00</div>
        </div>
      </div>
      <div class="range-preview" id="range-preview">正在核对命中范围…</div>
      <div class="hint">单价只用于成本估算与统计展示，不会影响上游实际计费。</div>`,
    foot: `<span class="left"></span><button class="btn" data-close>取消</button><button class="btn primary" data-save>应用</button>`,
    onMount(panel, close) {
      const $ = (sel) => panel.querySelector(sel);
      const preview = $('#range-preview');
      const finalEl = $('#price-final');
      let hits = null;
      let timer = 0;

      const computeFinal = () => {
        const baseIn = Number($('[name=base_in]').value) || 0;
        const baseOut = Number($('[name=base_out]').value) || 0;
        const pct = Number($('[name=markup]').value) || 0;
        return {
          input: round2(baseIn * (1 + pct / 100)),
          output: round2(baseOut * (1 + pct / 100)),
        };
      };
      const paintFinal = () => {
        const f = computeFinal();
        finalEl.textContent = `¥${f.input.toFixed(2)} / ¥${f.output.toFixed(2)}`;
      };

      const paintRange = async () => {
        const prefix = $('[name=prefix]').value.trim();
        const body = {
          action: 'price',
          dry_run: true,
          prefix,
        };
        if (selected.size) body.ids = [...selected];
        else body.provider_id = $('[name=provider_id]').value;
        try {
          const res = await api('/admin/api/models/batch', { method: 'POST', body });
          hits = res;
          const scope = selected.size
            ? `你勾选的 <b>${selected.size}</b> 个模型${prefix ? `里，名字以 <span class="mono">${esc(prefix)}</span> 开头的` : ''}`
            : `范围内${prefix ? `（名字以 <span class="mono">${esc(prefix)}</span> 开头）` : ''}`;
          if (!res.affected) {
            preview.className = 'range-preview warn';
            preview.innerHTML = selected.size
              ? `勾选的模型${prefix ? '里没有名字以该前缀开头的' : ''}，这次不会改动任何模型。`
              : '当前范围没有命中任何模型，检查一下通道和前缀。';
            return;
          }
          preview.className = res.affected > 20 ? 'range-preview warn' : 'range-preview';
          preview.innerHTML = `将改动${scope} <b>${res.affected}</b> 个模型${
            res.sample.length ? `：${res.sample.map((n) => `<span class="mono">${esc(n)}</span>`).join('、')}` : ''
          }${res.affected > res.sample.length ? ' …' : ''}`;
        } catch (err) {
          preview.className = 'range-preview warn';
          preview.textContent = err.message;
        }
      };

      const schedule = () => {
        clearTimeout(timer);
        timer = setTimeout(paintRange, 220);
      };

      ['base_in', 'base_out', 'markup'].forEach((n) => $('[name=' + n + ']').addEventListener('input', paintFinal));
      /* 勾选过模型时范围由勾选决定，通道筛选置灰避免误解 */
      if (selected.size) {
        const provSel = $('[name=provider_id]');
        provSel.disabled = true;
        provSel.title = '已勾选模型时按勾选范围生效';
      }
      $('[name=provider_id]').addEventListener('change', schedule);
      $('[name=prefix]').addEventListener('input', schedule);
      paintFinal();
      paintRange();

      panel.querySelector('[data-save]').addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        if (hits && hits.affected > 20) {
          const okBig = await confirmDialog({
            title: `确认改动 ${hits.affected} 个模型`,
            message: '这次范围不小，单价会被统一覆盖，确认后再执行。',
            confirmText: '确认改动',
          });
          if (!okBig) return;
        }
        btn.disabled = true;
        const f = computeFinal();
        const body = { action: 'price', input_price: f.input, output_price: f.output };
        body.prefix = $('[name=prefix]').value.trim();
        if (selected.size) {
          body.ids = [...selected];
        } else {
          body.provider_id = $('[name=provider_id]').value;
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

function editModel(m, ctx, draw, allModels = []) {
  /* 备用通道候选：同类型、但必须挂在别的通道上——同一通道的模型等于自己转自己，直接排除 */
  const candidates = allModels.filter((x) => x.id !== m.id && x.kind === m.kind && String(x.provider_id) !== String(m.provider_id));
  const byKey = new Map(candidates.map((c) => [`${c.provider_id}|${c.upstream_name}`, c]));
  /* 已存的备用按原顺序带进来；指向同通道或已不存在的旧配置自动丢掉，避免继续自环 */
  let picked = (m.backups || [])
    .map((b) => ({ provider_id: b.provider_id, upstream_name: b.upstream_name }))
    .filter((b) => byKey.has(`${b.provider_id}|${b.upstream_name}`));

  const sameChannel = allModels.filter((x) => x.id !== m.id && x.kind === m.kind && String(x.provider_id) === String(m.provider_id));

  modal({
    title: '编辑模型',
    sub: `${m.provider_name} · 上游名 ${m.upstream_name}`,
    wide: true,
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
          <label>单价（元 / 百万 token）</label>
          <div class="price-pair">
            <span class="small muted">入</span>
            <input class="input tnum" name="input_price" type="number" step="0.01" min="0" value="${m.input_price || 0}" />
            <span class="small muted">出</span>
            <input class="input tnum" name="output_price" type="number" step="0.01" min="0" value="${m.output_price || 0}" />
          </div>
          <div class="hint">左输入、右输出，只用于估算成本。</div>
        </div>
        <div class="field full">
          <label>备用通道（主通道 429 / 5xx / 超时 时按左侧序号依次切换）</label>
          <div class="hint" style="margin-bottom:8px">
            候选只列<b>其他通道</b>上同类型的模型；同一通道的不能当备用（等于自己转自己）。
          </div>
          <div class="backup-picked" data-picked></div>
          ${
            candidates.length
              ? `<div class="pick-box" style="margin-top:8px">
                  <div class="pick-tools">
                    <span class="ico">${icon('search')}</span>
                    <input class="input" data-cand-search placeholder="搜上游模型名 / 通道" />
                    <span class="pick-count" data-cand-count></span>
                  </div>
                  <div class="pick-list" data-cand style="max-height:200px">
                    ${candidates
                      .map(
                        (c) => `<label class="pick-row ${c.enabled ? '' : 'off'}" data-key="${esc(`${c.provider_id}|${c.upstream_name}`)}"
                          data-kw="${esc(`${c.upstream_name} ${c.provider_name}`.toLowerCase())}">
                          <input type="checkbox" data-backup="${esc(`${c.provider_id}|${c.upstream_name}`)}" />
                          <span class="name mono">${esc(c.upstream_name)}</span>
                          ${c.enabled ? '' : '<span class="tag">已停用</span>'}
                          <span class="spacer"></span>
                          <span class="tag">${esc(c.provider_name)}</span>
                        </label>`,
                      )
                      .join('')}
                    <div class="pick-empty" data-cand-empty hidden>没有匹配的通道模型。</div>
                  </div>
                </div>
                ${
                  sameChannel.length
                    ? `<div class="hint">同通道的 ${sameChannel.length} 个同名模型没有列出来：它们和主通道打的是同一个上游，挂了也不会换走。</div>`
                    : ''
                }`
              : '<div class="settings-note">别的通道上还没有同类型的模型。要让这个模型能切流，先在另一条通道导入一个同类型模型。</div>'
          }
        </div>
      </div>
      <div class="hint">单价只用于估算成本展示，网关不会改动上游计费；成本会按每次请求的 token 实时记到「请求日志」里。</div>`,
    foot: `<span class="left"></span><button class="btn" data-close>取消</button><button class="btn primary" data-save>保存</button>`,
    onMount(panel, close) {
      const pickedHost = panel.querySelector('[data-picked]');
      const searchEl = panel.querySelector('[data-cand-search]');
      const countEl = panel.querySelector('[data-cand-count]');
      const emptyEl = panel.querySelector('[data-cand-empty]');

      const keyOf = (p) => `${p.provider_id}|${p.upstream_name}`;
      const metaOf = (p) => byKey.get(keyOf(p)) || {};

      const paintPicked = () => {
        if (!picked.length) {
          pickedHost.innerHTML =
            '<div class="backup-empty">还没有配备用通道；主通道失败时调用方会直接拿到失败，不会自动重试。</div>';
        } else {
          pickedHost.innerHTML = `<div class="backup-list">${picked
            .map((p, i) => {
              const c = metaOf(p);
              return `<div class="backup-row">
                <span class="backup-idx">${i + 1}</span>
                <span class="name mono">${esc(p.upstream_name)}</span>
                <span class="tag">${esc(c.provider_name || '通道已删除')}</span>
                ${c.enabled ? '' : '<span class="tag">已停用 · 保存时跳过</span>'}
                <span class="spacer"></span>
                <button class="icon-btn" type="button" data-move="up" data-i="${i}" title="上移" ${i === 0 ? 'disabled' : ''}>↑</button>
                <button class="icon-btn" type="button" data-move="down" data-i="${i}" title="下移" ${
                  i === picked.length - 1 ? 'disabled' : ''
                }>↓</button>
                <button class="icon-btn danger" type="button" data-remove="${i}" title="移除">${icon('trash')}</button>
              </div>`;
            })
            .join('')}</div>`;
        }
        /* 勾选态跟着 picked 走：顺序变了但勾选不变 */
        panel.querySelectorAll('[data-backup]').forEach((cb) => {
          cb.checked = picked.some((p) => keyOf(p) === cb.dataset.backup);
        });
      };

      const paintCount = () => {
        const kw = searchEl.value.trim().toLowerCase();
        let shown = 0;
        panel.querySelectorAll('[data-cand] .pick-row').forEach((row) => {
          const hit = !kw || row.dataset.kw.includes(kw);
          row.hidden = !hit;
          if (hit) shown += 1;
        });
        if (emptyEl) emptyEl.hidden = shown > 0;
        if (countEl) countEl.textContent = `${shown} 个可选`;
      };

      const addToPicked = (cb) => {
        const key = cb.dataset.backup;
        if (cb.checked) {
          if (!picked.some((p) => keyOf(p) === key)) {
            const [provider_id, upstream_name] = key.split('|');
            picked.push({ provider_id, upstream_name });
          }
        } else {
          picked = picked.filter((p) => keyOf(p) !== key);
        }
        paintPicked();
      };

      panel.querySelectorAll('[data-backup]').forEach((cb) => cb.addEventListener('change', () => addToPicked(cb)));
      searchEl?.addEventListener('input', paintCount);
      pickedHost.addEventListener('click', (e) => {
        const move = e.target.closest('[data-move]');
        const remove = e.target.closest('[data-remove]');
        if (move) {
          const i = Number(move.dataset.i);
          const j = move.dataset.move === 'up' ? i - 1 : i + 1;
          if (j >= 0 && j < picked.length) {
            [picked[i], picked[j]] = [picked[j], picked[i]];
            paintPicked();
          }
        }
        if (remove) {
          picked.splice(Number(remove.dataset.remove), 1);
          paintPicked();
        }
      });

      paintPicked();
      paintCount();

      panel.querySelector('[data-save]').addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        /* 已停用的候选不写进故障转移，免得切流落到调不通的模型上 */
        const usable = picked.filter((p) => metaOf(p).enabled);
        const skipped = picked.length - usable.length;
        try {
          await api(`/admin/api/models/${m.id}`, {
            method: 'PATCH',
            body: {
              alias: panel.querySelector('[name=alias]').value.trim(),
              upstream_name: panel.querySelector('[name=upstream_name]').value.trim(),
              kind: panel.querySelector('[name=kind]').value,
              input_price: Number(panel.querySelector('[name=input_price]').value) || 0,
              output_price: Number(panel.querySelector('[name=output_price]').value) || 0,
              failover: usable.map((p) => ({ provider_id: p.provider_id, upstream_name: p.upstream_name })),
            },
          });
          close();
          toast(
            skipped
              ? `模型已更新；${skipped} 条已停用的备用通道被跳过（先在模型库启用它们才会生效）`
              : `模型已更新${usable.length ? `；备用 ${usable.length} 条按顺序生效` : '；故障转移已关闭'}`,
          );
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
