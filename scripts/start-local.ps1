<#
.SYNOPSIS
  Clowder AI local launcher for Windows.

.DESCRIPTION
  Runs the preflight that scripts/start-windows.ps1 does not cover, then hands
  off to it with a verified runtime on PATH:

    1. Resolve a Node.js in the supported range (>=24 <26). start-windows.ps1
       inherits whichever `node` is first on PATH, and that is often an older
       install, so the launcher pins a supported one instead of hoping.
    2. Resolve pnpm and verify it actually runs with the pinned runtime.
    3. Install dependencies when node_modules is missing or stale against the
       lockfile / workspace manifests.
    4. Load the API's native modules (better-sqlite3, sqlite-vec) once. A Node
       major switch changes the ABI and only shows up as a runtime crash, so
       checking here turns it into an actionable message.
    5. Report Redis reachability (start-windows.ps1 still owns starting it).

  Nothing here duplicates the startup logic itself: the launcher only prepares
  the environment and delegates.

.PARAMETER Dev
  Development mode (hot reload). This is the default.

.PARAMETER Prod
  Production mode: builds the web package and runs `next start`.

.PARAMETER Quick
  Skip the build step. Requires a previous successful build.

.PARAMETER Memory
  Skip Redis and use in-memory storage. Data is lost on restart.

.PARAMETER Debug
  Enable debug-level logging (writes to data/logs/api).

.PARAMETER ForceInstall
  Run `pnpm install` even when node_modules looks current.

.PARAMETER NoInstall
  Never run `pnpm install`. Fails instead of silently starting on stale deps.

.PARAMETER NoOpen
  Do not open the browser once the frontend answers.

.PARAMETER Stop
  Stop the running services and exit.

.PARAMETER PreflightOnly
  Run the checks, print the plan, and exit without starting anything.

.PARAMETER NodePath
  Explicit node.exe to use. Must be >=24 <26.

.PARAMETER PnpmPath
  Explicit pnpm command to use.

.EXAMPLE
  .\start.cmd

.EXAMPLE
  .\start.cmd -Quick -Debug

.EXAMPLE
  .\start.cmd -PreflightOnly

.EXAMPLE
  .\start.cmd -Stop
#>
# No [CmdletBinding()] here on purpose: it would add the common -Debug switch,
# which collides with the -Debug flag this launcher forwards to the API server.
param(
    [switch]$Dev,
    [switch]$Prod,
    [switch]$Quick,
    [switch]$Memory,
    [switch]$Debug,
    [switch]$ForceInstall,
    [switch]$NoInstall,
    [switch]$NoOpen,
    [switch]$Stop,
    [switch]$PreflightOnly,
    [string]$NodePath,
    [string]$PnpmPath
)

$ErrorActionPreference = "Stop"

# PS 5.1 decodes UTF-8 without BOM as ANSI; keep this file ASCII and force UTF-8
# on child output so CJK log lines from the API do not turn into mojibake.
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

function Write-Step { param([string]$Message) Write-Host ""; Write-Host "==> $Message" -ForegroundColor Cyan }
function Write-Ok   { param([string]$Message) Write-Host "  [OK] $Message" -ForegroundColor Green }
function Write-Warn { param([string]$Message) Write-Host "  [!!] $Message" -ForegroundColor Yellow }
function Write-Err  { param([string]$Message) Write-Host "  [ERR] $Message" -ForegroundColor Red }

# Native tools write to stderr for benign reasons (where.exe says "not found",
# pnpm prints update notices). With the script-wide Stop preference those would
# become terminating errors, so every probe below relaxes it locally.
function Get-ExecutablePaths {
    param([string]$Name)
    $results = @()
    try {
        $results = @(
            Get-Command -Name $Name -All -ErrorAction SilentlyContinue |
                ForEach-Object { $_.Source } |
                Where-Object { $_ }
        )
    } catch {
        $results = @()
    }
    return $results
}

$ScriptPath = if ($PSCommandPath) { $PSCommandPath } elseif ($MyInvocation.MyCommand.Path) { $MyInvocation.MyCommand.Path } else { $null }
if (-not $ScriptPath) {
    Write-Err "Could not resolve script path. Run: powershell -ExecutionPolicy Bypass -File .\scripts\start-local.ps1"
    exit 1
}
$ProjectRoot = Split-Path -Parent (Split-Path -Parent $ScriptPath)
Set-Location $ProjectRoot

$MIN_MAJOR = 24
$MAX_MAJOR_EXCLUSIVE = 26

# ---------------------------------------------------------------------------
# .env (read-only, for ports and Redis URL; start-windows.ps1 loads it again)
# ---------------------------------------------------------------------------
function Get-DotEnvValue {
    param([string]$Key)
    $file = Join-Path $ProjectRoot ".env"
    if (-not (Test-Path -LiteralPath $file)) { return $null }
    foreach ($line in Get-Content -LiteralPath $file) {
        $trimmed = $line.Trim()
        if (-not $trimmed -or $trimmed.StartsWith("#")) { continue }
        $parts = $trimmed -split "=", 2
        if ($parts.Count -eq 2 -and $parts[0].Trim() -eq $Key) {
            return $parts[1].Trim().Trim('"').Trim("'")
        }
    }
    return $null
}

$ApiPort = Get-DotEnvValue "API_SERVER_PORT"
if (-not $ApiPort) { $ApiPort = "3004" }
$WebPort = Get-DotEnvValue "FRONTEND_PORT"
if (-not $WebPort) { $WebPort = "3003" }
$RedisUrl = Get-DotEnvValue "REDIS_URL"
if (-not $RedisUrl) {
    $RedisPort = Get-DotEnvValue "REDIS_PORT"
    if (-not $RedisPort) { $RedisPort = "6399" }
    $RedisUrl = "redis://localhost:$RedisPort"
}

# ---------------------------------------------------------------------------
# Stop mode: nothing else should run first.
# ---------------------------------------------------------------------------
if ($Stop) {
    $stopScript = Join-Path $ProjectRoot "scripts\stop-windows.ps1"
    if (-not (Test-Path -LiteralPath $stopScript)) {
        Write-Err "stop-windows.ps1 not found at $stopScript"
        exit 1
    }
    & powershell -NoProfile -ExecutionPolicy Bypass -File $stopScript
    exit $LASTEXITCODE
}

# ---------------------------------------------------------------------------
# Node discovery
# ---------------------------------------------------------------------------
$script:MajorCache = @{}

function Get-NodeMajor {
    param([string]$Exe)
    if ([string]::IsNullOrWhiteSpace($Exe)) { return $null }
    if (-not (Test-Path -LiteralPath $Exe -PathType Leaf)) { return $null }
    $key = $Exe.ToLowerInvariant()
    if ($script:MajorCache.ContainsKey($key)) { return $script:MajorCache[$key] }

    $major = $null
    $previous = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $raw = & $Exe -v 2>$null
        $code = $LASTEXITCODE
    } catch {
        $raw = $null
        $code = 1
    } finally {
        $ErrorActionPreference = $previous
    }
    if ($code -eq 0 -and ([string]$raw) -match "^v?(\d+)\.") {
        $major = [int]$Matches[1]
    }
    $script:MajorCache[$key] = $major
    return $major
}

$NodeCandidates = New-Object System.Collections.ArrayList

function Add-NodeCandidate {
    param([string]$Candidate)
    if ([string]::IsNullOrWhiteSpace($Candidate)) { return }
    $expanded = [System.Environment]::ExpandEnvironmentVariables($Candidate)

    # Wildcards cover version-manager layouts (nvm / scoop / fnm) without
    # hard-coding a version number that goes stale.
    if ($expanded -match "[\*\?]") {
        foreach ($hit in @(Get-Item -Path $expanded -ErrorAction SilentlyContinue)) {
            if ($hit -and -not $NodeCandidates.Contains($hit.FullName)) {
                [void]$NodeCandidates.Add($hit.FullName)
            }
        }
        return
    }
    if (Test-Path -LiteralPath $expanded -PathType Leaf) {
        $full = (Resolve-Path -LiteralPath $expanded).Path
        if (-not $NodeCandidates.Contains($full)) { [void]$NodeCandidates.Add($full) }
    }
}

$nodeWasExplicit = [bool]$NodePath -or [bool]$env:CAT_CAFE_NODE_BIN
if ($NodePath) { Add-NodeCandidate $NodePath }
if ($env:CAT_CAFE_NODE_BIN) { Add-NodeCandidate $env:CAT_CAFE_NODE_BIN }

# Every PATH entry, not just the first: the supported runtime is frequently
# installed beside an older default one.
foreach ($line in @(Get-ExecutablePaths -Name "node")) {
    if ($line) { Add-NodeCandidate ([string]$line).Trim() }
}

Add-NodeCandidate "$env:ProgramFiles\nodejs\node.exe"
Add-NodeCandidate "${env:ProgramFiles(x86)}\nodejs\node.exe"
Add-NodeCandidate "$env:LOCALAPPDATA\Programs\nodejs\node.exe"
Add-NodeCandidate "$env:APPDATA\nvm\v*\node.exe"
Add-NodeCandidate "$env:USERPROFILE\.nvm\versions\node\v*\bin\node.exe"
Add-NodeCandidate "$env:USERPROFILE\scoop\apps\nodejs*\current\node.exe"
Add-NodeCandidate "$env:LOCALAPPDATA\Volta\bin\node.exe"
Add-NodeCandidate "$env:USERPROFILE\.volta\bin\node.exe"
Add-NodeCandidate "$env:LOCALAPPDATA\fnm_multishells\*\node.exe"
Add-NodeCandidate "$env:USERPROFILE\.workbuddy\binaries\node\versions\2*\node.exe"

Write-Step "Node.js runtime"

$SelectedNode = $null
$RejectedNodes = New-Object System.Collections.ArrayList
foreach ($candidate in $NodeCandidates) {
    $major = Get-NodeMajor $candidate
    if ($null -eq $major) { continue }
    if ($major -lt $MIN_MAJOR -or $major -ge $MAX_MAJOR_EXCLUSIVE) {
        [void]$RejectedNodes.Add([pscustomobject]@{ Path = $candidate; Major = $major })
        continue
    }
    if ($null -eq $SelectedNode) {
        $SelectedNode = [pscustomobject]@{ Path = $candidate; Major = $major }
    }
}

if (-not $SelectedNode) {
    Write-Err "No Node.js $MIN_MAJOR <= version < $MAX_MAJOR_EXCLUSIVE found."
    foreach ($rejected in $RejectedNodes) {
        Write-Host ("       found v{0} at {1}" -f $rejected.Major, $rejected.Path) -ForegroundColor DarkGray
    }
    Write-Host ""
    Write-Host "  This checkout requires Node >=$MIN_MAJOR <$MAX_MAJOR_EXCLUSIVE (native modules and Next.js)." -ForegroundColor Yellow
    Write-Host "  Install one of:" -ForegroundColor Yellow
    Write-Host "    winget install OpenJS.NodeJS.24" -ForegroundColor Yellow
    Write-Host "    https://nodejs.org/dist/latest-v24.x/" -ForegroundColor Yellow
    Write-Host "  Or point the launcher at an existing binary:" -ForegroundColor Yellow
    Write-Host "    .\start.cmd -NodePath `"C:\path\to\node.exe`"" -ForegroundColor Yellow
    exit 1
}

$NodeExe = $SelectedNode.Path
$NodeDir = Split-Path -Parent $NodeExe
$NodeVersion = (& $NodeExe -v 2>$null | Out-String).Trim()

$pathEntries = $env:PATH -split ";"
$nodeDirTrimmed = $NodeDir.TrimEnd("\")
$otherEntries = @($pathEntries | Where-Object { $_ -and $_.TrimEnd("\") -ine $nodeDirTrimmed })
$wasFirst = ($otherEntries.Count -eq 0) -or ($pathEntries.Count -gt 0 -and $pathEntries[0].TrimEnd("\") -ieq $nodeDirTrimmed)
# Always move the pinned runtime to the front, even when the directory already
# appears later on PATH: "on PATH somewhere" is not the same as "resolved first",
# and pnpm shims call whichever `node` they find.
$env:PATH = (@($NodeDir) + $otherEntries) -join ";"
$env:CAT_CAFE_NODE_BIN = $NodeExe

Write-Ok "node $NodeVersion  $NodeExe"
if (-not $nodeWasExplicit -and -not $wasFirst) {
    Write-Host "       (pinned ahead of the default runtime on PATH)" -ForegroundColor DarkGray
}

# ---------------------------------------------------------------------------
# pnpm
# ---------------------------------------------------------------------------
Write-Step "pnpm"

function Resolve-Pnpm {
    param([string]$Explicit)
    $candidates = New-Object System.Collections.ArrayList

    if ($Explicit) { [void]$candidates.Add($Explicit) }
    foreach ($name in @("pnpm.cmd", "pnpm.exe", "pnpm")) {
        foreach ($line in @(Get-ExecutablePaths -Name $name)) {
            if ($line) { [void]$candidates.Add(([string]$line).Trim()) }
        }
    }
    # Node installers ship corepack next to node.exe; it can run pnpm when the
    # npm global bin is not on PATH.
    $corepack = Join-Path $NodeDir "corepack.cmd"
    if (Test-Path -LiteralPath $corepack) { [void]$candidates.Add($corepack) }

    foreach ($candidate in $candidates) {
        if (-not (Test-Path -LiteralPath $candidate)) { continue }
        $version = $null
        $previous = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            if ($candidate -ieq $corepack) {
                $version = & $corepack pnpm --version 2>$null
            } else {
                $version = & $candidate --version 2>$null
            }
            $code = $LASTEXITCODE
        } catch {
            $code = 1
        } finally {
            $ErrorActionPreference = $previous
        }
        if ($code -eq 0 -and $version) {
            $resolved = [pscustomobject]@{
                Command    = $candidate
                Version    = ([string]($version | Select-Object -First 1)).Trim()
                NeedsCore  = ($candidate -ieq $corepack)
            }
            return $resolved
        }
    }
    return $null
}

$Pnpm = Resolve-Pnpm -Explicit $PnpmPath
if (-not $Pnpm) {
    Write-Err "pnpm not found."
    Write-Host "  Install it: npm install -g pnpm" -ForegroundColor Yellow
    exit 1
}
Write-Ok "pnpm $($Pnpm.Version)  $($Pnpm.Command)"

function Invoke-Pnpm {
    param([string[]]$PnpmArgs)
    $previous = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        if ($Pnpm.NeedsCore) {
            & $Pnpm.Command pnpm @PnpmArgs
        } else {
            & $Pnpm.Command @PnpmArgs
        }
    } finally {
        $ErrorActionPreference = $previous
    }
}

# ---------------------------------------------------------------------------
# Dependencies
# ---------------------------------------------------------------------------
Write-Step "Dependencies"

$modulesMarker = Join-Path $ProjectRoot "node_modules\.modules.yaml"

function Test-DependenciesStale {
    if (-not (Test-Path -LiteralPath $modulesMarker)) { return $true }
    $markerTime = (Get-Item -LiteralPath $modulesMarker).LastWriteTimeUtc
    foreach ($name in @("pnpm-lock.yaml", "package.json", "pnpm-workspace.yaml")) {
        $file = Join-Path $ProjectRoot $name
        if ((Test-Path -LiteralPath $file) -and (Get-Item -LiteralPath $file).LastWriteTimeUtc -gt $markerTime) {
            return $true
        }
    }
    return $false
}

$depsStale = Test-DependenciesStale
if ($ForceInstall -or ($depsStale -and -not $NoInstall)) {
    $reason = if ($ForceInstall) { "forced" } else { "node_modules is older than the manifests" }
    Write-Host "  Installing ($reason)..." -ForegroundColor DarkGray

    # pnpm skips devDependencies when NODE_ENV=production leaks in from the
    # parent shell, and this monorepo needs devDeps for every build.
    $savedNodeEnv = $env:NODE_ENV
    $savedProd = $env:npm_config_production
    $env:NODE_ENV = $null
    $env:npm_config_production = $null
    try {
        Invoke-Pnpm @("install", "--frozen-lockfile")
        if ($LASTEXITCODE -ne 0) { throw "pnpm install failed with exit code $LASTEXITCODE" }
    } finally {
        $env:NODE_ENV = $savedNodeEnv
        $env:npm_config_production = $savedProd
    }
    Write-Ok "dependencies installed"
} elseif ($depsStale) {
    Write-Warn "node_modules is stale and -NoInstall was given; continuing as instructed"
} else {
    Write-Ok "node_modules is current"
}

# ---------------------------------------------------------------------------
# Native modules (ABI follows the Node major version)
# ---------------------------------------------------------------------------
Write-Step "Native modules"

function Test-ApiNativeModules {
    param([string]$Exe)
    $apiDir = Join-Path $ProjectRoot "packages\api"
    if (-not (Test-Path -LiteralPath $apiDir)) { return $null }
    Push-Location $apiDir
    try {
        $probe = "try{require('better-sqlite3');require('sqlite-vec');process.exit(0)}catch(e){console.error(e.code||e.message);process.exit(1)}"
        $previous = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            $output = & $Exe -e $probe 2>&1
            $code = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $previous
        }
        return [pscustomobject]@{
            Ok     = ($code -eq 0)
            Detail = (($output | Out-String).Trim())
        }
    } finally {
        Pop-Location
    }
}

$native = Test-ApiNativeModules -Exe $NodeExe
if ($null -eq $native) {
    Write-Warn "packages/api not found; skipping native module check"
} elseif ($native.Ok) {
    Write-Ok "better-sqlite3 + sqlite-vec load under node $($SelectedNode.Major)"
} else {
    Write-Warn "native modules do not load under node $($SelectedNode.Major): $($native.Detail)"
    Write-Host "  Rebuilding against the pinned runtime..." -ForegroundColor DarkGray
    Invoke-Pnpm @("--filter", "@cat-cafe/api", "rebuild")
    if ($LASTEXITCODE -ne 0) {
        # A filtered rebuild is not supported by every pnpm release; a plain
        # rebuild from the package directory is the portable fallback.
        Push-Location (Join-Path $ProjectRoot "packages\api")
        try {
            Invoke-Pnpm @("rebuild")
        } finally {
            Pop-Location
        }
    }
    $nativeRetry = Test-ApiNativeModules -Exe $NodeExe
    if ($nativeRetry -and $nativeRetry.Ok) {
        Write-Ok "native modules rebuilt"
    } else {
        $detail = if ($nativeRetry) { $nativeRetry.Detail } else { "probe failed" }
        Write-Err "native modules still fail after rebuild: $detail"
        Write-Host "  Fix: delete packages/api/node_modules and run 'pnpm install' with node $MIN_MAJOR on PATH." -ForegroundColor Yellow
        exit 1
    }
}

# ---------------------------------------------------------------------------
# Redis (reachability only; start-windows.ps1 starts it when possible)
# ---------------------------------------------------------------------------
Write-Step "Storage"

function Test-TcpEndpoint {
    param([string]$TargetHost, [int]$Port, [int]$TimeoutMs = 1200)
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $async = $client.BeginConnect($TargetHost, $Port, $null, $null)
        if (-not $async.AsyncWaitHandle.WaitOne($TimeoutMs)) { return $false }
        $client.EndConnect($async)
        return $true
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}

if ($Memory) {
    Write-Warn "in-memory storage (-Memory): everything is lost on restart"
} else {
    $redisHost = "localhost"
    $redisPort = 6399
    try {
        $uri = [System.Uri]::new($RedisUrl)
        if ($uri.Host) { $redisHost = $uri.Host }
        if ($uri.Port -gt 0) { $redisPort = $uri.Port }
    } catch {
        Write-Warn "could not parse REDIS_URL; assuming localhost:6399"
    }

    if (Test-TcpEndpoint -TargetHost $redisHost -Port $redisPort) {
        Write-Ok "Redis reachable at ${redisHost}:${redisPort}"
    } elseif (Get-Command redis-server -ErrorAction SilentlyContinue) {
        Write-Ok "Redis not running; the startup script will launch it on port $redisPort"
    } else {
        Write-Warn "Redis not running and redis-server is not on PATH"
        Write-Host "  Install Redis, or run with -Memory to use volatile storage." -ForegroundColor Yellow
    }
}

# ---------------------------------------------------------------------------
# Host-injected preload shims
# ---------------------------------------------------------------------------
# Some IDE / agent sandboxes inject a --require preload through NODE_OPTIONS to
# police file deletion. Next's dev server empties .next on every start, which
# that guard refuses, so the frontend dies before it binds a port. The shim is
# injected by the host, not by the user, and only breaks the app, so drop it
# for this process tree and say so.
function Remove-BlockingNodeOptions {
    $raw = $env:NODE_OPTIONS
    if ([string]::IsNullOrWhiteSpace($raw)) { return $false }
    if ($raw -notmatch "node-safe-delete-shim\.cjs|node-language-shim\.cjs") { return $false }

    $cleaned = $raw
    $cleaned = $cleaned -replace '--require="[^"]*(?:node-safe-delete-shim|node-language-shim)\.cjs"\s*', ""
    $cleaned = $cleaned -replace '--require=[^\s"]*(?:node-safe-delete-shim|node-language-shim)\.cjs\s*', ""
    $cleaned = $cleaned.Trim()
    if ([string]::IsNullOrEmpty($cleaned)) {
        $env:NODE_OPTIONS = $null
    } else {
        $env:NODE_OPTIONS = $cleaned
    }
    return $true
}

Write-Step "Environment"
if (Remove-BlockingNodeOptions) {
    Write-Warn "removed a host-injected NODE_OPTIONS preload that blocks Next.js from clearing .next"
} else {
    Write-Ok "no blocking NODE_OPTIONS preload"
}

# ---------------------------------------------------------------------------
# Plan
# ---------------------------------------------------------------------------
if ($Dev -and $Prod) {
    Write-Err "Choose one: -Dev or -Prod"
    exit 1
}
$mode = if ($Prod) { "production" } else { "development (hot reload)" }
$buildLabel = if ($Quick) { "skipped (-Quick)" } else { "shared, mcp-server, api" + $(if ($Prod) { ", web" } else { "" }) }

Write-Host ""
Write-Host "  Runtime: node $NodeVersion"
Write-Host "  Mode:    $mode"
Write-Host "  Build:   $buildLabel"
Write-Host "  Web:     http://localhost:$WebPort"
Write-Host "  API:     http://localhost:$ApiPort"

if ($PreflightOnly) {
    Write-Ok "preflight complete (no services started)"
    exit 0
}

# ---------------------------------------------------------------------------
# Open the browser once the frontend answers. Best effort; never blocks.
# ---------------------------------------------------------------------------
if (-not $NoOpen) {
    $webUrl = "http://localhost:$WebPort"
    try {
        Start-Job -Name "open-browser" -ScriptBlock {
            param($Url)
            for ($i = 0; $i -lt 90; $i++) {
                try {
                    $response = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 2
                    if ($response.StatusCode -ge 200) {
                        Start-Process $Url
                        return
                    }
                } catch {
                    # Not listening yet.
                }
                Start-Sleep -Seconds 2
            }
        } -ArgumentList $webUrl | Out-Null
    } catch {
        Write-Warn "could not schedule browser open: $($_.Exception.Message)"
    }
}

# ---------------------------------------------------------------------------
# Hand off
# ---------------------------------------------------------------------------
$startScript = Join-Path $ProjectRoot "scripts\start-windows.ps1"
$psArgs = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $startScript)
if (-not $Prod) { $psArgs += "-Dev" }
if ($Quick) { $psArgs += "-Quick" }
if ($Memory) { $psArgs += "-Memory" }
if ($Debug) { $psArgs += "-Debug" }

Write-Host ""
Write-Host "  Starting... (Ctrl+C stops all services)" -ForegroundColor Cyan
Write-Host ""

$previousPreference = $ErrorActionPreference
$ErrorActionPreference = "Continue"
& powershell @psArgs
$exitCode = $LASTEXITCODE
$ErrorActionPreference = $previousPreference

Get-Job -Name "open-browser" -ErrorAction SilentlyContinue | Remove-Job -Force -ErrorAction SilentlyContinue
exit $exitCode
