# 部署探针看板
# 用法：
#   .\probe_watch.ps1 -Url http://192.168.1.10:8899 -Key <启动时打印的密钥>
#   .\probe_watch.ps1 -Url ... -Key ... -RunSmoke      # 顺带跑一次导出冒烟
#
# 只读诊断，不改对方任何东西（-RunSmoke 例外：会在对方机器上跑一次零成本导出）。

param(
  [Parameter(Mandatory = $true)][string]$Url,
  [Parameter(Mandatory = $true)][string]$Key,
  [switch]$RunSmoke,
  [int]$TimeoutSec = 60
)

$ErrorActionPreference = 'Stop'
$Url = $Url.TrimEnd('/')
$ok = 0; $warn = 0; $bad = 0
$lines = New-Object System.Collections.Generic.List[string]

function Add-Line([string]$tag, [string]$text) {
  switch ($tag) {
    'OK'   { $script:ok++ }
    'WARN' { $script:warn++ }
    'BAD'  { $script:bad++ }
  }
  $color = switch ($tag) { 'OK' { 'Green' } 'WARN' { 'Yellow' } 'BAD' { 'Red' } default { 'Gray' } }
  $mark = switch ($tag) { 'OK' { '[ OK ]' } 'WARN' { '[WARN]' } 'BAD' { '[FAIL]' } default { '[    ]' } }
  Write-Host ("{0} {1}" -f $mark, $text) -ForegroundColor $color
  $script:lines.Add(("{0} {1}" -f $mark, $text))
}

function Get-Json([string]$path) {
  # 注意：不要用 -like '*?*' 判断是否已带参数，? 在通配符里代表任意字符，
  # '/status' 也会命中，结果拼成 &k= 拿不到参数。用 Contains。
  $sep = if ($path.Contains('?')) { '&' } else { '?' }
  $u = "$Url$path$sep" + "k=$Key"
  return Invoke-RestMethod -Uri $u -TimeoutSec $TimeoutSec
}

Write-Host ""
Write-Host "===== 部署探针检查 · $Url =====" -ForegroundColor Cyan
Write-Host ""

try {
  $st = Get-Json '/status'
  Add-Line 'OK' ("连通 · 主机 {0} · {1} · Python {2} · 已运行 {3}s" -f $st.hostname, $st.platform, $st.python, $st.uptime_sec)
} catch {
  Add-Line 'BAD' ("连不上探针：{0}" -f $_.Exception.Message)
  Write-Host "`n结论：探针没在跑，或者地址/密钥不对。" -ForegroundColor Red
  exit 1
}

$e = (Get-Json '/env').env

# --- Python ---
$pv = [version]($e.python.version)
if ($pv -ge [version]'3.10') {
  Add-Line 'OK' ("Python {0}{1}" -f $e.python.version, $(if ($e.python.in_venv) { '（在虚拟环境里）' } else { '（不是虚拟环境，可能是系统 Python）' }))
} else {
  Add-Line 'BAD' ("Python {0} 太低，需要 3.10+" -f $e.python.version)
}

# --- 依赖 ---
$must = @('fastapi', 'uvicorn', 'playwright')
$missing = @()
foreach ($k in $must) {
  $d = $e.deps.$k
  if (-not $d.ok) { $missing += $k }
}
if ($missing.Count -eq 0) {
  Add-Line 'OK' ("核心依赖齐全：fastapi {0} / uvicorn {1} / playwright {2}" -f $e.deps.fastapi.version, $e.deps.uvicorn.version, $e.deps.playwright.version)
} else {
  Add-Line 'BAD' ("缺依赖：{0} —— 跑 pip install -r requirements.txt" -f ($missing -join ', '))
}
$optMissing = @()
foreach ($k in @('pypdf', 'requests')) { if (-not $e.deps.$k.ok) { $optMissing += $k } }
if ($optMissing.Count -gt 0) { Add-Line 'WARN' ("可选依赖缺失：{0}（PDF 提取/部分脚本会受影响）" -f ($optMissing -join ', ')) }

# --- 浏览器内核 ---
if ($e.browser.verdict -like '*有内核目录*') {
  Add-Line 'OK' ("Playwright 内核在位：{0}" -f (($e.browser.dirs.PSObject.Properties | ForEach-Object { $_.Name.Split('\')[-1] }) -join ', '))
} else {
  Add-Line 'BAD' '没找到 Chromium 内核 —— 跑 playwright install chromium，否则 slide 导出会报 Executable doesn'"'"'t exist'
}

# --- 配置 ---
$cfg = $e.config.'config.json'
if (-not $cfg.exists) {
  Add-Line 'WARN' '没有 config.json —— 能起服务、能对已有 HTML 导 slide，但不能生成新课（复制 config.example.json 后填 key）'
} elseif ($cfg.providers) {
  $hasKey = @($cfg.providers.PSObject.Properties | Where-Object { $_.Value.has_key })
  if ($hasKey.Count -gt 0) {
    Add-Line 'OK' ("模型密钥就绪：{0}（active={1}）" -f (($hasKey | ForEach-Object { $_.Name }) -join ', '), $cfg.active_provider)
  } else {
    Add-Line 'WARN' 'config.json 存在但 api_key 是空的，生成新课会失败'
  }
}

# --- 关键文件 ---
$miss = @()
foreach ($p in $e.key_files.PSObject.Properties) { if (-not $p.Value.exists) { $miss += $p.Name } }
if ($miss.Count -eq 0) {
  Add-Line 'OK' '关键文件齐全（workflow / slide_emit / server / template / deck-style / preview / tokens …）'
} else {
  Add-Line 'BAD' ("关键文件缺失：{0} —— clone 不完整或版本不对" -f ($miss -join ', '))
}

# --- 示例 ---
if ($e.examples.html.Count -ge 1) {
  Add-Line 'OK' ("示例课件 {0} 份（冒烟素材）" -f $e.examples.html.Count)
} else {
  Add-Line 'WARN' 'examples 里没有 html，冒烟任务跑不了'
}

# --- git ---
if ($e.repo.git_head) { Add-Line 'OK' ("代码版本 {0}" -f $e.repo.git_head) } else { Add-Line 'WARN' '读不到 git commit（不是 clone 下来的？）' }

# --- 端口 ---
$p8 = $e.ports.'8000'; $p8123 = $e.ports.'8123'
if ($p8 -or $p8123) {
  Add-Line 'OK' ("已有服务在监听：{0}" -f (@(@('8000', $p8), @('8123', $p8123)) | Where-Object { $_[1] } | ForEach-Object { $_[0] }) -join ', ')
} else {
  Add-Line 'WARN' '8000 / 8123 都没在监听 —— 课程服务还没起（不影响 slide 导出）'
}

# --- 工具链 ---
$toolMsg = @()
foreach ($t in @('node', 'cloudflared', 'ffmpeg')) {
  $v = $e.tooling.$t
  if ($v) { $toolMsg += "$t ✓" } else { $toolMsg += "$t ✗" }
}
Add-Line 'OK' ("外部工具：{0}" -f ($toolMsg -join '  '))

# --- 冒烟 ---
if ($RunSmoke) {
  Write-Host ""
  Write-Host "跑一次导出冒烟（约 30–60 秒，不花钱）…" -ForegroundColor Cyan
  try {
    $r = Get-Json '/run?job=smoke_slide'
    if ($r.ok) {
      Add-Line 'OK' ("导出通过：{0} 页 / {1} 个元素 / {2}s  输入 {3}" -f $r.stat.pages, $r.stat.elements, $r.seconds, $r.input)
    } else {
      Add-Line 'BAD' ("导出失败 code={0}：{1}" -f $r.code, (($r.tail | Select-Object -Last 4) -join ' | '))
    }
  } catch {
    Add-Line 'BAD' ("冒烟请求失败：{0}" -f $_.Exception.Message)
  }
}

Write-Host ""
Write-Host ("===== 结果：{0} 项通过，{1} 项警告，{2} 项失败 =====" -f $ok, $warn, $bad) -ForegroundColor Cyan
if ($bad -gt 0) {
  Write-Host "有 FAIL：按上面每条后面的提示处理，处理完重跑本脚本。" -ForegroundColor Red
} elseif ($warn -gt 0) {
  Write-Host "无致命问题，警告项看要不要补。" -ForegroundColor Yellow
} else {
  Write-Host "全绿，这台机器可以正常用。" -ForegroundColor Green
}
Write-Host ""