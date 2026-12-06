# MFLAC! 1.2.0 — Windows desktop music player

MFLAC! is an offline-first local music player built with Tauri 2, Rust, Vite, vanilla JavaScript and SQLite. It does not provide streaming, accounts, cloud synchronisation or online lyric retrieval.

## Project layout

- `src/` — main interface, local lyrics window and floating mini-player
- `src-tauri/` — Rust commands, audio engine, SQLite database, Tauri windows and installer configuration
- `public/intro-mountains.mp4` — optional creator-supplied intro video; the original video was not present in the source archive used for this update
- `CREDITS-CONFIG.json` — creator and third-party asset credit details to complete before public distribution

## Windows development

Requirements: Windows 11, Node.js LTS, Rust stable, and Visual Studio C++ Build Tools with the Windows SDK.

From the project root in PowerShell:

```powershell
npm install
npm run tauri dev
```

The first Rust build downloads and compiles the audio dependencies. This may take several minutes. The supplied `src-tauri/Cargo.lock` retains the previously resolved dependency versions; only the application package version has been updated.

To create production installers:

```powershell
npm run tauri build
```

No additional npm packages were added in the 1.0.9 repair. Since the dependency list has not changed, an existing `node_modules` installation can be reused. Run `npm install` from the project root only if npm reports that installed dependencies are missing or out of sync.

Tauri is configured to build Windows installer targets using the application name MFLAC! and version 1.2.0. Test the generated installer and uninstaller on the target Windows machine before distributing it. On the 4 GB development laptop, set `$env:CARGO_BUILD_JOBS="1"` before building to limit parallel Rust compilation.

## Audio and formats

The Rust playback layer uses Rodio with Symphonia decoding and CPAL output. The enabled Symphonia feature set covers the common MP3, FLAC, WAV, OGG and MP4/AAC-family formats. Actual support can still depend on the file's codec/profile and must be verified with the user's test library. Playback, pause/resume, seeking, volume and playback-speed commands are implemented through one shared Rust engine. The floating mini-player uses that same engine; it does not create a second audio player.

## Library and storage

The folder scanner stores its SQLite database under the operating system's MFLAC application-data directory. Multiple roots can be added by selecting more than one folder. Previously selected roots are rescanned when the app starts. Missing files are removed from the library database without deleting the music files. Embedded artwork is fetched on demand for the current track and visible playlist rows rather than loading all artwork at startup. Matching sidecar `.lrc` files are imported locally.

The database includes track metadata, favourites, play counts, lyrics, playlists, library roots and app settings. Existing databases are upgraded with additive migrations; the migration does not intentionally erase the existing library.

## Lyrics and mini-player

The fullscreen lyrics window is a separate, on-demand native window. It displays only the currently active timestamped LRC line, with a restrained fade/blur transition; it never displays already-played or upcoming lines. Plain-text lyrics are marked as unsynchronized because they do not contain timing data. Lyrics remain local. The floating mini-player shares the main Rust audio engine and displays the current track, artwork, progress and transport controls. It is a taskbar-visible top-level window and remains on top while open.

## Backup and restore

The Settings panel exports a JSON backup of library metadata, favourites, lyrics, playlists and selected preferences. Music files are excluded. Restore applies metadata to tracks whose original paths are still present in the library and restores playlist membership for tracks that exist locally.

## Known limitations in this build

This update establishes the Rust audio engine, persistent library foundation, local artwork loading, favourites, basic playlists, queue, local lyrics, settings, backup/restore, and detached mini-player. The full specification is larger than this first integrated build. A parametric multi-band equalizer, audio balance/output-device selection, crossfade, automatic filesystem watcher, full playlist editing/reordering, configurable global shortcuts, full panel-state management, advanced visualiser/effects and complete credits/social-link integration are not yet implemented. Do not treat those items as complete.

The supplied source archive did not contain `intro-mountains.mp4`. Restore the original video to `public/intro-mountains.mp4` to enable the intended cinematic opening. Without it, the app should still load, but the video background will be absent.

## Credits and licences

Complete `CREDITS-CONFIG.json` with the creator's chosen public display name and profile URLs before publishing. Review and include third-party asset credits and licences. Rodio's default Symphonia decoder backend includes MPL-2.0-licensed components; review dependency licences before distributing binaries.
