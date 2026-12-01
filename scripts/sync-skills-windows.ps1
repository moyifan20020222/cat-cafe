# sync-skills-windows.ps1 - mount cat-cafe-skills/ into provider skills dirs on Windows.
#
# Why this exists: scripts/sync-skills.sh uses `ln -s`. Under MSYS/Git-Bash on
# Windows that call can succeed (exit 0) while creating an EMPTY DIRECTORY
# instead of a link, so the sync reports success while every skill is a shell.
# A real symlink needs SeCreateSymbolicLinkPrivilege (admin / Developer Mode).
# Directory junctions need no privilege, so they are the portable answer here.
#
# Junctions are not tracked by git as links; git would expand them into real
# files. `.codex/`, `.gemini/`, `.kimi/` are already ignored. `.claude/skills`
# is tracked on purpose for symlink-capable platforms, so on Windows add it to
# .git/info/exclude (local only) instead of touching the repo .gitignore.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/sync-skills-windows.ps1
#   ... -DryRun
#   ... -Providers codex
#
# Exit codes: 0 clean, 1 conflicts found, 2 bad environment.

[CmdletBinding()]
param(
  [switch]$DryRun,
  [string[]]$Providers = @('claude', 'codex', 'gemini', 'kimi')
)

$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Definition
$root = Split-Path -Parent $scriptDir
$src = Join-Path $root 'cat-cafe-skills'

if (-not (Test-Path (Join-Path $src 'manifest.yaml'))) {
  Write-Error "Skills source not found: $src"
  exit 2
}
if ($PSVersionTable.PSVersion.Major -lt 5) {
  Write-Error "PowerShell 5.1 or newer is required."
  exit 2
}

$skills = @(Get-ChildItem $src -Directory | Where-Object {
  Test-Path (Join-Path $_.FullName 'SKILL.md')
})
if ($skills.Count -eq 0) {
  Write-Error "No skills with SKILL.md under $src"
  exit 2
}

$refsSource = Join-Path $src 'refs'

function Set-Junction {
  param(
    [string]$Path,
    [string]$Target,
    [switch]$Dry
  )

  if (-not (Test-Path $Path)) {
    if ($Dry) { return 'would-create' }
    New-Item -ItemType Junction -Path $Path -Target $Target | Out-Null
    return 'created'
  }

  $item = Get-Item $Path -Force
  if ($item.LinkType -eq 'Junction') {
    $current = ($item.Target -join '')
    if ($current -eq $Target) { return 'ok' }
    if ($Dry) { return 'would-replace' }
    Remove-Item $Path -Force -Recurse
    New-Item -ItemType Junction -Path $Path -Target $Target | Out-Null
    return 'replaced'
  }

  return 'conflict'
}

Write-Output ""
Write-Output "Clowder AI skills sync (Windows junctions)"
Write-Output "source: $src ($($skills.Count) skills)"
if ($DryRun) { Write-Output "[dry run]" }

$conflicts = @()
$total = @{ created = 0; replaced = 0; ok = 0; would = 0 }

foreach ($provider in $Providers) {
  $dir = Join-Path $root ".$provider\skills"
  if (-not (Test-Path $dir)) {
    if ($DryRun) {
      Write-Output "  [$provider] would create $dir"
    } else {
      New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
  }

  $stat = @{ created = 0; replaced = 0; ok = 0; would = 0 }

  foreach ($skill in $skills) {
    $result = Set-Junction -Path (Join-Path $dir $skill.Name) -Target $skill.FullName -Dry:$DryRun
    switch ($result) {
      'created' { $stat.created++ }
      'replaced' { $stat.replaced++ }
      'ok' { $stat.ok++ }
      'would-create' { $stat.would++ }
      'would-replace' { $stat.would++ }
      'conflict' { $conflicts += (Join-Path $dir $skill.Name) }
    }
  }

  if (Test-Path $refsSource) {
    $alias = Join-Path $dir '.cat-cafe-shared-refs'
    $result = Set-Junction -Path $alias -Target $refsSource -Dry:$DryRun
    switch ($result) {
      'created' { $stat.created++ }
      'replaced' { $stat.replaced++ }
      'ok' { $stat.ok++ }
      'would-create' { $stat.would++ }
      'would-replace' { $stat.would++ }
      'conflict' { $conflicts += $alias }
    }
  }

  Write-Output ("  [{0}] created={1} replaced={2} ok={3} pending={4}" -f `
      $provider, $stat.created, $stat.replaced, $stat.ok, $stat.would)

  $total.created += $stat.created
  $total.replaced += $stat.replaced
  $total.ok += $stat.ok
  $total.would += $stat.would
}

if ($DryRun) {
  Write-Output ""
  Write-Output ("dry run: {0} link(s) would be created or replaced" -f $total.would)
  exit 0
}

Write-Output ""
Write-Output ("result: created={0} replaced={1} unchanged={2}" -f `
    $total.created, $total.replaced, $total.ok)

if ($conflicts.Count -gt 0) {
  Write-Output ""
  Write-Output "conflicts (left untouched, not links and not ours):"
  foreach ($c in $conflicts) { Write-Output "  $c" }
  exit 1
}

$claudeSkills = Join-Path $root '.claude\skills'
if (Test-Path $claudeSkills) {
  Write-Output ""
  Write-Output "note: .claude/skills is git-tracked on symlink-capable platforms."
  Write-Output "      On Windows these are junctions, so keep it out of git locally:"
  Write-Output "      add '.claude/skills/' to .git/info/exclude (already done if present)."
}

exit 0
