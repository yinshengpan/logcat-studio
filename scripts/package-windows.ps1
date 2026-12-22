# Windows packaging script: builds NSIS installer and archives portable ZIP with portable.flag and bundled platform-tools.
# Kept ASCII-only so Windows PowerShell 5.1 parses cleanly without a UTF-8 BOM.
$ErrorActionPreference = "Stop"

$RootDir = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $RootDir

# Fail-fast: validate manifest version alignment and bundled platform-tools before building.
pnpm version:check
if ($LASTEXITCODE -ne 0) {
  throw "pnpm version:check failed with exit code $LASTEXITCODE"
}

$WinPt = Join-Path $RootDir "src-tauri/resources/platform-tools/windows"
if (-not (Test-Path $WinPt)) {
  throw "Missing bundled platform-tools directory: $WinPt"
}
foreach ($RequiredFile in @("adb.exe", "AdbWinApi.dll", "AdbWinUsbApi.dll")) {
  if (-not (Test-Path (Join-Path $WinPt $RequiredFile))) {
    throw "Missing required platform-tools file: $(Join-Path $WinPt $RequiredFile)"
  }
}

$ReleasesDir = Join-Path $RootDir "releases"
$ReleaseOut = Join-Path $RootDir "src-tauri/target/release"
$NsisDir = Join-Path $ReleaseOut "bundle/nsis"
$PortableStage = Join-Path $ReleaseOut "portable-stage"
$Version = (Get-Content (Join-Path $RootDir "package.json") -Raw -Encoding UTF8 | ConvertFrom-Json).version

Write-Host "Building Logcat Studio v$Version for Windows (NSIS)..."
if (Test-Path $NsisDir) {
  Remove-Item (Join-Path $NsisDir "Logcat Studio_*.exe") -Force -ErrorAction SilentlyContinue
}
pnpm tauri build --bundles nsis
if ($LASTEXITCODE -ne 0) {
  throw "pnpm tauri build failed with exit code $LASTEXITCODE"
}

$NsisInstallers = @(Get-ChildItem -Path $NsisDir -Filter "Logcat Studio_*.exe" -ErrorAction SilentlyContinue)
if ($NsisInstallers.Count -eq 0) {
  throw "No NSIS installer found under $NsisDir"
}

New-Item -ItemType Directory -Path $ReleasesDir -Force | Out-Null
$NsisInstallers | ForEach-Object {
  Copy-Item $_.FullName -Destination (Join-Path $ReleasesDir $_.Name) -Force
  Write-Host "Archived NSIS: $(Join-Path $ReleasesDir $_.Name)"
}

# Build portable ZIP archive.
if (Test-Path $PortableStage) {
  Remove-Item $PortableStage -Recurse -Force
}
New-Item -ItemType Directory -Path $PortableStage -Force | Out-Null
Copy-Item (Join-Path $ReleaseOut "logcat-studio.exe") -Destination $PortableStage -Force
New-Item -ItemType File -Path (Join-Path $PortableStage "portable.flag") -Force | Out-Null
Copy-Item $WinPt -Destination (Join-Path $PortableStage "platform-tools") -Recurse -Force

$Arch = "x64"
if ($NsisInstallers[0].Name -match "_([^_]+)-setup\.exe$") {
  $Arch = $Matches[1]
} elseif ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") {
  $Arch = "arm64"
}
$PortableZip = Join-Path $ReleasesDir "Logcat Studio_${Version}_${Arch}_portable.zip"
if (Test-Path $PortableZip) {
  Remove-Item $PortableZip -Force
}
Compress-Archive -Path (Join-Path $PortableStage "*") -DestinationPath $PortableZip -CompressionLevel Optimal
Remove-Item $PortableStage -Recurse -Force
Write-Host "Archived Portable ZIP: $PortableZip"
