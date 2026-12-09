#Requires -Version 7
<#
  一次备多门课：生成阶段并行，推平台阶段串行。

  为什么这么分工（不是偷懒，是平台限制）：
    - 生成只是打模型接口，进程之间互不相干，可以同时跑 N 门。
    - 推平台必须先 GET workspace 激活"当前这门课"的会话，这个会话是单例；
      并发推两门会互相把对方踢掉，报 resource scope does not match。
    - push-native.js 的中间文件（nn-base / nn-body / nn-after）是固定名，
      两个进程同时写会串味。写文档还带 expectedDraftRevision 乐观锁。

  用法：
    pwsh ./make-batch.ps1 -Plan courses.json -MaxParallel 3
    pwsh ./make-batch.ps1 -Plan courses.json -MaxParallel 3 -SkipPush     # 只生成文件

  清单格式（courses.example.json）：
    [
      { "topic": "全球航路的开辟", "pages": 6, "ids": "ids/geo.json" },
      { "topic": "为什么会有四季", "pages": 7, "mode": "science" },
      "汉字的来历"
    ]
    ids 相对清单文件所在目录；没写 ids 的那门课只生成、不推送。
#>
param(
  [Parameter(Mandatory = $true)][string]$Plan,
  [int]$Pages = 0,
  [ValidateSet('', 'auto', 'teach', 'science')][string]$Mode = '',
  [int]$MaxParallel = 3,
  [switch]$SkipPush,
  [switch]$SkipTts,
  [switch]$NoPreview
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = Split-Path -Parent $here

# ---------- 定位 course-studio ----------
$studio = $env:COURSE_STUDIO
if (-not $studio) {
  foreach ($c in @("$repo\..\course-studio", "$repo\..\course-studio-deploy")) {
    if (Test-Path (Join-Path $c 'course-site\run_native.py')) { $studio = (Resolve-Path $c).Path; break }
  }
}
if (-not $studio -or -not (Test-Path (Join-Path $studio 'course-site\run_native.py'))) {
  throw "找不到 course-studio。请用环境变量 COURSE_STUDIO 指定。"
}
$py = Join-Path $studio '.venv\Scripts\python.exe'
if (-not (Test-Path $py)) { $py = 'python' }
$env:DECK_STYLE = Join-Path $repo 'tools\deck-style.js'
Write-Host "生成器：$studio"
Write-Host "并发度：$MaxParallel"

# ---------- 读清单 ----------
$planPath = (Resolve-Path $Plan).Path
$planDir = Split-Path -Parent $planPath
$raw = @(Get-Content $planPath -Raw -Encoding utf8 | ConvertFrom-Json)
$items = @()
foreach ($r in $raw) {
  if ($r -is [string]) {
    $t = $r; $p = $(if ($Pages -gt 0) { $Pages } else { 6 })
    $m = $(if ($Mode) { $Mode } else { 'auto' }); $ids = ''
  } else {
    $t = $r.topic
    $p = $(if ($r.pages) { [int]$r.pages } elseif ($Pages -gt 0) { $Pages } else { 6 })
    $m = $(if ($r.mode) { $r.mode } elseif ($Mode) { $Mode } else { 'auto' })
    $ids = $(if ($r.ids) { Join-Path $planDir $r.ids } else { '' })
  }
  if (-not $t) { throw "清单里有条目缺 topic：$($r | ConvertTo-Json -Compress)" }
  $items += [pscustomobject]@{ topic = $t; pages = $p; mode = $m; ids = $ids }
}
if ($items.Count -eq 0) { throw '清单是空的。' }
Write-Host "课程数：$($items.Count)"
Write-Host ''

# ---------- 阶段 1：并行生成 ----------
$tAll = Get-Date
$logDir = Join-Path $repo 'cache\logs'
New-Item -ItemType Directory -Path $logDir -Force | Out-Null
Write-Host '──────── 阶段 1／3：并行生成 ────────'
$gen = $items | ForEach-Object -Parallel {
  $it = $_
  $studio = $using:studio
  $py = $using:py
  $logDir = $using:logDir
  $t0 = Get-Date
  Write-Host ("  [开始] " + $it.topic)
  Push-Location (Join-Path $studio 'course-site')
  try {
    $log = & $py run_native.py $it.topic --mode $it.mode --pages $it.pages 2>&1
    $code = $LASTEXITCODE
  } finally { Pop-Location }
  $lines = @($log | ForEach-Object { "$_" })
  $text = $lines -join "`n"
  # 每门课留一份完整日志：重试、几何门修复、模型自愈都能回看
  $slug = ($it.topic -replace '[\\/:*?"<>|\s]', '_')
  $logPath = Join-Path $logDir ($slug + "-" + (Get-Date -Format 'MMddHHmmss') + ".log")
  try { Set-Content -LiteralPath $logPath -Value $text -Encoding utf8 -ErrorAction Stop } catch { $logPath = '' }
  $outLine = @($lines | Where-Object { $_ -match '^OUT=' } | Select-Object -Last 1)
  $file = ''
  if ($outLine.Count -gt 0) { $file = ($outLine[0]).Substring(4).Trim() }
  $secs = [math]::Round(((Get-Date) - $t0).TotalSeconds, 1)
  $ok = ($code -eq 0 -and $file -and (Test-Path $file))
  if ($ok) { Write-Host ("  [完成] " + $it.topic + "  " + $secs + "s") }
  else { Write-Host ("  [失败] " + $it.topic + "  " + $secs + "s") }
  [pscustomobject]@{
    topic = $it.topic
    pages = $it.pages
    ids   = $it.ids
    ok    = [bool]$ok
    file  = $file
    secs  = $secs
    log   = $logPath
    tail  = (($lines | Select-Object -Last 8) -join "`n")
  }
} -ThrottleLimit $MaxParallel

$genSecs = [math]::Round(((Get-Date) - $tAll).TotalSeconds, 1)
Write-Host ""
if ($gen.Count -gt 1) {
  Write-Host ("生成段用时 {0}s（{1} 门，并发 {2}；若串行大约 {3}s）" -f $genSecs, $gen.Count, $MaxParallel,
    [math]::Round((($gen | Measure-Object -Property secs -Sum).Sum), 1))
} else {
  Write-Host ("生成段用时 {0}s" -f $genSecs)
}
Write-Host ("逐课日志：{0}" -f $logDir)
Write-Host ''

$failed = @($gen | Where-Object { -not $_.ok })
foreach ($f in $failed) {
  Write-Host ("✗ " + $f.topic + " 生成失败，日志尾部：")
  Write-Host ($f.tail -replace '(?m)^', '    ')
  Write-Host ''
}

# ---------- 阶段 2：串行推送 + 平台配音 ----------
$pushed = @{}
if (-not $SkipPush) {
  Write-Host '──────── 阶段 2／3：串行推送（平台会话是单例，不能并发）────────'
  foreach ($g in ($gen | Where-Object { $_.ok })) {
    if (-not $g.ids) {
      Write-Host ("  - " + $g.topic + "：清单里没给 ids，只出文件，不推送")
      $pushed[$g.topic] = 'skipped'
      continue
    }
    if (-not (Test-Path $g.ids)) {
      Write-Host ("  ! " + $g.topic + "：ids 文件不存在 " + $g.ids)
      $pushed[$g.topic] = 'no-ids'
      continue
    }
    Write-Host ("  → " + $g.topic)
    node (Join-Path $here 'push-native.js') $g.file $g.ids
    if ($LASTEXITCODE -ne 0) {
      Write-Host ("  ! " + $g.topic + " 推送失败（退出码 $LASTEXITCODE），课件文件仍在：" + $g.file)
      $pushed[$g.topic] = 'push-failed'
      continue
    }
    if (-not $SkipTts) {
      node (Join-Path $here 'gen-narration-platform.js') $g.ids
      if ($LASTEXITCODE -ne 0) {
        Write-Host ("  ! " + $g.topic + " 平台配音失败（退出码 $LASTEXITCODE），讲稿可能没生成")
        $pushed[$g.topic] = 'tts-failed'
        continue
      }
    }
    $pushed[$g.topic] = 'ok'
  }
  Write-Host ''
} else {
  Write-Host '（-SkipPush：跳过推送与配音）'
  Write-Host ''
}

# ---------- 阶段 3：逐课预览 ----------
if (-not $NoPreview) {
  Write-Host '──────── 阶段 3／3：预览 HTML ────────'
  $n = 0
  foreach ($g in ($gen | Where-Object { $_.ok })) {
    $n++
    $slug = ($g.topic -replace '[\\/:*?"<>|\s]', '_')
    $env:IN = $g.file
    $env:OUT = Join-Path $repo ("cache\preview-" + $n.ToString('00') + "-" + $slug + ".html")
    node (Join-Path $here 'preview.js')
    if ($LASTEXITCODE -ne 0) { Write-Warning ("预览失败：" + $g.topic) }
    else { Write-Host ("  " + $env:OUT) }
  }
  Remove-Item Env:IN -ErrorAction SilentlyContinue
  Remove-Item Env:OUT -ErrorAction SilentlyContinue
  Write-Host ''
}

# ---------- 汇总 ----------
$total = [math]::Round(((Get-Date) - $tAll).TotalSeconds, 1)
Write-Host '──────── 汇总 ────────'
foreach ($g in $gen) {
  $state = $(if (-not $g.ok) { '生成失败' } elseif ($pushed.ContainsKey($g.topic)) {
      switch ($pushed[$g.topic]) {
        'ok' { '已推平台+配音' }
        'skipped' { '仅出文件' }
        'no-ids' { 'ids 缺失' }
        'push-failed' { '推送失败' }
        'tts-failed' { '配音失败' }
        default { $pushed[$g.topic] }
      }
    } else { '仅出文件' })
  Write-Host ("  {0,-4} {1,-24} {2,3}页 {3,6}s  {4}" -f $(if ($g.ok) { '✓' } else { '✗' }), $g.topic, $g.pages, $g.secs, $state)
  if ($g.file) { Write-Host ("       " + $g.file) }
}
Write-Host ''
Write-Host ("总用时 {0}s，成功 {1}／{2} 门" -f $total, @($gen | Where-Object { $_.ok }).Count, $gen.Count)
if ($failed.Count -gt 0) { exit 1 }