#!/usr/bin/env bash
# scripts/daily-brief-service/daily-brief-install.sh
#
# 在 Linux 上以【用户级 systemd timer】安装每日 09:00 情报收集任务。
# 用户级（--user）无需 root 权限；Persistent=true 保证错过开机也会补跑。
#
# 用法：bash scripts/daily-brief-service/daily-brief-install.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
SCRIPT_PATH="$PROJECT_ROOT/scripts/daily-brief.mjs"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
SERVICE="$UNIT_DIR/daily-brief.service"
TIMER="$UNIT_DIR/daily-brief.timer"

# 1. Node 检查（项目要求 >= 24）
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "ERROR: 未找到 node，请先安装 Node >= 24。" >&2
  exit 1
fi
NODE_VER="$("$NODE_BIN" -v | sed 's/^v//')"
NODE_MAJOR="${NODE_VER%%.*}"
if [ "${NODE_MAJOR:-0}" -lt 24 ]; then
  echo "ERROR: node 版本 $NODE_VER < 24，Clowder 要求 >= 24。" >&2
  exit 1
fi

# 2. 写 unit 文件（替换占位符）
mkdir -p "$UNIT_DIR"
sed -e "s|__PROJECT_ROOT__|$PROJECT_ROOT|g" \
    -e "s|__NODE_BIN__|$NODE_BIN|g" \
    -e "s|__SCRIPT_PATH__|$SCRIPT_PATH|g" \
    "$SCRIPT_DIR/daily-brief.service" > "$SERVICE"
cp "$SCRIPT_DIR/daily-brief.timer" "$TIMER"

# 3. 启用定时器
systemctl --user daemon-reload
systemctl --user enable --now daily-brief.timer

echo "✅ 已安装：每天 09:00 触发每日情报收集（用户级，无需 root）。"
echo "   service: $SERVICE"
echo "   timer:   $TIMER"
echo "   查看下次触发：systemctl --user list-timers daily-brief.timer"
echo "   立即试跑：systemctl --user start daily-brief.service"
echo "   卸载：bash scripts/daily-brief-service/daily-brief-uninstall.sh"
