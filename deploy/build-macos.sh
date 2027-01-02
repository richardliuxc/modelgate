#!/usr/bin/env bash
# 构建 macOS 桌面端（Tauri 壳 + 内置 Node 运行时 + 服务端 + 控制台）
#
# 用法：
#   ./deploy/build-macos.sh                 # 构建、签名公证、装到 /Applications
#   ./deploy/build-macos.sh --no-install    # 只出 dmg，不动 /Applications
#   ./deploy/build-macos.sh --ad-hoc        # 强制本地 ad-hoc 签名、跳过公证（自测用）
#   ./deploy/build-macos.sh --node /path/to/node   # 指定内置的 node 可执行文件
#
# 签名与公证：
#   证书取钥匙串里的 Developer ID Application（可用 MODELGATE_SIGN_ID 覆盖），
#   公证凭据走 notarytool 的 keychain profile（默认 framecut-notary，
#   可用 MODELGATE_NOTARY_PROFILE 覆盖）。没有证书或凭据时自动退回 ad-hoc，
#   产物照样能跑，只是首次打开要右键「打开」。
#
# 产物：build/ModelGate.dmg，中间件全部在临时目录，仓库里不会残留第二份 .app。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION="$(node -p "require('${ROOT}/package.json').version" 2>/dev/null || echo 0.1.0)"
# 桌面端 Tauri 配置里的版本号也要跟着走，否则 App「关于」和包内版本会脱节
node -e "const fs=require('node:fs');const p='${ROOT}/desktop/src-tauri/tauri.conf.json';const j=JSON.parse(fs.readFileSync(p,'utf8'));if(j.version!=='${VERSION}'){j.version='${VERSION}';fs.writeFileSync(p,JSON.stringify(j,null,2)+'\n');}" || true
INSTALL=1
FORCE_ADHOC=0
NODE_BIN=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-install) INSTALL=0; shift ;;
    --ad-hoc) FORCE_ADHOC=1; shift ;;
    --node) NODE_BIN="$2"; shift 2 ;;
    *) echo "未知参数：$1"; exit 1 ;;
  esac
done

SIGN_ID="${MODELGATE_SIGN_ID:-Developer ID Application: Xiaochun Liu (56Y7EV57Z5)}"
NOTARY_PROFILE="${MODELGATE_NOTARY_PROFILE:-framecut-notary}"
# 公证凭据两种来源：钥匙串里的 notarytool profile（默认），或 App Store Connect API Key。
# 后者在无人值守环境里更可靠（进程没有钥匙串交互权限时 profile 会读不到）：
# 把 NOTARY_KEY / NOTARY_KEY_ID / NOTARY_ISSUER 写进 ~/.appstoreconnect/notary.env 即可自动启用。
NOTARY_ARGS=(--keychain-profile "$NOTARY_PROFILE")
NOTARY_CRED="profile ${NOTARY_PROFILE}"
NOTARY_ENV_FILE="$HOME/.appstoreconnect/notary.env"
if [[ -f "$NOTARY_ENV_FILE" ]]; then
  set -a; . "$NOTARY_ENV_FILE"; set +a
fi
if [[ -n "${NOTARY_KEY:-}" && -f "${NOTARY_KEY:-}" ]]; then
  NOTARY_ARGS=(--key "$NOTARY_KEY" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER")
  NOTARY_CRED="API Key ${NOTARY_KEY_ID}"
fi
[[ -z "$NODE_BIN" ]] && NODE_BIN="$(command -v node || true)"
[[ -x "$NODE_BIN" ]] || { echo "找不到 node，可用 --node 指定"; exit 1; }
export PATH="$(dirname "$NODE_BIN"):$PATH"

SIGN=1
if [[ "$FORCE_ADHOC" == "1" ]]; then
  SIGN=0
elif ! security find-identity -v -p codesigning 2>/dev/null | grep -qF "$SIGN_ID"; then
  echo "!! 钥匙串里没有「${SIGN_ID}」，退回 ad-hoc 签名（不公证，首次打开需右键「打开」）"
  SIGN=0
fi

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

echo "==> 签名"
if [[ "$SIGN" == "1" ]]; then
  # 自内向外签：先把内嵌的 node 运行时和任何原生模块签掉，再签整个 bundle。
  # 不能用 --deep 一把梭：deep 会把 entitlement 无差别套到内层二进制上，
  # node 的 JIT 权限和主程序的权限本来就不该一样。
  codesign --force --options runtime --timestamp \
    --entitlements "$ROOT/deploy/node-entitlements.mac.plist" \
    --sign "$SIGN_ID" "$APP/Contents/Resources/gateway/runtime/node"
  while IFS= read -r -d '' f; do
    case "$f" in
      *.node|*.dylib)
        codesign --force --options runtime --timestamp \
          --entitlements "$ROOT/deploy/node-entitlements.mac.plist" \
          --sign "$SIGN_ID" "$f" >/dev/null ;;
    esac
  done < <(find "$APP/Contents/Resources" -type f -print0)
  codesign --force --options runtime --timestamp \
    --entitlements "$ROOT/deploy/entitlements.mac.plist" \
    --sign "$SIGN_ID" "$APP"
  codesign --verify --deep --strict --verbose=2 "$APP" 2>&1 | sed 's/^/    /'
  echo "    已用 Developer ID 签名（hardened runtime + 安全时间戳）"
else
  codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || echo "ad-hoc 签名失败，忽略"
fi

echo "==> 打 dmg"
mkdir -p "$ROOT/build"
rm -f "$ROOT/build/ModelGate.dmg"
DMG_SRC="$STAGE/dmg"
mkdir -p "$DMG_SRC"
cp -R "$APP" "$DMG_SRC/"
ln -s /Applications "$DMG_SRC/Applications"
if [[ "$SIGN" == "1" ]]; then
  cat > "$DMG_SRC/安装说明.txt" <<'TXT'
把 ModelGate 拖到「应用程序」里，然后双击打开。

安装包已签名并通过 Apple 公证，正常双击就能打开，不需要额外设置。

打开后网关会常驻在菜单栏，关掉窗口不会停止网关；
要彻底退出，用菜单栏图标里的「退出 ModelGate」。
TXT
else
  cat > "$DMG_SRC/安装说明.txt" <<'TXT'
把 ModelGate 拖到「应用程序」里，然后双击打开。

首次打开如果提示「无法验证开发者」：右键点图标 → 打开 → 仍要打开（只需一次）。

打开后网关会常驻在菜单栏，关掉窗口不会停止网关；
要彻底退出，用菜单栏图标里的「退出 ModelGate」。
TXT
fi
hdiutil create -volname "ModelGate ${VERSION}" -srcfolder "$DMG_SRC" -ov -format UDZO -quiet "$ROOT/build/ModelGate.dmg"

if [[ "$SIGN" == "1" ]]; then
  echo "==> 签名 dmg 并提交公证（凭据：${NOTARY_CRED}）"
  codesign --force --timestamp --sign "$SIGN_ID" "$ROOT/build/ModelGate.dmg"
  NOTARY_LOG="$STAGE/notary.log"
  if ! xcrun notarytool submit "$ROOT/build/ModelGate.dmg" \
        "${NOTARY_ARGS[@]}" --wait 2>&1 | tee "$NOTARY_LOG" | sed 's/^/    /'; then
    echo "!! notarytool 提交失败，检查凭据：xcrun notarytool history ${NOTARY_ARGS[*]}"
    exit 1
  fi
  if ! grep -q "status: Accepted" "$NOTARY_LOG"; then
    echo "!! 公证未通过（见上），dmg 已生成但未 staple。"
    exit 1
  fi
  xcrun stapler staple "$ROOT/build/ModelGate.dmg" | sed 's/^/    /'
  xcrun stapler validate "$ROOT/build/ModelGate.dmg" | sed 's/^/    /'
  spctl -a -vv -t open --context context:primary-signature "$ROOT/build/ModelGate.dmg" 2>&1 | sed 's/^/    spctl: /'
fi

if [[ "$INSTALL" == "1" ]]; then
  echo "==> 安装到 /Applications"
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u /Applications/ModelGate.app 2>/dev/null || true
  pkill -x ModelGate 2>/dev/null || true
  sleep 1
  rm -rf /Applications/ModelGate.app
  ditto "$APP" /Applications/ModelGate.app
  # 把公证票据钉到安装副本上，之后断网启动也不会被 Gatekeeper 拦
  [[ "$SIGN" == "1" ]] && xcrun stapler staple /Applications/ModelGate.app >/dev/null 2>&1 || true
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f /Applications/ModelGate.app 2>/dev/null || true
fi

echo "完成："
echo "  $(du -h "$ROOT/build/ModelGate.dmg" | cut -f1)  $ROOT/build/ModelGate.dmg"
[[ "$INSTALL" == "1" ]] && echo "  $(du -sh /Applications/ModelGate.app | cut -f1)  /Applications/ModelGate.app"
[[ "$SIGN" == "1" ]] && echo "  签名：Developer ID · 已公证 · 已 staple" || echo "  签名：ad-hoc（未公证）"
