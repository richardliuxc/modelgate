/* 开机自启动：把「登录后自动起 ModelGate」落到操作系统的自启机制上
 *
 * - macOS：~/Library/LaunchAgents/app.modelgate.desktop.plist
 *          用 open -a <App>.app --args --background 拉起，登录时不弹窗，直接驻菜单栏
 * - Windows：HKCU\Software\Microsoft\Windows\CurrentVersion\Run 下的 ModelGate 值
 * - Linux：~/.config/autostart/modelgate.desktop
 *
 * 桌面壳拉 Node 时会把自身可执行路径塞进 MODELGATE_APP_EXE；命令行直接跑网关（没有桌面壳）
 * 就拿不到这个值，此时如实回「不支持」，而不是写一个指向 node 的自启项。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const LABEL = 'app.modelgate.desktop';
const WIN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const WIN_VALUE = 'ModelGate';

function sh(cmd, args) {
  try {
    return spawnSync(cmd, args, { encoding: 'utf8' });
  } catch {
    return null;
  }
}

/* 桌面壳的可执行文件（macOS 是 ModelGate.app/Contents/MacOS/ModelGate） */
function appExe() {
  const fromEnv = String(process.env.MODELGATE_APP_EXE || '').trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  return '';
}

/* macOS 的 .app 根目录 */
function macBundle() {
  const exe = appExe();
  const at = exe.indexOf('.app/');
  if (at > 0) return exe.slice(0, at + 4);
  return '';
}

function macPlistPath() {
  return path.join(os.homedir(), 'Library/LaunchAgents', `${LABEL}.plist`);
}

function linuxDesktopPath() {
  return path.join(os.homedir(), '.config/autostart', 'modelgate.desktop');
}

function xmlEscape(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function macPlist() {
  const bundle = macBundle();
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/open</string>
    <string>-a</string>
    <string>${xmlEscape(bundle)}</string>
    <string>--args</string>
    <string>--background</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
`;
}

function linuxDesktopFile() {
  return `[Desktop Entry]
Type=Application
Name=ModelGate
Comment=本地模型网关，登录后常驻菜单栏
Exec="${appExe()}" --background
X-GNOME-Autostart-enabled=true
Terminal=false
`;
}

function macEnabled() {
  /* 只看「这个自启项是不是我们的」，不比对里面的路径：
     App 被移动后路径会变，那时仍然是「开着」，只是等启动时自愈重写。 */
  try {
    return fs.readFileSync(macPlistPath(), 'utf8').includes(LABEL);
  } catch {
    return false;
  }
}

function winEnabled() {
  const res = sh('reg', ['query', WIN_KEY, '/v', WIN_VALUE]);
  return Boolean(res && res.status === 0);
}

function linuxEnabled() {
  return fs.existsSync(linuxDesktopPath());
}

function platformId() {
  if (process.platform === 'darwin') return 'macos';
  if (process.platform === 'win32') return 'windows';
  return 'linux';
}

function unsupportedNote(platform) {
  if (platform === 'macos') {
    return '当前这个网关不是从桌面 App 里起的，没法替系统写自启项。用命令行跑的可以用 pm2 / launchd 自己托管。';
  }
  if (platform === 'windows') {
    return '当前这个网关不是从桌面 App 里起的，没法替系统写自启项。可用「任务计划程序」自己配一个登录启动。';
  }
  return '当前这个网关不是从桌面 App 里起的，没法替系统写自启项。可用 systemd 用户单元自己托管。';
}

/* 当前状态：直接读系统的自启项，不另存一份开关，避免两边不一致 */
export function autostartStatus() {
  const platform = platformId();
  const supported = Boolean(appExe());
  if (!supported) {
    return { supported, enabled: false, platform, location: '', note: unsupportedNote(platform) };
  }
  if (platform === 'macos') {
    if (!macBundle()) {
      return { supported: false, enabled: false, platform, location: '', note: '没认出 .app 包路径，无法写自启项。' };
    }
    return {
      supported: true,
      enabled: macEnabled(),
      platform,
      location: macPlistPath(),
      note: '登录后自动起网关、驻在菜单栏，不弹窗口；下次登录生效。',
    };
  }
  if (platform === 'windows') {
    return {
      supported: true,
      enabled: winEnabled(),
      platform,
      location: `注册表 HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\\${WIN_VALUE}`,
      note: '登录后自动起网关、驻在托盘，不弹窗口；下次登录生效。',
    };
  }
  return {
    supported: true,
    enabled: linuxEnabled(),
    platform,
    location: linuxDesktopPath(),
    note: '登录后自动起网关，不弹窗口；下次登录生效。',
  };
}

/* 自启路径自愈：App 被移动、改名、重装后，把自启项里的路径重写成新位置
 *
 * 只在「用户已经开了自启」时才动手；开关关着就什么都不做，绝不替用户决定开或关。
 */
export function healAutostart() {
  const status = autostartStatus();
  if (!status.supported || !status.enabled) return { changed: false };
  try {
    if (status.platform === 'macos') {
      const file = macPlistPath();
      const want = macPlist();
      const cur = fs.readFileSync(file, 'utf8');
      if (cur === want) return { changed: false };
      fs.writeFileSync(file, want, 'utf8');
      return { changed: true, location: file, target: macBundle() };
    }
    if (status.platform === 'windows') {
      const res = sh('reg', ['query', WIN_KEY, '/v', WIN_VALUE]);
      const cur = (res && res.stdout) || '';
      const want = `"${appExe()}" --background`;
      if (cur.includes(want)) return { changed: false };
      sh('reg', ['add', WIN_KEY, '/v', WIN_VALUE, '/t', 'REG_SZ', '/d', want, '/f']);
      return { changed: true, location: `HKCU\\...\\Run\\${WIN_VALUE}`, target: appExe() };
    }
    const file = linuxDesktopPath();
    const want = linuxDesktopFile();
    const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (cur === want) return { changed: false };
    fs.writeFileSync(file, want, 'utf8');
    return { changed: true, location: file, target: appExe() };
  } catch (err) {
    return { changed: false, error: err.message };
  }
}

export function setAutostart(enabled) {
  const status = autostartStatus();
  if (!status.supported) {
    const err = new Error(status.note);
    err.code = 'UNSUPPORTED';
    throw err;
  }
  const platform = status.platform;
  try {
    if (platform === 'macos') {
      const file = macPlistPath();
      if (enabled) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, macPlist(), 'utf8');
      } else {
        fs.rmSync(file, { force: true });
      }
    } else if (platform === 'windows') {
      if (enabled) {
        sh('reg', [
          'add',
          WIN_KEY,
          '/v',
          WIN_VALUE,
          '/t',
          'REG_SZ',
          '/d',
          `"${appExe()}" --background`,
          '/f',
        ]);
      } else {
        sh('reg', ['delete', WIN_KEY, '/v', WIN_VALUE, '/f']);
      }
    } else {
      const file = linuxDesktopPath();
      if (enabled) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, linuxDesktopFile(), 'utf8');
      } else {
        fs.rmSync(file, { force: true });
      }
    }
  } catch (err) {
    const wrapped = new Error(`写入自启项失败：${err.message}`);
    wrapped.code = 'WRITE_FAILED';
    throw wrapped;
  }
  return autostartStatus();
}
