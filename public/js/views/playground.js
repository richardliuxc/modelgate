import { api, icon, esc, toast, KIND_LABEL, fmtMs } from '../core.js';

/* 调试台：不经过对外 Key，用管理会话直接打上游。
   目的只有一个——新接一条通道 / 新上一个模型时，不用切终端就能验收。 */
export default async function render(el, ctx) {
  const { models } = await api('/admin/api/models');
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

function modelOptions(list, kind) {
  if (!list.length) return `<option value="">（模型库里还没有${KIND_LABEL[kind] || ''}模型）</option>`;
  return list
    .map(
      (m) =>
        `<option value="${esc(m.alias)}">${esc(m.alias)} · ${esc(m.provider_name)}${
          m.kind_confidence === 'none' ? '（类型待确认）' : ''
        }</option>`,
    )
    .join('');
}

function modelHint(models, alias) {
  const m = models.find((x) => x.alias === alias);
  if (!m) return '';
  return `上游模型 <span class="mono">${esc(m.upstream_name)}</span> · 通道「${esc(m.provider_name)}」${
    m.backups?.length ? ` · 有 ${m.backups.length} 条备用通道（调试台只测主通道）` : ''
  }`;
}

/* ---------------- 对话 ---------------- */

function paintChat(host, models, ctx) {
  host.innerHTML = `
    <div class="card" style="margin-bottom:16px">
      <div class="card-head"><h2>对话测试</h2><span class="sub">流式输出，和真实调用一样走上游 chat/completions</span></div>
      <div class="card-body">
        <div class="form-grid">
          <div class="field">
            <label>模型</label>
            <select class="select" id="cp-model">${modelOptions(models, 'chat')}</select>
            <div class="hint" id="cp-hint"></div>
          </div>
          <div class="field">
            <label>温度（留空用上游默认）</label>
            <input class="input tnum" id="cp-temp" type="number" step="0.1" min="0" max="2" placeholder="0.7" />
          </div>
          <div class="field full">
            <label>系统提示（可留空）</label>
            <input class="input" id="cp-system" placeholder="You are a helpful assistant." />
          </div>
        </div>
        <div class="row" style="margin-top:12px;gap:8px">
          <label class="switch"><input type="checkbox" id="cp-stream" checked /><span class="track"></span><span class="small muted">流式</span></label>
          <span class="spacer"></span>
          <button class="btn" id="cp-clear">清空对话</button>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h2>对话记录</h2><span class="sub" id="cp-meta"></span></div>
      <div class="card-body">
        <div class="chat-log" id="cp-log"><div class="chat-empty">还没有消息，上面写一句试试。</div></div>
        <div class="row" style="margin-top:12px;gap:8px">
          <textarea class="textarea" id="cp-input" rows="2" placeholder="输入内容，回车发送（Shift+回车换行）"></textarea>
          <button class="btn primary" id="cp-send2">${icon('bolt')}发送</button>
        </div>
      </div>
    </div>`;

  const history = [];
  const log = host.querySelector('#cp-log');
  const input = host.querySelector('#cp-input');
  const modelSel = host.querySelector('#cp-model');
  const hint = host.querySelector('#cp-hint');

  const syncHint = () => (hint.innerHTML = modelHint(models, modelSel.value));
  modelSel.addEventListener('change', syncHint);
  syncHint();

  const paintLog = () => {
    if (!history.length) {
      log.innerHTML = '<div class="chat-empty">还没有消息，上面写一句试试。</div>';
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
    const alias = modelSel.value;
    if (!alias) return toast('先在模型库里导入模型', 'err');
    const system = host.querySelector('#cp-system').value.trim();
    const stream = host.querySelector('#cp-stream').checked;
    const tempVal = host.querySelector('#cp-temp').value;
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
          <div class="field">
            <label>模型</label>
            <select class="select" id="ip-model">${modelOptions(models, 'image')}</select>
            <div class="hint" id="ip-hint"></div>
          </div>
          <div class="field">
            <label>尺寸（留空用上游默认）</label>
            <input class="input mono" id="ip-size" placeholder="1024x1024" />
          </div>
          <div class="field full">
            <label>提示词</label>
            <textarea class="textarea" id="ip-prompt" rows="3" placeholder="一只在窗边晒太阳的橘猫，电影感光线"></textarea>
          </div>
        </div>
        <div class="row" style="margin-top:12px">
          <span class="spacer"></span>
          <button class="btn primary" id="ip-send">${icon('image')}生成</button>
        </div>
      </div>
    </div>
    <div class="card">
      <div class="card-head"><h2>结果</h2><span class="sub" id="ip-meta"></span></div>
      <div class="card-body" id="ip-result"><div class="chat-empty">还没有生成结果。</div></div>
    </div>`;

  const modelSel = host.querySelector('#ip-model');
  const hint = host.querySelector('#ip-hint');
  const syncHint = () => (hint.innerHTML = modelHint(models, modelSel.value));
  modelSel.addEventListener('change', syncHint);
  syncHint();

  host.querySelector('#ip-send').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const alias = modelSel.value;
    const prompt = host.querySelector('#ip-prompt').value.trim();
    if (!alias) return toast('先在模型库里导入图像模型', 'err');
    if (!prompt) return toast('先写提示词', 'err');
    btn.disabled = true;
    btn.textContent = '生成中…';
    const started = Date.now();
    try {
      const res = await api('/admin/api/playground/image', {
        method: 'POST',
        body: { alias, prompt, size: host.querySelector('#ip-size').value.trim() },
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
          <div class="field">
            <label>模型</label>
            <select class="select" id="vp-model">${modelOptions(models, 'video')}</select>
            <div class="hint" id="vp-hint"></div>
          </div>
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
        <div class="row" style="margin-top:12px">
          <span class="spacer"></span>
          <button class="btn primary" id="vp-send">${icon('film')}提交任务</button>
        </div>
      </div>
    </div>
    <div class="card">
      <div class="card-head"><h2>提交结果</h2><span class="sub" id="vp-meta"></span></div>
      <div class="card-body" id="vp-result"><div class="chat-empty">还没有提交任务。</div></div>
    </div>`;

  const modelSel = host.querySelector('#vp-model');
  const hint = host.querySelector('#vp-hint');
  const syncHint = () => (hint.innerHTML = modelHint(models, modelSel.value));
  modelSel.addEventListener('change', syncHint);
  syncHint();

  host.querySelector('#vp-send').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const alias = modelSel.value;
    const prompt = host.querySelector('#vp-prompt').value.trim();
    if (!alias) return toast('先在模型库里导入视频模型', 'err');
    if (!prompt) return toast('先写提示词', 'err');
    let extra = null;
    const rawExtra = host.querySelector('#vp-extra').value.trim();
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
        body: { alias, prompt, endpoint: host.querySelector('#vp-endpoint').value.trim() || 'videos', extra },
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
