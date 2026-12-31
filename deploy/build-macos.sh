#!/usr/bin/env bash
# 构建 macOS 桌面端（Tauri 壳 + 内置 Node 运行时 + 服务端 + 控制台）
#
# 用法：
#   ./deploy/build-macos.sh                 # 构建并装到 /Applications
#   ./deploy/build-macos.sh --no-install    # 只出 dmg，不动 /Applications
#   ./deploy/build-macos.sh --node /path/to/node   # 指定内置的 node 可执行文件
#
# 产物：build/ModelGate.dmg，中间件全部在临时目录，仓库里不会残留第二份 .app。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION="$(node -p "require('${ROOT}/package.json').version" 2>/dev/null || echo 0.1.0)"
INSTALL=1
NODE_BIN=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-install) INSTALL=0; shift ;;
    --node) NODE_BIN="$2"; shift 2 ;;
    *) echo "未知参数：$1"; exit 1 ;;
  esac
done
[[ -z "$NODE_BIN" ]] && NODE_BIN="$(command -v node || true)"
[[ -x "$NODE_BIN" ]] || { echo "找不到 node，可用 --node 指定"; exit 1; }
export PATH="$(dirname "$NODE_BIN"):$PATH"

STAGE="$(mktemp -d /tmp/modelgate-build.XXXXXX)"
trap 'rm -rf "$STAGE"' EXIT
APP="$STAGE/ModelGate.app"

echo "==> 编译 Tauri 壳"
# 把本机绝对路径从二进制里抹掉（Rust 的 panic/调试字符串会带源码路径，公开分发的包不该带）
export RUSTFLAGS="${RUSTFLAGS:-} --remap-path-prefix=$HOME=/home/builder --remap-path-prefix=$ROOT=/src/modelgate"
(cd "$ROOT/desktop/src-tauri" && cargo build --release --quiet)
# 构建脚本生成的代码里会内联 Cargo 清单目录的绝对路径（路径重映射管不到字符串字面量），
# 发布前等长替换成中性路径，保证二进制里不出现本机目录。
python3 - "$ROOT" <<'PY2'
import sys
root = sys.argv[1].encode()
bin_path = root + b"/desktop/src-tauri/target/release/modelgate-desktop"
with open(bin_path, "rb") as f:
    buf = f.read()
needle = root + b"/desktop/src-tauri"
repl = b"/src/modelgate/desktop/src-tauri"
repl = repl + b"\x00" * (len(needle) - len(repl))
n = buf.count(needle)
buf = buf.replace(needle, repl)
with open(bin_path, "wb") as f:
    f.write(buf)
print("    patched %d absolute path literal(s)" % n)
PY2
BIN="$ROOT/desktop/src-tauri/target/release/modelgate-desktop"
[[ -f "$BIN" ]] || { echo "编译产物不存在"; exit 1; }

echo "==> 组装 .app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/gateway/runtime"
cp "$BIN" "$APP/Contents/MacOS/ModelGate"
cp -R "$ROOT/server" "$APP/Contents/Resources/gateway/server"
cp -R "$ROOT/public" "$APP/Contents/Resources/gateway/public"
cp "$NODE_BIN" "$APP/Contents/Resources/gateway/runtime/node"
chmod +x "$APP/Contents/Resources/gateway/runtime/node"

echo "==> 生成图标"
ICONSET="$STAGE/icon.iconset"
mkdir -p "$ICONSET"
for size in 16 32 64 128 256 512; do
  sips -z $size $size "$ROOT/desktop/src-tauri/icons/icon.png" --out "$ICONSET/icon_${size}x${size}.png" >/dev/null
  dbl=$((size * 2))
  sips -z $dbl $dbl "$ROOT/desktop/src-tauri/icons/icon.png" --out "$ICONSET/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/icon.icns"

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>ModelGate</string>
  <key>CFBundleDisplayName</key><string>ModelGate</string>
  <key>CFBundleIdentifier</key><string>app.modelgate.desktop</string>
  <key>CFBundleExecutable</key><string>ModelGate</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundleVersion</key><string>${VERSION}</string>
  <key>CFBundleShortVersionString</key><string>${VERSION}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSHumanReadableCopyright</key><string>ModelGate · 自建模型网关</string>
</dict>
</plist>
PLIST

echo "==> 签名（本地 ad-hoc）"
codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || echo "ad-hoc 签名失败，忽略"

echo "==> 打 dmg"
mkdir -p "$ROOT/build"
rm -f "$ROOT/build/ModelGate.dmg"
DMG_SRC="$STAGE/dmg"
mkdir -p "$DMG_SRC"
cp -R "$APP" "$DMG_SRC/"
ln -s /Applications "$DMG_SRC/Applications"
cat > "$DMG_SRC/安装说明.txt" <<'TXT'
把 ModelGate 拖到「应用程序」里，然后双击打开。

首次打开如果提示「无法验证开发者」：右键点图标 → 打开 → 仍要打开（只需一次）。

打开后网关会常驻在菜单栏，关掉窗口不会停止网关；
要彻底退出，用菜单栏图标里的「退出 ModelGate」。
TXT
hdiutil create -volname "ModelGate ${VERSION}" -srcfolder "$DMG_SRC" -ov -format UDZO -quiet "$ROOT/build/ModelGate.dmg"

if [[ "$INSTALL" == "1" ]]; then
  echo "==> 安装到 /Applications"
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u /Applications/ModelGate.app 2>/dev/null || true
  pkill -x ModelGate 2>/dev/null || true
  sleep 1
  rm -rf /Applications/ModelGate.app
  ditto "$APP" /Applications/ModelGate.app
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f /Applications/ModelGate.app 2>/dev/null || true
fi

echo "完成："
echo "  $(du -h "$ROOT/build/ModelGate.dmg" | cut -f1)  $ROOT/build/ModelGate.dmg"
[[ "$INSTALL" == "1" ]] && echo "  $(du -sh /Applications/ModelGate.app | cut -f1)  /Applications/ModelGate.app"
