# Install reach-* skills into the local agent skills directory.
# Usage: cd skills ; powershell -File .\install.ps1
$src = $PSScriptRoot
$dest = Join-Path $env:USERPROFILE ".agents\skills"
if (-not (Test-Path $dest)) { New-Item -ItemType Directory -Force $dest | Out-Null }

$skills = Get-ChildItem $src -Directory | Where-Object { Test-Path (Join-Path $_.FullName "SKILL.md") }
if (-not $skills) { Write-Host "No skill folder with SKILL.md found."; exit 1 }

foreach ($s in $skills) {
  $target = Join-Path $dest $s.Name
  New-Item -ItemType Directory -Force $target | Out-Null
  Get-ChildItem $s.FullName -File | Copy-Item -Destination $target -Force
  Write-Host ("installed: " + $s.Name)
}

Write-Host ""
Write-Host ("skills dir: " + $dest)
Write-Host "Restart the client, then just talk: no command names needed."
