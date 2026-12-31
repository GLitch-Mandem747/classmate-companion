$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$outputDirectory = Join-Path $repoRoot "build"
$outputPath = Join-Path $outputDirectory "Classmate Companion Bootstrap.exe"

if (-not (Get-Command go -ErrorAction SilentlyContinue)) {
  throw "Go is required to build the Windows recovery bootstrap. Install the Go toolchain and retry."
}

New-Item -ItemType Directory -Path $outputDirectory -Force | Out-Null
$previousGoos = $env:GOOS
$previousGoarch = $env:GOARCH
$previousCgo = $env:CGO_ENABLED
try {
  $env:GOOS = "windows"
  $env:GOARCH = "amd64"
  $env:CGO_ENABLED = "0"
  Push-Location (Join-Path $repoRoot "bootstrap")
  try {
    & go build -trimpath -buildvcs=false -ldflags "-H=windowsgui" -o $outputPath .
    if ($LASTEXITCODE -ne 0) {
      throw "The Windows recovery bootstrap build failed."
    }
  } finally {
    Pop-Location
  }
} finally {
  $env:GOOS = $previousGoos
  $env:GOARCH = $previousGoarch
  $env:CGO_ENABLED = $previousCgo
}

if (-not (Test-Path -LiteralPath $outputPath -PathType Leaf)) {
  throw "The recovery bootstrap executable was not produced."
}
