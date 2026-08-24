$ErrorActionPreference = "Stop"
$Root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw "portable install: Node.js is required"
}
if (-not (Get-Command pi -ErrorAction SilentlyContinue)) {
  throw "portable install: install Pi first; this package never installs or upgrades Pi core"
}

$PiVersion = (& pi --version).Trim()
& node -e @'
const actual = process.argv[1].match(/\d+\.\d+\.\d+/)?.[0];
if (!actual) throw new Error(`Could not parse Pi version: ${process.argv[1]}`);
const [major, minor, patch] = actual.split(".").map(Number);
if (major !== 0 || minor !== 84 || patch < 2)
  throw new Error(`Pi ${actual} is incompatible; expected >=0.84.2 <0.85.0`);
'@ $PiVersion
if ($LASTEXITCODE -ne 0) { throw "Pi compatibility check failed" }

if (-not $env:PI_CODING_AGENT_DIR) {
  $env:PI_CODING_AGENT_DIR = Join-Path $HOME ".pi\agent"
}
& node (Join-Path $Root "scripts\bootstrap-pi.mjs") --apply
if ($LASTEXITCODE -ne 0) { throw "Pi package bootstrap failed" }
& node (Join-Path $Root "scripts\doctor-portable.mjs")
if ($LASTEXITCODE -ne 0) { throw "Pi package doctor failed" }
Write-Host "Portable Pi engineering stack installed in $env:PI_CODING_AGENT_DIR using existing Pi $PiVersion"
