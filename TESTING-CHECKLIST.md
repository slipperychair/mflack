# MFLAC! Windows acceptance checklist

Run these checks on Windows 11 after the first successful build. A source-level check is not a substitute for testing against a real audio output device and local music files.

## First launch
- [ ] The application opens without a blank WebView.
- [ ] The MFLAC! icon and version 1.2.0 appear correctly.
- [ ] If `public/intro-mountains.mp4` is present, it plays once and remains on its final frame.
- [ ] Clicking, Enter and Space enter the player.

## Library
- [ ] Import two or more music folders in one operation.
- [ ] Confirm the scanner finds MP3, WAV, FLAC, OGG and M4A test files.
- [ ] Confirm title, artist, album, genre, year, track number and duration where tags exist.
- [ ] Confirm a track with embedded artwork displays its cover in the track list and current-player view.
- [ ] Confirm matching `.lrc` sidecar files are loaded.
- [ ] Restart the application and confirm the library is retained and selected folders are rescanned.
- [ ] Remove or move a test file and rescan; confirm only the missing database entry is removed, not the actual music files.
- [ ] Edit one track's metadata and restart to confirm persistence.
- [ ] Use the search dialog and confirm matching songs appear inside the dialog, not behind it.
- [ ] Open the three-dot menu on a track and test Add to queue, Add to playlist, Edit audio tags and Remove from MFLAC! library.
- [ ] Remove a test track from MFLAC! and confirm the original file remains on disk.
- [ ] In Settings, remove an imported folder and confirm only the library entries/root are removed.

## Playback
- [ ] Test Play, Pause, Resume, Previous, Next, Seek and Volume.
- [ ] Test Shuffle, Repeat All and Repeat One.
- [ ] Test playback speed at each displayed value.
- [ ] Test a long track and confirm the clock and seek bar remain synchronised.
- [ ] Test an unsupported/corrupt file and confirm the app reports an error without closing.
- [ ] Test all target formats with representative files. Codec/profile support can vary.

## Personal organisation
- [ ] Toggle a favourite, restart and confirm it remains favourited.
- [ ] Add tracks to the queue, restart and confirm the queue is restored.
- [ ] Save a queue as a playlist, open the Playlists page and play a playlist track.
- [ ] Delete a test playlist.
- [ ] Export a backup, then restore it and confirm matching local tracks, lyrics and playlists are restored.

## Detached windows
- [ ] Open fullscreen lyrics and confirm it is a separate top-level window that fills the display.
- [ ] Open the mini-player and confirm it has its own visible taskbar entry while open.
- [ ] Confirm its controls operate the same audio session as the main window.
- [ ] Drag the mini-player using the album-art or track-information area. Confirm it moves and does not remain centred.
- [ ] Close and reopen the mini-player. Confirm its last screen position is restored.
- [ ] Leave the mini-player open for several minutes. Confirm its progress advances smoothly and the interface remains responsive.
- [ ] Hide the mini-player and confirm playback continues.
- [ ] Close the main application during playback and confirm audio stops and the detached windows close.
- [ ] Keep fullscreen lyrics open during playback. Confirm exactly one current LRC line is shown at a time; no past or upcoming lines are visible.
- [ ] Confirm each new lyric line fades in smoothly.
- [ ] Press Escape and confirm the lyrics window hides; reopen it from the main player.
- [ ] Load plain-text lyrics and confirm the window explains that timestamps are required for synchronized single-line display.

## Performance and distribution
- [ ] Confirm `EBUSY` watcher messages for locked files under `src-tauri\target` no longer appear during `tauri dev`.
- [ ] Test with at least 1,000 tracks.
- [ ] Check idle CPU and memory usage on the 4 GB laptop.
- [ ] While testing a stutter, capture the terminal output. `MFLAC decoder buffer underruns` indicates decoder starvation; `MFLAC audio output error` indicates an output-device/driver error. If neither appears, keep the full log for further diagnosis.
- [ ] Confirm the intro video stops when entering the player.
- [ ] Install from the generated installer, launch from Start Menu, uninstall, and confirm the uninstaller works.
- [ ] Complete `CREDITS-CONFIG.json` and verify all third-party asset licences before public distribution.
