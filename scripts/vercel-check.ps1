# Vercel 토큰 점검: 토큰을 화면에 보이지 않게 입력받아 Vercel에 직접 물어본다. 토큰은 어디에도 저장하지 않는다.
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$sec = Read-Host "Vercel 토큰을 붙여 넣고 Enter (화면에 보이지 않습니다)" -AsSecureString
$tok = ([Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))).Trim()
Write-Host ("토큰 길이: {0}자 (공백 포함: {1})" -f $tok.Length, ($tok -match '\s'))
$h = @{ Authorization = "Bearer $tok"; Accept = "application/json" }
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
$u = Try-Get "토큰 주인" "https://api.vercel.com/v2/user"
if ($u) { Write-Host ("  계정: {0}" -f $u.user.username) }
$t = Try-Get "팀 목록" "https://api.vercel.com/v2/teams?limit=20"
if ($t) { foreach ($x in $t.teams) { Write-Host ("  팀: {0}  팀 ID(팀 ID 칸에 넣을 값): {1}" -f $x.name, $x.id) } }
$projId = Read-Host "확인할 프로젝트 ID (prj_…)"
if ($projId) {
  $p = Try-Get "프로젝트 (팀 ID 없이)" "https://api.vercel.com/v9/projects/$projId"
  if ($p) { Write-Host ("  프로젝트: {0}  주인(accountId): {1}" -f $p.name, $p.accountId) }
  if ($t) {
    foreach ($x in $t.teams) {
      $q = Try-Get ("프로젝트 (팀 {0})" -f $x.name) ("https://api.vercel.com/v9/projects/{0}?teamId={1}" -f $projId, $x.id)
      if ($q) { Write-Host ("  → 이 팀의 프로젝트입니다. 팀 ID 칸에 {0} 를 넣으세요" -f $x.id) -ForegroundColor Green }
    }
  }
  $null = Try-Get "배포 목록 (팀 ID 없이)" "https://api.vercel.com/v6/deployments?projectId=$projId&limit=1"
  $slug = Read-Host "Vercel 대시보드 주소 vercel.com/<여기>/<프로젝트> 의 <여기> 부분 (그냥 Enter면 건너뜀)"
  if ($slug) {
    $q = Try-Get "프로젝트 (팀 주소 이름 $slug)" "https://api.vercel.com/v9/projects/$($projId)?slug=$slug"
    if ($q) { Write-Host ("  → 팀 프로젝트입니다: 앱의 팀 ID 칸에 {0} (또는 team ID {1}) 를 넣으세요" -f $slug, $q.accountId) -ForegroundColor Green }
    $null = Try-Get "배포 목록 (팀 주소 이름 $slug)" "https://api.vercel.com/v6/deployments?projectId=$projId&limit=1&slug=$slug"
  }
}
$tok = $null
