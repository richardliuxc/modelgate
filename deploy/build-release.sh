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
  local file="node-${NODE_VERSION}-${plat}"
  local url="https://nodejs.org/dist/${NODE_VERSION}/${file}.tar.gz"
  local cache="$OUT/.cache"
  mkdir -p "$cache"
  [[ -f "$cache/${file}.tar.gz" ]] || {
    echo "==> 下载 $url"
    curl -fsSL --retry 3 "$url" -o "$cache/${file}.tar.gz"
  }
  curl -fsSL --retry 3 "https://nodejs.org/dist/${NODE_VERSION}/SHASUMS256.txt" -o "$cache/SHASUMS256.txt"
  local expect actual
  expect="$(grep " ${file}.tar.gz$" "$cache/SHASUMS256.txt" | awk '{print $1}')"
  actual="$(sha_cmd "$cache/${file}.tar.gz" | awk '{print $1}')"
  [[ "$expect" == "$actual" ]] || { echo "校验失败：${file}"; exit 1; }
  echo "==> 校验通过 ${file}"
  tar -xzf "$cache/${file}.tar.gz" -C "$dir" --strip-components=2 "${file}/bin/node" 2>/dev/null \
    || tar -xzf "$cache/${file}.tar.gz" -C "$dir" --strip-components=2 "${file}/node.exe"
  if [[ -f "$dir/node" ]]; then mv "$dir/node" "$dir/runtime-node"; else mv "$dir/node.exe" "$dir/runtime-node"; fi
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
