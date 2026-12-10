# 一键把 reach 业务挂到 DeepSeek Harness 桌面版
#
# 幂等：重复运行不会重复注入配置。
# 零依赖：不装 yaml 库，靠文本匹配判断是否已注入。
#
# 用法：
#   .\setup-reach-dsh.ps1            正常执行
#   .\setup-reach-dsh.ps1 -DryRun    只说会做什么，不改任何文件
#   .\setup-reach-dsh.ps1 -NoStart   不自动起桥
#   .\setup-reach-dsh.ps1 -RepoRoot <路径>   仓库不在默认位置时显式指定

param(
    [switch]$DryRun,
    [switch]$NoStart,
    [string]$RepoRootOverride = ''
)

$ErrorActionPreference = 'Stop'

# ---------- 路径常量 ----------
$RepoRoot  = if ($RepoRootOverride) { $RepoRootOverride } else { Split-Path -Parent $PSScriptRoot }
if (-not (Test-Path (Join-Path $RepoRoot 'mcp\server.js'))) {
    Write-Host "定位不到 reach-ai-bridge（当前推导: $RepoRoot）" -ForegroundColor Red
    Write-Host "请显式指定：.\setup-reach-dsh.ps1 -RepoRoot <reach-ai-bridge 的绝对路径>" -ForegroundColor Gray
    exit 1
}
$McpServer  = Join-Path $RepoRoot 'mcp\server.js'
$BridgeJs   = Join-Path $RepoRoot 'bridge\server.js'
$DshHome    = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$PatchFile  = Join-Path $DshHome 'profiles\desktop\cordis.patch.yml'

# ---------- 工具函数 ----------
function Step($n, $t) { Write-Host "`n[$n] $t" -ForegroundColor Cyan }
function Ok($m)       { Write-Host "    OK  $m" -ForegroundColor Green }
function Warn($m)     { Write-Host "    !   $m" -ForegroundColor Yellow }
function Bad($m)      { Write-Host "    X   $m" -ForegroundColor Red }

function FindNode {
    $cands = @(
        'C:\Program Files\nodejs\node.exe',
        'C:\Program Files (x86)\nodejs\node.exe',
        (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe')
    )
    foreach ($c in $cands) { if (Test-Path $c) { return $c } }
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    return $null
}

function FindDshApp {
    $cands = @(
        (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness'),
        'C:\Program Files\DeepSeek Harness',
        'C:\Program Files (x86)\DeepSeek Harness'
    )
    foreach ($c in $cands) {
        if (Test-Path (Join-Path $c 'DeepSeek Harness.exe')) { return $c }
    }
    return $null
}

function TestBridge {
    try {
        $r = Invoke-WebRequest 'http://127.0.0.1:8787/health' -TimeoutSec 4 -UseBasicParsing
        return ($r.StatusCode -eq 200)
    } catch { return $false }
}

Write-Host "reach -> DeepSeek Harness 挂载器" -ForegroundColor White
Write-Host ("{0}" -f ('-' * 52))

# ---------- 1 检查 node ----------
Step 1 '检查 Node.js'
$Node = FindNode
if (-not $Node) {
    Bad '找不到 node.exe。请先安装 Node.js 22+，然后重新运行。'
    exit 1
}
Ok "node: $Node"
Ok "版本: $(& $Node --version)"

# ---------- 2 检查 DSH ----------
Step 2 '检查 DeepSeek Harness'
$App = FindDshApp
if (-not $App) {
    Bad '没找到 DeepSeek Harness 桌面版。'
    Write-Host '    去 https://www.deepseek.com/harness 下载 Windows x64 安装后重跑。' -ForegroundColor Gray
    exit 1
}
Ok "安装目录: $App"

# ---------- 3 检查业务文件 ----------
Step 3 '检查 reach 业务文件'
foreach ($f in @($McpServer, $BridgeJs)) {
    if (Test-Path $f) { Ok (Split-Path -Leaf $f) } else { Bad "缺失: $f"; exit 1 }
}

# ---------- 4 起桥 ----------
Step 4 '本机桥 (127.0.0.1:8787)'
if (TestBridge) {
    Ok '已在运行'
} elseif ($NoStart) {
    Warn '未运行，但指定了 -NoStart，跳过'
} else {
    if ($DryRun) {
        Warn "将启动: $Node $BridgeJs"
    } else {
        Start-Process -FilePath $Node -ArgumentList $BridgeJs `
            -WorkingDirectory (Split-Path -Parent $BridgeJs) -WindowStyle Hidden
        Start-Sleep -Seconds 4
        if (TestBridge) { Ok '已启动' } else { Bad '启动后仍连不上，检查 8787 端口是否被占用' }
    }
}

# ---------- 5 注入 profile 配置 ----------
Step 5 '注入 desktop profile 的 MCP 配置'
if (-not (Test-Path $PatchFile)) {
    Bad "找不到 $PatchFile"
    Write-Host '    DeepSeek Harness 至少启动过一次，才会生成 profile。' -ForegroundColor Gray
    exit 1
}

$raw = Get-Content $PatchFile -Raw -Encoding utf8
if ($raw -match 'id:\s*mcp-reach') {
    Ok '已存在 id: mcp-reach，跳过（幂等）'
} else {
    $block = @"

- insert:
    - id: mcp-reach
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: reach
        transport: stdio
        command: '$Node'
        args:
          - '$McpServer'
        toolCallTimeoutMs: 240000
"@
    if ($DryRun) {
        Warn '将追加以下内容（DryRun 未写入）:'
        Write-Host $block -ForegroundColor DarkGray
    } else {
        $bak = "$PatchFile.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
        Copy-Item $PatchFile $bak -Force
        Add-Content -Path $PatchFile -Value $block -Encoding utf8
        Ok "已写入（备份: $(Split-Path -Leaf $bak)）"
    }
}

# ---------- 6 验证 MCP 握手 ----------
Step 6 '验证 MCP 能否握手'
if ($DryRun) {
    Warn 'DryRun 跳过验证'
} else {
    $probe = Join-Path $env:TEMP 'reach-mcp-probe.js'
    @'
const { spawn } = require('child_process');
const [node, server] = process.argv.slice(2);
const p = spawn(node, [server], { stdio: ['pipe','pipe','pipe'] });
let buf = '', done = false;
const send = o => p.stdin.write(JSON.stringify(o) + '\n');
p.stdout.setEncoding('utf8');
p.stdout.on('data', c => {
  buf += c;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.id === 1) send({ jsonrpc:'2.0', id:2, method:'tools/list', params:{} });
    else if (m.id === 2) {
      const n = (m.result && m.result.tools || []).length;
      console.log('TOOLS=' + n);
      done = true; p.kill(); process.exit(0);
    }
  }
});
p.on('error', e => { console.log('ERR=' + e.message); process.exit(1); });
send({ jsonrpc:'2.0', id:1, method:'initialize', params:{ protocolVersion:'2024-11-05', capabilities:{}, clientInfo:{ name:'probe', version:'1.0' } } });
setTimeout(() => { if (!done) { console.log('TIMEOUT'); p.kill(); process.exit(1); } }, 15000);
'@ | Set-Content -Path $probe -Encoding utf8

    $out = & $Node $probe $Node $McpServer 2>&1 | Out-String
    Remove-Item $probe -Force -ErrorAction SilentlyContinue
    if ($out -match 'TOOLS=(\d+)') {
        Ok "握手成功，注册 $($Matches[1]) 个工具"
    } else {
        Bad "握手失败: $($out.Trim())"
    }
}

# ---------- 7 收尾 ----------
Step 7 '下一步'
Write-Host '    1. 完全退出 DeepSeek Harness（托盘也要退），再重新打开' -ForegroundColor Gray
Write-Host '    2. 设置 -> 插件，应能看到 reach' -ForegroundColor Gray
Write-Host '    3. 打开浏览器并让 extension 连上桥，/health 的 connected 才会变 true' -ForegroundColor Gray
Write-Host ''
Write-Host '完成。' -ForegroundColor Green