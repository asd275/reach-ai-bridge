# Install the reach-academy identity skill into the local agent skills directory.
# Usage: cd skills ; powershell -File .\install.ps1
# Copies the whole skill folder (SKILL.md + references\) and removes the old
# split skills that used to point at each other.

$src = $PSScriptRoot
$dest = Join-Path $env:USERPROFILE ".agents\skills"
if (-not (Test-Path $dest)) { New-Item -ItemType Directory -Force $dest | Out-Null }

# 1) drop legacy skills (old merged/split names that no longer exist in this repo)
#    NOTE: reach-course / reach-deck / reach-quiz / reach-class are official skill
#    folders again since 2026-12-30, so they must NOT be listed here — the loop
#    below would delete them again after they are copied in step 2.
$legacy = @("reach-hub", "pdf-quiz-import")
foreach ($l in $legacy) {
  $p = Join-Path $dest $l
  if (Test-Path $p) { Remove-Item -Recurse -Force $p; Write-Host ("removed legacy: " + $l) }
}

# 2) install every folder that has a SKILL.md, including its subfolders
$skills = Get-ChildItem $src -Directory | Where-Object { Test-Path (Join-Path $_.FullName "SKILL.md") }
if (-not $skills) { Write-Host "No skill folder with SKILL.md found."; exit 1 }

foreach ($s in $skills) {
  $target = Join-Path $dest $s.Name
  if (Test-Path $target) { Remove-Item -Recurse -Force $target }
  New-Item -ItemType Directory -Force $target | Out-Null
  Copy-Item -Path (Join-Path $s.FullName "*") -Destination $target -Recurse -Force
  $n = (Get-ChildItem $target -Recurse -File).Count
  Write-Host ("installed: " + $s.Name + " (" + $n + " files)")
}

Write-Host ""
Write-Host ("skills dir: " + $dest)
Write-Host "Restart the client, then just talk: no command names needed."
