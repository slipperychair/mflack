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

Write-Host '[2/4] Staging the executable, manifest, and MFLAC app icon...' -ForegroundColor Cyan
Copy-Item -LiteralPath $exe -Destination (Join-Path $stageDir 'astra-lyrics.exe') -Force
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'store\Package.appxmanifest') -Destination (Join-Path $stageDir 'Package.appxmanifest') -Force

$iconDir = Join-Path $PSScriptRoot 'src-tauri\icons'
$sourceIcon = Join-Path $iconDir 'icon.png'
if (-not (Test-Path $sourceIcon)) {
    throw "Required MFLAC app icon is missing: $sourceIcon"
}
Copy-Item -LiteralPath $sourceIcon -Destination (Join-Path $assetsDir 'icon.png') -Force

$certPath = Join-Path $PSScriptRoot 'devcert.pfx'
$certPassword = 'password'
$encodedCertificate = $env:MFLAC_SIGNING_CERT_BASE64
$secretCertificatePassword = $env:MFLAC_SIGNING_CERT_PASSWORD

Write-Host '[3/4] Preparing the MSIX signing certificate...' -ForegroundColor Cyan
if (-not [string]::IsNullOrWhiteSpace($encodedCertificate) -or -not [string]::IsNullOrWhiteSpace($secretCertificatePassword)) {
    if ([string]::IsNullOrWhiteSpace($encodedCertificate) -or [string]::IsNullOrWhiteSpace($secretCertificatePassword)) {
        throw 'Both MFLAC_SIGNING_CERT_BASE64 and MFLAC_SIGNING_CERT_PASSWORD must be configured together.'
    }

    try {
        $pfxBytes = [Convert]::FromBase64String($encodedCertificate)
        [System.IO.File]::WriteAllBytes($certPath, $pfxBytes)
    }
    catch {
        throw "MFLAC_SIGNING_CERT_BASE64 is not valid Base64: $($_.Exception.Message)"
    }

    $certPassword = $secretCertificatePassword
    Write-Host 'Using the persistent signing certificate supplied through the build environment.' -ForegroundColor Green
}
else {
    Write-Warning 'No persistent signing-certificate secrets were supplied. This build will use a local/temporary development certificate.'
    Invoke-Checked -Command 'winapp' -Arguments @('cert', 'generate', '--manifest', (Join-Path $PSScriptRoot 'store\Package.appxmanifest'), '--output', $certPath, '--if-exists', 'skip') -FailureMessage 'Could not create the local MSIX development certificate.'
}

if (-not (Test-Path $certPath)) {
    throw "Signing certificate was not created: $certPath"
}

Write-Host '[4/4] Packaging and signing the local-test MSIX...' -ForegroundColor Cyan
Invoke-Checked -Command 'winapp' -Arguments @('pack', $stageDir, '--cert', $certPath, '--cert-password', $certPassword) -FailureMessage 'MSIX packaging failed.'

Write-Host ''
Write-Host 'MSIX packaging completed. Locate the generated .msix file in the repository root.' -ForegroundColor Green
Write-Host 'This development-signed package is for local testing only, not Store submission.' -ForegroundColor Yellow
