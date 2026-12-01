#!/usr/bin/env bash
# scripts/daily-brief-service/daily-brief-install.macos.sh
#
# 在 macOS 上以【launchd（用户级 Agent）】安装每日 09:00 情报收集任务。
# 安装到 ~/Library/LaunchAgents，无需管理员权限。
#
# 用法：bash scripts/daily-brief-service/daily-brief-install.macos.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
SCRIPT_PATH="$PROJECT_ROOT/scripts/daily-brief.mjs"
PLIST_SRC="$SCRIPT_DIR/com.catcafe.daily-brief.plist"
PLIST_DST="$HOME/Library/LaunchAgents/com.catcafe.daily-brief.plist"

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then echo "ERROR: 未找到 node，请先安装 Node >= 24。" >&2; exit 1; fi
NODE_VER="$("$NODE_BIN" -v | sed 's/^v//')"
NODE_MAJOR="${NODE_VER%%.*}"
if [ "${NODE_MAJOR:-0}" -lt 24 ]; then echo "ERROR: node 版本 $NODE_VER < 24。" >&2; exit 1; fi

mkdir -p "$HOME/Library/LaunchAgents"
sed -e "s|__PROJECT_ROOT__|$PROJECT_ROOT|g" \
    -e "s|__NODE_BIN__|$NODE_BIN|g" \
    -e "s|__SCRIPT_PATH__|$SCRIPT_PATH|g" \
    "$PLIST_SRC" > "$PLIST_DST"

launchctl unload "$PLIST_DST" 2>/dev/null || true
launchctl load "$PLIST_DST"

echo "✅ 已安装：每天 09:00 触发每日情报收集（launchd 用户级，无需管理员）。"
echo "   plist: $PLIST_DST"
echo "   立即试跑：launchctl start com.catcafe.daily-brief"
echo "   卸载：bash scripts/daily-brief-service/daily-brief-uninstall.macos.sh"
