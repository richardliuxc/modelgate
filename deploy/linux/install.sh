#!/usr/bin/env bash
# ModelGate Linux 安装脚本（预编译包用：包内已带 Node 运行时，无需自己装 Node）
#
# 用法：
#   sudo bash install.sh                     # 装成 systemd 服务，数据在 /var/lib/modelgate
#   sudo bash install.sh --port 9000         # 换端口
#   sudo bash install.sh --no-service        # 只解包，不注册服务
#   bash install.sh --dry-run                # 只打印会做什么，不落盘
#
# 卸载：sudo systemctl disable --now modelgate && sudo rm -rf /opt/modelgate /var/lib/modelgate /etc/systemd/system/modelgate.service
set -euo pipefail

SERVICE_USER="modelgate"
PREFIX="/opt/modelgate"
DATA_DIR="/var/lib/modelgate"
PORT="${PORT:-8812}"
NO_SERVICE=0
DRY_RUN=0
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) PORT="$2"; shift 2 ;;
    --prefix) PREFIX="$2"; shift 2 ;;
    --data) DATA_DIR="$2"; shift 2 ;;
    --no-service) NO_SERVICE=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "未知参数：$1"; exit 1 ;;
  esac
done

run() {
  if [[ "$DRY_RUN" == "1" ]]; then
    echo "[dry-run] $*"
  else
    eval "$@"
  fi
}

[[ -f "$SRC_DIR/server/index.js" ]] || { echo "找不到 server/index.js，请在解包后的目录里运行"; exit 1; }
[[ -x "$SRC_DIR/runtime/node" ]] || { echo "运行包里缺少 runtime/node；源码部署请直接 node server/index.js"; exit 1; }
[[ "$(id -u)" == "0" || "$DRY_RUN" == "1" ]] || { echo "需要 root（用 sudo）"; exit 1; }

echo "==> 安装到 $PREFIX（端口 $PORT，数据 $DATA_DIR）"
run "mkdir -p '$PREFIX' '$DATA_DIR'"
run "rsync -a --delete --exclude data '$SRC_DIR/' '$PREFIX/' || cp -R '$SRC_DIR/'* '$PREFIX/'"
run "chmod +x '$PREFIX/runtime/node'"

if ! id "$SERVICE_USER" >/dev/null 2>&1; then
  run "useradd --system --home '$DATA_DIR' --shell /usr/sbin/nologin '$SERVICE_USER' || true"
fi
run "chown -R '$SERVICE_USER:$SERVICE_USER' '$DATA_DIR'"
run "chmod 700 '$DATA_DIR'"

if [[ "$NO_SERVICE" == "0" ]]; then
  echo "==> 写入 systemd 服务"
  UNIT="/etc/systemd/system/modelgate.service"
  if [[ "$DRY_RUN" == "1" ]]; then
    echo "[dry-run] 写 $UNIT"
  else
    cat > "$UNIT" <<UNITEOF
[Unit]
Description=ModelGate 模型网关
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$SERVICE_USER
Group=$SERVICE_USER
WorkingDirectory=$PREFIX
Environment=PORT=$PORT
Environment=HOST=127.0.0.1
Environment=GATEWAY_DATA_DIR=$DATA_DIR
Environment=NODE_ENV=production
ExecStart=$PREFIX/runtime/node $PREFIX/server/index.js
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$DATA_DIR

[Install]
WantedBy=multi-user.target
UNITEOF
  fi
  run "systemctl daemon-reload"
  run "systemctl enable --now modelgate"
  echo "==> 已启动，首次管理密码："
  run "sleep 2; grep -A2 '首次启动' '$DATA_DIR/app.log' 2>/dev/null || journalctl -u modelgate -n 20 --no-pager | grep -A2 '首次启动' || true"
fi

cat <<TIP

下一步：
  1. 本机验证：curl -s http://127.0.0.1:$PORT/admin/api/health
  2. 配 Nginx 反代 + HTTPS 后再对外暴露，模板见 $PREFIX/../modelgate-nginx.conf 或仓库 deploy/linux/nginx.conf
  3. 管理密码在 $DATA_DIR/app.log 里（也可用 journalctl -u modelgate 看）
  4. 数据目录 $DATA_DIR 需要定期备份：控制台「设置 → 备份与恢复」导出一个 zip 即可
TIP
