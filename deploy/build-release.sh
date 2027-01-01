#!/usr/bin/env bash
# 出预编译包：包里带官方 Node 运行时，用户机器上不用装 Node
#
#   ./deploy/build-release.sh linux-x64
#   ./deploy/build-release.sh linux-arm64 win-x64
#   ./deploy/build-release.sh all
#
# 依赖：curl、tar、sha256sum（macOS 上是 shasum）
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION="$(node -p "require('${ROOT}/package.json').version")"
# 桌面端 Tauri 配置里的版本号也要跟着走，否则 App「关于」和包内版本会脱节
node -e "const fs=require('node:fs');const p='${ROOT}/desktop/src-tauri/tauri.conf.json';const j=JSON.parse(fs.readFileSync(p,'utf8'));if(j.version!=='${VERSION}'){j.version='${VERSION}';fs.writeFileSync(p,JSON.stringify(j,null,2)+'\n');}" || true
NODE_VERSION="${NODE_VERSION:-v26.13.1}"
OUT="$ROOT/build/release"
mkdir -p "$OUT"

targets=("$@")
[[ ${#targets[@]} -eq 0 ]] && targets=(linux-x64)
[[ "${targets[0]}" == "all" ]] && targets=(linux-x64 linux-arm64 macos-arm64 macos-x64 win-x64)

sha_cmd() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }

node_platform() {
  case "$1" in
    linux-x64) echo "linux-x64" ;;
    linux-arm64) echo "linux-arm64" ;;
    macos-arm64) echo "darwin-arm64" ;;
    macos-x64) echo "darwin-x64" ;;
    win-x64) echo "win-x64" ;;
    *) echo "unknown" ;;
  esac
}

fetch_node() {
  local plat="$1" dir="$2"
  # Node 官方只发布 Windows 的 zip，其余平台是 tar.gz
  local ext="tar.gz"
  [[ "$plat" == win-* ]] && ext="zip"
  local file="node-${NODE_VERSION}-${plat}"
  local url="https://nodejs.org/dist/${NODE_VERSION}/${file}.${ext}"
  local cache="$OUT/.cache"
  mkdir -p "$cache"
  [[ -f "$cache/${file}.${ext}" ]] || {
    echo "==> 下载 $url"
    curl -fsSL --retry 3 "$url" -o "$cache/${file}.${ext}"
  }
  [[ -f "$cache/SHASUMS256.txt" ]] || curl -fsSL --retry 3 "https://nodejs.org/dist/${NODE_VERSION}/SHASUMS256.txt" -o "$cache/SHASUMS256.txt"
  local expect actual
  expect="$(grep " ${file}.${ext}$" "$cache/SHASUMS256.txt" | awk '{print $1}')"
  actual="$(sha_cmd "$cache/${file}.${ext}" | awk '{print $1}')"
  [[ -n "$expect" && "$expect" == "$actual" ]] || { echo "校验失败：${file}.${ext}"; exit 1; }
  echo "==> 校验通过 ${file}.${ext}"
  local tmp="$dir/.unpack"
  rm -rf "$tmp"; mkdir -p "$tmp"
  if [[ "$ext" == "zip" ]]; then
    unzip -q "$cache/${file}.zip" -d "$tmp" || { echo "解压失败：$file"; exit 1; }
    mv "$tmp/${file}/node.exe" "$dir/runtime-node"
  else
    tar -xzf "$cache/${file}.tar.gz" -C "$tmp" || { echo "解压失败：$file"; exit 1; }
    mv "$tmp/${file}/bin/node" "$dir/runtime-node"
  fi
  rm -rf "$tmp"
  [[ -s "$dir/runtime-node" ]] || { echo "解压失败：$file"; exit 1; }
}

for target in "${targets[@]}"; do
  plat="$(node_platform "$target")"
  [[ "$plat" == "unknown" ]] && { echo "不支持的平台：$target"; exit 1; }
  stage="$OUT/.stage-$target"
  rm -rf "$stage"; mkdir -p "$stage/runtime"
  echo "==> 组装 $target"
  cp -R "$ROOT/server" "$ROOT/public" "$stage/"
  cp "$ROOT/package.json" "$ROOT/LICENSE" "$ROOT/README.md" "$stage/" 2>/dev/null || true
  fetch_node "$plat" "$stage/runtime"

  if [[ "$target" == "win-x64" ]]; then
    mv "$stage/runtime/runtime-node" "$stage/runtime/node.exe"
    cp -R "$ROOT/deploy/windows/." "$stage/"
    zippath="$OUT/modelgate-${VERSION}-${target}.zip"
    rm -f "$zippath"
    # Git Bash 自带的 Windows 上没有 zip：依次退回 7z、PowerShell Compress-Archive
    if command -v zip >/dev/null 2>&1; then
      (cd "$stage" && zip -qry "$zippath" .)
    elif [[ -x "/c/Program Files/7-Zip/7z.exe" ]]; then
      (cd "$stage" && "/c/Program Files/7-Zip/7z.exe" a -tzip -bso0 -bsp0 "$zippath" .)
    elif command -v powershell.exe >/dev/null 2>&1; then
      winzip=
      winzip="$(cygpath -w "$zippath")"
      (cd "$stage" && powershell.exe -NoProfile -NonInteractive -Command \
        "Compress-Archive -Path '*' -DestinationPath '$winzip' -Force")
    else
      echo "没有可用的 zip 工具（zip / 7z / PowerShell 都不可用）"; exit 1
    fi
    [[ -s "$zippath" ]] || { echo "打包失败：$zippath 为空"; exit 1; }
  else
    mv "$stage/runtime/runtime-node" "$stage/runtime/node"
    chmod +x "$stage/runtime/node"
    cp "$ROOT/deploy/linux/install.sh" "$ROOT/deploy/linux/modelgate.service" "$ROOT/deploy/linux/nginx.conf" "$stage/" 2>/dev/null || true
    tar -czf "$OUT/modelgate-${VERSION}-${target}.tar.gz" -C "$stage" .
  fi
  rm -rf "$stage"
  echo "    -> $(ls -1 "$OUT" | grep "$target" | head -1)"
done

(cd "$OUT" && sha_cmd modelgate-* > checksums.txt 2>/dev/null || true)
echo "==> 全部完成，产物在 $OUT"
