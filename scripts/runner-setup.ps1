# GitHub Actions 자체 호스팅 러너를 이 PC에 설치하고 UHO99/control-plane-test 저장소에 등록한다 (DB 파이프라인 시험용).
# 설치 폴더: %USERPROFILE%\actions-runner-cp  (관리자 권한 불필요, Windows 서비스로 등록하지 않음)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference = "Stop"
$repo = "https://github.com/UHO99/control-plane-test"
$dir = Join-Path $env:USERPROFILE "actions-runner-cp"
New-Item -ItemType Directory -Force -Path $dir | Out-Null
Set-Location $dir

if (-not (Test-Path (Join-Path $dir "config.cmd"))) {
  Write-Host "[1/3] GitHub Actions 러너 최신판을 내려받습니다..."
  $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/actions/runner/releases/latest" -Headers @{ "User-Agent" = "control-plane" }
  $asset = $rel.assets | Where-Object { $_.name -like "actions-runner-win-x64-*.zip" } | Select-Object -First 1
  if (-not $asset) { throw "러너 내려받기 주소를 찾지 못했습니다" }
  Write-Host ("  {0} ({1:N0} MB)" -f $asset.name, ($asset.size / 1MB))
  $zip = Join-Path $dir $asset.name
  Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $zip -UseBasicParsing
  Expand-Archive -Path $zip -DestinationPath $dir -Force
  Remove-Item $zip
} else {
  Write-Host "[1/3] 러너가 이미 내려받아져 있습니다: $dir"
}

if (-not (Test-Path (Join-Path $dir ".runner"))) {
  Write-Host ""
  Write-Host "[2/3] 저장소에 등록합니다."
  Write-Host "  GitHub → UHO99/control-plane-test → Settings → Actions → Runners → New self-hosted runner(Windows)"
  Write-Host "  화면의 config.cmd 줄에 있는 --token 값(A로 시작하는 긴 글자)을 복사하세요. (1시간 동안만 유효)"
  $sec = Read-Host "등록 토큰을 붙여 넣고 Enter (화면에 보이지 않습니다)" -AsSecureString
  $tok = ([Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))).Trim()
  & .\config.cmd --url $repo --token $tok --name "$env:COMPUTERNAME-cp" --labels "control-plane" --work "_work" --unattended --replace
  $tok = $null
  if ($LASTEXITCODE -ne 0) { throw "러너 등록에 실패했습니다 (토큰이 만료되었는지 확인하세요)" }
} else {
  Write-Host "[2/3] 이미 등록되어 있습니다."
}

Write-Host ""
Write-Host "[3/3] 러너를 새 창에서 실행합니다. 시험하는 동안 그 창을 닫지 마세요. (Ctrl+C로 멈춤)"
Start-Process -FilePath "cmd.exe" -ArgumentList "/k", "title GitHub Actions Runner (control-plane-test) && cd /d `"$dir`" && run.cmd"
Write-Host "완료. GitHub의 Runners 목록에 '$env:COMPUTERNAME-cp'가 Idle(초록)로 보이면 준비된 것입니다."
