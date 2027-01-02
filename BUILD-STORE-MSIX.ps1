$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

function Invoke-Checked {
    param(
        [Parameter(Mandatory = $true)][string]$Command,
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [Parameter(Mandatory = $true)][string]$FailureMessage
    )

    & $Command @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw $FailureMessage
    }
}

if (-not (Test-Path '.\package.json')) {
    throw 'Run this script from the MFLAC! repository root.'
}

if (-not (Get-Command 'winapp' -ErrorAction SilentlyContinue)) {
    throw 'The Microsoft WinApp CLI is required. Install it with: winget install Microsoft.winappcli --source winget'
}

Write-Host '[1/4] Building MFLAC! with the existing Tauri release configuration...' -ForegroundColor Cyan
Invoke-Checked -Command 'npm' -Arguments @('run', 'tauri', '--', 'build') -FailureMessage 'Tauri release build failed.'

$exe = Join-Path $PSScriptRoot 'src-tauri\target\release\astra-lyrics.exe'
if (-not (Test-Path $exe)) {
    throw "Expected Tauri executable was not produced: $exe"
}

$stageDir = Join-Path $PSScriptRoot 'src-tauri\target\store-msix-stage'
$assetsDir = Join-Path $stageDir 'Assets'
New-Item -ItemType Directory -Force -Path $assetsDir | Out-Null

Write-Host '[2/4] Staging the executable, manifest, and Store logos...' -ForegroundColor Cyan
Copy-Item -LiteralPath $exe -Destination (Join-Path $stageDir 'astra-lyrics.exe') -Force
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'store\Package.appxmanifest') -Destination (Join-Path $stageDir 'Package.appxmanifest') -Force

$iconDir = Join-Path $PSScriptRoot 'src-tauri\icons'
foreach ($asset in @('StoreLogo.png', 'Square150x150Logo.png', 'Square44x44Logo.png')) {
    $source = Join-Path $iconDir $asset
    if (-not (Test-Path $source)) {
        throw "Required Store logo is missing: $source"
    }
    Copy-Item -LiteralPath $source -Destination (Join-Path $assetsDir $asset) -Force
}

Write-Host '[3/4] Creating or reusing a local development signing certificate...' -ForegroundColor Cyan
Invoke-Checked -Command 'winapp' -Arguments @('cert', 'generate', '--manifest', (Join-Path $PSScriptRoot 'store\\Package.appxmanifest'), '--output', (Join-Path $PSScriptRoot 'devcert.pfx'), '--if-exists', 'skip') -FailureMessage 'Could not create the local MSIX development certificate.'

Write-Host '[4/4] Packaging and signing the local-test MSIX...' -ForegroundColor Cyan
Invoke-Checked -Command 'winapp' -Arguments @('pack', $stageDir, '--cert', (Join-Path $PSScriptRoot 'devcert.pfx')) -FailureMessage 'MSIX packaging failed.'

Write-Host ''
Write-Host 'MSIX packaging completed. Locate the generated .msix file in the repository root.' -ForegroundColor Green
Write-Host 'This development-signed package is for local testing only, not Store submission.' -ForegroundColor Yellow
