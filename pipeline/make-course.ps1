#Requires -Version 7
<#
  一条命令出一节课：
    生成 native slide → 推送平台草稿 → 平台写讲稿并配音 → 出预览图

  例：
    pwsh ./make-course.ps1 -Topic "全球航路的开辟" -Pages 6
    pwsh ./make-course.ps1 -Topic "为什么会有四季" -Pages 7 -Mode science -NoPreview

  依赖：course-studio 仓库（生成器）+ 本仓库（渲染/推送/配音）+ 已连接的平台扩展
#>
param(
  [Parameter(Mandatory = $true)][string]$Topic,
  [int]$Pages = 6,
  [ValidateSet('auto', 'teach', 'science')][string]$Mode = 'auto',
  [string]$Ids = '',
  [string]$Studio = '',
  [switch]$SkipPush,
  [switch]$SkipTts,
  [switch]$NoPreview
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = Split-Path -Parent $here

# ---------- 1. 定位 course-studio ----------
if (-not $Studio) { $Studio = $env:COURSE_STUDIO }
if (-not $Studio) {
  foreach ($c in @("$repo\..\course-studio", "$repo\..\course-studio-deploy")) {
    if (Test-Path (Join-Path $c 'course-site\run_native.py')) { $Studio = (Resolve-Path $c).Path; break }
  }
}
if (-not $Studio -or -not (Test-Path (Join-Path $Studio 'course-site\run_native.py'))) {
  throw "找不到 course-studio。请用 -Studio <路径> 指定，或设环境变量 COURSE_STUDIO。"
}
Write-Host "生成器：$Studio"

$py = Join-Path $Studio '.venv\Scripts\python.exe'
if (-not (Test-Path $py)) { $py = 'python' }

# ---------- 2. 渲染器指向本仓库 ----------
$env:DECK_STYLE = Join-Path $repo 'tools\deck-style.js'

# ---------- 3. 生成 ----------
Push-Location (Join-Path $Studio 'course-site')
try {
  $log = & $py run_native.py $Topic --mode $Mode --pages $Pages 2>&1
} finally { Pop-Location }
$log | ForEach-Object { Write-Host $_ }

$outLine = ($log | Where-Object { "$_" -match '^OUT=' } | Select-Object -Last 1)
if (-not $outLine) { throw '生成失败：没拿到 OUT= 产物路径，请回看上面的日志。' }
$json = ("$outLine").Substring(4).Trim()
if (-not (Test-Path $json)) { throw "产物不存在：$json" }
Write-Host "课件 JSON：$json"

# ---------- 4. 推送 + 平台配音 ----------
if (-not $Ids) { $Ids = Join-Path $here 'course-ids.json' }
if (-not (Test-Path $Ids)) {
  Write-Host "跳过推送：找不到 $Ids（照 course-ids.example.json 填一份即可）"
} elseif (-not $SkipPush) {
  node (Join-Path $here 'push-native.js') $json $Ids
  if ($LASTEXITCODE -ne 0) { throw "推送失败（node 退出码 $LASTEXITCODE），课件文件仍在：$json" }
  if (-not $SkipTts) {
    node (Join-Path $here 'gen-narration-platform.js') $Ids
    if ($LASTEXITCODE -ne 0) { throw "平台配音失败（node 退出码 $LASTEXITCODE）。课件已入草稿，讲稿未生成。" }
  }
}

# ---------- 5. 预览图 ----------
if (-not $NoPreview) {
  $env:IN = $json
  $prev = Join-Path $repo 'cache\preview.html'
  node (Join-Path $here 'preview.js')
  if ($LASTEXITCODE -eq 0) {
    Write-Host "预览 HTML：$prev（浏览器打开即可，也可用 Chrome --headless --screenshot 出图）"
  } else {
    Write-Warning "预览生成失败（node 退出码 $LASTEXITCODE），课件本身没问题，可单独重跑 preview.js。"
  }
}

Write-Host ''
Write-Host "完成。产物：$json"