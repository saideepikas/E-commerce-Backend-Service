$ErrorActionPreference = 'Stop'

$projectRoot = Split-Path -Parent $PSScriptRoot
$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
$npmCommand = Get-Command npm.cmd -ErrorAction SilentlyContinue

if (-not $nodeCommand) {
  throw 'Node.js is required. Install Node.js 20.19+ or 22.12+ and retry.'
}

if (-not $npmCommand) {
  throw 'npm.cmd was not found on PATH.'
}

$nodeCheck = @'
const [major, minor] = process.versions.node.split('.').map(Number);
const supported = major > 22 || (major === 22 && minor >= 12) || (major === 20 && minor >= 19);
if (!supported) {
  console.error(`Unsupported Node.js ${process.versions.node}. Use 20.19+ or 22.12+.`);
  process.exit(1);
}
'@

& node -e $nodeCheck
if ($LASTEXITCODE -ne 0) {
  throw 'Node.js version check failed.'
}

Push-Location $projectRoot
try {
  Write-Host "Project: $projectRoot"
  Write-Host "Node.js: $(& node --version)"
  Write-Host "npm: $(& npm.cmd --version)"

  if (Test-Path -LiteralPath (Join-Path $projectRoot 'package-lock.json')) {
    Write-Host 'Installing locked dependencies with npm ci...'
    & npm.cmd ci
  }
  else {
    Write-Host 'No package-lock.json found; resolving and installing workspace dependencies with npm install...'
    & npm.cmd install
  }

  if ($LASTEXITCODE -ne 0) {
    throw "npm dependency installation failed with exit code $LASTEXITCODE."
  }

  Write-Host 'Dependency installation completed.'
}
finally {
  Pop-Location
}
