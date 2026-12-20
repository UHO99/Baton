# Herdr 앱에서 Control Plane mod를 열고 화면을 저장한다 (로그: herdr-try-log.txt, 화면: herdr-shot-*.png)
$ErrorActionPreference = "Continue"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
Start-Transcript -Path (Join-Path $root "herdr-try-log.txt") -Force | Out-Null
$env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")
$app = Join-Path $env:LOCALAPPDATA "Programs\herdr-app\herdr-app.exe"
$cp = "apps\cli\bin\cplane.js"
$api = "http://localhost:4310"

& node plugins\herdr-app\install.mjs 2>&1 | Out-Host

Write-Host "== cplane 로그인 (개발 모드 서버: demo-planner)"
& node $cp login --api $api --as demo-planner 2>&1 | Out-Host

$mine = (& node $cp tickets --json 2>$null) | ConvertFrom-Json
if (-not $mine -or $mine.Count -eq 0) {
Write-Host "== 데모 티켓 (팀장이 만들어 기획자에게 맡김)"
$lead = (Invoke-RestMethod -Method Post -Uri "$api/auth/dev/token" -ContentType "application/json" -Body '{"login":"demo-lead","name":"herdr-try"}').token
$h = @{ Authorization = "Bearer $lead" }
$me = Invoke-RestMethod -Uri "$api/me" -Headers $h
$p = $me.projects[0]
$planner = ($p.members | Where-Object { $_.login -eq "demo-planner" }).userId
$title = [System.Text.Encoding]::UTF8.GetBytes((@{ title = "Herdr 앱에서 티켓 작업 시작 확인" } | ConvertTo-Json))
$t = Invoke-RestMethod -Method Post -Uri "$api/projects/$($p.id)/tickets" -Headers $h -ContentType "application/json; charset=utf-8" -Body $title
Invoke-RestMethod -Method Post -Uri "$api/projects/$($p.id)/tickets/$($t.id)/assign" -Headers $h -ContentType "application/json" -Body (@{ assigneeId = $planner } | ConvertTo-Json) | Out-Null
Invoke-RestMethod -Method Post -Uri "$api/auth/tokens/revoke" -Headers $h -ContentType "application/json" -Body '{}' | Out-Null
Write-Host "만든 티켓: $($t.key)"
}
& node $cp tickets 2>&1 | Out-Host

Write-Host "== mod 다시 열기"
& $app do overlay.close 2>&1 | Out-Host
& $app do mod.open --name control-plane 2>&1 | Out-Host
Start-Sleep -Seconds 4
& $app status 2>&1 | Out-Host
& $app shot (Join-Path $root "herdr-shot-3.png") 2>&1 | Out-Host
Stop-Transcript | Out-Null
