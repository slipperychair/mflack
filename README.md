\# MFLAC! 1.2.2 — Offline Desktop Music Player



MFLAC! is a lightweight, offline-first desktop music player built with \*\*Rust, Tauri 2, Vite and vanilla JavaScript\*\*. It is designed for managing and playing a local music collection through a dark, cinematic interface.



MFLAC! does not provide music streaming, user accounts, cloud synchronisation or online lyric retrieval.



\## Features



\- Local music library with folder scanning and persistent storage

\- Audio playback using a shared Rust audio engine

\- Support for MP3, FLAC, WAV, OGG and MP4/AAC-family formats

\- Local lyrics support, including embedded lyrics and `.lrc` files

\- Separate fullscreen lyrics window

\- Floating mini-player with playback controls and artwork

\- Playlists, favourites, playback queue and track metadata

\- Album artwork loading

\- Persistent settings and JSON backup/restore

\- Dark interface with dynamic album-art-driven styling



\## Technology Stack



\- \*\*Rust\*\* — audio engine and native application functionality

\- \*\*Tauri 2\*\* — desktop application framework

\- \*\*Vite\*\* — frontend development and build tooling

\- \*\*JavaScript, HTML and CSS\*\* — application interface

\- \*\*SQLite\*\* — persistent library and application data



\## Project Structure



\- `src/` — main interface, lyrics window and mini-player

\- `src-tauri/` — Rust source, Tauri configuration, database and native functionality

\- `public/` — static assets, including the intro video

\- `CREDITS-CONFIG.json` — creator and third-party asset credit configuration



\## Requirements



For Windows development:



\- Windows 10 or Windows 11

\- Node.js LTS

\- Rust stable toolchain

\- Microsoft Visual Studio C++ Build Tools

\- Windows SDK



\## Running Locally



Clone the repository:



```powershell

git clone https://github.com/slipperychair/mflack.git

cd mflack

```



Install dependencies:



```powershell

npm install

```



Start the development application:



```powershell

npm run tauri dev

```



The first Rust build may take several minutes because dependencies need to be downloaded and compiled.



\## Building for Windows



Run:



```powershell

npm run tauri build

```



Tauri generates the configured Windows installer packages in the build output directory under:



`src-tauri/target/release/bundle/`



On computers with limited RAM, setting the Rust build job limit can help:



```powershell

$env:CARGO\_BUILD\_JOBS="1"

```



Test the generated installer and uninstaller before distributing a release.



\## Library and Storage



MFLAC! stores its music-library database in the operating system's application-data directory.



The database stores track metadata, favourites, play counts, lyrics, playlists, library roots and application settings.



Music files remain in their original folders. Removing a missing track from the library database does not delete the original music file.



The application also supports JSON backup and restore for library metadata and selected preferences. Music files themselves are not included in backups.



\## Lyrics and Mini-player



The fullscreen lyrics window is a separate native application window that displays the active timestamped LRC line.



Plain-text lyrics without timestamps are treated as unsynchronized lyrics.



The floating mini-player shares the main application's Rust audio engine rather than creating a separate playback instance.



\## Known Limitations



The following features are not currently implemented:



\- Parametric multi-band equalizer

\- Audio balance and output-device selection

\- Crossfade

\- Automatic filesystem watcher

\- Full playlist editing and reordering

\- Configurable global keyboard shortcuts

\- Complete panel-state management

\- Advanced visualiser and audio effects

\- Complete credits and social-link integration



These are potential future improvements and should not be considered available features in version 1.2.2.



\## Credits and Licences



Creator information and third-party asset credits are managed through `CREDITS-CONFIG.json`.



Before distributing public releases, complete the creator information and review the licences of third-party assets and dependencies.



Some components of the audio decoding dependency stack have their own licence obligations. Review the dependency licences before distributing binaries.



\## Project Status



MFLAC! is an actively developed personal software project. Contributions, suggestions and bug reports are welcome.

