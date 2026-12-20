# Windows 검증 스크립트: 설치 -> 타입 검사 -> 테스트 -> 브라우저 E2E 를 순서대로 실행하고
# 결과를 저장소 루트의 verify-log.txt 에 남긴다. (verify-windows.cmd 를 더블클릭해서 실행)
$ErrorActionPreference = "Continue"
# Node 출력(UTF-8)이 로그에서 깨지지 않도록 콘솔 인코딩을 UTF-8로 맞춘다.
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$log = Join-Path $root "verify-log.txt"
Start-Transcript -Path $log -Force | Out-Null

function Step($name, [scriptblock]$block) {
  Write-Host ""
  Write-Host "==== $name ====" -ForegroundColor Cyan
  $sw = [Diagnostics.Stopwatch]::StartNew()
  # 출력은 화면(과 로그)으로 보내고, 함수 반환값에는 섞지 않는다.
  & $block 2>&1 | Out-Host
  $code = $LASTEXITCODE
  $sw.Stop()
  $script:results += [pscustomobject]@{ Step = $name; ExitCode = $code; Seconds = [math]::Round($sw.Elapsed.TotalSeconds) }
  return ($code -eq 0)
}
$script:results = @()

Write-Host "OS: $([Environment]::OSVersion.VersionString)"
Write-Host "PowerShell: $($PSVersionTable.PSVersion)"
foreach ($tool in @("node", "git", "docker", "claude")) {
  $cmd = Get-Command $tool -ErrorAction SilentlyContinue
  if ($cmd) {
    $v = (& $tool --version 2>&1 | Select-Object -First 1)
    Write-Host ("{0,-7} {1}  ({2})" -f $tool, $v, $cmd.Source)
  } else {
    Write-Host ("{0,-7} NOT FOUND" -f $tool) -ForegroundColor Yellow
  }
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host "Node.js 22 이상이 필요합니다. https://nodejs.org 에서 LTS를 설치한 뒤 다시 실행하세요." -ForegroundColor Red
  Stop-Transcript | Out-Null
  exit 1
}

# pnpm: 관리자 권한 없이 준비한다. 스크립트 안의 pnpm 호출(turbo 등)도 PATH에서 찾으므로 실제 명령이 있어야 한다.
$pnpmVersion = "10.28.0"
if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
  $shim = Join-Path $env:LOCALAPPDATA "control-plane-tools"
  New-Item -ItemType Directory -Force -Path $shim | Out-Null
  if (Get-Command corepack -ErrorAction SilentlyContinue) {
    & corepack enable --install-directory $shim pnpm 2>&1 | Out-Host
  }
  $env:Path = "$shim;$env:Path"
  if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
    Write-Host "corepack을 쓸 수 없어 npm으로 pnpm을 사용자 폴더에 설치합니다."
    & npm install -g "pnpm@$pnpmVersion" 2>&1 | Out-Host
    $env:Path = "$(npm prefix -g);$env:Path"
  }
}
Write-Host ("pnpm    {0}" -f (& pnpm --version))

# 이전 버전에서 쓰던 Python QA 스크립트는 e2e/ 로 옮겨졌으므로 정리한다.
if (Test-Path (Join-Path $root "qa\persona_ui.py")) { Remove-Item -Recurse -Force (Join-Path $root "qa") }

$ok = Step "pnpm install" { pnpm install }
if ($ok) {
  Step "typecheck" { pnpm typecheck } | Out-Null
  Step "unit/api tests" { pnpm test } | Out-Null
  Step "build" { pnpm build } | Out-Null
  Step "playwright chromium install" { pnpm e2e:install } | Out-Null
  Step "browser persona e2e" { pnpm e2e } | Out-Null
}

Write-Host ""
Write-Host "==== SUMMARY ====" -ForegroundColor Cyan
$script:results | Format-Table -AutoSize | Out-String | Write-Host
$failed = @($script:results | Where-Object { $_.ExitCode -ne 0 })
if ($failed.Count -eq 0) { Write-Host "ALL PASSED" -ForegroundColor Green } else { Write-Host "FAILED: $($failed.Step -join ', ')" -ForegroundColor Red }
Stop-Transcript | Out-Null
