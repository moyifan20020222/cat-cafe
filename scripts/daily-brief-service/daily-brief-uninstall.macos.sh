#!/usr/bin/env bash
# scripts/daily-brief-service/daily-brief-uninstall.macos.sh
# 卸载 launchd 用户级定时任务。无需管理员。
set -euo pipefail
PLIST_DST="$HOME/Library/LaunchAgents/com.catcafe.daily-brief.plist"
launchctl unload "$PLIST_DST" 2>/dev/null || true
rm -f "$PLIST_DST"
echo "✅ 已卸载每日情报收集定时任务（launchd）。"
