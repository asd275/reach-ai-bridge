#Requires -Version 7
<#
  环境自检：新电脑第一次用这条流水线时先跑它。
  只检查、不擅自安装；每一项都给出该敲什么命令。
#>
$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = Split-Path -Parent $here
$ok = 0; $bad = 0

function Check($name, $pass, $fix) {
  if ($pass) { Write-Host "  [OK]   $name" -ForegroundColor Green; $script:ok++ }
  else { Write-Host "  [缺失] $name" -ForegroundColor Yellow; Write-Host "         → $fix"; $script:bad++ }
}

Write-Host "1. 运行时"
$node = (Get-Command node -ErrorAction SilentlyContinue)
Check 'Node.js' ($null -ne $node) '安装 Node.js 20+（https://nodejs.org）'
$pyv = (Get-Command python -ErrorAction SilentlyContinue)
Check 'Python' ($null -ne $pyv) '安装 Python 3.11+'

Write-Host "2. 生成器（course-studio）"
$studio = $env:COURSE_STUDIO
if (-not $studio) {
  foreach ($c in @("$repo\..\course-studio", "$repo\..\course-studio-deploy")) {
    if (Test-Path (Join-Path $c 'course-site\run_native.py')) { $studio = (Resolve-Path $c).Path; break }
  }
}
Check 'course-studio 仓库' ([bool]$studio) '私有仓库，先登录 GitHub 再克隆：gh auth login 或配置 PAT，然后 git clone 到本仓库同级目录'
if ($studio) {
  $pyexe = Join-Path $studio '.venv\Scripts\python.exe'
  Check 'venv 已建' (Test-Path $pyexe) "cd `"$studio`"; python -m venv .venv; .\.venv\Scripts\pip install -r requirements.txt"
  $pwCache = if ($env:PLAYWRIGHT_BROWSERS_PATH) { $env:PLAYWRIGHT_BROWSERS_PATH } else { Join-Path $env:LOCALAPPDATA 'ms-playwright' }
  Check 'playwright 内核（Chromium）' (Test-Path $pwCache) "画质检查靠它，120MB 左右：cd `"$studio`"; .\.venv\Scripts\python.exe -m playwright install chromium"
  Check 'API 密钥 config.json' (Test-Path (Join-Path $studio 'course-site\config.json')) '复制 course-site\config.example.json 为 config.json，填 deepseek 的 api_key / base_url / model'
  Check '平台渲染器' (Test-Path (Join-Path $repo 'tools\deck-style.js')) '仓库不完整，重新克隆本仓库'
}

Write-Host "3. 平台通道"
try {
  $h = Invoke-RestMethod 'http://127.0.0.1:8787/health' -TimeoutSec 4
  if ($h.ok -eq $true -and $h.connected -eq $true) {
    Check '本机桥 :8787' $true ''
    try {
      $tb = Invoke-RestMethod 'http://127.0.0.1:8787/tool/tabs' -Method Post -Body '{}' -ContentType 'application/json' -TimeoutSec 8
      $n = @($tb.result).Count
      Check '教师端标签页' ($n -gt 0) '扩展已连但找不到教师端页：打开 https://teacher.reachacademy.cn 并登录（未登录会被重定向到登录页，标签页就消失了）'
    } catch { }
  } else {
    Write-Host "  [OK]   本机桥 :8787 已在运行" -ForegroundColor Green
    $script:ok++
    Check '浏览器扩展已连接' $false '桥已经在跑了，缺的是扩展：Chrome → 扩展程序 → 开发者模式 → 加载 extension 目录 → 打开教师端并登录'
  }
} catch {
  Check '本机桥 :8787' $false '桥没起：node bridge/server.js（Windows 也可双击 bridge\start.cmd）'
}
Check '课程 ids 已填' (Test-Path (Join-Path $here 'course-ids.json')) '复制 course-ids.example.json 为 course-ids.json，填目标课程那 6 个 id'
Check 'Chrome 扩展文件' (Test-Path (Join-Path $repo 'extension\manifest.json')) '仓库不完整，重新克隆'
Write-Host '        扩展安装：Chrome → 扩展程序 → 打开「开发者模式」→「加载已解压的扩展程序」→ 选 extension 目录'
Write-Host '        装完必须先用教师账号登录 https://teacher.reachacademy.cn 并打开目标课程一次'

Write-Host ''
if ($bad -eq 0) { Write-Host "全部就绪（$ok 项）。可以跑：pwsh ./make-course.ps1 -Topic ""你的课题"" -Pages 6" -ForegroundColor Green }
else { Write-Host "有 $bad 项待处理，按上面提示补齐后再跑。" -ForegroundColor Yellow }