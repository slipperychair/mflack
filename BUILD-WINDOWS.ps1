$ErrorActionPreference = 'Stop'

Write-Host 'MFLAC! 1.0.1 — Windows build' -ForegroundColor Cyan
Write-Host 'Project root: ' (Get-Location).Path

if (-not (Test-Path '.\package.json')) {
    throw 'Run this script from the MFLAC project root (the folder containing package.json).'
}

if (-not (Test-Path '.\node_modules\.bin\vite.cmd')) {
    Write-Host '[1/3] Installing frontend dependencies...' -ForegroundColor Yellow
    npm install
    if ($LASTEXITCODE -ne 0) { throw 'npm install failed.' }
} else {
    Write-Host '[1/3] Frontend dependencies are already installed; skipping npm install.' -ForegroundColor Green
}

Write-Host '[2/3] Building the frontend...' -ForegroundColor Yellow
npm run build
if ($LASTEXITCODE -ne 0) { throw 'Vite frontend build failed.' }

Write-Host '[3/3] Building the Windows desktop application and installers...' -ForegroundColor Yellow
npm run tauri build
if ($LASTEXITCODE -ne 0) { throw 'Tauri/Rust build failed. Review the first Rust error above.' }

Write-Host 'Build complete. Check src-tauri\target\release\bundle for installer outputs.' -ForegroundColor Green
