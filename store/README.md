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

The script builds the current Tauri release, stages `astra-lyrics.exe` with the MSIX manifest and MFLAC! app icon, and packages a test MSIX. If the persistent-certificate environment variables are absent, it creates or reuses the local `devcert.pfx` file.

## Keep the GitHub Actions signing certificate consistent

GitHub-hosted runners are temporary, so a certificate generated during a workflow run disappears when that runner is discarded. To make manually dispatched GitHub Actions builds use the same development signer, create one persistent PFX locally and store it only as GitHub Actions secrets.

1. On a trusted Windows development machine, create a PFX and matching public CER. Use a unique password rather than the WinApp CLI default:

   ```powershell
   winapp cert generate --manifest .\store\Package.appxmanifest --output "$HOME\MFLAC-Store-Development.pfx" --password "<choose-a-strong-unique-password>" --export-cer
   ```

2. Trust the public certificate on each test PC (including your own) from an elevated PowerShell window:

   ```powershell
   Import-Certificate -FilePath "$HOME\MFLAC-Store-Development.cer" -CertStoreLocation "Cert:\LocalMachine\TrustedPeople"
   ```

3. Convert the PFX to one Base64 line without printing or sharing the private key:

   ```powershell
   [Convert]::ToBase64String([IO.File]::ReadAllBytes("$HOME\MFLAC-Store-Development.pfx")) | Set-Clipboard
   ```

4. In the GitHub repository, open **Settings → Secrets and variables → Actions → New repository secret**. Create these two secrets:
   - `MFLAC_SIGNING_CERT_BASE64`: paste the clipboard contents.
   - `MFLAC_SIGNING_CERT_PASSWORD`: enter the exact PFX password chosen in step 1.

5. Trigger the **Microsoft Store MSIX build** workflow using **Run workflow**. Manually dispatched builds use the persistent certificate. Pull-request builds intentionally do not receive signing secrets and use a temporary development certificate instead.

Never commit, upload as a normal workflow artifact, or paste the PFX/private key or its password into an issue, pull request, chat, or repository file. The public CER is safe to distribute to test machines that need to trust the development signer.

If the PFX is replaced, the signer thumbprint changes and test machines must trust the matching new CER. Keep the PFX and password backed up securely; GitHub secrets are not a backup.

## Before submitting to Microsoft Store

`Package.appxmanifest` currently contains a **development-only package identity**. After the app is reserved in Partner Center, replace the manifest's `Identity Name` and `Identity Publisher` with the exact values assigned by Partner Center. Increment the four-part package `Version` for each Store submission. The Store signs the submitted MSIX; the local self-signed development certificate is only for installing and testing the package locally.

The package uses the full-trust desktop model (`runFullTrust`) because MFLAC! is a native Tauri desktop app that reads and writes user-selected local music files. Do not add broad file-system access as a shortcut. Test folder import, restart/rescan, playback, metadata editing, lyrics, mini-player, floating lyrics, media keys, uninstall/reinstall, and upgrade behavior on a clean Windows installation before submission.

## Distribution remains separate

- GitHub releases continue using the existing Tauri MSI/NSIS build outputs.
- Microsoft Store submission uses the separately generated MSIX.
- Do not merge this branch into `main` until the MSIX has been built, installed, and functionally tested.
