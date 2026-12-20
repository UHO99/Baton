# Render API 키 점검: 키를 화면에 보이지 않게 입력받아 Render에 직접 물어본다. 키는 어디에도 저장하지 않는다.
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$sec = Read-Host "Render API 키를 붙여 넣고 Enter (화면에 보이지 않습니다)" -AsSecureString
$key = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
$key = $key.Trim()
Write-Host ("키 길이: {0}자, 앞부분: {1}…  (공백·줄바꿈 포함 여부: {2})" -f $key.Length, $key.Substring(0, [Math]::Min(4, $key.Length)), ($key -match '\s'))
$h = @{ Authorization = "Bearer $key"; Accept = "application/json" }
function Try-Get($name, $url) {
  try {
    $r = Invoke-WebRequest -Uri $url -Headers $h -UseBasicParsing
    Write-Host "[$name] $($r.StatusCode) OK"
    return ($r.Content | ConvertFrom-Json)
  } catch {
    $code = $_.Exception.Response.StatusCode.value__
    Write-Host "[$name] 실패 $code  $($_.ErrorDetails.Message)" -ForegroundColor Red
    return $null
  }
}
$owners = Try-Get "워크스페이스 목록" "https://api.render.com/v1/owners?limit=20"
if ($owners) {
  foreach ($o in $owners) { Write-Host ("  워크스페이스: {0}  ID(팀 ID 칸에 넣을 값): {1}" -f $o.owner.name, $o.owner.id) }
}
$sid = Read-Host "확인할 서비스 ID (srv-…, 그냥 Enter면 건너뜀)"
if ($sid) {
  $svc = Try-Get "서비스" "https://api.render.com/v1/services/$sid"
  if ($svc) { Write-Host ("  서비스 이름: {0}  워크스페이스 ID: {1}" -f $svc.name, $svc.ownerId) }
  $null = Try-Get "배포 목록" "https://api.render.com/v1/services/$sid/deploys?limit=1"
}
$key = $null
