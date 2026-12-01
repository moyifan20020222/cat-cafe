#!/usr/bin/env bash
# scripts/daily-brief-service/daily-brief-uninstall.sh
# 卸载用户级 systemd timer。无需 root。
set -euo pipefail

UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

systemctl --user disable --now daily-brief.timer 2>/dev/null || true
systemctl --user stop daily-brief.service 2>/dev/null || true
rm -f "$UNIT_DIR/daily-brief.service" "$UNIT_DIR/daily-brief.timer"
systemctl --user daemon-reload

echo "✅ 已卸载每日情报收集定时任务。"
