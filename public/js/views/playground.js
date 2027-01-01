import { api, icon, esc, toast, promptDialog, fmtMs, KIND_LABEL } from '../core.js';

/* 调试台：不经过对外 Key，用管理会话直接打上游。
   目的只有一个——新接一条通道 / 新上一个模型时，不用切终端就能验收。 */

const CASE_KEY = 'mg.pg.cases';

export default async function render(el, ctx) {
  const [{ models }] = await Promise.all([api('/admin/api/models')]);
  const usable = models.filter((m) => m.provider_enabled);
  const byKind = (kind) => usable.filter((m) => m.kind === kind);
  const chatModels = byKind('chat').concat(byKind('embedding'));
  const imageModels = byKind('image');
  const videoModels = byKind('video');

  let tab = 'chat';

  el.innerHTML = `
    <div class="row" style="margin-bottom:16px;flex-wrap:wrap;gap:10px">
      <div class="segmented" id="pg-tabs">
        <button data-tab="chat" class="on">${icon('chat')}对话</button>
        <button data-tab="image">${icon('image')}文生图</button>
        <button data-tab="video">${icon('film')}文生视频</button>
      </div>
      <span class="spacer"></span>
      <span class="small muted">调试台的请求也会记进「请求日志」，密钥名为「调试台」</span>
    </div>
    <div id="pg-body"></div>`;

  const paint = () => {
    document.querySelectorAll('#pg-tabs [data-tab]').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
    const host = document.getElementById('pg-body');
    if (tab === 'chat') paintChat(host, chatModels, ctx);
    if (tab === 'image') paintImage(host, imageModels, ctx);
    if (tab === 'video') paintVideo(host, videoModels, ctx);
  };

  document.querySelectorAll('#pg-tabs [data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      tab = btn.dataset.tab;
      paint();
    });
  });

  paint();
}

/* ---------------- 模型选择器 ----------------
   90 多个模型用原生 select 找不着，换成可搜索 / 按通道分组 / 已停用与待确认沉底的自定义下拉。
   默认优先落在「已启用且类型已确认」的模型上，免得首屏就是一个类型待确认的模型。 */

function pickable(models, kind) {
  const confirmable = (m) => m.kind_confidence !== 'none';
  const rank = (m) =>
    (m.enabled ? 0 : 4) + (confirmable(m) ? 0 : 2) + (m.kind === kind ? 0 : 1);
  return models.slice().sort((a, b) => rank(a) - rank(b) || a.alias.localeCompare(b.alias));
}

function defaultAlias(models, kind) {
  const list = models.filter((m) => m.enabled && m.kind_confidence !== 'none');
  const sameKind = list.find((m) => m.kind === kind);
  return (sameKind || list[0] || models.find((m) => m.enabled) || models[0] || {}).alias || '';
}

function modelPickerHtml(id, models, kind) {
  if (!models.length) {
    return `<div class="field" id="${id}"><label>模型</label>
      <div class="mselect-empty">模型库里还没有${KIND_LABEL[kind] || ''}模型，先去「上游通道」拉取或手动登记一个。</div></div>`;
  }
  /* 按通道分组：组内有「可用且已确认」的排前面，整组也跟着往前排 */
  const groups = new Map();
  for (const m of models) {
    const key = m.provider_name || '未知通道';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(m);
  }
  const ordered = [...groups.entries()]
    .map(([provider, list]) => ({ provider, list: pickable(list, kind) }))
    .sort((a, b) => {
      const score = (g) => (g.list[0].enabled && g.list[0].kind_confidence !== 'none' ? 0 : 1);
      return score(a) - score(b) || a.provider.localeCompare(b.provider);
    });

  return `<div class="field" id="${id}">
    <label>模型</label>
    <div class="mselect" data-box>
      <button type="button" class="mselect-btn" data-toggle>
        <span class="mselect-value" data-value>选择模型</span>
        <span class="mselect-caret">${icon('chevron')}</span>
      </button>
      <div class="mselect-panel" data-panel hidden>
        <div class="pick-tools">
          <span class="ico">${icon('search')}</span>
          <input class="input" data-search placeholder="搜模型名 / 上游模型名 / 通道" />
          <span class="pick-count" data-count></span>
        </div>
        <div class="pick-list" data-list>
          ${ordered
            .map(
              (g) => `<div class="pick-group" data-group>
                <div class="pick-head"><span>${esc(g.provider)} · <i>${g.list.length}</i></span></div>
                ${g.list
                  .map(
                    (m) => `<button type="button" class="pick-row ${m.enabled ? '' : 'off'}" data-alias="${esc(
                      m.alias,
                    )}" data-kw="${esc(`${m.alias} ${m.upstream_name || ''} ${m.provider_name || ''}`.toLowerCase())}">
                      <span class="name">${esc(m.alias)}</span>
                      ${m.kind_confidence === 'none' ? '<span class="tag pending">待确认</span>' : ''}
                      ${m.enabled ? '' : '<span class="tag">已停用</span>'}
                      <span class="spacer"></span>
                      ${
                        m.upstream_name && m.upstream_name !== m.alias
                          ? `<span class="small muted mono">${esc(m.upstream_name)}</span>`
                          : ''
                      }
                    </button>`,
                  )
                  .join('')}
              </div>`,
            )
            .join('')}
          <div class="pick-empty" data-empty hidden>没有匹配的模型，换个关键词试试。</div>
        </div>
      </div>
    </div>
    <div class="hint" data-hint></div>
    <div class="mselect-warn" data-warn hidden></div>
  </div>`;
}

function initModelPicker(root, models, kind) {
  let notify = null;
  const box = root.querySelector('[data-box]');
  const toggle = root.querySelector('[data-toggle]');
  const panel = root.querySelector('[data-panel]');
  const valueEl = root.querySelector('[data-value]');
  const searchEl = root.querySelector('[data-search]');
  const listEl = root.querySelector('[data-list]');
  const countEl = root.querySelector('[data-count]');
  const emptyEl = root.querySelector('[data-empty]');
  const rows = [...listEl.querySelectorAll('.pick-row')];
  let alias = defaultAlias(models, kind);

  const paint = () => {
    const m = models.find((x) => x.alias === alias);
    valueEl.textContent = m ? `${m.alias} · ${m.provider_name}` : '选择模型';
    valueEl.classList.toggle('empty', !m);
    rows.forEach((r) => r.classList.toggle('on', r.dataset.alias === alias));
    notify?.(alias);
  };

  const filter = () => {
    const kw = searchEl.value.trim().toLowerCase();
    let shown = 0;
    rows.forEach((r) => {
      const hit = !kw || r.dataset.kw.includes(kw);
      r.hidden = !hit;
      if (hit) shown += 1;
    });
    listEl.querySelectorAll('[data-group]').forEach((g) => {
      g.hidden = ![...g.querySelectorAll('.pick-row')].some((r) => !r.hidden);
    });
    emptyEl.hidden = shown > 0;
    countEl.textContent = `${shown} 个`;
  };

  const open = (yes) => {
    panel.hidden = !yes;
    box.classList.toggle('open', yes);
    if (yes) {
      searchEl.value = '';
      filter();
      searchEl.focus();
      rows.find((r) => r.dataset.alias === alias)?.scrollIntoView({ block: 'center' });
    }
  };

  toggle.addEventListener('click', () => open(panel.hidden));
  searchEl.addEventListener('input', filter);
  root.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') open(false);
  });
  rows.forEach((r) =>
    r.addEventListener('click', () => {
      alias = r.dataset.alias;
      paint();
      open(false);
    }),
  );
  document.addEventListener('click', (e) => {
    if (!panel.hidden && !root.contains(e.target)) open(false);
  });

  paint();
  return {
    get value() {
      return alias;
    },
    /* 选中的模型一变就通知外面刷新提示 */
    onChange(fn) {
      notify = fn;
      fn?.(alias);
    },
  };
}

function modelHint(models, alias) {
  const m = models.find((x) => x.alias === alias);
  if (!m) return { hint: '', warn: '' };
  const backups = m.backups || [];
  const hint = `上游模型 <span class="mono">${esc(m.upstream_name)}</span> · 通道「${esc(m.provider_name)}」${
    backups.length
      ? ` <span class="tag accent" title="${esc(backups.map((b) => b.upstream_name).join(' / '))}">已配备选 ${backups.length}</span> <span class="small muted">调试台只测主通道</span>`
      : ''
  }`;
  const warn =
    !m.enabled
      ? '这个模型在模型库里是停用状态，对外调不通；调试台仍可直连上游，但要放给外部使用记得先启用。'
      : m.kind_confidence === 'none'
        ? '这个模型的类型还没确认，先按对话处理，可能走错接口；确认类型后再测更稳。'
        : '';
  return { hint, warn };
}

function wireHint(models, picker, root) {
  const hint = root.querySelector('[data-hint]');
  const warn = root.querySelector('[data-warn]');
  const sync = () => {
    const r = modelHint(models, picker.value);
    hint.innerHTML = r.hint;
    warn.textContent = r.warn;
    warn.hidden = !r.warn;
  };
  sync();
  return sync;
}

/* ---------------- 用例：存在本机浏览器里，填回来不用重敲 ---------------- */

const readCases = () => {
  try {
    const raw = JSON.parse(localStorage.getItem(CASE_KEY) || '[]');
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
};
const writeCases = (list) => localStorage.setItem(CASE_KEY, JSON.stringify(list.slice(0, 40)));

function caseBar(tab, ctx) {
  return `<span class="spacer"></span>
    <button class="btn xs" type="button" data-case-save>${icon('save')}保存用例</button>
    <div class="case-wrap">
      <button class="btn xs" type="button" data-case-open>${icon('list')}用例<span class="seg-count" data-case-count>0</span></button>
      <div class="case-pop" data-case-pop hidden></div>
    </div>`;
}

function initCaseBar(root, tab, collect, apply) {
  const saveBtn = root.querySelector('[data-case-save]');
  const openBtn = root.querySelector('[data-case-open]');
  const pop = root.querySelector('[data-case-pop]');
  const countEl = root.querySelector('[data-case-count]');

  const syncCount = () => {
    const n = readCases().filter((c) => c.tab === tab).length;
    countEl.textContent = n;
    openBtn.disabled = !n;
    openBtn.title = n ? '填入之前保存的用例' : '还没有保存过用例';
  };

  const paintPop = () => {
    const list = readCases().filter((c) => c.tab === tab);
    pop.innerHTML = list.length
      ? list
          .map(
            (c, i) => `<div class="case-row">
              <button type="button" class="case-fill" data-fill="${i}">
                <span class="case-name">${esc(c.name)}</span>
                <span class="case-meta mono">${esc(c.alias)}${c.temp !== '' && c.temp !== undefined ? ` · T${esc(String(c.temp))}` : ''}</span>
              </button>
              <button type="button" class="icon-btn danger" data-drop="${i}" title="删除用例">${icon('trash')}</button>
            </div>`,
          )
          .join('')
      : '<div class="case-empty">还没有保存过用例</div>';
  };

  saveBtn.addEventListener('click', async () => {
    const name = await promptDialog({
      title: '保存用例',
      message: '给这套参数起个名字，下次一键填回来。',
      label: '用例名',
      placeholder: '比如：深搜渠道 · 逻辑核对',
      confirmText: '保存',
    });
    if (!name) return;
    const list = readCases();
    list.unshift({ name, tab, ...collect() });
    writeCases(list);
    syncCount();
    toast('用例已保存');
  });

  openBtn.addEventListener('click', () => {
    if (pop.hidden) paintPop();
    pop.hidden = !pop.hidden;
    openBtn.classList.toggle('on', !pop.hidden);
  });

  pop.addEventListener('click', (e) => {
    const fill = e.target.closest('[data-fill]')?.dataset.fill;
    const drop = e.target.closest('[data-drop]')?.dataset.drop;
    const list = readCases().filter((c) => c.tab === tab);
    if (fill !== undefined) {
      apply(list[Number(fill)]);
      pop.hidden = true;
      openBtn.classList.remove('on');
      toast('用例已填入');
    }
    if (drop !== undefined) {
      const target = list[Number(drop)];
      writeCases(readCases().filter((c) => !(c.tab === tab && c.name === target.name)));
      paintPop();
      syncCount();
      toast('用例已删除');
    }
  });

  document.addEventListener('click', (e) => {
    if (!pop.hidden && !root.querySelector('.case-wrap').contains(e.target)) {
      pop.hidden = true;
      openBtn.classList.remove('on');
    }
  });

  syncCount();
  return syncCount;
}

/* ---------------- 对话 ---------------- */

function paintChat(host, models, ctx) {
  host.innerHTML = `
    <div class="card" style="margin-bottom:16px">
      <div class="card-head"><h2>对话测试</h2><span class="sub">流式输出，和真实调用一样走上游 chat/completions</span></div>
      <div class="card-body">
        <div class="form-grid">
          ${modelPickerHtml('cp-picker', models, 'chat')}
          <div class="field">
            <label>温度（留空用上游默认）</label>
            <div class="input-group">
              <input class="input tnum" id="cp-temp" type="number" step="0.1" min="0" max="2" placeholder="0.7" />
              <button class="btn xs" type="button" id="cp-temp-reset" title="清空，改用上游默认">默认</button>
            </div>
            <div class="hint">常见范围 0 ~ 2：越小越稳，越大越发散；留空就是上游默认。</div>
          </div>
          <div class="field full">
            <label>系统提示（可留空）</label>
            <textarea class="textarea" id="cp-system" rows="2" placeholder="You are a helpful assistant."></textarea>
            <div class="hint">多行也行，回车换行不会直接发送。</div>
          </div>
        </div>
        <div class="row" style="margin-top:12px;gap:8px">
          <label class="switch"><input type="checkbox" id="cp-stream" checked /><span class="track"></span><span class="small muted">流式</span></label>
          ${caseBar('chat', ctx)}
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <h2>对话记录</h2>
        <span class="sub" id="cp-meta"></span>
        <span class="spacer"></span>
        <button class="btn xs" id="cp-clear" title="清空当前对话记录">${icon('trash')}清空</button>
      </div>
      <div class="card-body">
        <div class="chat-log" id="cp-log"><div class="chat-empty">还没有消息，下面写一句试试。</div></div>
        <div class="row" style="margin-top:12px;gap:8px">
          <textarea class="textarea" id="cp-input" rows="2" placeholder="输入内容，回车发送（Shift+回车换行）"></textarea>
          <button class="btn primary" id="cp-send2">${icon('bolt')}发送</button>
        </div>
      </div>
    </div>`;

  const history = [];
  const log = host.querySelector('#cp-log');
  const input = host.querySelector('#cp-input');
  const tempEl = host.querySelector('#cp-temp');
  const systemEl = host.querySelector('#cp-system');
  const picker = initModelPicker(host.querySelector('#cp-picker'), models, 'chat');
  picker.onChange(wireHint(models, picker, host.querySelector('#cp-picker')));

  /* 系统提示按内容自适应高度，写多行 prompt 不用挤在一行里 */
  const grow = () => {
    systemEl.style.height = 'auto';
    systemEl.style.height = `${Math.min(systemEl.scrollHeight + 2, 160)}px`;
  };
  systemEl.addEventListener('input', grow);

  initCaseBar(
    host,
    'chat',
    () => ({
      alias: picker.value,
      temp: tempEl.value,
      system: systemEl.value,
      stream: host.querySelector('#cp-stream').checked,
    }),
    (c) => {
      if (!c) return;
      const m = models.find((x) => x.alias === c.alias);
      if (m) host.querySelector('#cp-picker').querySelector(`.pick-row[data-alias="${CSS.escape(c.alias)}"]`)?.click();
      tempEl.value = c.temp ?? '';
      systemEl.value = c.system ?? '';
      grow();
      host.querySelector('#cp-stream').checked = c.stream !== false;
    },
  );

  const paintLog = () => {
    if (!history.length) {
      log.innerHTML = '<div class="chat-empty">还没有消息，下面写一句试试。</div>';
      return;
    }
    log.innerHTML = history
      .map(
        (m) => `<div class="chat-row ${m.role}">
          <div class="chat-who">${m.role === 'user' ? '你' : m.role === 'system' ? '系统' : '模型'}</div>
          <div class="chat-bubble">${esc(m.content) || '<span class="muted">…</span>'}</div>
        </div>`,
      )
      .join('');
    log.scrollTop = log.scrollHeight;
  };

  const send = async () => {
    const text = input.value.trim();
    if (!text) return toast('先写点什么', 'err');
    const alias = picker.value;
    if (!alias) return toast('先在模型库里导入模型', 'err');
    const system = systemEl.value.trim();
    const stream = host.querySelector('#cp-stream').checked;
    const tempVal = tempEl.value;
    input.value = '';
    history.push({ role: 'user', content: text });
    paintLog();

    const payloadMessages = [];
    if (system) payloadMessages.push({ role: 'system', content: system });
    history.forEach((m) => payloadMessages.push({ role: m.role, content: m.content }));

    const answer = { role: 'assistant', content: '' };
    history.push(answer);
    paintLog();

    const started = Date.now();
    try {
      if (!stream) {
        const res = await api('/admin/api/playground/chat', {
          method: 'POST',
          body: { alias, messages: payloadMessages, stream: false, temperature: tempVal === '' ? undefined : Number(tempVal) },
        });
        answer.content = res.json?.choices?.[0]?.message?.content || res.text || '（上游没有返回可读内容）';
        host.querySelector('#cp-meta').textContent = `${fmtMs(res.latency || Date.now() - started)} · ${res.usage?.total || 0} token`;
        paintLog();
        return;
      }

      const resp = await fetch('/admin/api/playground/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ alias, messages: payloadMessages, stream: true, temperature: tempVal === '' ? undefined : Number(tempVal) }),
      });
      if (!resp.ok) {
        const text = await resp.text();
        let msg = `上游返回 ${resp.status}`;
        try {
          msg = JSON.parse(text).error || msg;
        } catch {
          /* 原文兜底 */
        }
        throw new Error(msg);
      }
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let firstByte = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!firstByte) firstByte = Date.now();
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const chunk = trimmed.slice(5).trim();
          if (!chunk || chunk === '[DONE]') continue;
          try {
            const json = JSON.parse(chunk);
            const delta = json.choices?.[0]?.delta || json.choices?.[0]?.message || {};
            if (delta.content) {
              answer.content += delta.content;
              const bubble = log.lastElementChild?.querySelector('.chat-bubble');
              if (bubble) {
                bubble.textContent = answer.content;
                log.scrollTop = log.scrollHeight;
              }
            }
          } catch {
            /* 单个分块解析失败不打断整段输出 */
          }
        }
      }
      if (!answer.content) answer.content = '（上游没有返回内容）';
      const used = firstByte ? firstByte - started : 0;
      host.querySelector('#cp-meta').textContent = `首字 ${fmtMs(used)} · 总耗时 ${fmtMs(Date.now() - started)}`;
      paintLog();
    } catch (err) {
      history.pop();
      paintLog();
      toast(err.message, 'err');
    }
  };

  host.querySelector('#cp-send2').addEventListener('click', send);
  tempEl.addEventListener('input', () => {
    const v = Number(tempEl.value);
    tempEl.classList.toggle('out-of-range', tempEl.value !== '' && (Number.isNaN(v) || v < 0 || v > 2));
  });
  host.querySelector('#cp-temp-reset').addEventListener('click', () => {
    tempEl.value = '';
    tempEl.classList.remove('out-of-range');
    tempEl.focus();
  });
  host.querySelector('#cp-clear').addEventListener('click', () => {
    history.length = 0;
    paintLog();
    host.querySelector('#cp-meta').textContent = '';
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });
}

/* ---------------- 文生图 ---------------- */

function paintImage(host, models, ctx) {
  host.innerHTML = `
    <div class="card" style="margin-bottom:16px">
      <div class="card-head"><h2>文生图测试</h2><span class="sub">同步接口，出图直接预览；产物会同时出现在「任务记录」里</span></div>
      <div class="card-body">
        <div class="form-grid">
          ${modelPickerHtml('ip-picker', models, 'image')}
          <div class="field">
            <label>尺寸（留空用上游默认）</label>
            <input class="input mono" id="ip-size" placeholder="1024x1024" />
          </div>
          <div class="field full">
            <label>提示词</label>
            <textarea class="textarea" id="ip-prompt" rows="3" placeholder="一只在窗边晒太阳的橘猫，电影感光线"></textarea>
          </div>
        </div>
        <div class="row" style="margin-top:12px;gap:8px">
          ${caseBar('image', ctx)}
          <button class="btn primary" id="ip-send">${icon('image')}生成</button>
        </div>
      </div>
    </div>
    <div class="card">
      <div class="card-head"><h2>结果</h2><span class="sub" id="ip-meta"></span></div>
      <div class="card-body" id="ip-result"><div class="chat-empty">还没有生成结果。</div></div>
    </div>`;

  const picker = initModelPicker(host.querySelector('#ip-picker'), models, 'image');
  picker.onChange(wireHint(models, picker, host.querySelector('#ip-picker')));
  const promptEl = host.querySelector('#ip-prompt');
  const sizeEl = host.querySelector('#ip-size');
  initCaseBar(
    host,
    'image',
    () => ({ alias: picker.value, prompt: promptEl.value, size: sizeEl.value }),
    (c) => {
      if (!c) return;
      host.querySelector('#ip-picker').querySelector(`.pick-row[data-alias="${CSS.escape(c.alias)}"]`)?.click();
      promptEl.value = c.prompt || '';
      sizeEl.value = c.size || '';
    },
  );

  host.querySelector('#ip-send').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const alias = picker.value;
    const prompt = promptEl.value.trim();
    if (!alias) return toast('先在模型库里导入图像模型', 'err');
    if (!prompt) return toast('先写提示词', 'err');
    btn.disabled = true;
    btn.textContent = '生成中…';
    const started = Date.now();
    try {
      const res = await api('/admin/api/playground/image', {
        method: 'POST',
        body: { alias, prompt, size: sizeEl.value.trim() },
      });
      host.querySelector('#ip-meta').textContent = `${fmtMs(Date.now() - started)} · 任务 #${res.task_id}`;
      const url = res.media_url;
      host.querySelector('#ip-result').innerHTML = url
        ? `<div class="img-preview"><img src="${esc(url)}" alt="生成结果" loading="lazy" /></div>
           <div class="row" style="margin-top:12px;gap:8px;flex-wrap:wrap">
             <a class="btn sm" href="${esc(url)}" target="_blank" rel="noopener">${icon('external')}打开原图</a>
             <button class="btn sm" id="ip-copy">${icon('copy')}复制链接</button>
             <a class="btn sm ghost" href="#/tasks">去任务记录 ${icon('external')}</a>
           </div>`
        : `<div class="test-msg err">${icon('alert')}上游没有返回可用的图片地址，原样响应：<pre class="snippet" style="margin-top:8px">${esc(
            JSON.stringify(res.raw, null, 2).slice(0, 1200),
          )}</pre></div>`;
      host.querySelector('#ip-copy')?.addEventListener('click', async () => {
        await navigator.clipboard.writeText(url);
        toast('图片链接已复制');
      });
    } catch (err) {
      host.querySelector('#ip-result').innerHTML = `<div class="test-msg err">${icon('alert')}${esc(err.message)}</div>`;
    } finally {
      btn.disabled = false;
      btn.innerHTML = `${icon('image')}再生成一张`;
    }
  });
}

/* ---------------- 文生视频 ---------------- */

function paintVideo(host, models, ctx) {
  host.innerHTML = `
    <div class="card" style="margin-bottom:16px">
      <div class="card-head"><h2>文生视频测试</h2><span class="sub">异步任务：提交后到「任务记录」里刷新状态、看产物</span></div>
      <div class="card-body">
        <div class="form-grid">
          ${modelPickerHtml('vp-picker', models, 'video')}
          <div class="field">
            <label>提交路径（按上游文档填）</label>
            <input class="input mono" id="vp-endpoint" value="videos" />
            <div class="hint">OpenAI 风格是 <span class="code">videos</span>，火山方舟是 <span class="code">contents/generations/tasks</span>。</div>
          </div>
          <div class="field full">
            <label>提示词</label>
            <textarea class="textarea" id="vp-prompt" rows="3" placeholder="海浪拍打礁石，航拍，慢镜头"></textarea>
          </div>
          <div class="field full">
            <label>附加参数（JSON，可留空）</label>
            <textarea class="textarea mono" id="vp-extra" rows="2" placeholder='{"duration": 5, "size": "1280x720"}'></textarea>
          </div>
        </div>
        <div class="row" style="margin-top:12px;gap:8px">
          ${caseBar('video', ctx)}
          <button class="btn primary" id="vp-send">${icon('film')}提交任务</button>
        </div>
      </div>
    </div>
    <div class="card">
      <div class="card-head"><h2>提交结果</h2><span class="sub" id="vp-meta"></span></div>
      <div class="card-body" id="vp-result"><div class="chat-empty">还没有提交任务。</div></div>
    </div>`;

  const picker = initModelPicker(host.querySelector('#vp-picker'), models, 'video');
  picker.onChange(wireHint(models, picker, host.querySelector('#vp-picker')));
  const promptEl = host.querySelector('#vp-prompt');
  const endpointEl = host.querySelector('#vp-endpoint');
  const extraEl = host.querySelector('#vp-extra');
  initCaseBar(
    host,
    'video',
    () => ({ alias: picker.value, prompt: promptEl.value, endpoint: endpointEl.value, extra: extraEl.value }),
    (c) => {
      if (!c) return;
      host.querySelector('#vp-picker').querySelector(`.pick-row[data-alias="${CSS.escape(c.alias)}"]`)?.click();
      promptEl.value = c.prompt || '';
      endpointEl.value = c.endpoint || 'videos';
      extraEl.value = c.extra || '';
    },
  );

  host.querySelector('#vp-send').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const alias = picker.value;
    const prompt = promptEl.value.trim();
    if (!alias) return toast('先在模型库里导入视频模型', 'err');
    if (!prompt) return toast('先写提示词', 'err');
    let extra = null;
    const rawExtra = extraEl.value.trim();
    if (rawExtra) {
      try {
        extra = JSON.parse(rawExtra);
      } catch {
        return toast('附加参数不是合法 JSON', 'err');
      }
    }
    btn.disabled = true;
    btn.textContent = '提交中…';
    const started = Date.now();
    try {
      const res = await api('/admin/api/playground/video', {
        method: 'POST',
        body: { alias, prompt, endpoint: endpointEl.value.trim() || 'videos', extra },
      });
      host.querySelector('#vp-meta').textContent = `${fmtMs(Date.now() - started)} · 任务 #${res.task_id}`;
      host.querySelector('#vp-result').innerHTML = `
        <div class="test-msg ok">${icon('check')}已提交，上游任务 id：<span class="mono">${esc(res.upstream_id || '—')}</span></div>
        <div class="row" style="margin-top:12px;gap:8px">
          <a class="btn sm primary" href="#/tasks">${icon('film')}去任务记录看进度</a>
          <button class="btn sm" id="vp-refresh">${icon('refresh')}现在刷一次</button>
        </div>
        <pre class="snippet" style="margin-top:12px">${esc(JSON.stringify(res.raw, null, 2).slice(0, 1500))}</pre>`;
      host.querySelector('#vp-refresh').addEventListener('click', async (ev) => {
        ev.currentTarget.disabled = true;
        try {
          const r = await api(`/admin/api/tasks/${res.task_id}/refresh`, { method: 'POST' });
          toast(r.message || '已刷新');
        } catch (err) {
          toast(err.message, 'err');
        } finally {
          ev.currentTarget.disabled = false;
        }
      });
    } catch (err) {
      host.querySelector('#vp-result').innerHTML = `<div class="test-msg err">${icon('alert')}${esc(err.message)}</div>`;
    } finally {
      btn.disabled = false;
      btn.innerHTML = `${icon('film')}提交任务`;
    }
  });
}
