# scripts/daily-brief-service/daily-brief-install.ps1
#
# 在 Windows 上以【任务计划程序】安装每日 09:00 情报收集任务。
# 安装到当前用户（无需管理员权限）。错过开机（若机器当时关机）会在下次开机后按配置补跑。
#
# 用法（PowerShell）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/daily-brief-service/daily-brief-install.ps1

$ErrorActionPreference = 'Stop'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Definition
$ProjectRoot = Resolve-Path (Join-Path $ScriptDir '..\..')
$ScriptPath = Join-Path $ProjectRoot 'scripts\daily-brief.mjs'

# 1. Node 检查（要求 >= 24）
$NodeBin = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $NodeBin) { Write-Error '未找到 node，请先安装 Node >= 24。'; exit 1 }
$NodeVer = (node -v).TrimStart('v')
$NodeMajor = [int]($NodeVer.Split('.')[0])
if ($NodeMajor -lt 24) { Write-Error "node 版本 $NodeVer < 24，Clowder 要求 >= 24。"; exit 1 }

# 2. 注册任务
$TaskName = 'Clowder-DailyBrief'
$Action = New-ScheduledTaskAction -Execute $NodeBin -Argument $ScriptPath -WorkingDirectory $ProjectRoot
$Trigger = New-ScheduledTaskTrigger -Daily -At '09:00'
$Settings = New-ScheduledTaskSettingsSet -Hidden -StartWhenAvailable

# 若已存在则先删后建（幂等）
if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}
Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Description 'Clowder 每日情报收集 (daily-brief)' | Out-Null

Write-Host "✅ 已安装：每天 09:00 触发每日情报收集（当前用户，无需管理员）。"
Write-Host "   任务名: $TaskName"
Write-Host "   立即试跑: Start-ScheduledTask -TaskName $TaskName"
Write-Host "   卸载: powershell -NoProfile -File scripts/daily-brief-service/daily-brief-uninstall.ps1"
