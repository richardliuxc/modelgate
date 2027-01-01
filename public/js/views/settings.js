import { api, icon, esc, toast, copyText, confirmDialog, promptDialog } from '../core.js';

const KEEP = '__KEEP__';

export default async function render(el, ctx) {
  const data = await api('/admin/api/settings');
  const name = data.gateway.name || 'ModelGate';
  const oss = data.oss;
  const retention = data.retention || data.default_retention || { days: 30, rows: 100000 };
  const storage = data.storage || { dir: 'data/', log_rows: 0 };
  const update = data.update || { check: true };
  const autostart = data.autostart || { supported: false, enabled: false, note: '当前环境不支持。' };

  el.innerHTML = `
  <div class="settings-stack">
    <div class="card">
      <div class="card-head"><h2>网关信息</h2><span class="sub">展示名与控制台里的调用地址</span></div>
      <div class="card-body" style="display:flex;flex-direction:column;gap:14px">
        <div class="form-grid">
          <div class="field">
            <label>网关名称</label>
            <input class="input" id="gw-name" value="${esc(name)}" />
          </div>
          <div class="field">
            <label>对外访问地址</label>
            <input class="input mono" id="gw-base" placeholder="https://gw.example.com" value="${esc(data.gateway.public_base || '')}" />
            <div class="hint">只是本机或内网用就留空，控制台会按当前访问地址拼接口链接。</div>
          </div>
        </div>
        <div class="row">
          <button class="btn primary" id="save-gw">保存</button>
          <span class="small muted">调用地址：<span class="mono" id="gw-preview">${esc((data.gateway.public_base || location.origin).replace(/\/+$/, ''))}/v1</span></span>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h2>开机自启动</h2><span class="sub">登录后自动起网关，安静驻在菜单栏</span></div>
      <div class="card-body" style="display:flex;flex-direction:column;gap:12px">
        <label class="switch">
          <input type="checkbox" id="auto-start" ${autostart.enabled ? 'checked' : ''} ${autostart.supported ? '' : 'disabled'} />
          <span class="track"></span>
          <span class="label">登录时自动启动 ModelGate（不弹窗口，只有菜单栏图标）</span>
        </label>
        <div class="small muted" id="auto-hint">${esc(autostart.note || '')}</div>
        ${
          autostart.supported && autostart.location
            ? `<div class="settings-note">系统里的自启项：<span class="mono">${esc(autostart.location)}</span></div>`
            : ''
        }
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <h2>对象存储</h2>
        <span class="sub">阿里云 OSS · 图像结果可自动转存</span>
        <div class="actions"><label class="switch"><input type="checkbox" id="oss-enabled" ${oss.enabled ? 'checked' : ''}/><span class="track"></span><span class="label">启用</span></label></div>
      </div>
      <div class="card-body" style="display:flex;flex-direction:column;gap:13px">
        <div class="form-grid">
          <div class="field">
            <label>Endpoint</label>
            <input class="input mono" id="oss-endpoint" placeholder="oss-cn-hangzhou.aliyuncs.com" value="${esc(oss.endpoint || '')}" />
          </div>
          <div class="field">
            <label>Bucket</label>
            <input class="input mono" id="oss-bucket" placeholder="my-bucket" value="${esc(oss.bucket || '')}" />
          </div>
          <div class="field">
            <label>路径前缀</label>
            <input class="input mono" id="oss-prefix" placeholder="gateway/" value="${esc(oss.prefix || '')}" />
          </div>
          <div class="field">
            <label>CDN / 自定义域名（选填）</label>
            <input class="input mono" id="oss-cdn" placeholder="https://cdn.example.com" value="${esc(oss.cdn_domain || '')}" />
            <div class="hint">填了就用它拼外链；不填用 bucket 默认域名。</div>
          </div>
          <div class="field">
            <label>AccessKey ID</label>
            <div class="row" style="gap:6px">
              <input class="input mono" id="oss-ak" placeholder="${oss.access_key ? '已保存（点眼睛查看）' : 'LTAI…'}" />
              <button class="icon-btn" id="oss-reveal" title="查看已保存凭证">${icon('eye')}</button>
            </div>
          </div>
          <div class="field">
            <label>AccessKey Secret</label>
            <input class="input mono" type="password" id="oss-sk" placeholder="${oss.secret_key ? '已保存' : ''}" />
          </div>
          <div class="field full">
            <label>媒体转存</label>
            <label class="switch">
              <input type="checkbox" id="oss-auto" ${oss.auto_transfer ? 'checked' : ''}/>
              <span class="track"></span>
              <span class="label">图像接口返回的 URL 自动下载并转存到 OSS，响应里的链接替换成自己的域名</span>
            </label>
          </div>
        </div>
        <div class="divider"></div>
        <div class="row">
          <button class="btn" id="oss-test">${icon('refresh')}测试连接</button>
          <span class="spacer"></span>
          <button class="btn primary" id="oss-save">保存</button>
        </div>
        <div id="oss-result" class="small muted"></div>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h2>安全</h2><span class="sub">控制台登录密码</span></div>
      <div class="card-body">
        <div class="form-grid">
          <div class="field full"><label>当前密码</label><input class="input" type="password" id="pw-now" autocomplete="current-password" /></div>
          <div class="field"><label>新密码（至少 6 位）</label><input class="input" type="password" id="pw-new" autocomplete="new-password" /></div>
          <div class="field"><label>再输一次</label><input class="input" type="password" id="pw-again" autocomplete="new-password" /></div>
        </div>
        <div class="row" style="margin-top:14px"><button class="btn" id="save-pw">修改密码</button></div>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h2>备份与恢复</h2><span class="sub">一个 zip 带走数据库与主密钥</span></div>
      <div class="card-body" style="display:flex;flex-direction:column;gap:14px">
        <div class="settings-note">
          备份文件里包含 <span class="code">gateway.db</span> 与 <span class="code">.secret</span>。主密钥丢了，库里存的上游 Key 就再也解不开，所以迁移、重装前请先导出一份。
        </div>
        <div class="row" style="gap:10px;flex-wrap:wrap">
          <button class="btn primary" id="backup-export">${icon('download')}导出备份（.zip）</button>
          <span class="spacer"></span>
          <span class="small muted">最近一次备份：<span id="backup-when">本会话未导出</span></span>
        </div>
        <div class="divider"></div>
        <div class="dropzone" id="backup-drop">
          ${icon('upload')}
          <div>
            <div style="color:var(--text)">导入备份：点这里选择 zip，或把文件拖进这个框</div>
            <div class="settings-note" style="margin-top:4px">导入后需要在绿色提示里点「重启网关」才会生效，当前数据会保留一份副本。</div>
          </div>
          <input type="file" accept=".zip,.enc" id="backup-file" style="display:none" />
        </div>
        <div id="backup-result" class="small muted"></div>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h2>日志保留</h2><span class="sub">防止 SQLite 无限膨胀</span></div>
      <div class="card-body" style="display:flex;flex-direction:column;gap:13px">
        <div class="form-grid">
          <div class="field">
            <label>最多保留天数</label>
            <input class="input tnum" id="ret-days" type="number" min="0" step="1" value="${retention.days}" />
            <div class="hint">0 表示不按天数清理。</div>
          </div>
          <div class="field">
            <label>最多保留条数</label>
            <input class="input tnum" id="ret-rows" type="number" min="0" step="1000" value="${retention.rows}" />
            <div class="hint">0 表示不按条数清理。超出部分自动删除最早记录。</div>
          </div>
        </div>
        <div class="row">
          <button class="btn" id="ret-save">保存并立即清理</button>
          <span class="small muted">当前日志 <span class="tnum">${storage.log_rows}</span> 条</span>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h2>版本与更新</h2><span class="sub">只看 GitHub 上有没有新的安装包，不上传任何使用数据</span></div>
      <div class="card-body" style="display:flex;flex-direction:column;gap:13px">
        <div class="kv">
          <div class="k">当前版本</div><div class="v mono">v${esc(data.version || '')}</div>
          <div class="k">GitHub 最新版本</div><div class="v mono" id="up-latest">检查中…</div>
        </div>
        <label class="switch">
          <input type="checkbox" id="up-check" ${update.check === false ? '' : 'checked'}/>
          <span class="track"></span>
          <span class="label">启动时检查新版本</span>
        </label>
        <div class="row" style="gap:10px;flex-wrap:wrap">
          <button class="btn" id="up-now">${icon('refresh')}立即检查</button>
          <a class="btn" id="up-download" href="#" target="_blank" rel="noopener" hidden>${icon('external')}打开下载页</a>
          <span class="small muted" id="up-result"></span>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h2>数据存储</h2><span class="sub">文件都在磁盘上，随包带走即可</span></div>
      <div class="card-body">
        <div class="kv">
          <div class="k">数据目录</div><div class="v mono">${esc(storage.dir)}</div>
          <div class="k">数据库</div><div class="v mono">gateway.db（SQLite · WAL）</div>
          <div class="k">主密钥</div><div class="v mono">.secret（上游 Key 与对外 Key 用 AES-256-GCM 加密）</div>
          <div class="k">管理密码</div><div class="v mono">scrypt 哈希，存在 settings 表</div>
          <div class="k">版本</div><div class="v mono">v${esc(data.version || '')}</div>
        </div>
      </div>
    </div>
  </div>`;

  /* 网关信息 */
  const baseInput = document.getElementById('gw-base');
  const preview = document.getElementById('gw-preview');
  baseInput.addEventListener('input', () => {
    const base = (baseInput.value.trim() || location.origin).replace(/\/+$/, '');
    preview.textContent = `${base}/v1`;
  });
  document.getElementById('save-gw').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await api('/admin/api/settings', {
        method: 'PUT',
        body: {
          gateway: {
            name: document.getElementById('gw-name').value.trim(),
            public_base: baseInput.value.trim(),
          },
        },
      });
      toast('已保存');
      ctx.state.meta = await api('/admin/api/session');
      // 顶栏地址与品牌名即时同步，不用重进页面
      const chip = document.getElementById('gateway-addr');
      if (chip) chip.textContent = `${ctx.baseUrl()}/v1`;
      const brandName = document.querySelector('.brand-name');
      if (brandName) brandName.textContent = ctx.state.meta.gateway?.name || 'ModelGate';
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  });

  /* 开机自启动：开关直接写系统自启项，失败就回滚并把原因贴出来 */
  const autoSwitch = document.getElementById('auto-start');
  const autoHint = document.getElementById('auto-hint');
  autoSwitch?.addEventListener('change', async () => {
    const want = autoSwitch.checked;
    autoSwitch.disabled = true;
    try {
      const res = await api('/admin/api/autostart', { method: 'POST', body: { enabled: want } });
      const next = res.autostart || {};
      autoSwitch.checked = Boolean(next.enabled);
      if (autoHint) autoHint.textContent = next.note || '';
      toast(next.enabled ? '已开启开机自启动' : '已关闭开机自启动');
    } catch (err) {
      autoSwitch.checked = !want;
      toast(err.message, 'err');
    } finally {
      autoSwitch.disabled = false;
    }
  });

  /* 备份与恢复 */
  document.getElementById('backup-export').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    /* 备份里有 .secret，等于把上游 Key 的钥匙一起带出去，先讲清楚再让用户决定 */
    const sure = await confirmDialog({
      title: '导出备份',
      message: '备份包里除了配置和日志，还包含上游密钥的主密钥（.secret）。文件一旦外流，上游 Key 就能被解开。请只放在自己可控的位置。',
      confirmText: '明白了，继续导出',
    });
    if (!sure) return;
    const password = await promptDialog({
      title: '给备份设个口令（可留空）',
      message: '设了口令就导出加密包（.zip.enc），以后导入要输同一个口令；留空则导出普通 .zip。口令不会被保存，忘了就打不开。',
      label: '备份口令',
      placeholder: '留空 = 不加密',
      confirmText: '导出',
      type: 'password',
    });
    if (password === null) return;
    if (password && password.length < 6) {
      toast('口令太短，至少 6 位', 'err');
      return;
    }
    btn.disabled = true;
    btn.innerHTML = `${icon('refresh')}打包中…`;
    try {
      const res = await fetch('/admin/api/backup', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: password || '' }),
      });
      if (!res.ok) throw new Error(`导出失败（${res.status}）`);
      const blob = await res.blob();
      const encrypted = res.headers.get('X-Backup-Encrypted') === '1';
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `modelgate-backup-${new Date().toISOString().slice(0, 10)}.zip${encrypted ? '.enc' : ''}`;
      a.click();
      URL.revokeObjectURL(url);
      document.getElementById('backup-when').textContent = new Date().toLocaleTimeString();
      toast(encrypted ? '加密备份已导出（.zip.enc）' : '备份已导出');
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.innerHTML = `${icon('download')}导出备份（.zip）`;
    }
  });

  const drop = document.getElementById('backup-drop');
  const fileInput = document.getElementById('backup-file');
  const resultBox = document.getElementById('backup-result');
  const doImport = async (file) => {
    if (!file) return;
    if (!/\.(zip|enc)$/i.test(file.name)) return toast('请选择 .zip 或 .zip.enc 备份文件', 'err');
    resultBox.innerHTML = `<span class="muted">正在上传 ${esc(file.name)}（${(file.size / 1024).toFixed(0)} KB）…</span>`;
    try {
      let password = '';
      if (/\.enc$/i.test(file.name)) {
        const input = await promptDialog({
          title: '这个备份是加密的',
          message: '输入导出时设置的口令才能还原。口令不保存，输错会直接报错。',
          label: '备份口令',
          placeholder: '导出时设置的口令',
          confirmText: '开始导入',
          type: 'password',
        });
        if (input === null) {
          resultBox.innerHTML = '<span class="small muted">已取消导入</span>';
          return;
        }
        password = input;
      }
      const res = await fetch('/admin/api/backup/import', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/octet-stream',
          ...(password ? { 'X-Backup-Password': btoa(unescape(encodeURIComponent(password))) } : {}),
        },
        body: file,
      });
      const data = await res.json();
      if (!res.ok || data.ok === false) throw new Error(data.error || '导入失败');
      const m = data.manifest || {};
      resultBox.innerHTML = `<span class="tag accent">${icon('check')}已接收备份</span>
        <span class="small muted">来源 v${esc(m.version || 'unknown')} · schema ${esc(String(m.schema ?? '?'))} · ${(data.size / 1024).toFixed(0)} KB。重启网关后生效。</span>
        <button class="btn xs" id="do-restart" style="margin-left:8px">${icon('power')}重启网关</button>`;
      document.getElementById('do-restart').addEventListener('click', async () => {
        try {
          await api('/admin/api/restart', { method: 'POST' });
          toast('正在重启网关，请稍等几秒');
        } catch (err) {
          toast(err.message, 'err');
        }
      });
    } catch (err) {
      resultBox.innerHTML = `<span class="tag red">${icon('alert')}导入失败</span> <span class="small muted">${esc(err.message)}</span>`;
    }
  };
  drop.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => doImport(fileInput.files[0]));
  ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (e) => doImport(e.dataTransfer.files[0]));

  /* 日志保留 */
  document.getElementById('ret-save').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const res = await api('/admin/api/settings', {
        method: 'PUT',
        body: {
          retention: {
            days: Number(document.getElementById('ret-days').value) || 0,
            rows: Number(document.getElementById('ret-rows').value) || 0,
          },
        },
      });
      toast(res.retention?.removed ? `已保存，清理了 ${res.retention.removed} 条历史日志` : '保留策略已保存');
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  });

  /* 密码 */
  document.getElementById('save-pw').addEventListener('click', async (e) => {
    const now = document.getElementById('pw-now').value;
    const next = document.getElementById('pw-new').value;
    const again = document.getElementById('pw-again').value;
    if (!now || !next) return toast('请填写当前密码与新密码', 'err');
    if (next !== again) return toast('两次输入的新密码不一致', 'err');
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await api('/admin/api/password', { method: 'POST', body: { current: now, next } });
      toast('密码已修改');
      ['pw-now', 'pw-new', 'pw-again'].forEach((id) => (document.getElementById(id).value = ''));
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  });

  /* OSS */
  const ossEls = {
    enabled: document.getElementById('oss-enabled'),
    endpoint: document.getElementById('oss-endpoint'),
    bucket: document.getElementById('oss-bucket'),
    prefix: document.getElementById('oss-prefix'),
    access_key: document.getElementById('oss-ak'),
    secret_key: document.getElementById('oss-sk'),
    cdn_domain: document.getElementById('oss-cdn'),
    auto_transfer: document.getElementById('oss-auto'),
  };
  const collect = () => ({
    enabled: ossEls.enabled.checked,
    provider: 'aliyun',
    endpoint: ossEls.endpoint.value.trim(),
    bucket: ossEls.bucket.value.trim(),
    prefix: ossEls.prefix.value.trim() || 'gateway/',
    access_key: ossEls.access_key.value.trim() || KEEP,
    secret_key: ossEls.secret_key.value.trim() || KEEP,
    cdn_domain: ossEls.cdn_domain.value.trim(),
    auto_transfer: ossEls.auto_transfer.checked,
  });

  document.getElementById('oss-reveal').addEventListener('click', async () => {
    try {
      const res = await api('/admin/api/settings/oss/reveal');
      ossEls.access_key.value = res.access_key || '';
      ossEls.secret_key.value = res.secret_key || '';
      toast('已填入已保存的凭证');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  document.getElementById('oss-save').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await api('/admin/api/settings', { method: 'PUT', body: { oss: collect() } });
      toast('对象存储配置已保存');
      ossEls.access_key.value = '';
      ossEls.secret_key.value = '';
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('oss-test').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const box = document.getElementById('oss-result');
    btn.disabled = true;
    btn.innerHTML = `${icon('refresh')}连接中…`;
    box.innerHTML = '<span class="muted">正在按当前表单参数连接 OSS…</span>';
    try {
      const res = await api('/admin/api/settings/oss/test', { method: 'POST', body: { oss: collect() } });
      const r = res.result;
      box.innerHTML = r.ok
        ? `<span class="tag green">${icon('check')}连接成功</span> <span class="small muted">Bucket ${esc(r.bucket)} · 区域 ${esc(r.location || '—')} · ${r.latency}ms</span>`
        : `<span class="tag red">${icon('alert')}连接失败</span> <span class="small muted">${esc(r.message || '')}</span>`;
    } catch (err) {
      box.innerHTML = `<span class="tag red">${icon('alert')}失败</span> <span class="small muted">${esc(err.message)}</span>`;
    } finally {
      btn.disabled = false;
      btn.innerHTML = `${icon('refresh')}测试连接`;
    }
  });

  /* 版本与更新 */
  const upLatest = document.getElementById('up-latest');
  const upResult = document.getElementById('up-result');
  const upDownload = document.getElementById('up-download');

  const paintUpdate = (info) => {
    if (!info) {
      upLatest.textContent = '—';
      upResult.textContent = '';
      return;
    }
    upLatest.textContent = info.latest ? `v${info.latest}` : '—';
    if (info.error) {
      upResult.innerHTML = `<span class="tag">暂时没连上更新服务</span> <span class="small muted">${esc(info.error)}</span>`;
      upDownload.hidden = true;
      return;
    }
    if (!info.latest) {
      upResult.textContent = '仓库还没发布版本';
      upDownload.hidden = true;
      return;
    }
    if (info.has_update) {
      upResult.innerHTML = `<span class="tag">有新版本可装</span>`;
      upDownload.href = info.url;
      upDownload.hidden = false;
    } else {
      upResult.innerHTML = `<span class="tag green">${icon('check')}已是最新</span>`;
      upDownload.hidden = true;
    }
  };

  api('/admin/api/update').then(paintUpdate).catch(() => paintUpdate(null));

  document.getElementById('up-now').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.innerHTML = `${icon('refresh')}检查中…`;
    try {
      const info = await api('/admin/api/update/check', { method: 'POST' });
      paintUpdate(info);
      toast(info.has_update ? `发现新版本 ${info.latest}` : '已经是最新版本');
      /* 刚检查到的新版本，把之前「不再提示」的记录清掉，横幅才会重新出现 */
      if (info.has_update) localStorage.removeItem('mg-update-skip');
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.innerHTML = `${icon('refresh')}立即检查`;
    }
  });

  document.getElementById('up-check').addEventListener('change', async (e) => {
    const on = e.currentTarget.checked;
    try {
      await api('/admin/api/settings', { method: 'PUT', body: { update: { check: on } } });
      if (ctx.state.meta) ctx.state.meta.update_check = on;
      toast(on ? '启动时会检查新版本' : '已关闭自动检查');
    } catch (err) {
      e.currentTarget.checked = !on;
      toast(err.message, 'err');
    }
  });
}
