# Herdr 데스크톱 앱용 Control Plane mod 설치·점검 (로그: herdr-setup-log.txt)
$ErrorActionPreference = "Continue"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
Start-Transcript -Path (Join-Path $root "herdr-setup-log.txt") -Force | Out-Null
# 탐색기가 설치 전부터 떠 있었으면 PATH가 옛날 값이다 → 레지스트리에서 다시 읽는다
$env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")
if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) { $env:Path = "$env:LOCALAPPDATA\control-plane-tools;$env:Path" }

$app = Join-Path $env:LOCALAPPDATA "Programs\herdr-app\herdr-app.exe"
if (-not (Test-Path $app)) { $app = (Get-Command herdr-app -ErrorAction SilentlyContinue).Source }
Write-Host "== herdr-app: $app"
if ($app) { & $app --version 2>&1 | Out-Host }
$tui = (Get-Command herdr -ErrorAction SilentlyContinue).Source
Write-Host "== herdr (TUI): $(if ($tui) { $tui } else { '없음' })"

Write-Host "== pnpm install / cplane 빌드"
& pnpm install 2>&1 | Select-Object -Last 2 | Out-Host
& pnpm --filter "@cp/cli..." build 2>&1 | Select-Object -Last 2 | Out-Host

Write-Host "== mod 설치"
& node plugins\herdr-app\install.mjs --force-config 2>&1 | Out-Host
$mod = Join-Path $env:USERPROFILE ".config\herdr-app\mods\control-plane"
Get-Content (Join-Path $mod "config.json") | Out-Host

if ($app) {
  Write-Host "== herdr-app check"
  & $app check $mod 2>&1 | Out-Host
  Write-Host "exit: $LASTEXITCODE"
  Write-Host "== herdr-app status"
  & $app status 2>&1 | Select-Object -First 40 | Out-Host
}

Write-Host "== API 서버 (localhost:4310)"
try { (Invoke-WebRequest -UseBasicParsing http://localhost:4310/auth/config -TimeoutSec 3).Content | Out-Host } catch { Write-Host "응답 없음 (start-desktop.cmd 로 서버를 띄우세요)" }
Write-Host "== cplane whoami"
& node apps\cli\bin\cplane.js whoami 2>&1 | Out-Host
Stop-Transcript | Out-Null
