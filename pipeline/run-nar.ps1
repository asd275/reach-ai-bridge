param([string]$tag,[string]$ids)
$ErrorActionPreference = 'Continue'
$dir = "E:\插件\cache\np\$tag"
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$env:REACH_CACHE = $dir
cd "E:\插件\reach-ai-bridge\pipeline"
node gen-narration-platform.js $ids *> "$dir\log-$tag.txt"
Add-Content "$dir\log-$tag.txt" "===EXIT $LASTEXITCODE==="