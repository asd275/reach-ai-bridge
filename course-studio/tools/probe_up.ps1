# 新电脑埋探针：一条命令起服务 + 隧道 + 自动上报地址
#
# 用法（在新电脑上，仓库根目录或 tools 目录都行）：
#   .\tools\probe_up.ps1
#   .\tools\probe_up.ps1 -Port 8899 -NoTunnel      # 只开局域网，不走隧道
#
# 它做四件事：
#   1. 找 Python（优先仓库里的 .venv，其次系统 python）
#   2. 找 cloudflared（PATH → 安装目录 → 自动下载到 tools\cloudflared.exe）
#   3. 起探针 + quick tunnel
#   4. 把公网地址和密钥发到 ntfy 中继，另一台机器随时能拉到最新地址
#
# 停止：Ctrl+C

param(
  [int]$Port = 8899,
  [string]$Publish = 'raysun-probe-7f3a91c4e2',
  [switch]$NoTunnel
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo

Write-Host ""
Write-Host "===== 新机探针启动 =====" -ForegroundColor Cyan
Write-Host "仓库：$repo"
Write-Host ""

# --- 1. Python ---
$py = $null
foreach ($c in @("$repo\.venv\Scripts\python.exe", "$repo\venv\Scripts\python.exe")) {
  if (Test-Path $c) { $py = $c; break }
}
if (-not $py) {
  $cmd = Get-Command python -ErrorAction SilentlyContinue
  if (-not $cmd) { $cmd = Get-Command py -ErrorAction SilentlyContinue }
  if ($cmd) { $py = $cmd.Source }
}
if (-not $py) {
  Write-Host "[FAIL] 找不到 Python。" -ForegroundColor Red
  Write-Host "       装 Python 3.10+ 后重跑；没有 Python 这台机器也跑不了 course-studio。" -ForegroundColor Yellow
  exit 1
}
$ver = & $py -c "import sys;print('%d.%d.%d'%sys.version_info[:3])" 2>&1
Write-Host "[ OK ] Python $ver  ($py)" -ForegroundColor Green

# --- 2. cloudflared ---
$cf = $null
if (-not $NoTunnel) {
  $cmd = Get-Command cloudflared -ErrorAction SilentlyContinue
  if ($cmd) { $cf = $cmd.Source }
  if (-not $cf) {
    foreach ($p in @("$repo\tools\cloudflared.exe",
                     "C:\Program Files (x86)\cloudflared\cloudflared.exe",
                     "C:\Program Files\cloudflared\cloudflared.exe")) {
      if (Test-Path $p) { $cf = $p; break }
    }
  }
  if (-not $cf) {
    $cf = "$repo\tools\cloudflared.exe"
    Write-Host "[ .. ] 没有 cloudflared，正在下载到 tools\\cloudflared.exe …" -ForegroundColor Yellow
    try {
      Invoke-WebRequest -Uri "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe" `
        -OutFile $cf -TimeoutSec 300
      Write-Host "[ OK ] cloudflared 下载完成" -ForegroundColor Green
    } catch {
      Write-Host "[WARN] 下载失败：$($_.Exception.Message)" -ForegroundColor Yellow
      Write-Host "       改用局域网友好模式（不走隧道），或手动下载后可重跑本脚本。" -ForegroundColor Yellow
      $NoneTunnel = $true
      $cf = $null
    }
  } else {
    Write-Host "[ OK ] cloudflared $cf" -ForegroundColor Green
  }
}

# --- 3. 起探针 ---
$argList = @("tools\deploy_probe.py", "--port", "$Port")
if ($NoTunnel -or -not $cf) { $argList += @("--tunnel", "none") } else { $argList += @("--tunnel", "quick") }
if ($Publish) { $argList += @("--publish", $Publish) }

Write-Host ""
Write-Host "→ 启动：$py $($argList -join ' ')" -ForegroundColor Cyan
Write-Host ""
Write-Host "提示：屏幕上会出现「公网地址」和「密钥」，地址也会自动发到中继，" -ForegroundColor DarkGray
Write-Host "      另一台机器拉一下就能拿到，不用手抄。" -ForegroundColor DarkGray
Write-Host ""

& $py @argList