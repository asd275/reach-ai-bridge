# 结构链路端到端验证：会真实建一门临时课并逐步建章/节/模块，跑完记得归档。
# 用法：pwsh -NoProfile -File .\test-structure.ps1
$ErrorActionPreference = 'Stop'
cd E:\插件\reach-ai-bridge\pipeline
$GUID = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})'

$out = node platform-client.js create-course "结构验证-可删的" 高中 高二 历史 2>&1 | Out-String
$out.Trim()
$c = [regex]::Match($out, $GUID).Value
if (-not $c) { throw '建课失败' }
"courseId = $c"
""

$o = node platform-client.js add-chapter $c "第一章 验证章" 2>&1 | Out-String
$o.Trim()
$ch = [regex]::Match($o, $GUID).Value
""

$o = node platform-client.js add-section $c $ch "第一节 验证节" 2>&1 | Out-String
$o.Trim()
$sec = [regex]::Match($o, $GUID).Value
""

$o = node platform-client.js add-node $c reach-deck $sec "验证课件模块" 2>&1 | Out-String
$o.Trim()
$m1 = [regex]::Match($o, $GUID).Value
""

$o = node platform-client.js add-node $c quiz $sec "验证测验模块" 2>&1 | Out-String
$o.Trim()
""

"===== 结构 ====="
node platform-client.js tree $c 2>&1 | Out-String

"CH=$ch SEC=$sec M1=$m1 COURSE=$c" | Out-File -Encoding utf8 E:\插件\cache\probe\e2e-ids.txt
