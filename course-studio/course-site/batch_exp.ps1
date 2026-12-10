$base = "http://127.0.0.1:8123"
$ids = @()
for($i=1; $i -le 8; $i++){
  $body = @{ topic = "重复实验$i"; method = "" } | ConvertTo-Json
  $r = Invoke-WebRequest "$base/api/jobs" -Method POST -Body $body -ContentType "application/json" -Proxy $null -UseBasicParsing
  $ids += ($r.Content | ConvertFrom-Json).id
}
"已提交 8 个任务: $($ids -join ', ')"
Start-Sleep -Seconds 40
"--- 40 秒后各任务状态 ---"
foreach($id in $ids){
  $j = (Invoke-WebRequest "$base/api/jobs/$id" -Proxy $null -UseBasicParsing).Content | ConvertFrom-Json
  "$id  $($j.status)"
}
