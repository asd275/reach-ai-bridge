# Install reach-academy as the only discoverable Reach skill.
# Its references are internal documents, not independently discoverable skills.
# Usage: pwsh .\skills\install.ps1

$source = Join-Path $PSScriptRoot "reach-academy"
if (-not (Test-Path (Join-Path $source "SKILL.md"))) {
  Write-Host "reach-academy\SKILL.md was not found."
  exit 1
}

$canonicalRoot = Join-Path $env:USERPROFILE ".agents\skills"
$secondaryRoot = Join-Path $env:USERPROFILE ".codex\skills"
foreach ($root in @($canonicalRoot, $secondaryRoot)) {
  if (-not (Test-Path $root)) { New-Item -ItemType Directory -Force $root | Out-Null }
}

# Remove every old split skill from both discovery roots. These names must never
# compete with reach-academy for trigger ownership.
$legacy = @(
  "reach-hub", "pdf-quiz-import",
  "reach-intent", "reach-map", "reach-course", "reach-deck",
  "reach-quiz", "reach-pdf-quiz", "reach-doc-quiz", "reach-class"
)
foreach ($root in @($canonicalRoot, $secondaryRoot)) {
  foreach ($name in $legacy) {
    $path = Join-Path $root $name
    if (Test-Path $path) {
      Remove-Item -LiteralPath $path -Recurse -Force
      Write-Host ("removed legacy skill: " + $name)
    }
  }
}

# Keep one discovered copy. Older installs may also have reach-academy in the
# secondary root, which would create two entries for the same skill.
$secondaryDuplicate = Join-Path $secondaryRoot "reach-academy"
if (Test-Path $secondaryDuplicate) {
  Remove-Item -LiteralPath $secondaryDuplicate -Recurse -Force
  Write-Host "removed duplicate: reach-academy"
}

$target = Join-Path $canonicalRoot "reach-academy"
if (Test-Path $target) { Remove-Item -LiteralPath $target -Recurse -Force }
New-Item -ItemType Directory -Force $target | Out-Null
Copy-Item -Path (Join-Path $source "*") -Destination $target -Recurse -Force

$files = (Get-ChildItem -LiteralPath $target -Recurse -File).Count
Write-Host ("installed: reach-academy ($files files)")
Write-Host ("skills dir: " + $canonicalRoot)
Write-Host "Restart Codex. Only reach-academy will be discoverable; its references are read internally."
