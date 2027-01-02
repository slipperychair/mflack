# Microsoft Store MSIX preparation

This folder contains a separate MSIX packaging path for Microsoft Store evaluation. It does not replace or alter the existing Tauri MSI/NSIS outputs used for GitHub distribution.

## Requirements

- Windows 10/11 x64 build environment with the existing MFLAC! Tauri prerequisites.
- Node.js and the Rust MSVC toolchain.
- Microsoft WinApp CLI: `winget install Microsoft.winappcli --source winget`.

## Build a local test package

From the repository root, run:

```powershell
npm install
npm run build:store:msix
```

The script builds the current Tauri release, stages the resulting `astra-lyrics.exe` with the MSIX manifest and existing Store logo assets, creates/reuses a local development certificate, and packages a test MSIX.

The generated staging directory is under `src-tauri/target/`, which is already ignored by Git. The local certificate and generated MSIX are not intended to be committed.

## Before submitting to Microsoft Store

`Package.appxmanifest` currently contains a **development-only package identity**. After the app is reserved in Partner Center, replace the manifest's `Identity Name` and `Identity Publisher` with the exact values assigned by Partner Center. Increment the four-part package `Version` for each Store submission. The Store signs the submitted MSIX; the local self-signed development certificate is only for installing and testing the package locally.

The package uses the full-trust desktop model (`runFullTrust`) because MFLAC! is a native Tauri desktop app that reads and writes user-selected local music files. Do not add broad file-system access as a shortcut. Test folder import, restart/rescan, playback, metadata editing, lyrics, mini-player, floating lyrics, media keys, uninstall/reinstall, and upgrade behavior on a clean Windows installation before submission.

## Distribution remains separate

- GitHub releases continue using the existing Tauri MSI/NSIS build outputs.
- Microsoft Store submission uses the separately generated MSIX.
- Do not merge this branch into `main` until the MSIX has been built, installed, and functionally tested.
