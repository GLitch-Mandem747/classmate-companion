param(
  [Parameter(Mandatory = $true)]
  [string]$InstallerPath
)

$ErrorActionPreference = "Stop"

$installer = (Resolve-Path -LiteralPath $InstallerPath).Path
$smokeTest = Join-Path $PSScriptRoot "smoke-test-packaged.cjs"
$runnerTemp = $env:RUNNER_TEMP
if (-not $runnerTemp) {
  throw "RUNNER_TEMP must identify the isolated Windows CI workspace."
}

$testRoot = Join-Path $runnerTemp ("classmate-installed-launcher-" + [guid]::NewGuid().ToString("N"))
$installRoot = Join-Path $testRoot "installation"
$profileRoot = Join-Path $testRoot "profile"
$desktopDirectory = [Environment]::GetFolderPath([Environment+SpecialFolder]::DesktopDirectory)
$startMenuDirectory = [Environment]::GetFolderPath([Environment+SpecialFolder]::Programs)
$desktopShortcut = Join-Path $desktopDirectory "Classmate Companion.lnk"
$startMenuShortcut = Join-Path $startMenuDirectory "Classmate Companion.lnk"
$launcher = Join-Path $installRoot "Classmate Companion.exe"
$runtime = Join-Path $installRoot "Classmate Companion Runtime.exe"
$resourceBootstrap = Join-Path $installRoot "resources\Classmate Companion Bootstrap.exe"
$helper = Join-Path $installRoot "resources\updater-helper\main.cjs"
$archive = Join-Path $installRoot "resources\app.asar"
$shortcutsCreated = $false
$originalAppData = $env:APPDATA
$originalLocalAppData = $env:LOCALAPPDATA

if (Test-Path -LiteralPath $testRoot) {
  throw "Refusing to overwrite the existing test directory: $testRoot"
}
foreach ($shortcut in @($desktopShortcut, $startMenuShortcut)) {
  if (Test-Path -LiteralPath $shortcut) {
    throw "Refusing to overwrite an existing user shortcut: $shortcut"
  }
}

function Assert-Shortcut {
  param([string]$Path, [string]$ExpectedTarget)

  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    throw "Expected shortcut was not installed: $Path"
  }
  $shell = New-Object -ComObject WScript.Shell
  $shortcut = $shell.CreateShortcut($Path)
  $actualTarget = [IO.Path]::GetFullPath($shortcut.TargetPath)
  if (-not [string]::Equals($actualTarget, $ExpectedTarget, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Shortcut target mismatch for $Path. Expected '$ExpectedTarget', found '$actualTarget'."
  }
  if (-not [string]::IsNullOrWhiteSpace($shortcut.Arguments)) {
    throw "Shortcut unexpectedly has arguments: $Path ($($shortcut.Arguments))"
  }
  if (-not [string]::IsNullOrWhiteSpace($shortcut.WorkingDirectory)) {
    throw "Shortcut unexpectedly has a working directory: $Path ($($shortcut.WorkingDirectory))"
  }
  Write-Host "Verified shortcut: $Path -> $actualTarget (no arguments; default working directory)"
}

try {
  New-Item -ItemType Directory -Path $testRoot | Out-Null
  Write-Host "Installing as test account $(whoami) into $installRoot"
  $shortcutsCreated = $true
  $install = Start-Process -FilePath $installer -ArgumentList @("/S", "/D=$installRoot") -Wait -PassThru
  if ($install.ExitCode -ne 0) {
    throw "The NSIS installer exited with code $($install.ExitCode)."
  }

  foreach ($requiredPath in @($launcher, $runtime, $resourceBootstrap, $helper, $archive)) {
    if (-not (Test-Path -LiteralPath $requiredPath -PathType Leaf)) {
      throw "The installed application is missing a required file: $requiredPath"
    }
    Write-Host "Verified installed file: $requiredPath"
  }

  $expectedLauncher = [IO.Path]::GetFullPath($launcher)
  Assert-Shortcut -Path $startMenuShortcut -ExpectedTarget $expectedLauncher
  Assert-Shortcut -Path $desktopShortcut -ExpectedTarget $expectedLauncher

  $env:APPDATA = Join-Path $profileRoot "Roaming"
  $env:LOCALAPPDATA = Join-Path $profileRoot "Local"
  New-Item -ItemType Directory -Path $env:APPDATA -Force | Out-Null
  New-Item -ItemType Directory -Path $env:LOCALAPPDATA -Force | Out-Null
  Write-Host "Launching the installed root bootstrap and waiting for renderer readiness."
  & node $smokeTest $launcher
  if ($LASTEXITCODE -ne 0) {
    throw "The installed bootstrap smoke test failed with exit code $LASTEXITCODE."
  }
  Write-Host "Installed launcher smoke test passed."

  if ($env:GITHUB_STEP_SUMMARY) {
    @(
      "### Installed NSIS launcher validation",
      "",
      "- Test account: $(whoami)",
      "- Install root: $installRoot",
      "- Start Menu shortcut: $startMenuShortcut -> $expectedLauncher",
      "- Desktop shortcut: $desktopShortcut -> $expectedLauncher",
      "- Bootstrap launch and renderer readiness: passed",
      "- Legacy-install upgrade: not tested; this job does not provide an isolated legacy installer."
    ) | Add-Content -LiteralPath $env:GITHUB_STEP_SUMMARY
  }
}
finally {
  $env:APPDATA = $originalAppData
  $env:LOCALAPPDATA = $originalLocalAppData

  $ownedExecutables = @(
    [IO.Path]::GetFullPath($launcher),
    [IO.Path]::GetFullPath($runtime)
  )
  Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | ForEach-Object {
    if ($_.ExecutablePath) {
      $processPath = [IO.Path]::GetFullPath($_.ExecutablePath)
      if ($ownedExecutables -contains $processPath) {
        Stop-Process -Id ([int]$_.ProcessId) -Force -ErrorAction SilentlyContinue
      }
    }
  }

  if ($shortcutsCreated) {
    foreach ($shortcut in @($desktopShortcut, $startMenuShortcut)) {
      if (Test-Path -LiteralPath $shortcut) {
        Remove-Item -LiteralPath $shortcut -Force
      }
    }
  }
  if (Test-Path -LiteralPath $testRoot) {
    Remove-Item -LiteralPath $testRoot -Recurse -Force
  }
}
