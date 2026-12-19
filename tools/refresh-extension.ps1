# 改完扩展，一条命令让浏览器真的加载新代码
#
# 为什么需要它：Chrome 会把扩展的 service worker 脚本缓存在
# profile\Default\Service Worker 里，光重启浏览器不会刷新——实测改了
# background.js、把 manifest 版本都升了，重启后扩展里还是旧脚本。
# 必须先删这个缓存目录，再重启宿主。
#
# 用法：powershell -ExecutionPolicy Bypass -File tools\refresh-extension.ps1
# 改完扩展把 extension\background.js 顶部的 BUILD 改掉，跑完这条脚本，
# 再执行 ping，返回里的 build 与文件一致才算生效。

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$ext  = Join-Path $repo 'extension\background.js'
$prof = 'E:\插件\_run\host-profile'
$hostPy = 'E:\插件\_run\host.py'
$py = 'E:\插件\_build\py\python.exe'
$bridge = 'http://127.0.0.1:8787'

$build = (Select-String -Path $ext -Pattern "const BUILD = '([^']+)'" |
          Select-Object -First 1).Matches.Groups[1].Value
if (-not $build) { Write-Host '没找到 BUILD 常量，先给 background.js 加一行'; exit 1 }
Write-Host "目标版本: $build"

# 1) 关掉宿主浏览器（只动 playwright 那份，不碰用户自己的 Chrome）
Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" |
  Where-Object { $_.CommandLine -like '*chrome-win64*' } |
  ForEach-Object { taskkill /PID $_.ProcessId /T /F > $null 2>&1 }
Get-CimInstance Win32_Process -Filter "Name='python.exe'" |
  Where-Object { $_.CommandLine -match 'host\.py' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 4

# 2) 删扩展脚本缓存（关键一步）
foreach ($d in @('Service Worker', 'Extension Scripts', 'Code Cache')) {
  $p = Join-Path $prof ("Default\" + $d)
  if (Test-Path $p) { Remove-Item $p -Recurse -Force; Write-Host "已清缓存: $d" }
}

# 3) 起宿主
Start-Process -FilePath $py -ArgumentList $hostPy -WorkingDirectory 'E:\插件\_run' -WindowStyle Hidden

# 4) 等连上，核对 build
$ok = $false
for ($i = 0; $i -lt 20; $i++) {
  Start-Sleep -Seconds 3
  try {
    $r = curl.exe -s -m 6 -X POST -H "content-type: application/json" -d '{}' "$bridge/tool/ping" | ConvertFrom-Json
    if ($r.ok -and $r.result.build) {
      if ($r.result.build -eq $build) { Write-Host "OK：浏览器正在跑 $build"; $ok = $true; break }
      else { Write-Host "还没刷新，当前 build=$($r.result.build)" }
    }
  } catch { }
}
if (-not $ok) { Write-Host '没验上：检查宿主是否起来、扩展是否连上桥（/health）' }
