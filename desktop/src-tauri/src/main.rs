// ModelGate 桌面端（Tauri 2）
//
// 职责很窄，只做三件事：
// 1. 在本机找一个空端口，把内置的 Node 网关拉起来（数据落在系统的应用数据目录）；
// 2. 用系统 WebView 打开 http://127.0.0.1:<port> 的控制台；
// 3. 常驻菜单栏，关窗口不退网关，托盘里能重开窗口 / 重启网关 / 退出。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

struct GatewayState {
    child: Mutex<Option<Child>>,
    port: Mutex<u16>,
    data_dir: PathBuf,
    gateway_dir: PathBuf,
    /// true = 网关是别的进程起的（命令行版或另一个实例），桌面壳只负责显示，不负责重启
    attached: bool,
}

/// 数据目录沿用「ModelGate」这个名字，和早期版本保持同一路径，升级不会丢配置
///
/// 例外：MODELGATE_DATA_DIR 指定了另一个目录时以它为准（多份配置/联调时用），
/// 不指定就还是系统应用数据目录。
fn data_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("MODELGATE_DATA_DIR") {
        if !custom.trim().is_empty() {
            return PathBuf::from(custom);
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home).join("Library/Application Support/ModelGate");
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            return PathBuf::from(appdata).join("ModelGate");
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let base = std::env::var("XDG_DATA_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".local/share"));
        return base.join("modelgate");
    }
    #[allow(unreachable_code)]
    std::env::temp_dir().join("ModelGate")
}

fn pick_port() -> u16 {
    for port in 8812..8860u16 {
        if TcpListener::bind(("127.0.0.1", port)).is_ok() {
            return port;
        }
    }
    8812
}

fn is_listening(port: u16) -> bool {
    TcpListener::bind(("127.0.0.1", port)).is_err()
}

/// 直接问一句 /admin/api/ping，确认这个端口上是不是我们的网关
fn probe_ping(port: u16) -> Option<String> {
    let mut stream = TcpStream::connect_timeout(
        &format!("127.0.0.1:{port}").parse().ok()?,
        Duration::from_millis(600),
    )
    .ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(900)));
    let req = format!("GET /admin/api/ping HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    stream.write_all(req.as_bytes()).ok()?;
    let mut buf = Vec::new();
    let _ = stream.take(8192).read_to_end(&mut buf);
    let body = String::from_utf8_lossy(&buf).to_string();
    if body.contains("\"app\":\"modelgate\"") {
        Some(body)
    } else {
        None
    }
}

/// 找一个已经在跑的、数据目录对得上的网关（桌面版被再次拉起时直接附着，不再开第二个）
fn find_running(data_dir: &Path) -> Option<u16> {
    let want = data_dir.to_string_lossy().to_string();
    for port in 8812..8860u16 {
        if let Some(body) = probe_ping(port) {
            if body.contains(&want) {
                return Some(port);
            }
        }
    }
    None
}

fn resolve_gateway_dir(app: &tauri::AppHandle) -> PathBuf {
    // 打包后：Contents/Resources/gateway；开发时：仓库根目录
    if let Ok(resource) = app.path().resource_dir() {
        let bundled = resource.join("gateway");
        if bundled.join("server/index.js").exists() {
            return bundled;
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        for candidate in [cwd.join(".."), cwd.join("../.."), cwd.clone()] {
            if candidate.join("server/index.js").exists() {
                return candidate;
            }
        }
    }
    PathBuf::from(".")
}

fn resolve_node(gateway_dir: &Path) -> PathBuf {
    let bundled = gateway_dir.join("runtime/node");
    if bundled.exists() {
        return bundled;
    }
    PathBuf::from("node")
}

fn spawn_gateway(state: &GatewayState) -> Result<Child, String> {
    let port = *state.port.lock().unwrap();
    let log_path = state.data_dir.join("app.log");
    let _ = std::fs::create_dir_all(&state.data_dir);
    let log = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .map_err(|e| format!("打不开日志 {e}"))?;
    let log_err = File::options()
        .create(true)
        .append(true)
        .open(&log_path)
        .map_err(|e| format!("打不开日志 {e}"))?;

    let mut cmd = Command::new(resolve_node(&state.gateway_dir));
    cmd.arg("server/index.js")
        .current_dir(&state.gateway_dir)
        .env("PORT", port.to_string())
        .env("HOST", "127.0.0.1")
        .env("GATEWAY_DATA_DIR", &state.data_dir)
        .env("MODELGATE_DESKTOP", "1")
        /* 把自己（ModelGate.app/Contents/MacOS/ModelGate）告诉网关，开机自启要指向它 */
        .env(
            "MODELGATE_APP_EXE",
            std::env::current_exe()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default(),
        )
        .stdin(Stdio::null())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(log_err));
    cmd.spawn().map_err(|e| format!("启动 Node 运行时失败：{e}"))
}

fn wait_ready(port: u16, timeout: Duration) -> bool {
    let started = Instant::now();
    while started.elapsed() < timeout {
        if is_listening(port) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(180));
    }
    false
}

fn show_console(window: &WebviewWindow) {
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
}

fn open_path(path: &Path) {
    #[cfg(target_os = "macos")]
    let _ = Command::new("open").arg(path).status();
    #[cfg(target_os = "windows")]
    let _ = Command::new("explorer").arg(path).status();
    #[cfg(all(unix, not(target_os = "macos")))]
    let _ = Command::new("xdg-open").arg(path).status();
}

/// 控制台里的外链（下载页、文档）不该把应用窗口导航走，一律丢给系统浏览器
fn open_url(url: &str) {
    #[cfg(target_os = "macos")]
    let _ = Command::new("open").arg(url).status();
    #[cfg(target_os = "windows")]
    let _ = Command::new("cmd").args(["/C", "start", "", url]).status();
    #[cfg(all(unix, not(target_os = "macos")))]
    let _ = Command::new("xdg-open").arg(url).status();
}

fn is_local_url(url: &tauri::Url) -> bool {
    let host = url.host_str().unwrap_or("");
    matches!(url.scheme(), "tauri" | "about" | "data" | "blob")
        || host == "127.0.0.1"
        || host == "localhost"
        || host == "::1"
}

fn copy_text(text: &str) {
    #[cfg(target_os = "macos")]
    {
        use std::io::Write;
        if let Ok(mut child) = Command::new("pbcopy").stdin(Stdio::piped()).spawn() {
            if let Some(stdin) = child.stdin.as_mut() {
                let _ = stdin.write_all(text.as_bytes());
            }
            let _ = child.wait();
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = text;
    }
}

const TRAY_ID: &str = "modelgate-tray";

/// 菜单栏状态：正常是单色 M（模板图标，随明暗反色），网关掉了换成红底 M + 说明
fn set_tray_health(app: &tauri::AppHandle, healthy: bool, note: &str) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else { return };
    let bytes: &[u8] = if healthy {
        include_bytes!("../icons/tray.png")
    } else {
        include_bytes!("../icons/tray-alert.png")
    };
    if let Ok(img) = tauri::image::Image::from_bytes(bytes) {
        if healthy {
            let _ = tray.set_icon_templated(Some(img));
        } else {
            #[allow(deprecated)]
            let _ = tray.set_icon_as_template(false);
            let _ = tray.set_icon(Some(img));
        }
    }
    let _ = tray.set_tooltip(Some(note));
}

/// 桌面壳看护：内嵌网关意外退出时自动重拉，菜单栏同时标红；恢复后图标与提示都回归
fn start_watchdog(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let mut failures = 0u32;
        loop {
            std::thread::sleep(Duration::from_secs(3));
            let state = app.state::<GatewayState>();
            let port = *state.port.lock().unwrap();

            if state.attached {
                if probe_ping(port).is_some() {
                    if failures > 0 {
                        failures = 0;
                        set_tray_health(&app, true, "ModelGate · 模型网关");
                    }
                } else {
                    failures += 1;
                    set_tray_health(&app, false, "ModelGate · 已附着的网关已退出，请从菜单栏重启");
                }
                if failures >= 3 {
                    failures = 0;
                }
                continue;
            }

            let exited = {
                let mut guard = state.child.lock().unwrap();
                match guard.as_mut() {
                    Some(child) => matches!(child.try_wait(), Ok(Some(_))),
                    None => true,
                }
            };
            if !exited {
                if failures > 0 {
                    failures = 0;
                    set_tray_health(&app, true, "ModelGate · 模型网关");
                }
                continue;
            }

            failures += 1;
            set_tray_health(&app, false, &format!("ModelGate · 网关已断开，正在第 {failures} 次自动恢复"));
            {
                let mut guard = state.child.lock().unwrap();
                if let Some(mut dead) = guard.take() {
                    let _ = dead.kill();
                    let _ = dead.wait();
                }
            }
            std::thread::sleep(Duration::from_millis(600));
            match spawn_gateway(&state) {
                Ok(child) => {
                    *state.child.lock().unwrap() = Some(child);
                    if wait_ready(port, Duration::from_secs(20)) {
                        failures = 0;
                        set_tray_health(&app, true, "ModelGate · 模型网关");
                        let _ = app.get_webview_window("main").and_then(|win| {
                            win.navigate(format!("http://127.0.0.1:{port}/").parse().unwrap()).ok()
                        });
                    }
                }
                Err(err) => eprintln!("[modelgate] 自动恢复失败：{err}"),
            }
        }
    });
}

fn restart_gateway(app: &tauri::AppHandle) {
    let state = app.state::<GatewayState>();
    if state.attached {
        /* 附着模式下不碰别人的进程，只把窗口指回去 */
        let port = *state.port.lock().unwrap();
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.navigate(format!("http://127.0.0.1:{port}/").parse().unwrap());
        }
        return;
    }
    {
        let mut guard = state.child.lock().unwrap();
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
        }
    }
    std::thread::sleep(Duration::from_millis(350));
    match spawn_gateway(&state) {
        Ok(child) => {
            let port = *state.port.lock().unwrap();
            *state.child.lock().unwrap() = Some(child);
            if wait_ready(port, Duration::from_secs(25)) {
                if let Some(window) = app.get_webview_window("main") {
                    let url = format!("http://127.0.0.1:{port}/");
                    if let Ok(parsed) = url.parse() {
                        let _ = window.navigate(parsed);
                    }
                }
            }
        }
        Err(err) => eprintln!("[modelgate] {err}"),
    }
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let handle = app.handle().clone();
            let data_dir = data_dir();
            std::fs::create_dir_all(&data_dir).ok();
            let gateway_dir = resolve_gateway_dir(&handle);
            let running = find_running(&data_dir);
            let attached = running.is_some();
            let port = running.unwrap_or_else(pick_port);

            let state = GatewayState {
                child: Mutex::new(None),
                port: Mutex::new(port),
                data_dir: data_dir.clone(),
                gateway_dir,
                attached,
            };

            /* 先开一个空白窗口，网关就绪后再跳转到控制台，避免用户看到一大片连接失败页 */
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External("about:blank".parse()?))
                .title("ModelGate")
                .inner_size(1320.0, 880.0)
                .min_inner_size(980.0, 640.0)
                .visible(false)
                /* 点外链（下载安装包、文档）时交给系统浏览器，窗口本身留在控制台 */
                .on_navigation(|url| {
                    if is_local_url(url) {
                        return true;
                    }
                    open_url(url.as_str());
                    false
                })
                .build()?;

            let window_for_close = window.clone();
            window.on_window_event(move |event| {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    // 关窗口 = 收到菜单栏，网关继续跑
                    api.prevent_close();
                    let _ = window_for_close.hide();
                }
            });

            if attached {
                println!("[modelgate] 检测到已有网关在 127.0.0.1:{port}，直接附着，不再起第二个进程");
            } else {
                match spawn_gateway(&state) {
                    Ok(child) => *state.child.lock().unwrap() = Some(child),
                    Err(err) => eprintln!("[modelgate] {err}"),
                }
            }
            app.manage(state);
            start_watchdog(handle.clone());

            /* 托盘菜单 */
            let open_item = MenuItem::with_id(app, "open", "打开控制台", true, None::<&str>)?;
            let copy_item = MenuItem::with_id(app, "copy", "复制网关地址", true, None::<&str>)?;
            let data_item = MenuItem::with_id(app, "data", "打开数据目录", true, None::<&str>)?;
            let log_item = MenuItem::with_id(app, "log", "查看运行日志", true, None::<&str>)?;
            let restart_item = MenuItem::with_id(app, "restart", "重启网关", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出 ModelGate", true, None::<&str>)?;
            let sep1 = PredefinedMenuItem::separator(app)?;
            let sep2 = PredefinedMenuItem::separator(app)?;
            let menu = Menu::with_items(
                app,
                &[&open_item, &copy_item, &sep1, &data_item, &log_item, &restart_item, &sep2, &quit_item],
            )?;

            /* 菜单栏图标单独一份：透明底 + 单色 M，模板图标才会随明暗主题自动反色 */
            let tray_icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png"))?;
            let tray = TrayIconBuilder::with_id(TRAY_ID)
                .icon(tray_icon)
                .icon_as_template(true)
                .tooltip("ModelGate · 模型网关")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "open" => {
                        if let Some(win) = app.get_webview_window("main") {
                            show_console(&win);
                        }
                    }
                    "copy" => {
                        let state = app.state::<GatewayState>();
                        let port = *state.port.lock().unwrap();
                        copy_text(&format!("http://127.0.0.1:{port}/v1"));
                    }
                    "data" => {
                        let state = app.state::<GatewayState>();
                        open_path(&state.data_dir);
                    }
                    "log" => {
                        let state = app.state::<GatewayState>();
                        open_path(&state.data_dir.join("app.log"));
                    }
                    "restart" => restart_gateway(app),
                    "quit" => {
                        let state = app.state::<GatewayState>();
                        if let Some(mut child) = state.child.lock().unwrap().take() {
                            let _ = child.kill();
                        }
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, .. } = event {
                        if let Some(win) = tray.app_handle().get_webview_window("main") {
                            show_console(&win);
                        }
                    }
                })
                .build(app)?;

            /* 后台等网关起来，再导航 + 显示窗口 */
            let window_for_thread = window.clone();
            let app_for_thread = handle.clone();
            /* 开机自启走 --background：网关照常起、窗口留在后台，只有菜单栏图标 */
            let background = std::env::args().any(|arg| arg == "--background");
            std::thread::spawn(move || {
                if wait_ready(port, Duration::from_secs(30)) {
                    let url = format!("http://127.0.0.1:{port}/");
                    if let Ok(parsed) = url.parse() {
                        let _ = window_for_thread.navigate(parsed);
                    }
                    if !background {
                        show_console(&window_for_thread);
                    }
                    /* 窗口标题带上实时端口，方便用户复制 */
                    let _ = window_for_thread.set_title(&format!("ModelGate · 127.0.0.1:{port}"));
                } else {
                    let state = app_for_thread.state::<GatewayState>();
                    let hint = format!(
                        "网关没能在 30 秒内启动，日志在：{}",
                        state.data_dir.join("app.log").display()
                    );
                    let _ = window_for_thread.set_title("ModelGate · 启动失败");
                    let _ = window_for_thread.navigate(
                        format!("data:text/html;charset=utf-8,{}", urlencoding(&hint)).parse().unwrap(),
                    );
                    show_console(&window_for_thread);
                }
            });

            let _ = tray;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("启动 ModelGate 失败")
        .run(|app, event| {
            /* 点 Dock 图标 / 再次 open -a 时，把隐藏的窗口拉回来 */
            if let tauri::RunEvent::Reopen { .. } = event {
                if let Some(win) = app.get_webview_window("main") {
                    show_console(&win);
                }
            }
            if let tauri::RunEvent::Exit = event {
                let state = app.state::<GatewayState>();
                let killed = state.child.lock().unwrap().take();
                if let Some(mut child) = killed {
                    let _ = child.kill();
                }
            }
        });
}

/// 极简 URL 编码，只用中文提示页，避免额外依赖
fn urlencoding(text: &str) -> String {
    let mut out = String::new();
    for byte in text.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~' | b'/') {
            out.push(*byte as char);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}
