import { api, icon, esc, toast, drawer, modal, confirmDialog, fmtMs, timeAgo, KIND_LABEL, KIND_ICON, KIND_TONE, PROVIDER_KINDS, MODEL_KINDS, copyText } from '../core.js';

const PRESETS = [
  { name: 'DeepSeek', kind: 'chat', base_url: 'https://api.deepseek.com/v1', auth_style: 'bearer' },
  { name: '火山方舟（豆包）', kind: 'chat', base_url: 'https://ark.cn-beijing.volces.com/api/v3', auth_style: 'bearer' },
  { name: '阿里百炼（通义千问）', kind: 'chat', base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', auth_style: 'bearer' },
  { name: 'OpenAI', kind: 'chat', base_url: 'https://api.openai.com/v1', auth_style: 'bearer' },
  { name: '智谱 GLM', kind: 'chat', base_url: 'https://open.bigmodel.cn/api/paas/v4', auth_style: 'bearer' },
  { name: '月之暗面 Kimi', kind: 'chat', base_url: 'https://api.moonshot.cn/v1', auth_style: 'bearer' },
  { name: '硅基流动', kind: 'chat', base_url: 'https://api.siliconflow.cn/v1', auth_style: 'bearer' },
  { name: 'OpenRouter', kind: 'chat', base_url: 'https://openrouter.ai/api/v1', auth_style: 'bearer' },
  { name: 'Anthropic 兼容层', kind: 'chat', base_url: 'https://api.anthropic.com/v1', auth_style: 'bearer' },
  { name: '自建 / 中转（x-api-key）', kind: 'chat', base_url: 'https://your-gateway.example.com/v1', auth_style: 'header', auth_header: 'x-api-key' },
];

/* 通道只分三种；模型可以有六种，见 core.js 的 MODEL_KINDS */
const KINDS = PROVIDER_KINDS.map((key) => ({ key, label: KIND_LABEL[key], icon: KIND_ICON[key] }));

export default async function render(el, ctx) {
  const { providers } = await api('/admin/api/providers');

  el.innerHTML = `
    <div class="row" style="margin-bottom:16px">
      <div class="section-title">
        <h2>通道列表</h2>
        <span class="sub">${providers.length} 个通道 · 密钥在库里 AES-256 加密</span>
      </div>
      <div class="spacer"></div>
      <button class="btn primary" id="add-provider">${icon('plus')}添加通道</button>
    </div>
    ${
      providers.length
        ? `<div class="grid" style="grid-template-columns:repeat(auto-fill,minmax(400px,1fr))">${providers.map((p) => providerCard(p)).join('')}</div>`
        : emptyState()
    }`;

  el.querySelector('#add-provider').addEventListener('click', () => openEditor(null, ctx));
  el.querySelectorAll('[data-add-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = PRESETS.find((p) => p.name === btn.dataset.addPreset);
      openEditor(null, ctx, preset);
    });
  });

  el.querySelectorAll('[data-act]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const { act, id } = btn.dataset;
      const provider = providers.find((p) => p.id === id);
      if (act === 'test') runTest(provider, btn);
      if (act === 'balance') refreshBalance(provider, btn, ctx);
      if (act === 'edit') openEditor(provider, ctx);
      if (act === 'discover') openDiscover(provider, ctx);
      if (act === 'delete') removeProvider(provider, ctx);
      if (act === 'copy-url') copyText(provider.base_url, 'Base URL 已复制');
    });
  });
}

function providerCard(p) {
  const status = p.last_status;
  const statusText = status === 'ok' ? '正常' : status === 'fail' ? '异常' : '未测试';
  return `
  <div class="card" style="overflow:hidden">
    <div style="padding:16px 17px 14px;display:flex;flex-direction:column;gap:12px">
      <div class="row" style="gap:10px">
        <span class="dot ${status === 'ok' ? 'ok' : status === 'fail' ? 'fail' : 'unknown'}" title="${statusText}"></span>
        <div style="min-width:0">
          <div style="font-weight:620;font-size:14px;display:flex;align-items:center;gap:7px">
            ${esc(p.name)}
            ${p.enabled ? '' : '<span class="tag">已停用</span>'}
          </div>
          <div class="small muted mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:300px">${esc(p.base_url)}</div>
        </div>
        <span class="spacer"></span>
        <span class="tag ${p.kind === 'chat' ? 'blue' : p.kind === 'image' ? 'accent' : ''}">${icon(KIND_ICON[p.kind] || 'cube')}${KIND_LABEL[p.kind] || p.kind}</span>
      </div>
      <div class="row" style="gap:18px;font-size:12px;color:var(--text-3)">
        ${
          /* 模型数做成入口：导入几十上百个模型后，想核对某条通道的模型不必再自己翻列表筛选 */
          p.model_count
            ? `<span><a class="stat-link" href="#/models?provider=${esc(p.id)}" title="去模型库只看这条通道的模型">模型 <b class="tnum">${p.model_count}</b></a></span>`
            : `<span title="还没把上游模型导入模型库：点下面的「拉取模型」勾选后导入">模型 <b style="color:var(--text-2)" class="tnum">0</b><span class="muted" style="font-size:11px"> · 未导入</span></span>`
        }
        <span>延迟 <b style="color:var(--text-2)" class="tnum">${p.last_latency ? fmtMs(p.last_latency) : '—'}</b></span>
        <span>检测 <b style="color:var(--text-2)">${p.last_checked ? timeAgo(p.last_checked) : '—'}</b></span>
        <span>Key <b class="mono" style="color:var(--text-2)">${p.has_key ? esc(p.key_masked) : '未填'}</b></span>
        ${p.protocol === 'dashscope-image' ? '<span class="tag" title="图像请求会翻译成百炼原生多模态端点">百炼原生图像</span>' : ''}
      </div>
      <div class="balance-line" title="${esc(p.balance_note || '')}">
        <span class="balance-label">${icon('wallet')}上游余额</span>
        ${balanceText(p)}
        <span class="spacer"></span>
        <span class="small muted" style="max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${
          p.balance_unsupported ? '不支持查询' : p.balance_checked ? timeAgo(p.balance_checked) : '未查询'
        }</span>
      </div>
      ${p.note ? `<div class="small muted" style="border-left:2px solid var(--line-strong);padding-left:9px">${esc(p.note)}</div>` : ''}
    </div>
    <div class="row" style="padding:10px 12px;border-top:1px solid var(--line);gap:8px">
      <button class="btn xs" data-act="test" data-id="${p.id}">${icon('refresh')}测试连通</button>
      <button class="btn xs" data-act="discover" data-id="${p.id}">${icon('cube')}拉取模型</button>
      ${
        p.balance_unsupported
          ? ''
          : `<button class="btn xs" data-act="balance" data-id="${p.id}">${icon('wallet')}查余额</button>`
      }
      <span class="test-msg" data-test-msg="${p.id}" title="${esc(p.balance_note || '')}"></span>
      <span class="spacer"></span>
      <button class="icon-btn" data-act="copy-url" data-id="${p.id}" title="复制 Base URL">${icon('copy')}</button>
      <button class="icon-btn" data-act="edit" data-id="${p.id}" title="编辑">${icon('edit')}</button>
      <button class="icon-btn danger" data-act="delete" data-id="${p.id}" title="删除">${icon('trash')}</button>
    </div>
  </div>`;
}

function balanceText(p) {
  if (p.balance_amount == null && !p.balance_currency) return '<span class="balance-value muted">—</span>';
  if (p.balance_amount == null) return '<span class="balance-value muted">—</span>';
  const symbol = p.balance_currency === 'USD' ? '$' : p.balance_currency === 'CNY' || !p.balance_currency ? '¥' : '';
  const amount = Number(p.balance_amount);
  const fixed = Math.abs(amount) >= 1000 ? amount.toFixed(0) : amount.toFixed(2);
  const cls = amount <= 0 ? 'zero' : amount < 10 ? 'low' : '';
  return `<span class="balance-value ${cls}">${symbol}${fixed}</span>${p.balance_currency && p.balance_currency !== 'CNY' ? `<span class="balance-cur">${esc(p.balance_currency)}</span>` : ''}`;
}

async function refreshBalance(provider, btn, ctx) {
  const original = btn.innerHTML;
  const slot = document.querySelector(`[data-test-msg="${provider.id}"]`);
  btn.disabled = true;
  btn.innerHTML = `${icon('refresh')}查询中…`;
  try {
    const res = await api(`/admin/api/providers/${provider.id}/balance`, { method: 'POST' });
    const r = res.result || {};
    if (r.ok) {
      if (slot) slot.className = 'test-msg ok';
      if (slot) slot.innerHTML = `${icon('check')}余额 ${r.currency === 'USD' ? '$' : '¥'}${Number(r.amount).toFixed(2)}${r.detail ? ' · ' + esc(r.detail) : ''}`;
      await ctx.refresh();
    } else if (r.supported === false) {
      if (slot) slot.className = 'test-msg muted';
      if (slot) slot.innerHTML = `${icon('alert')}${esc(r.message || '该厂商不支持查询，可在编辑里手动填写')}`;
      if (slot) slot.title = r.detail || r.message || '';
      await ctx.refresh();
    } else {
      if (slot) slot.className = 'test-msg err';
      if (slot) slot.innerHTML = `${icon('alert')}${esc(r.message || '查询失败')}`;
    }
  } catch (err) {
    if (slot) {
      slot.className = 'test-msg err';
      slot.innerHTML = `${icon('alert')}${esc(err.message)}`;
    }
  } finally {
    btn.disabled = false;
    btn.innerHTML = original;
  }
}

function emptyState() {
  return `
  <div class="card">
    <div class="empty" style="padding:40px 20px 34px">
      <div class="ico">${icon('server')}</div>
      <h3>先接一条上游通道</h3>
      <p>填 Base URL 和上游 Key，网关就能把它翻译成统一的 OpenAI 兼容接口，再签发自己的 Key 出去。</p>
    </div>
    <div style="padding:0 20px 22px">
      <div class="small muted" style="text-align:center;margin-bottom:10px">常用上游一键预填</div>
      <div class="row" style="justify-content:center;flex-wrap:wrap;gap:8px">
        ${PRESETS.map((p) => `<button class="btn sm" data-add-preset="${esc(p.name)}">${esc(p.name)}</button>`).join('')}
      </div>
    </div>
  </div>`;
}

async function runTest(provider, btn) {
  const original = btn.innerHTML;
  const slot = document.querySelector(`[data-test-msg="${provider.id}"]`);
  const show = (cls, text) => {
    if (!slot) return;
    slot.className = `test-msg ${cls}`;
    slot.innerHTML = `${icon(cls === 'ok' ? 'check' : 'alert')}${esc(text)}`;
  };
  btn.disabled = true;
  btn.innerHTML = `${icon('refresh')}检测中…`;
  show('', '正在连上游…');
  try {
    const res = await api(`/admin/api/providers/${provider.id}/test`, { method: 'POST' });
    if (res.status === 'ok') {
      show('ok', `${fmtMs(res.latency)} · ${res.message}`);
    } else {
      show('err', res.message || '上游返回异常');
    }
  } catch (err) {
    show('err', err.message);
  } finally {
    btn.disabled = false;
    btn.innerHTML = original;
    setTimeout(() => window.dispatchEvent(new HashChangeEvent('hashchange')), 600);
  }
}

function openEditor(provider, ctx, preset = null) {
  const isEdit = Boolean(provider);
  const p = provider || {
    name: preset?.name || '',
    kind: preset?.kind || 'chat',
    base_url: preset?.base_url || '',
    auth_style: 'bearer',
    auth_header: 'x-api-key',
    timeout_ms: 120000,
    enabled: 1,
    note: '',
    allow_metadata: 0,
    protocol: 'openai',
  };
  drawer({
    title: isEdit ? '编辑通道' : '添加上游通道',
    sub: isEdit ? `${p.name} · ${p.base_url}` : '支持任何 OpenAI 兼容服务，国内国外都可以',
    body: `
      <div class="form-grid">
        ${
          isEdit
            ? ''
            : `<div class="field full">
                 <label>快速模板</label>
                 <div class="preset-row">
                   ${PRESETS.map((x, i) => `<button type="button" class="preset-chip" data-preset="${i}">${esc(x.name)}</button>`).join('')}
                 </div>
                 <div class="hint">点一下自动填好 Base URL 与鉴权方式，Key 仍需自己填。</div>
               </div>`
        }
        <div class="field full">
          <label>通道名称</label>
          <input class="input" name="name" placeholder="比如：火山方舟 · 豆包" value="${esc(p.name)}" />
        </div>
        <div class="field full">
          <label>通道类型</label>
          <div class="segmented" data-kind-seg>
            ${KINDS.map((k) => `<button type="button" data-kind="${k.key}" class="${p.kind === k.key ? 'on' : ''}">${k.label}</button>`).join('')}
          </div>
          <div class="hint">决定这条通道默认对接哪类接口；同一个上游可以建多条不同用途的通道。</div>
        </div>
        <div class="field full">
          <label>Base URL</label>
          <input class="input mono" name="base_url" placeholder="https://api.deepseek.com/v1" value="${esc(p.base_url)}" />
          <div class="hint">填到版本号为止（如 <span class="code">…/v1</span>、<span class="code">…/api/v3</span>）。网关会自己接上 <span class="code">/chat/completions</span>、<span class="code">/images/generations</span>、<span class="code">/models</span>。</div>
        </div>
        <div class="field full">
          <label>上游协议</label>
          <select class="select" name="protocol">
            <option value="openai" ${p.protocol !== 'dashscope-image' ? 'selected' : ''}>OpenAI 兼容（默认）</option>
            <option value="dashscope-image" ${p.protocol === 'dashscope-image' ? 'selected' : ''}>阿里百炼原生图像（Qwen-Image）</option>
          </select>
          <div class="hint">百炼的 Qwen-Image 没有 OpenAI 兼容的图像接口（兼容模式会 404）。选它之后，调用方照旧打 <span class="code">/v1/images/generations</span>，网关负责翻译成百炼原生多模态请求再翻译回来。</div>
        </div>
        <div class="field full">
          <label>上游 API Key</label>
          <div class="row" style="gap:8px">
            <input class="input mono" type="password" name="api_key" placeholder="${isEdit && p.has_key ? '已保存 ' + p.key_masked + '（留空不改）' : 'sk-…'}" />
            <button type="button" class="icon-btn" data-toggle-key title="显示/隐藏">${icon('eye')}</button>
          </div>
          <div class="hint">落库时 AES-256-GCM 加密，界面只显示掩码。</div>
        </div>
        <div class="field">
          <label>鉴权方式</label>
          <select class="select" name="auth_style">
            <option value="bearer" ${p.auth_style !== 'header' ? 'selected' : ''}>Authorization: Bearer</option>
            <option value="header" ${p.auth_style === 'header' ? 'selected' : ''}>自定义请求头</option>
          </select>
        </div>
        <div class="field" data-header-field style="${p.auth_style === 'header' ? '' : 'display:none'}">
          <label>自定义头名</label>
          <input class="input mono" name="auth_header" value="${esc(p.auth_header || 'x-api-key')}" />
          <div class="hint">请求头名，如 <span class="code">x-api-key</span>、<span class="code">api-key</span>。</div>
        </div>
        <div class="field">
          <label>超时（毫秒）</label>
          <input class="input tnum" name="timeout_ms" type="number" min="5000" step="5000" value="${p.timeout_ms || 120000}" />
        </div>
        <div class="field">
          <label>启用</label>
          <label class="switch" style="height:36px">
            <input type="checkbox" name="enabled" ${p.enabled ? 'checked' : ''} />
            <span class="track"></span>
            <span class="label">停用后所有经过它的请求会被拒绝</span>
          </label>
        </div>
        ${
          isEdit
            ? `<div class="field">
                 <label>上游余额（手动）</label>
                 <input class="input tnum" name="balance_amount" type="number" step="0.01" placeholder="留空表示未知" value="${p.balance_amount == null ? '' : p.balance_amount}" />
                 <div class="hint">火山方舟、百炼、OpenAI 这些没有公开余额接口，只能手动记一个数。</div>
               </div>
               <div class="field">
                 <label>币种</label>
                 <select class="select" name="balance_currency">
                   <option value="CNY" ${p.balance_currency !== 'USD' ? 'selected' : ''}>CNY（人民币）</option>
                   <option value="USD" ${p.balance_currency === 'USD' ? 'selected' : ''}>USD（美元）</option>
                 </select>
               </div>`
            : ''
        }
        <div class="field full">
          <label>备注</label>
          <input class="input" name="note" placeholder="选填，比如套餐、用途、负责人" value="${esc(p.note)}" />
        </div>
        <div class="field full">
          <label class="row" style="gap:8px;align-items:flex-start;cursor:pointer">
            <input type="checkbox" name="allow_metadata" ${p.allow_metadata ? 'checked' : ''} style="margin-top:3px" />
            <span>
              <span style="font-weight:550">允许这个通道访问云元数据 / 保留地址</span>
              <span class="small muted" style="display:block;line-height:1.6">默认关闭。网关默认会拦掉 169.254.0.0/16、0.0.0.0/8 这类地址（云厂商凭据服务就在里面）；本机与局域网地址不受影响。</span>
            </span>
          </label>
        </div>
      </div>`,
    foot: `<span class="left">${isEdit ? '保存后立即生效' : '保存后建议先「测试连通」，再「拉取模型」'}</span>
           <button class="btn" data-close>取消</button>
           <button class="btn primary" data-save>${isEdit ? '保存修改' : '创建通道'}</button>`,
    onMount(panel, close) {
      let kind = p.kind;
      panel.querySelectorAll('[data-kind]').forEach((btn) => {
        btn.addEventListener('click', () => {
          kind = btn.dataset.kind;
          panel.querySelectorAll('[data-kind]').forEach((b) => b.classList.toggle('on', b === btn));
        });
      });
      const authSelect = panel.querySelector('[name=auth_style]');
      const headerInput = panel.querySelector('[name=auth_header]');
      const headerField = panel.querySelector('[data-header-field]');
      const syncAuth = () => {
        const custom = authSelect.value === 'header';
        headerField.style.display = custom ? '' : 'none';
        if (!custom) headerField.style.gridColumn = 'auto';
      };
      authSelect.addEventListener('change', syncAuth);
      syncAuth();

      panel.querySelectorAll('[data-preset]').forEach((chip) => {
        chip.addEventListener('click', () => {
          const preset = PRESETS[Number(chip.dataset.preset)];
          panel.querySelector('[name=name]').value = preset.name;
          panel.querySelector('[name=base_url]').value = preset.base_url;
          authSelect.value = preset.auth_style || 'bearer';
          if (preset.auth_header) headerInput.value = preset.auth_header;
          panel.querySelectorAll('[data-kind]').forEach((b) => {
            const on = b.dataset.kind === preset.kind;
            b.classList.toggle('on', on);
            if (on) kind = b.dataset.kind;
          });
          syncAuth();
          toast(`已填入 ${preset.name} 模板`);
        });
      });
      panel.querySelector('[data-toggle-key]').addEventListener('click', () => {
        const input = panel.querySelector('[name=api_key]');
        input.type = input.type === 'password' ? 'text' : 'password';
      });
      panel.querySelector('[data-save]').addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        const body = {
          name: panel.querySelector('[name=name]').value.trim(),
          kind,
          base_url: panel.querySelector('[name=base_url]').value.trim(),
          auth_style: authSelect.value,
          auth_header: headerInput.value.trim(),
          timeout_ms: Number(panel.querySelector('[name=timeout_ms]').value) || 120000,
          enabled: panel.querySelector('[name=enabled]').checked,
          note: panel.querySelector('[name=note]').value.trim(),
          allow_metadata: panel.querySelector('[name=allow_metadata]').checked,
          protocol: panel.querySelector('[name=protocol]').value,
        };
        if (isEdit && panel.querySelector('[name=balance_amount]')) {
          body.balance_amount = panel.querySelector('[name=balance_amount]').value.trim();
          body.balance_currency = panel.querySelector('[name=balance_currency]').value;
        }
        const apiKey = panel.querySelector('[name=api_key]').value.trim();
        if (apiKey) body.api_key = apiKey;
        if (!body.name) return toast('请填写通道名称', 'err');
        if (!body.base_url) return toast('请填写 Base URL', 'err');
        btn.disabled = true;
        btn.textContent = '保存中…';
        try {
          if (isEdit) await api(`/admin/api/providers/${p.id}`, { method: 'PATCH', body });
          else await api('/admin/api/providers', { method: 'POST', body });
          close();
          toast(isEdit ? '通道已更新' : '通道已创建');
          await ctx.refresh();
        } catch (err) {
          toast(err.message, 'err', 4000);
          btn.disabled = false;
          btn.textContent = isEdit ? '保存修改' : '创建通道';
        }
      });
    },
  });
}

async function openDiscover(provider, ctx) {
  let data;
  try {
    data = await api(`/admin/api/providers/${provider.id}/discover`, { method: 'POST' });
  } catch (err) {
    toast(err.message, 'err', 5000);
    return;
  }
  const models = data.models;
  const selected = new Set(models.filter((m) => !m.imported).map((m) => m.name));
  const importedNames = new Set(models.filter((m) => m.imported).map((m) => m.name));
  /* 上游只给模型名，服务端已按名字推断过类型；这里预选推断结果，认不出来才跟通道走 */
  const suggested = Object.fromEntries(models.map((m) => [m.name, m.kind || provider.kind]));
  const confidenceOf = Object.fromEntries(models.map((m) => [m.name, m.kind_confidence || 'high']));
  const kinds = { ...suggested };
  const reasonOf = Object.fromEntries(models.map((m) => [m.name, m.kind_reason || '']));

  /* 行内标记：识别结果与通道默认不同才显示，认出图像/视频/向量一眼可见 */
  const kindTag = (name) => {
    const guess = suggested[name];
    const current = kinds[name];
    if (current !== guess) return `<span class="tag" title="已手动改过，识别结果：${KIND_LABEL[guess]}">已改</span>`;
    if (guess === provider.kind && !reasonOf[name]) return '';
    const tone = KIND_TONE[guess] || '';
    return `<span class="tag ${tone}" title="${esc(reasonOf[name] || '跟随通道类型')}">${icon(KIND_ICON[guess] || 'cube')}${KIND_LABEL[guess] || guess}</span>`;
  };

  modal({
    title: '拉取模型列表',
    sub: `${provider.name} · ${data.models.length} 个模型 · ${fmtMs(data.latency)}`,
    wide: true,
    body: models.length
      ? `<div class="row" style="margin-bottom:8px;gap:8px;flex-wrap:wrap">
           <input class="input" data-search placeholder="搜索模型名" style="height:28px;width:200px;font-size:12.5px" />
           ${
             importedNames.size
               ? `<label class="mini-check" title="上游上新时，勾上它就能直接挑出还没导入的模型">
                    <input type="checkbox" data-only-new />
                    <span>仅看未导入<i class="mini-check-count">${models.length - importedNames.size}</i></span>
                  </label>`
               : ''
           }
           <span class="spacer"></span>
           <button class="btn xs" data-all title="勾选当前筛选结果">全选</button>
           <button class="btn xs" data-none title="取消勾选当前筛选结果">清空</button>
           <button class="btn xs" data-reset title="把每行的类型恢复成按模型名识别出来的结果">按识别结果重置</button>
         </div>
         <div class="row small muted" style="margin-bottom:10px;gap:10px;flex-wrap:wrap">
           <span>勾选要暴露在本网关上的模型；类型按模型名自动识别，导入后仍可在「模型库」改。</span>
           <span class="spacer"></span>
           <span data-counts></span>
         </div>
         <div class="pick-list" data-list>
           ${models
             .map(
               (m) => `<div class="pick-row" data-row="${esc(m.name)}">
                 <input type="checkbox" data-model="${esc(m.name)}" ${selected.has(m.name) ? 'checked' : ''} ${m.imported ? 'disabled' : ''} />
                 <span class="name">${esc(m.name)}</span>
                 <span data-tag="${esc(m.name)}">${kindTag(m.name)}</span>
                 ${m.imported ? '<span class="tag green">已导入</span>' : ''}
                 <span class="spacer"></span>
                 <select class="select" style="height:26px;width:92px;font-size:12px" data-kind-for="${esc(m.name)}">
                   ${MODEL_KINDS.map((k) => `<option value="${k}" ${kinds[m.name] === k ? 'selected' : ''}>${KIND_LABEL[k]}</option>`).join('')}
                 </select>
               </div>`,
             )
             .join('')}
           <div class="pick-empty" data-list-empty hidden>这个筛选下没有模型</div>
         </div>`
      : `<div class="empty">${icon('cube')}<h3>上游没有返回模型</h3><p>有些服务不开放 /models，可以在上游文档里查模型名后在「模型库」手动登记。</p></div>`,
    foot: `<span class="left" data-count>已选 ${selected.size} 个</span>
           <button class="btn" data-close>取消</button>
           <button class="btn primary" data-import ${selected.size ? '' : 'disabled'}>导入所选</button>`,
    onMount(panel, close) {
      const countEl = panel.querySelector('[data-count]');
      const countsEl = panel.querySelector('[data-counts]');
      const importBtn = panel.querySelector('[data-import]');

      const sync = () => {
        countEl.textContent = `已选 ${selected.size} 个`;
        importBtn.disabled = selected.size === 0;
        const tally = {};
        for (const name of selected) tally[kinds[name]] = (tally[kinds[name]] || 0) + 1;
        const parts = MODEL_KINDS.filter((k) => tally[k]).map((k) => `${KIND_LABEL[k]} ${tally[k]}`);
        countsEl.textContent = parts.length ? `已选：${parts.join(' · ')}` : '';
      };

      panel.querySelectorAll('[data-model]').forEach((cb) => {
        cb.addEventListener('change', () => {
          if (cb.checked) selected.add(cb.dataset.model);
          else selected.delete(cb.dataset.model);
          sync();
        });
      });
      panel.querySelectorAll('[data-kind-for]').forEach((sel) => {
        sel.addEventListener('change', () => {
          const name = sel.dataset.kindFor;
          kinds[name] = sel.value;
          const tagEl = panel.querySelector(`[data-tag="${CSS.escape(name)}"]`);
          if (tagEl) tagEl.innerHTML = kindTag(name);
          sync();
        });
      });
      /* 搜索与「仅看未导入」共用一次过滤，避免两个条件互相覆盖 */
      const applyFilter = () => {
        const kw = (panel.querySelector('[data-search]')?.value || '').trim().toLowerCase();
        const onlyNewEl = panel.querySelector('[data-only-new]');
        const onlyNew = Boolean(onlyNewEl?.checked);
        /* 用类名而不是 :has() 上色，旧 WebKit 也能正确显示选中态 */
        onlyNewEl?.closest('.mini-check')?.classList.toggle('on', onlyNew);
        let shown = 0;
        panel.querySelectorAll('[data-row]').forEach((row) => {
          const name = row.dataset.row || '';
          const hit = (!kw || name.toLowerCase().includes(kw)) && (!onlyNew || !importedNames.has(name));
          row.style.display = hit ? '' : 'none';
          if (hit) shown += 1;
        });
        const emptyEl = panel.querySelector('[data-list-empty]');
        if (emptyEl) emptyEl.hidden = shown > 0;
      };
      panel.querySelector('[data-search]')?.addEventListener('input', applyFilter);
      panel.querySelector('[data-only-new]')?.addEventListener('change', applyFilter);
      panel.querySelector('[data-reset]')?.addEventListener('click', () => {
        for (const m of models) {
          kinds[m.name] = suggested[m.name];
          const sel = panel.querySelector(`[data-kind-for="${CSS.escape(m.name)}"]`);
          if (sel) sel.value = suggested[m.name];
          const tagEl = panel.querySelector(`[data-tag="${CSS.escape(m.name)}"]`);
          if (tagEl) tagEl.innerHTML = kindTag(m.name);
        }
        sync();
      });
      /* 有搜索或「仅看未导入」时，全选/清空只作用于当前可见的行，避免看不见的地方被一起勾上 */
      const visibleBoxes = () =>
        [...panel.querySelectorAll('[data-model]:not([disabled])')].filter((cb) => cb.closest('[data-row]')?.style.display !== 'none');
      panel.querySelector('[data-all]')?.addEventListener('click', () => {
        visibleBoxes().forEach((cb) => {
          cb.checked = true;
          selected.add(cb.dataset.model);
        });
        sync();
      });
      panel.querySelector('[data-none]')?.addEventListener('click', () => {
        visibleBoxes().forEach((cb) => {
          cb.checked = false;
          selected.delete(cb.dataset.model);
        });
        sync();
      });
      sync();

      importBtn?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = '导入中…';
        try {
          const conf = (name) => (kinds[name] === suggested[name] ? confidenceOf[name] || 'high' : 'manual');
          const payload = [...selected].map((name) => ({
            name,
            kind: kinds[name] || provider.kind,
            kind_confidence: conf(name),
          }));
          const res = await api('/admin/api/models', {
            method: 'POST',
            body: { provider_id: provider.id, models: payload },
          });
          close();
          const tally = {};
          for (const item of payload) tally[item.kind] = (tally[item.kind] || 0) + 1;
          const spread = MODEL_KINDS.filter((k) => tally[k]).map((k) => `${KIND_LABEL[k]} ${tally[k]}`).join(' · ');
          toast(`已导入 ${res.added} 个模型${res.skipped ? `，跳过 ${res.skipped} 个重名` : ''}${spread ? `（${spread}）` : ''}`);
          await ctx.refresh();
        } catch (err) {
          toast(err.message, 'err', 4000);
          btn.disabled = false;
          btn.textContent = '导入所选';
        }
      });
    },
  });
}

async function removeProvider(provider, ctx) {
  const confirmed = await confirmDialog({
    title: `删除通道「${provider.name}」`,
    message: `该通道下的 ${provider.model_count} 个模型会一并删除，已经签发出去的 Key 调用这些模型会直接失败。此操作不可撤销。`,
    confirmText: '删除通道',
    danger: true,
  });
  if (!confirmed) return;
  try {
    await api(`/admin/api/providers/${provider.id}`, { method: 'DELETE' });
    toast('通道已删除');
    await ctx.refresh();
  } catch (err) {
    toast(err.message, 'err');
  }
}
