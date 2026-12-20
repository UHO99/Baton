# Herdr 앱에서 Control Plane mod를 열고 화면을 herdr-shot-open.png 로 저장한다
$root = Split-Path -Parent $PSScriptRoot
$app = Join-Path $env:LOCALAPPDATA "Programs\herdr-app\herdr-app.exe"
& $app do overlay.close 2>&1 | Out-Null
& $app do mod.open --name control-plane 2>&1 | Out-Null
Start-Sleep -Seconds 6
& $app status 2>&1 | Out-File -Encoding utf8 (Join-Path $root "herdr-open-log.txt")
& $app shot (Join-Path $root "herdr-shot-open.png") 2>&1 | Out-File -Append -Encoding utf8 (Join-Path $root "herdr-open-log.txt")
