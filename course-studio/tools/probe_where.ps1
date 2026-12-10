# 从中继取探针最新地址
#
# 用途：新电脑上探针一启动，就把「公网地址 + 密钥」发到 ntfy 中继。
#      你在这边不用问人，跑这一条就能拿到当前可用的地址。
#
# 用法：
#   .\tools\probe_where.ps1                 # 只打印最新地址和密钥
#   .\tools\probe_where.ps1 -Check          # 顺便跑一次完整体检（含冒烟）
#   .\tools\probe_where.ps1 -All            # 列出最近所有上报记录
#
# 注意：ntfy.sh 公共实例只保留约 12 小时消息，超过就取不到了。

param(
  [string]$Topic = 'raysun-probe-7f3a91c4e2',
  [int]$Minutes = 720,
  [switch]$Check,
  [switch]$All
)

$ErrorActionPreference = 'Stop'

function Get-NtfyLines([string]$topic, [int]$minutes) {
  $uri = "https://ntfy.sh/$topic/json?poll=1&since=${minutes}m"
  $resp = Invoke-WebRequest -Uri $uri -TimeoutSec 30
  # 关键：Content-Type 是 application/x-ndjson，PS 会把 Content 给成 byte[]，
  # 必须先解码成文本再按行解析，否则 split 出来全是单字节数字。
  $text = if ($resp.Content -is [byte[]]) {
    [System.Text.Encoding]::UTF8.GetString($resp.Content)
  } else {
    [string]$resp.Content
  }
  $out = @()
  foreach ($line in ($text -split "`n")) {
    if (-not $line.Trim()) { continue }
    try { $out += ($line | ConvertFrom-Json) } catch { }
  }
  return $out
}

Write-Host ""
Write-Host "===== 从中继取探针地址 · topic=$Topic =====" -ForegroundColor Cyan
Write-Host ""

try {
  $msgs = Get-NtfyLines $Topic $Minutes
} catch {
  Write-Host "[FAIL] 拉不到中继：$($_.Exception.Message)" -ForegroundColor Red
  Write-Host "       检查这台机器能否访问 ntfy.sh。" -ForegroundColor Yellow
  exit 1
}

$ups = @($msgs | Where-Object { $_.message -like 'probe-up*' })
if ($ups.Count -eq 0) {
  Write-Host "[FAIL] 中继里没有上报记录。" -ForegroundColor Red
  Write-Host "       可能原因：新电脑探针还没跑起来 / 启动时没带 --publish / 超过 12 小时已过期。" -ForegroundColor Yellow
  exit 1
}

$latest = $ups[-1]
$lineMap = @{}
foreach ($l in ($latest.message -split "`n")) {
  if ($l -match '^\s*([a-zA-Z]+)\s*=\s*(.+?)\s*$') { $lineMap[$matches[1]] = $matches[2] }
}

$url = $lineMap['url']
$key = $lineMap['key']
$hostName = $lineMap['host']
$seen = $lineMap['time']

if (-not $url -or -not $key) {
  Write-Host "[FAIL] 上报内容不完整，原始内容：" -ForegroundColor Red
  $latest.message
  exit 1
}

Write-Host "[ OK ] 取到最新地址" -ForegroundColor Green
Write-Host "       主机： $hostName"
Write-Host "       上报： $seen"
Write-Host "       地址： $url" -ForegroundColor Cyan
Write-Host "       密钥： $key" -ForegroundColor Cyan
Write-Host ""
Write-Host ("       共 {0} 条上报记录，最新一条在上方。" -f $ups.Count) -ForegroundColor DarkGray
Write-Host "       注意：地址每次重启探针都会变，以这里取到的为准。" -ForegroundColor DarkGray

if ($All) {
  Write-Host ""
  Write-Host "--- 全部记录 ---" -ForegroundColor DarkGray
  foreach ($u in $ups) {
    $m = @{}
    foreach ($l in ($u.message -split "`n")) {
      if ($l -match '^\s*([a-zA-Z]+)\s*=\s*(.+?)\s*$') { $m[$matches[1]] = $matches[2] }
    }
    Write-Host ("  [{0}] {1}  {2}" -f $m['time'], $m['host'], $m['url']) -ForegroundColor DarkGray
  }
}

if ($Check) {
  Write-Host ""
  $script = Join-Path $PSScriptRoot 'probe_watch.ps1'
  & $script -Url $url -Key $key -RunSmoke
}