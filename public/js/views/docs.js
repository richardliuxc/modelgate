import { api, icon, esc, copyText, toast, KIND_LABEL } from '../core.js';

export default async function render(el, ctx) {
  const origin = ctx.baseUrl();
  const [modelsRes, keysRes] = await Promise.all([
    api('/admin/api/models').catch(() => ({ models: [] })),
    api('/admin/api/keys').catch(() => ({ keys: [] })),
  ]);
  const models = (modelsRes.models || []).filter((m) => m.enabled !== 0);
  const keys = keysRes.keys || [];

  /* 对话示例只列对话模型，图像/视频各有自己的选择器，别让向量模型混进聊天代码里 */
  const chatModels = models.filter((m) => m.kind === 'chat');
  const imageModels = models.filter((m) => m.kind === 'image');
  const videoModels = models.filter((m) => m.kind === 'video');
  const firstChat = models.find((m) => m.kind === 'chat');
  const firstImage = models.find((m) => m.kind === 'image');
  const firstVideo = models.find((m) => m.kind === 'video');
  const state = {
    key: 'sk-gw-…',
    model: firstChat?.alias || '你的模型别名',
    image: firstImage?.alias || '你的图像模型别名',
    video: firstVideo?.alias || '你的视频模型别名',
  };

  const blocks = () => {
    const auth = `Authorization: Bearer ${state.key}`;
    return [
      {
        id: 'models',
        title: '列出可用模型',
        desc: '返回当前 Key 有权使用的模型（别名即调用时填的 model）。',
        lang: 'bash',
        code: `curl ${origin}/v1/models \\
  -H "${auth}"`,
      },
      {
        id: 'chat',
        title: '对话（OpenAI 兼容，含流式）',
        desc: '请求体与 OpenAI Chat Completions 完全一致；stream: true 时按 SSE 逐块返回。',
        lang: 'bash',
        code: `curl ${origin}/v1/chat/completions \\
  -H "${auth}" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "${state.model}",
    "messages": [{"role": "user", "content": "你好"}],
    "stream": true
  }'`,
      },
      {
        id: 'image',
        title: '出图',
        desc: '走 /v1/images/generations；上游返回图片链接且开了媒体转存时，链接会被换成你自己的 OSS 域名。',
        lang: 'bash',
        code: `curl ${origin}/v1/images/generations \\
  -H "${auth}" \\
  -H "Content-Type: application/json" \\
  -d '{"model": "${state.image}", "prompt": "一只在窗台晒太阳的猫", "n": 1}'`,
      },
      {
        id: 'video',
        title: '视频任务',
        desc: '视频各家协议不同（提交任务 / 查询任务），网关按通道 Base URL 原样透传路径，填你上游文档里的路径即可，例如 /v1/videos 或 /v1/contents/generations/tasks。',
        lang: 'bash',
        code: `# 提交任务（路径按上游文档）
curl ${origin}/v1/videos \\
  -H "${auth}" \\
  -H "Content-Type: application/json" \\
  -d '{"model": "${state.video}", "prompt": "海边日落，镜头缓慢推进"}'

# 查询任务
curl ${origin}/v1/videos/<task_id> \\
  -H "${auth}"`,
      },
      {
        id: 'python',
        title: 'OpenAI SDK · Python',
        desc: '任何支持自定义 base_url 的 OpenAI SDK 都能直接用；流式写法与官方一致。',
        lang: 'python',
        code: `from openai import OpenAI

client = OpenAI(api_key="${state.key}", base_url="${origin}/v1")

resp = client.chat.completions.create(
    model="${state.model}",
    messages=[{"role": "user", "content": "你好"}],
)
print(resp.choices[0].message.content)`,
      },
      {
        id: 'node',
        title: 'OpenAI SDK · Node',
        desc: 'npm i openai；把 baseURL 指向网关即可。',
        lang: 'javascript',
        code: `import OpenAI from 'openai';

const client = new OpenAI({
  apiKey: '${state.key}',
  baseURL: '${origin}/v1',
});

const resp = await client.chat.completions.create({
  model: '${state.model}',
  messages: [{ role: 'user', content: '你好' }],
});
console.log(resp.choices[0].message.content);`,
      },
    ];
  };

  el.innerHTML = `
  <div class="grid" style="grid-template-columns:minmax(0,1fr) 320px;align-items:start">
    <div style="display:flex;flex-direction:column;gap:16px">
      <div class="card">
        <div class="card-head"><h2>接入地址</h2><span class="sub">所有接口都以它开头</span></div>
        <div class="card-body" style="display:flex;flex-direction:column;gap:12px">
          <div class="row" style="gap:8px">
            <input class="input mono" readonly value="${esc(origin)}/v1" />
            <button class="btn" data-copy-addr>${icon('copy')}复制</button>
          </div>
          <div class="kv">
            <div class="k">鉴权</div><div class="v"><span class="code">Authorization: Bearer sk-gw-…</span>（也接受 <span class="code">x-api-key</span>）</div>
            <div class="k">兼容性</div><div class="v">OpenAI Chat Completions / Images / Models；其余路径原样透传到所属通道</div>
            <div class="k">统计</div><div class="v">每次调用都会记录状态码、耗时、token 与错误原文</div>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h2>示例参数</h2><span class="sub">选好之后下面的代码会跟着变</span></div>
        <div class="card-body">
          <div class="form-grid">
            <div class="field">
              <label>对外密钥</label>
              <select class="select" id="demo-key-pick">
                <option value="">手动填写 / 粘贴</option>
                ${keys
                  .map((k) => `<option value="${esc(k.id)}">${esc(k.name)} · ${esc(k.masked)}${k.enabled ? '' : '（停用）'}</option>`)
                  .join('')}
              </select>
              <div class="hint">选中后会读取完整 Key 填进下面的输入框。</div>
            </div>
            <div class="field">
              <label>已暴露的对话模型</label>
              <select class="select" id="demo-model-pick">
                ${
                  chatModels.length
                    ? chatModels
                        .map(
                          (m) =>
                            `<option value="${esc(m.alias)}" ${m.alias === state.model ? 'selected' : ''}>${esc(m.alias)} · ${esc(KIND_LABEL[m.kind] || m.kind || '')}</option>`,
                        )
                        .join('')
                    : '<option value="">（还没有对话模型，去模型库把类型标对）</option>'
                }
              </select>
            </div>
            <div class="field">
              <label>Key 值（可直接粘贴）</label>
              <input class="input mono" id="demo-key" value="${esc(state.key)}" spellcheck="false" />
            </div>
            <div class="field">
              <label>图像 / 视频模型</label>
              <div class="row" style="gap:8px">
                <select class="select" id="demo-image-pick">
                  ${imageModels
                    .map((m) => `<option value="${esc(m.alias)}" ${m.alias === state.image ? 'selected' : ''}>${esc(m.alias)}</option>`)
                    .join('') || '<option value="">（无图像模型）</option>'}
                </select>
                <select class="select" id="demo-video-pick">
                  ${videoModels
                    .map((m) => `<option value="${esc(m.alias)}" ${m.alias === state.video ? 'selected' : ''}>${esc(m.alias)}</option>`)
                    .join('') || '<option value="">（无视频模型）</option>'}
                </select>
              </div>
              <div class="hint">左右分别是出图与视频任务用的模型别名。</div>
            </div>
          </div>
        </div>
      </div>

      <div id="demo-blocks" style="display:flex;flex-direction:column;gap:16px"></div>
    </div>

    <div style="align-self:stretch">
    <div class="card" style="position:sticky;top:88px">
      <div class="card-head"><h2>错误码</h2></div>
      <div class="card-body" style="display:flex;flex-direction:column;gap:10px">
        ${[
          ['401 invalid_key', 'Key 不存在或已删除'],
          ['403 key_disabled / model_forbidden', 'Key 停用、过期，或无权使用该模型'],
          ['404 model_not_found', '别名没在「模型库」里，或已停用'],
          ['429 quota_exceeded / rate_limited', '额度用完或超过每分钟次数'],
          ['502 upstream_unreachable / timeout', '上游连不上或超时，看日志里的上游地址'],
        ]
          .map(
            ([code, text]) => `<div style="display:flex;flex-direction:column;gap:2px">
              <span class="mono small" style="color:var(--accent-2)">${esc(code)}</span>
              <span class="small muted">${esc(text)}</span>
            </div>`,
          )
          .join('')}
      </div>
    </div>
    </div>
  </div>`;

  /* ---------- 动态代码块 ---------- */
  const current = () => blocks();
  const host = document.getElementById('demo-blocks');

  const paint = () => {
    host.innerHTML = current()
      .map(
        (b) => `<div class="card">
        <div class="card-head">
          <h2>${esc(b.title)}</h2>
          <div class="actions">
            <span class="tag">${esc(b.lang)}</span>
            <button class="btn xs ghost" data-copy-block="${esc(b.id)}">${icon('copy')}复制</button>
          </div>
        </div>
        <div class="card-body" style="display:flex;flex-direction:column;gap:10px">
          <div class="small muted">${esc(b.desc)}</div>
          <pre class="snippet">${highlight(b.code)}</pre>
        </div>
      </div>`,
      )
      .join('');
    host.querySelectorAll('[data-copy-block]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const blk = current().find((x) => x.id === btn.dataset.copyBlock);
        if (blk) copyText(blk.code, '示例已复制');
      });
    });
  };
  paint();

  document.querySelector('[data-copy-addr]').addEventListener('click', () =>
    copyText(`${origin}/v1`, '接入地址已复制'),
  );

  const keyInput = document.getElementById('demo-key');
  keyInput.addEventListener('input', () => {
    state.key = keyInput.value.trim() || 'sk-gw-…';
    paint();
  });

  document.getElementById('demo-key-pick').addEventListener('change', async (e) => {
    const id = e.target.value;
    if (!id) return;
    try {
      const res = await api(`/admin/api/keys/${id}/reveal`);
      keyInput.value = res.key;
      state.key = res.key;
      paint();
      toast('已填入完整 Key');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  const syncSelect = (id, field) => {
    const sel = document.getElementById(id);
    if (!sel) return;
    sel.addEventListener('change', () => {
      state[field] = sel.value;
      paint();
    });
  };
  syncSelect('demo-model-pick', 'model');
  syncSelect('demo-image-pick', 'image');
  syncSelect('demo-video-pick', 'video');
}

function highlight(code) {
  return esc(code)
    .split('\n')
    .map((line) => {
      if (line.trim().startsWith('#')) return `<span class="cmt">${line}</span>`;
      return line.replace(/(Bearer [^\s"']+)/g, '<span class="str">$1</span>');
    })
    .join('\n');
}
