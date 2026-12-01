# scripts/daily-brief-service/daily-brief-uninstall.ps1
# 卸载 Windows 任务计划程序中的每日情报收集任务（当前用户）。
$TaskName = 'Clowder-DailyBrief'
if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Host "✅ 已卸载任务: $TaskName"
} else {
  Write-Host "（任务 $TaskName 不存在，无需卸载）"
}
