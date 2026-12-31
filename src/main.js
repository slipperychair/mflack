import "./styles.css";
import "./polish.css";

const windowMode = new URLSearchParams(window.location.search).get("window");
if (windowMode === "lyrics") {
  import("./lyrics-window.js");
} else if (windowMode === "mini") {
  import("./mini-player.js");
} else {
/* MFLAC! desktop frontend. Audio playback is routed through the Rust worker in Tauri. */

const state = {
  tracks: [],
  current: 0,
  page: "Listen",
  playing: false,
  lyricsOpen: false,
  elapsed: 0,
  duration: 0,
  shuffle: false,
  repeat: "off",
  audio: new Audio(),
  objectUrls: new Map(),
  queue: [],
  viewTrackIndices: null,
  lowPower: true,
  accent: "#c9b99e",
  sortKey: "name",
  sortDir: "asc",
  nativeAudio: Boolean(window.__TAURI__?.core?.invoke),
};
const artworkCache = new Map(); // track path -> { large, thumb } (small re-encoded covers, never the originals)
const selectedTrackPaths = new Set();
let selectionMode = false;
let selectionAnchorIndex = null;
// ── Artwork memory management ────────────────────────────────────────────────
// Embedded covers are often 1-3 MB (1400-3000 px). Using them directly for 44 px list rows and
// small panels meant WebView2 decoded every one at full resolution (8-36 MB each) and kept
// several copies of the multi-megabyte data URL (JS cache + DOM style + CSS value).
// Every cover is now decoded ONCE at reduced size and re-encoded into two small JPEGs:
//   large (720 px, now-playing / hero / lyrics) and thumb (96 px, track rows and mini-player).
// The original is discarded immediately.
const ART_LARGE_SIDE = 720;
const ART_THUMB_SIDE = 96;
const ARTWORK_CACHE_MAX_CHARS = 12_000_000;
let artworkCacheChars = 0;
const artworkInflight = new Map();
let artworkJobs = Promise.resolve();

function artworkEntrySize(entry) { return (entry?.large?.length || 0) + (entry?.thumb?.length || 0); }
function rememberArtwork(path, entry) {
  if (!path || !entry) return;
  if (artworkCache.has(path)) { artworkCacheChars -= artworkEntrySize(artworkCache.get(path)); artworkCache.delete(path); }
  artworkCache.set(path, entry);
  artworkCacheChars += artworkEntrySize(entry);
  while ((artworkCacheChars > ARTWORK_CACHE_MAX_CHARS || artworkCache.size > 160) && artworkCache.size > 1) {
    const oldest = artworkCache.keys().next().value;
    artworkCacheChars -= artworkEntrySize(artworkCache.get(oldest));
    artworkCache.delete(oldest);
  }
}
function dataUrlToBlob(dataUrl) {
  const comma = dataUrl.indexOf(",");
  if (!dataUrl.startsWith("data:") || comma < 0) return null;
  const mime = dataUrl.slice(5, dataUrl.indexOf(";")) || "image/jpeg";
  const binary = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type: mime });
}
// Jobs run one at a time so a screenful of thumbnails cannot decode many large images at once.
function queueArtworkJob(job) {
  const run = artworkJobs.then(job, job);
  artworkJobs = run.catch(() => {});
  return run;
}
async function buildArtRenditions(dataUrl) {
  const blob = dataUrlToBlob(dataUrl);
  if (!blob || typeof createImageBitmap !== "function") return { large: dataUrl, thumb: dataUrl };
  // resizeWidth makes the decoder produce a reduced-size bitmap instead of the full image.
  const bitmap = await createImageBitmap(blob, { resizeWidth: ART_LARGE_SIDE, resizeQuality: "medium" });
  try {
    const side = Math.min(bitmap.width, bitmap.height);
    const sx = (bitmap.width - side) / 2;
    const sy = (bitmap.height - side) / 2;
    const encode = (size, quality) => {
      const target = Math.max(1, Math.min(size, side));
      const canvas = document.createElement("canvas");
      canvas.width = target; canvas.height = target;
      const context = canvas.getContext("2d");
      context.fillStyle = "#101010";
      context.fillRect(0, 0, target, target);
      context.drawImage(bitmap, sx, sy, side, side, 0, 0, target, target);
      const url = canvas.toDataURL("image/jpeg", quality);
      canvas.width = 0; canvas.height = 0; // release the backing store right away
      return url;
    };
    return { large: encode(ART_LARGE_SIDE, 0.88), thumb: encode(ART_THUMB_SIDE, 0.8) };
  } finally {
    bitmap.close();
  }
}
// Single entry point for cover art: cache -> backend -> reduced renditions.
function fetchArtwork(path) {
  const cached = artworkCache.get(path);
  if (cached) return Promise.resolve(cached);
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke || !path) return Promise.resolve(null);
  if (artworkInflight.has(path)) return artworkInflight.get(path);
  const promise = (async () => {
    const raw = await invoke("get_track_art", { trackPath: path });
    if (typeof raw !== "string" || !raw) return null;
    const entry = await queueArtworkJob(() => buildArtRenditions(raw));
    rememberArtwork(path, entry);
    return entry;
  })().finally(() => artworkInflight.delete(path));
  artworkInflight.set(path, promise);
  return promise;
}
let artworkObserver = null;
let nativePollTimer = null;
let nativePollInterval = 0;
let mainWindowBackgroundMode = false;
let lastPublishedTrack = "";
let lastPublishedArt = "";
let lastPositionSave = 0;
let mainSeekDragging = false;
let lastSyncedTrackIndex = -1;

const app = document.querySelector("#app");
const deviceMemory = Number(navigator.deviceMemory || 0);
const cpuThreads = Number(navigator.hardwareConcurrency || 0);
const detectedLowPower = (deviceMemory > 0 && deviceMemory <= 4) || (cpuThreads > 0 && cpuThreads <= 4);
if (state.lowPower || detectedLowPower) {
  document.documentElement.classList.add("reduced-effects");
}

app.innerHTML = `
  <main class="app-shell">
    <header class="topbar">
      <nav class="primary-nav" aria-label="Main navigation">
        <button class="nav-item active" data-page="Listen">Listen</button>
        <button class="nav-item" data-page="Library">Library</button>
        <button class="nav-item" data-page="Albums">Albums</button>
        <button class="nav-item" data-page="Playlists">Playlists</button>
        <button class="nav-item" data-page="Favourites">Favourites</button>
        <button class="nav-item" data-page="Recently Added">Recently Added</button>
      </nav>
      <div class="topbar-actions">
        <button class="icon-button search-trigger" id="search-trigger" aria-label="Search"><svg viewBox="0 0 24 24"><circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 5 5"/></svg></button>
        <button class="import-button" id="queue-trigger">Queue</button>
        <button class="import-button" id="mini-player-trigger">Mini player</button>
        <button class="icon-button" id="settings-trigger" aria-label="Settings">⚙</button>
        <button class="import-button" id="import-button"><span>＋</span> Import music</button>
        <input id="file-input" type="file" accept="audio/*,.flac,.mp3,.wav,.ogg,.m4a" multiple hidden />
      </div>
    </header>

    <section class="welcome-view" id="welcome-view" aria-label="MFLAC introduction">
      <video class="intro-video" id="intro-video" autoplay muted playsinline preload="auto" aria-hidden="true">
        <source src="/intro-mountains.mp4" type="video/mp4" />
      </video>
      <div class="intro-video-shade" aria-hidden="true"></div>
      <div class="intro-brand">
        <h1 class="intro-brand-title">MFLAC!</h1>
        <p class="intro-enter-prompt">CLICK ANYWHERE TO START PLAYING</p>
      </div>
      <button class="intro-credits" id="credits-link" type="button">CREDITS</button>
    </section>

    <section class="workspace" id="workspace" aria-hidden="true">
      <div class="workspace-heading">
        <div>
          <span class="eyebrow" id="page-eyebrow"><i></i> YOUR COLLECTION</span>
          <h1 id="page-title">A softer kind of <em>focus.</em></h1>
        </div>
        <div class="heading-right"><span id="collection-count">06 TRACKS</span><button class="round-button" id="view-toggle" aria-label="Toggle compact view">⌗</button></div>
      </div>

      <div class="content-grid">
        <section class="collection-column">
          <div class="feature-card" id="feature-card">
            <div class="feature-image" id="feature-image"></div>
            <div class="feature-shade"></div>
            <div class="feature-content">
              <span class="feature-kicker">PICK UP WHERE YOU LEFT OFF</span>
              <h2 id="feature-title">Open Eye<br><em>Signal.</em></h2>
              <div class="feature-bottom"><span id="feature-artist">JON HOPKINS · IMMUNITY</span><button id="feature-play" aria-label="Play featured track">▶</button></div>
            </div>
          </div>

          <div class="section-heading">
            <div><span class="eyebrow">MADE OF MOMENTS</span><h2 id="list-heading">Recently played</h2></div>
            <div class="heading-actions"><div class="sort-control" id="sort-control"><label for="sort-key">Sort by</label><select id="sort-key" aria-label="Sort tracks by"><option value="name">Name</option><option value="artist">Artist</option><option value="playCount">Play count</option><option value="modified">Modified time</option><option value="added">Date added</option></select><button type="button" id="sort-dir" aria-label="Toggle sort direction" title="Toggle ascending / descending">↑</button></div><button class="text-button" id="selection-mode-toggle" type="button" aria-pressed="false">Select</button><button class="text-button" id="playlist-add" hidden>Add tracks / folder ＋</button><button class="text-button" id="see-all">See all <span>↗</span></button></div>
          </div>
          <div class="multi-select-toolbar" id="multi-select-toolbar" hidden>
            <span class="multi-select-count" id="multi-select-count">0 selected</span>
            <button type="button" id="multi-select-all">Select visible</button>
            <button type="button" id="multi-play">Play first</button>
            <button type="button" id="multi-queue">Add to queue</button>
            <button type="button" id="multi-playlist">Add to playlist</button>
            <button type="button" id="multi-favorite">Favourite</button>
            <button type="button" id="multi-remove" class="danger">Remove</button>
            <button type="button" id="multi-clear">Clear</button>
          </div>
          <div class="track-list" id="track-list"></div>
        </section>

        <aside class="now-column">
          <div class="now-topline"><span class="eyebrow">NOW PLAYING</span><button class="icon-button" id="expand-player" aria-label="Open immersive player"><svg viewBox="0 0 24 24"><path d="M8 4H4v4M16 4h4v4M4 16v4h4M20 16v4h-4"/></svg></button></div>
          <div class="now-art-wrap">
            <div class="now-art" id="now-art"></div>
            <div class="art-reflection" id="art-reflection"></div>
          </div>
          <div class="now-track-info"><div><h2 id="now-title">Open Eye Signal</h2><p id="now-artist">Jon Hopkins</p></div><button class="icon-button heart-button" id="favorite-button" aria-label="Add to favourites">♡</button></div>
          <div class="lyric-preview" id="lyric-preview">
            <span class="eyebrow">LYRICS</span>
            <p class="lyric-muted" id="lyric-before" hidden></p>
            <p class="lyric-active" id="lyric-current">No local lyrics available for this track.</p>
            <p class="lyric-muted" id="lyric-after" hidden></p>
          </div>
          <button class="lyrics-open" id="lyrics-toggle">Open lyrics <span>↗</span></button>
        </aside>
      </div>
    </section>

    <footer class="player-bar" id="player-bar">
      <div class="bar-track">
        <div class="bar-art" id="bar-art"></div>
        <div class="bar-copy"><strong id="bar-title">Open Eye Signal</strong><span id="bar-artist">Jon Hopkins</span></div>
        <button class="bar-fav" id="bar-favorite" aria-label="Favourite">♡</button>
      </div>
      <div class="bar-controls">
        <div class="control-row">
          <button class="control-button" id="shuffle-button" aria-label="Shuffle">⤨</button>
          <button class="control-button" id="previous-button" aria-label="Previous track">|◀</button>
          <button class="play-button" id="play-button" aria-label="Play">▶</button>
          <button class="control-button" id="next-button" aria-label="Next track">▶|</button>
          <button class="control-button" id="repeat-button" aria-label="Repeat all songs" title="Repeat all songs" aria-pressed="false">↻</button>
          <button class="control-button" id="repeat-one-button" aria-label="Repeat current song" title="Repeat current song" aria-pressed="false">↻¹</button>
        </div>
        <div class="progress-row"><span id="elapsed-time">0:00</span><input id="seek" type="range" min="0" max="100" value="0" aria-label="Seek through track"><span id="total-time">7:48</span></div>
      </div>
      <div class="bar-extras"><button class="icon-button" id="volume-button" aria-label="Volume">⌁</button><input id="volume" type="range" min="0" max="1" step="0.01" value="0.8" aria-label="Volume"><button class="lyrics-pill" id="bar-lyrics">Lyrics <span>↗</span></button></div>
    </footer>

    <section class="lyrics-overlay" id="lyrics-overlay" aria-hidden="true">
      <div class="lyrics-backdrop"></div>
      <div class="lyrics-panel">
        <header class="lyrics-header"><div class="lyrics-header-actions"><button class="icon-button" id="close-lyrics" aria-label="Close lyrics">×</button></div></header>
        <div class="lyrics-layout">
          <div class="lyrics-art-column"><div class="lyrics-art" id="lyrics-art"></div><h2 id="lyrics-track-title">Open Eye Signal</h2><p id="lyrics-track-artist">Jon Hopkins</p><span class="lyrics-album" id="lyrics-album">IMMUNITY</span></div>
          <div class="lyrics-lines" id="lyrics-lines">
            <p class="lyric-current lyric-placeholder">Lyrics appear here</p>
          </div>
        </div>
        <div class="lyrics-footer"><span id="lyrics-footer-track">OPEN EYE SIGNAL — JON HOPKINS</span><span>LOCAL LYRICS WHEN AVAILABLE</span></div>
      </div>
    </section>

    <div class="search-overlay" id="search-overlay" aria-hidden="true">
      <div class="search-box"><button id="close-search" aria-label="Close search">×</button><input id="search-input" type="search" placeholder="Search your music…" autocomplete="off" /></div>
      <section class="search-results-panel" aria-label="Search results">
        <div class="search-results-meta" id="search-results-meta" aria-live="polite">Search across your local library.</div>
        <div class="search-results" id="search-results"></div>
      </section>
    </div>
    <section class="utility-overlay" id="settings-overlay" aria-hidden="true">
      <div class="utility-dialog">
        <header><div><span class="eyebrow">MFLAC! / PREFERENCES</span><h2>Settings</h2></div><button class="icon-button" id="settings-close" aria-label="Close settings">×</button></header>
        <div class="settings-grid">
          <label>Accent colour<input id="accent-colour" type="color" value="#c9b99e"></label>
          <label>Playback speed<select id="playback-speed"><option value="0.75">0.75×</option><option value="0.9">0.9×</option><option value="1" selected>1.0×</option><option value="1.1">1.1×</option><option value="1.25">1.25×</option><option value="1.5">1.5×</option></select></label>
          <label class="setting-check"><input id="low-power" type="checkbox" checked> Low Power Mode</label>
          <label class="setting-check"><input id="follow-output" type="checkbox" checked> Follow system audio device (Bluetooth)</label>
          <label class="setting-check"><input id="remember-panels" type="checkbox" checked> Remember panel state</label>
        </div>
        <div class="settings-actions"><button class="import-button" id="manage-folders">Manage imported folders</button><button class="import-button" id="backup-export">Export library backup</button><button class="import-button" id="backup-restore">Restore backup</button><button class="import-button" id="settings-about">About &amp; credits</button><input id="backup-file" type="file" accept="application/json,.json" hidden /></div>
        <div id="library-root-list" class="settings-note" aria-live="polite"></div>
        <p class="settings-note">MFLAC! stores your library, playlists and preferences locally. Music files are never copied into a backup.</p>
      </div>
    </section>
    <section class="utility-overlay" id="queue-overlay" aria-hidden="true">
      <div class="utility-dialog queue-dialog"><header><div><span class="eyebrow">UP NEXT</span><h2>Playback queue</h2></div><button class="icon-button" id="queue-close" aria-label="Close queue">×</button></header><div id="queue-list" class="queue-list"></div><div class="settings-actions"><button class="import-button" id="queue-clear">Clear queue</button><button class="import-button" id="queue-save">Save as playlist</button></div></div>
    </section>
    <section class="utility-overlay" id="about-overlay" aria-hidden="true"><div class="utility-dialog"><header><div><span class="eyebrow">ABOUT THE CREATOR</span><h2>MFLAC!</h2></div><button class="icon-button" id="about-close" aria-label="Close about">×</button></header><p>Created by <strong class="creator-name">slipperychair</strong>.</p><a class="creator-github" href="https://github.com/slipperychair" target="_blank" rel="noopener noreferrer" aria-label="Visit slipperychair on GitHub">GitHub profile <span aria-hidden="true">↗</span></a></div></section>
    <div class="toast" id="toast" role="status"></div>
  </main>
`;

const $ = (selector) => document.querySelector(selector);
const audio = state.audio;
audio.volume = 0.8;
audio.preload = "metadata";
let artworkRequest = 0;

function durationLabel(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}

function currentTrack() {
  return state.tracks[state.current];
}

// Cache parsed local lyrics per track. The right-side preview is independent
// of the detached lyrics window and always follows the selected/playing track.
function previewLyricRows(track) {
  const source = String(track?.lrc || track?.lyrics || "").trim();
  if (!source) return [];
  if (track._previewLyricsSource === source && Array.isArray(track._previewLyricsRows)) {
    return track._previewLyricsRows;
  }

  const rows = [];
  const timestamp = /\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
  for (const raw of source.split(/\r?\n/)) {
    const matches = [...raw.matchAll(timestamp)];
    const text = raw.replace(timestamp, "").trim();
    if (!text || (!matches.length && /^\[[a-z]{1,3}:/i.test(text))) continue;
    if (!matches.length) {
      rows.push({ time: null, text });
      continue;
    }
    for (const match of matches) {
      const fraction = (match[3] || "0").padEnd(3, "0").slice(0, 3);
      rows.push({ time: Number(match[1]) * 60 + Number(match[2]) + Number(fraction) / 1000, text });
    }
  }
  rows.sort((a, b) => {
    if (a.time === null) return 1;
    if (b.time === null) return -1;
    return a.time - b.time;
  });
  track._previewLyricsSource = source;
  track._previewLyricsRows = rows;
  return rows;
}

function updateLyricPreview(track = currentTrack(), elapsed = state.elapsed) {
  const before = $("#lyric-before");
  const current = $("#lyric-current");
  const after = $("#lyric-after");
  if (!before || !current || !after) return;

  if (!track) {
    before.hidden = true;
    after.hidden = true;
    current.textContent = "Choose a track to view its lyrics.";
    return;
  }

  const rows = previewLyricRows(track);
  if (!rows.length) {
    before.hidden = true;
    after.hidden = true;
    current.textContent = "No local lyrics available for this track.";
    current.className = "lyric-active lyric-empty";
    return;
  }

  const hasTimestamps = rows.some((row) => row.time !== null);
  let activeIndex = 0;
  if (hasTimestamps) {
    const position = Math.max(0, Number(elapsed) || 0);
    activeIndex = -1;
    for (let i = 0; i < rows.length; i += 1) {
      if (rows[i].time !== null && rows[i].time <= position) activeIndex = i;
    }
    if (activeIndex < 0) activeIndex = 0;
  }

  const previous = rows[activeIndex - 1];
  const active = rows[activeIndex];
  const next = rows[activeIndex + 1];
  before.textContent = previous?.text || "";
  before.hidden = !previous;
  current.textContent = active?.text || "No local lyrics available for this track.";
  current.className = "lyric-active";
  after.textContent = next?.text || "";
  after.hidden = !next;
}

function trackKey(track) {
  return track.id || `${track.title}::${track.artist}::${track.album || ""}`;
}

let lastLyricsTrack = "";
let lastLyricsText = "";
let lastLyricsCoverKey = "";
function publishLyricsState(forceFull = false) {
  const track = currentTrack();
  const emit = window.__TAURI__?.event?.emit;
  // The detached window only needs updates while it is visible.
  if (!track || !emit || !state.lyricsOpen) return;

  const id = trackKey(track);
  const lyrics = String(track.lrc || track.lyrics || "");
  const payload = {
    trackId: id,
    title: track.title || "Unknown track",
    artist: track.artist || "Unknown artist",
    album: track.album || "",
    tone: track.tone || "#817e76",
    elapsed: state.nativeAudio ? (state.elapsed || 0) : (audio.currentTime || 0),
    duration: state.nativeAudio ? (state.duration || track.durationSeconds || 0) : (audio.duration || 0),
    playing: state.playing,
    updatedAt: Date.now(),
  };

  // Only small pre-scaled covers are sent (never the original art), once per track.
  const covers = track.lyricsCover;
  const coverKey = covers ? `${id}:${track.tone || ""}` : "";
  if (covers && (forceFull || coverKey !== lastLyricsCoverKey)) {
    payload.cover = covers.cover;
    payload.coverBg = covers.bg;
    lastLyricsCoverKey = coverKey;
  } else if (!covers && (forceFull || id !== lastLyricsTrack)) {
    payload.cover = "";
    payload.coverBg = "";
    lastLyricsCoverKey = "";
  }
  if (forceFull || id !== lastLyricsTrack || lyrics !== lastLyricsText) payload.lyrics = lyrics;
  lastLyricsTrack = id;
  lastLyricsText = lyrics;
  emit("mflac:lyrics-state", payload).catch(() => {});
}

function safeText(value = "") {
  return String(value).replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        char
      ],
  );
}

function artStyle(track) {
  return track?.art
    ? `background-image:linear-gradient(145deg,rgba(0,0,0,.04),rgba(0,0,0,.18)),url("${track.art}")`
    : `background:radial-gradient(circle at 32% 28%,${track?.tone || "#a99b83"},#292925 58%,#10100f)`;
}

// Track-list thumbnails stay lightweight. Full embedded artwork is loaded only
// for the currently selected track, not for every item in a large library.
function thumbnailStyle(track) {
  const tone = track?.tone || "#a99b83";
  return `background:radial-gradient(circle at 32% 28%,${tone},#292925 58%,#10100f)`;
}

async function loadTrackThumbnail(track, node) {
  if (!track?.path || !node || node.dataset.loaded === "1" || node.dataset.loaded === "2") return;
  node.dataset.loaded = "1";
  try {
    const entry = await fetchArtwork(track.path);
    if (entry?.thumb) {
      // The row may have scrolled out of view while the cover was being prepared.
      if (node.dataset.loaded !== "1") return;
      node.style.backgroundImage = `linear-gradient(145deg,rgba(0,0,0,.02),rgba(0,0,0,.12)),url("${entry.thumb}")`;
      node.classList.add("has-art");
    } else node.dataset.loaded = "2";
  } catch (error) { node.dataset.loaded = "0"; console.warn("Artwork thumbnail unavailable", error); }
}

function observeTrackThumbnails() {
  artworkObserver?.disconnect();
  const nodes = [...document.querySelectorAll(".track-thumb[data-index]")];
  if ("IntersectionObserver" in window) {
    artworkObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const node = entry.target;
        if (entry.isIntersecting) loadTrackThumbnail(state.tracks[Number(node.dataset.index)], node);
        else if (node.dataset.loaded === "1") { node.style.backgroundImage=""; node.dataset.loaded="0"; }
      }
    }, { root: $("#track-list"), rootMargin: "120px" });
    nodes.forEach((node) => artworkObserver.observe(node));
  } else nodes.slice(0, 30).forEach((node) => loadTrackThumbnail(state.tracks[Number(node.dataset.index)], node));
}

function paintCurrentArtwork(track) {
  if (!track || currentTrack() !== track) return;
  const style = artStyle(track);
  ["#feature-image", "#now-art", "#art-reflection", "#bar-art", "#lyrics-art"].forEach((selector) => {
    const node = $(selector);
    if (node) node.style.cssText = style;
  });
}
function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const delta = max - min;
  let h = 0, s = 0;
  const l = (max + min) / 2;
  if (delta) {
    s = delta / (1 - Math.abs(2 * l - 1));
    switch (max) {
      case r: h = ((g - b) / delta) % 6; break;
      case g: h = (b - r) / delta + 2; break;
      default: h = (r - g) / delta + 4; break;
    }
    h = (h * 60 + 360) % 360;
  }
  return [h, s, l];
}
function hslToHex(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs((h / 60) % 2 - 1));
  const m = l - c / 2;
  let rgb = h < 60 ? [c,x,0] : h < 120 ? [x,c,0] : h < 180 ? [0,c,x] : h < 240 ? [0,x,c] : h < 300 ? [x,0,c] : [c,0,x];
  return `#${rgb.map(v => Math.round((v + m) * 255).toString(16).padStart(2, "0")).join("")}`;
}
// Small cover renditions for the fullscreen lyrics window: a 420px square for the cover card
// and a 40px one that the lyrics window scales up and blurs as its glassy backdrop.
// Together ~25 KB, sent once per track, instead of shipping the multi-MB original.
function buildLyricsCovers(track, image) {
  try {
    const side = Math.min(image.naturalWidth || 0, image.naturalHeight || 0);
    if (!side) return;
    const sx = ((image.naturalWidth || side) - side) / 2;
    const sy = ((image.naturalHeight || side) - side) / 2;
    const render = (size, quality) => {
      const canvas = document.createElement("canvas");
      canvas.width = size; canvas.height = size;
      const context = canvas.getContext("2d");
      if (!context) return "";
      context.drawImage(image, sx, sy, side, side, 0, 0, size, size);
      return canvas.toDataURL("image/jpeg", quality);
    };
    track.lyricsCover = { cover: render(420, 0.86), bg: render(40, 0.7) };
  } catch (error) {
    console.debug("Lyrics cover rendition skipped", error);
  }
}
function extractArtworkAccent(track) {
  if (!track?.art || track.accentExtracted) return;
  track.accentExtracted = true;
  const image = new Image();
  image.onload = () => {
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 24;
      canvas.height = 24;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) return;
      context.drawImage(image, 0, 0, 24, 24);
      const pixels = context.getImageData(0, 0, 24, 24).data;
      const bins = Array.from({ length: 24 }, () => ({ weight: 0, hue: 0, saturation: 0, lightness: 0 }));

      // Sample every fourth pixel; a 24x24 palette pass is deliberately cheap.
      for (let i = 0; i < pixels.length; i += 16) {
        if (pixels[i + 3] < 110) continue;
        const [h, saturation, lightness] = rgbToHsl(pixels[i], pixels[i + 1], pixels[i + 2]);
        if (saturation < 0.18 || lightness < 0.12 || lightness > 0.88) continue;
        const index = Math.min(23, Math.floor(h / 15));
        const weight = saturation * (1 - Math.min(1, Math.abs(lightness - 0.55)));
        const bin = bins[index];
        bin.weight += weight;
        bin.hue += h * weight;
        bin.saturation += saturation * weight;
        bin.lightness += lightness * weight;
      }

      let dominant = bins.reduce((best, bin) => bin.weight > best.weight ? bin : best, bins[0]);
      if (!dominant.weight) {
        // Neutral covers still receive a calm blue-white accent rather than an unreadable grey.
        track.tone = "#8eb8c6";
      } else {
        const hue = dominant.hue / dominant.weight;
        const saturation = Math.min(0.82, Math.max(0.56, dominant.saturation / dominant.weight * 1.2));
        const lightness = Math.min(0.66, Math.max(0.48, dominant.lightness / dominant.weight * 0.9 + 0.08));
        track.tone = hslToHex(hue, saturation, lightness);
      }

      const accent = track.tone;
      document.documentElement.style.setProperty("--accent", accent);
      const [brightHue, brightSaturation, brightLightness] = rgbToHsl(
        parseInt(accent.slice(1, 3), 16),
        parseInt(accent.slice(3, 5), 16),
        parseInt(accent.slice(5, 7), 16),
      );
      document.documentElement.style.setProperty(
        "--accent-bright",
        hslToHex(brightHue, Math.min(0.9, brightSaturation + 0.08), Math.min(0.82, brightLightness + 0.14)),
      );
      document.documentElement.style.setProperty("--accent-halo", `${accent}38`);
      state.accent = accent;
      buildLyricsCovers(track, image);
      paintCurrentArtwork(track);
      publishPlayerState();
      publishLyricsState();
    } catch (error) {
      console.debug("Artwork colour extraction skipped", error);
    }
  };
  image.onerror = () => { track.accentExtracted = true; };
  image.src = track.art;
}

async function loadCurrentArtwork(track = currentTrack()) {
  if (!track?.path || track.artLoaded || track.artLoading) return;
  const request = ++artworkRequest;
  track.artLoading = true;
  try {
    const entry = await fetchArtwork(track.path);
    track.art = entry?.large || "";
    track.artThumb = entry?.thumb || "";
    track.artLoaded = true;
    if (request === artworkRequest && currentTrack() === track) {
      paintCurrentArtwork(track);
      extractArtworkAccent(track);
      publishLyricsState();
      publishPlayerState();
    }
  } catch (error) {
    track.artLoaded = true;
    console.warn("Could not load embedded artwork:", error);
  } finally {
    track.artLoading = false;
  }
}

function showToast(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.add("visible");
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.remove("visible"), 2400);
}

// ── Sorting ──────────────────────────────────────────────────────────────────
const SORT_DEFAULT_DIR = { name: "asc", artist: "asc", playCount: "desc", modified: "desc", added: "desc" };
const SORTABLE_PAGES = new Set(["Listen", "Library", "Favourites"]);
const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
function compareTracks(a, b, key) {
  const text = (value) => String(value || "");
  switch (key) {
    case "artist":
      return collator.compare(text(a.artist), text(b.artist)) || collator.compare(text(a.title), text(b.title));
    case "playCount":
      return (a.playCount || 0) - (b.playCount || 0) || collator.compare(text(a.title), text(b.title));
    case "modified":
      return (a.modifiedAt || 0) - (b.modifiedAt || 0);
    case "added":
      return (a.addedAt || 0) - (b.addedAt || 0);
    default:
      return collator.compare(text(a.title), text(b.title)) || collator.compare(text(a.artist), text(b.artist));
  }
}
function sortEntries(entries, force = false) {
  if (!force && !SORTABLE_PAGES.has(state.page)) return entries;
  const key = state.sortKey || "name";
  const direction = state.sortDir === "desc" ? -1 : 1;
  return [...entries].sort((x, y) => direction * compareTracks(x.track, y.track, key));
}
function syncSortControls() {
  const control = $("#sort-control");
  if (!control) return;
  control.hidden = !SORTABLE_PAGES.has(state.page);
  $("#sort-key").value = state.sortKey || "name";
  const desc = state.sortDir === "desc";
  $("#sort-dir").textContent = desc ? "↓" : "↑";
  $("#sort-dir").setAttribute("aria-label", desc ? "Descending order" : "Ascending order");
}
function applySort(key, direction) {
  state.sortKey = key;
  state.sortDir = direction || SORT_DEFAULT_DIR[key] || "asc";
  syncSortControls();
  renderTracks();
  persistSetting("sortKey", state.sortKey);
  persistSetting("sortDir", state.sortDir);
}

function getVisibleTrackEntries() {
  return sortEntries(getUnsortedTrackEntries());
}
function getUnsortedTrackEntries() {
  return state.viewTrackIndices
    ? state.viewTrackIndices.map(index => ({ track: state.tracks[index], index })).filter(item => item.track)
    : state.page === "Favourites"
      ? state.tracks.map((track, index) => ({ track, index })).filter(({ track }) => track.favorite)
      : state.page === "Recently Added"
        ? state.tracks.map((track, index) => ({ track, index })).sort((a, b) => (b.track.addedAt || 0) - (a.track.addedAt || 0))
        : state.tracks.map((track, index) => ({ track, index }));
}

function syncMultiSelectionUI() {
  const count = selectedTrackPaths.size;
  const toolbar = $("#multi-select-toolbar");
  const toggle = $("#selection-mode-toggle");
  if (toolbar) toolbar.hidden = !selectionMode;
  if ($("#multi-select-count")) $("#multi-select-count").textContent = `${count} selected`;
  if (toggle) {
    toggle.textContent = selectionMode ? "Done" : "Select";
    toggle.setAttribute("aria-pressed", String(selectionMode));
    toggle.classList.toggle("active", selectionMode);
  }
  const chosen = selectedTracks();
  const favoriteButton = $("#multi-favorite");
  if (favoriteButton && chosen.length) favoriteButton.textContent = chosen.every(track => track.favorite) ? "Unfavourite" : "Favourite";
  ["#multi-play", "#multi-queue", "#multi-playlist", "#multi-favorite", "#multi-remove"].forEach(selector => {
    const button = $(selector);
    if (button) button.disabled = count === 0;
  });
  [$("#track-list"), $("#search-results")].forEach(container => {
    if (!container) return;
    container.classList.toggle("multi-select-mode", selectionMode);
    container.querySelectorAll(".track-row-shell[data-track-index]").forEach(shell => {
      const index = Number(shell.dataset.trackIndex);
      const track = state.tracks[index];
      const selected = Boolean(track?.path && selectedTrackPaths.has(track.path));
      shell.classList.toggle("is-multi-selected", selected);
      const button = shell.querySelector(".track-select");
      if (button) {
        button.setAttribute("aria-pressed", String(selected));
        button.setAttribute("aria-label", `${selected ? "Deselect" : "Select"} ${track?.title || "track"}`);
        const mark = button.querySelector("span");
        if (mark) mark.textContent = selected ? "✓" : "";
      }
    });
  });
}

function trackRowMarkup(track, index) {
  const multiSelected = Boolean(track.path && selectedTrackPaths.has(track.path));
  return `<div class="track-row-shell ${multiSelected ? "is-multi-selected" : ""}" data-track-index="${index}">
    <button type="button" class="track-select" data-track-select="${index}" aria-label="Select ${safeText(track.title)}" aria-pressed="${multiSelected}"><span>${multiSelected ? "✓" : ""}</span></button>
    <button type="button" class="track-row ${index === state.current ? "selected" : ""}" data-index="${index}" aria-label="Play ${safeText(track.title)}">
      <span class="track-number">${String(index + 1).padStart(2, "0")}</span>
      <span class="track-thumb" data-index="${index}" style="${thumbnailStyle(track)}"></span>
      <span class="track-details"><strong>${safeText(track.title)}</strong><small>${safeText(track.artist)}</small></span>
      <span class="track-album">${safeText(track.album || "—")}</span>
      <span class="track-duration">${safeText(track.duration || "—")}</span>
    </button>
    <button type="button" class="track-more" data-track-menu="${index}" aria-label="More actions for ${safeText(track.title)}" aria-haspopup="menu" aria-expanded="false">⋯</button>
  </div>`;
}

function renderTracks() {
  const list = $("#track-list");
  const knownPaths = new Set(state.tracks.map(track => track.path).filter(Boolean));
  for (const path of selectedTrackPaths) if (!knownPaths.has(path)) selectedTrackPaths.delete(path);
  const visible = getVisibleTrackEntries();
  list.innerHTML = visible.map(({ track, index }) => trackRowMarkup(track, index)).join("");
  observeTrackThumbnails();
  $("#collection-count").textContent = `${String(state.tracks.length).padStart(2, "0")} TRACKS`;
  $("#track-count")?.remove();
  syncMultiSelectionUI();
}

// Playback state changes only affect the active row. Rebuilding the entire
// library here caused visible playlist flashes and restarted thumbnail work
// on every track switch and play/pause action.
function syncTrackSelection() {
  const list = $("#track-list");
  if (!list) return;
  // Only touch the previously active row and the newly active row. This keeps
  // per-track UI updates O(1), even when the library contains thousands of rows.
  for (const index of new Set([lastSyncedTrackIndex, state.current])) {
    if (!Number.isInteger(index) || index < 0) continue;
    const row = list.querySelector(`.track-row[data-index="${index}"]`);
    if (!row) continue;
    const selected = index === state.current;
    row.classList.toggle("selected", selected);
    const playGlyph = row.querySelector(".track-play");
    if (playGlyph) playGlyph.textContent = selected && state.playing ? "Ⅱ" : "↗";
  }
  lastSyncedTrackIndex = state.current;
}

function updateUI({ animate = false } = {}) {
  const track = currentTrack();
  syncMediaSession();
  if (!track) {
    $("#track-list").innerHTML = `<div class="empty-library"><strong>Your library is empty</strong><span>Add a folder of music and MFLAC! will remember it between sessions.</span><button type="button" id="empty-import">＋ Import a music folder</button></div>`;
    $("#empty-import")?.addEventListener("click", importMusicFolder);
    updateLyricPreview(null, 0);
    return;
  }
  const title = safeText(track.title);
  const artist = safeText(track.artist);
  const album = safeText(track.album || "");
  const style = artStyle(track);

  $("#feature-image").style.cssText = style;
  $("#feature-title").innerHTML =
    `${title.split(" ").slice(0, -1).join(" ") || title}<br><em>${title.split(" ").slice(-1)[0]}.</em>`;
  $("#feature-artist").textContent =
    `${track.artist.toUpperCase()} · ${track.album || "LOCAL FILE"}`;
  $("#now-art").style.cssText = style;
  $("#art-reflection").style.cssText = style;
  $("#bar-art").style.cssText = style;
  $("#lyrics-art").style.cssText = style;
  $("#favorite-button").textContent = track.favorite ? "♥" : "♡";
  $("#bar-favorite").textContent = track.favorite ? "♥" : "♡";
  $("#favorite-button").classList.toggle("favorited", Boolean(track.favorite));
  $("#bar-favorite").classList.toggle("favorited", Boolean(track.favorite));
  $("#now-title").textContent = track.title;
  $("#now-artist").textContent = track.artist;
  $("#bar-title").textContent = track.title;
  $("#bar-artist").textContent = track.artist;
  $("#lyrics-track-title").textContent = track.title;
  $("#lyrics-track-artist").textContent = track.artist;
  $("#lyrics-album").textContent = album.toUpperCase();
  $("#lyrics-footer-track").textContent =
    `${track.title.toUpperCase()} — ${track.artist.toUpperCase()}`;
  updateLyricPreview(track, state.nativeAudio ? state.elapsed : audio.currentTime);
  $("#total-time").textContent =
    audio.src && Number.isFinite(audio.duration)
      ? durationLabel(audio.duration)
      : track.duration;
  $("#play-button").textContent = state.playing ? "Ⅱ" : "▶";
  $("#play-button").setAttribute(
    "aria-label",
    state.playing ? "Pause" : "Play",
  );
  $("#feature-play").textContent = state.playing ? "Ⅱ" : "▶";
  $("#feature-play").setAttribute(
    "aria-label",
    state.playing ? "Pause featured track" : "Play featured track",
  );
  $("#shuffle-button").classList.toggle("control-active", state.shuffle);
  const repeatAllButton = $("#repeat-button");
  const repeatOneButton = $("#repeat-one-button");
  repeatAllButton.classList.toggle("control-active", state.repeat === "all");
  repeatOneButton.classList.toggle("control-active", state.repeat === "one");
  repeatAllButton.setAttribute("aria-pressed", String(state.repeat === "all"));
  repeatOneButton.setAttribute("aria-pressed", String(state.repeat === "one"));
  syncTrackSelection();
  publishLyricsState();
  publishPlayerState();
  void loadCurrentArtwork(track);
  if (animate) {
    $(".feature-card").classList.remove("changing");
    $("#now-art").classList.remove("changing");
    void $(".feature-card").offsetWidth;
    $(".feature-card").classList.add("changing");
    $("#now-art").classList.add("changing");
  }
}

async function setTrack(index, autoplay = true) {
  if (!state.tracks.length) return;
  const previous = currentTrack();
  state.current = (index + state.tracks.length) % state.tracks.length;
  if (previous && previous !== currentTrack()) { previous.art=""; previous.artThumb=""; previous.lyricsCover=null; previous.accentExtracted=false; previous.artLoaded=false; previous.artLoading=false; }
  state.elapsed = 0; state.playing = false;
  const track = currentTrack();
  if (state.nativeAudio && track.path) {
    // audio_play creates the replacement decoder/sink before swapping out the
    // old sink. A separate audio_stop IPC round-trip made every track change
    // introduce an unnecessary silence gap.
    if (!autoplay) {
      try { await window.__TAURI__.core.invoke("audio_stop"); } catch {}
    }
  } else {
    audio.pause(); audio.removeAttribute("src");
    const localUrl = track.src || state.objectUrls.get(track.id);
    if (localUrl) { audio.src = localUrl; audio.load(); }
  }
  updateUI({ animate: true });
  if (autoplay) await play();
}

async function play() {
  const track = currentTrack();
  if (!track) {
    showToast("Import a music folder before playing.");
    return;
  }

  if (state.nativeAudio && track.path) {
    try {
      const resumePosition = Math.max(0, Number(state.elapsed) || 0);
      const status = await window.__TAURI__.core.invoke("audio_play", { trackPath: track.path });
      state.playing = status.playing; state.duration = status.duration || track.durationSeconds || 0;
      state.elapsed = status.position || 0;
      if (resumePosition > 1) { await window.__TAURI__.core.invoke("audio_seek", { seconds:resumePosition }); state.elapsed=resumePosition; }
      // Play-count persistence is non-critical to starting audio; do not hold
      // the player UI on a database write after the decoder is already running.
      // Resuming from a pause (position > 1 s) is not a new play, so it is not counted.
      if (resumePosition <= 1) {
        track.playCount = (track.playCount || 0) + 1;
        track.lastPlayed = Math.floor(Date.now() / 1000);
        void window.__TAURI__.core.invoke("record_play", { trackPath: track.path }).catch(() => {});
      }
      startNativePolling(); updateUI(); return;
    } catch (error) {
      console.error("Native playback failed:", error);
      state.playing = false; updateUI(); showToast(`Playback failed: ${String(error).slice(0, 100)}`); return;
    }
  }
  const convertFileSrc = window.__TAURI__?.core?.convertFileSrc;
  if (!track.src) {
    track.src = state.objectUrls.get(track.id) || (track.path && convertFileSrc ? convertFileSrc(track.path) : "");
  }
  if (!track.src) {
    state.playing = false;
    updateUI();
    showToast("This track has no playable local file path.");
    return;
  }

  try {
    if (audio.src !== track.src) {
      audio.pause();
      audio.src = track.src;
      audio.load();
    }
    await audio.play();
    state.playing = true;
  } catch (error) {
    state.playing = false;
    console.error("Audio playback failed:", {
      error,
      source: audio.currentSrc || track.src,
      mediaError: audio.error?.code,
      track: track.path || track.title,
    });
    const code = audio.error?.code;
    if (code === 4) showToast("This file format or audio codec is not supported by Windows playback.");
    else if (code === 2) showToast("Windows could not read this audio file. Check that it still exists.");
    else showToast("Playback failed. Check the selected file and try another track.");
  }
  updateUI();
}

async function pause() {
  if (state.nativeAudio) {
    try { const status=await window.__TAURI__.core.invoke("audio_status"); state.elapsed=status.position||state.elapsed; await window.__TAURI__.core.invoke("audio_pause"); }
    catch(error){ console.error(error); }
  } else audio.pause();
  state.playing = false; stopNativePolling(); updateUI();
}

async function togglePlayback() {
  if (state.nativeAudio) {
    if (state.playing) await pause();
    else if (currentTrack()?.path) {
      const status=await window.__TAURI__.core.invoke("audio_status").catch(()=>null);
      if (status && status.path === currentTrack().path && !status.ended && status.position > 0) await window.__TAURI__.core.invoke("audio_resume").catch(() => play());
      else { if (status?.ended) state.elapsed=0; await play(); }
      state.playing = true; startNativePolling(); updateUI();
    } else await play();
  } else if (state.playing) pause(); else play();
}

// ── Windows media keys / touchpad play-pause / now-playing flyout ───────────
let lastMediaSyncAt = 0;
let lastMediaKey = "";
function syncMediaSession(force = false) {
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke || !state.nativeAudio) return;
  const track = currentTrack();
  const key = `${track?.path || ""}|${state.playing}`;
  const now = Date.now();
  if (!force && key === lastMediaKey && now - lastMediaSyncAt < 5000) return;
  lastMediaKey = key;
  lastMediaSyncAt = now;
  invoke("media_update", {
    title: track?.title || "",
    artist: track?.artist || "",
    album: track?.album || "",
    playing: Boolean(state.playing),
    hasTrack: Boolean(track),
    position: Number(state.elapsed) || 0,
    duration: Number(state.duration) || 0,
  }).catch(() => {});
}
window.__TAURI__?.event?.listen?.("mflac:media-key", async (event) => {
  switch (event.payload) {
    case "toggle": await togglePlayback(); break;
    case "play": if (!state.playing) await togglePlayback(); break;
    case "pause":
    case "stop": if (state.playing) await pause(); break;
    case "next": nextTrack(); break;
    case "previous": previousTrack(); break;
  }
  syncMediaSession(true);
});

function startNativePolling() {
  if (!state.nativeAudio) return;
  const desiredInterval = (mainWindowBackgroundMode || document.hidden) ? 1500 : 650;
  if (nativePollTimer && nativePollInterval === desiredInterval) return;
  if (nativePollTimer) clearInterval(nativePollTimer);
  nativePollInterval = desiredInterval;
  nativePollTimer = setInterval(async () => {
    if (!state.playing) { stopNativePolling(); return; }
    try {
      const status = await window.__TAURI__.core.invoke("audio_status");
      state.elapsed = status.position || 0; state.duration = status.duration || state.duration;
      // The backend pauses by itself if the output device disappears (e.g. headphones off).
      if (!status.playing && !status.ended && state.playing) {
        state.playing = false; stopNativePolling(); updateUI(); syncMediaSession(true);
        return;
      }
      syncMediaSession();
      updateLyricPreview(currentTrack(), state.elapsed);
      if (!mainSeekDragging) {
        $("#elapsed-time").textContent = durationLabel(state.elapsed);
        $("#seek").value = state.duration ? (state.elapsed / state.duration) * 100 : 0;
      }
      $("#total-time").textContent = durationLabel(state.duration);
      publishLyricsState(); publishPlayerState();
      if(Date.now()-lastPositionSave>10000){ lastPositionSave=Date.now(); persistSetting("lastTrack",currentTrack()?.path||""); persistSetting("lastPosition",String(state.elapsed)); }
      if (status.ended) {
        state.playing = false; stopNativePolling();
        if (state.repeat === "one") { state.elapsed=0; await play(); }
        else if (state.queue.length) playNextQueued();
        else if (state.repeat === "all" || !isLastInOrder()) nextTrack();
        else updateUI();
      }
    } catch (error) { console.warn("Audio status polling failed", error); }
  }, desiredInterval);
}
function stopNativePolling() {
  if (nativePollTimer) clearInterval(nativePollTimer);
  nativePollTimer = null;
  nativePollInterval = 0;
}

let lastPublishedPlaying = null;
let lastPublishedAccent = "";
let lastPublishedAt = 0;
let minimizeWatchTimer = null;
let autoMiniShown = false;
// Tell WebView2 to trim its memory while the window cannot be seen (minimised / hidden).
// Playback runs in Rust, so music is unaffected. Older WebView2 runtimes ignore this call.
let webviewLowMemory = false;
function setWebviewMemoryMode(low) {
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke || webviewLowMemory === low) return;
  webviewLowMemory = low;
  invoke("set_webview_memory_mode", { low }).catch(() => {});
}
function setMainWindowBackgroundMode(enabled) {
  const next = Boolean(enabled);
  if (mainWindowBackgroundMode === next) return;
  mainWindowBackgroundMode = next;
  setWebviewMemoryMode(next || document.hidden);
  if (state.playing && state.nativeAudio) startNativePolling();
  window.__TAURI__?.event?.emit?.("mflac:mini-background-mode", { enabled: next }).catch(() => {});
}
function publishPlayerState(forceArtwork = false, forceClock = false) {
  const track = currentTrack();
  const emit = window.__TAURI__?.event?.emit;
  if (!track || !emit) return;

  const key = trackKey(track);
  const art = track.art || "";
  const now = Date.now();
  const artworkChanged = key !== lastPublishedTrack || art !== lastPublishedArt;
  const importantChange = artworkChanged || state.playing !== lastPublishedPlaying || state.accent !== lastPublishedAccent;
  // Send a clock correction every 2.5 seconds, not on every 650 ms audio poll.
  if (!forceArtwork && !forceClock && !importantChange && now - lastPublishedAt < 2500) return;

  const payload = {
    trackId: key,
    title: track.title,
    artist: track.artist,
    album: track.album,
    accent: state.accent,
    elapsed: state.elapsed || 0,
    duration: state.duration || track.durationSeconds || 0,
    playing: state.playing,
    updatedAt: now,
  };

  // Artwork may be several megabytes. Transfer only on change or when a window asks for a fresh snapshot.
  if (forceArtwork || artworkChanged) payload.art = track.artThumb || art;
  lastPublishedTrack = key;
  lastPublishedArt = art;
  lastPublishedPlaying = state.playing;
  lastPublishedAccent = state.accent;
  lastPublishedAt = now;
  emit("mflac:player-state", payload).catch(() => {});
}

function playNextQueued() {
  const nextPath = state.queue.shift();
  const index = state.tracks.findIndex(track => track.path === nextPath || track.id === nextPath);
  renderQueue();
  if (index >= 0) setTrack(index, true);
  else nextTrack();
}

// Next / previous follow the library in the order you chose with "Sort by".
function playbackOrder() {
  return sortEntries(state.tracks.map((track, index) => ({ track, index })), true).map((entry) => entry.index);
}
function stepIndex(delta) {
  const order = playbackOrder();
  if (!order.length) return state.current + delta;
  const position = order.indexOf(state.current);
  if (position < 0) return order[delta > 0 ? 0 : order.length - 1];
  return order[(position + delta + order.length) % order.length];
}
function isLastInOrder() {
  const order = playbackOrder();
  return !order.length || order.indexOf(state.current) === order.length - 1;
}

function nextTrack() {
  if (state.queue.length) { playNextQueued(); return; }
  if (state.shuffle && state.tracks.length > 1) {
    let next = state.current;
    while (next === state.current)
      next = Math.floor(Math.random() * state.tracks.length);
    setTrack(next, true);
  } else setTrack(stepIndex(1), true);
}

function previousTrack() {
  if ((state.nativeAudio ? state.elapsed : audio.currentTime) > 3) {
    if (state.nativeAudio) window.__TAURI__.core.invoke("audio_seek", { seconds: 0 }).catch(console.error);
    else audio.currentTime = 0;
    return;
  }
  setTrack(stepIndex(-1), true);
}

async function renderPlaylists() {
  const container=$("#track-list");
  try {
    const playlists=await window.__TAURI__?.core?.invoke?.("list_playlists") || [];
    container.innerHTML=playlists.length ? playlists.map(item=>`<button class="playlist-card" data-playlist-id="${item.id}" data-playlist-name="${safeText(item.name)}"><span class="playlist-symbol">♫</span><span><strong>${safeText(item.name)}</strong><small>LOCAL PLAYLIST</small></span><span class="playlist-arrow">↗</span></button>`).join("") : `<p class="settings-note">No playlists yet. Add tracks to the queue and choose “Save as playlist”.</p>`;
  } catch(error) { container.innerHTML=`<p class="settings-note">Could not load playlists.</p>`; console.error(error); }
}

function setPage(page) {
  state.page = page;
  const playlistAdd = $("#playlist-add"); if (playlistAdd) playlistAdd.hidden = !page.startsWith("Playlist:");
  state.viewTrackIndices = null;
  document
    .querySelectorAll(".nav-item")
    .forEach((button) =>
      button.classList.toggle("active", button.dataset.page === page),
    );
  $("#page-eyebrow").innerHTML =
    `<i></i> ${page === "Listen" ? "YOUR COLLECTION" : page.toUpperCase()}`;
  $("#page-title").innerHTML =
    page === "Listen"
      ? "A softer kind of <em>focus.</em>"
      : `${page === "Library" ? "All your" : "Made for"} <em>${page.toLowerCase()}.</em>`;
  $("#see-all").textContent = page === "Playlists" ? "＋ Create" : "See all ↗";
  $("#list-heading").textContent =
    page === "Listen"
      ? "Recently played"
      : page === "Library"
        ? "All tracks"
        : page;
  syncSortControls();
  const listEl = $("#track-list");
  if (listEl) { listEl.classList.remove("list-fade"); void listEl.offsetWidth; listEl.classList.add("list-fade"); }
  $(".workspace-heading").classList.remove("heading-enter");
  void $(".workspace-heading").offsetWidth;
  $(".workspace-heading").classList.add("heading-enter");
  if(page === "Playlists") renderPlaylists(); else renderTracks();
}

async function openLyrics() {
  const invoke = window.__TAURI__?.core?.invoke;
  if (invoke) {
    // Mark it open before surfacing the native window so a lyrics-ready event
    // arriving during activation can receive the current track immediately.
    state.lyricsOpen = true;
    try {
      await invoke("set_lyrics_window_visible", { visible: true, focus: true });
      publishLyricsState(true);
      return;
    } catch (error) {
      state.lyricsOpen = false;
      console.error("Could not open fullscreen lyrics window:", error);
      showToast(`Lyrics window could not be opened: ${String(error)}`);
      return;
    }
  }

  // Browser preview fallback; the installed Tauri app uses the detached fullscreen window.
  state.lyricsOpen = true;
  $("#lyrics-overlay").classList.add("open");
  $("#lyrics-overlay").setAttribute("aria-hidden", "false");
  document.body.classList.add("lyrics-visible");
}

async function closeLyrics() {
  state.lyricsOpen = false;
  const invoke = window.__TAURI__?.core?.invoke;
  if (invoke) {
    try { await invoke("set_lyrics_window_visible", { visible: false, focus: false }); }
    catch (error) { console.debug("Could not hide lyrics window:", error); }
  }
  $("#lyrics-overlay").classList.remove("open");
  $("#lyrics-overlay").setAttribute("aria-hidden", "true");
  document.body.classList.remove("lyrics-visible");
}

async function loadLibrary() {
  const invoke = window.__TAURI__?.core?.invoke;
  const convertFileSrc = window.__TAURI__?.core?.convertFileSrc;
  if (!invoke || !convertFileSrc) return;
  try {
    const rows = await invoke("get_library");
    state.tracks = rows.map((row) => ({
      ...row,
      id: row.id || row.path,
      durationSeconds: Number(row.duration) || 0,
      duration: durationLabel(Number(row.duration) || 0),
      tone: "#a99b83",
      src: convertFileSrc(row.path),
      lrc: row.lyrics || row.lrc || "",
      favorite: Boolean(row.favorite),
    }));
    state.current = Math.min(state.current, Math.max(0, state.tracks.length - 1));
    renderTracks();
    if (state.tracks.length) updateUI();
    else showToast("Your library is empty. Import a music folder to begin.");
    await loadSettings();
    // Refresh previously selected folders in the background on startup.
    invoke("rescan_library").then((freshRows) => {
      if (!Array.isArray(freshRows)) return;
      state.tracks = freshRows.map((row) => ({ ...row, id:row.id||row.path, durationSeconds:Number(row.duration)||0, duration:durationLabel(Number(row.duration)||0), tone:"#a99b83", src:convertFileSrc(row.path), lrc:row.lyrics||"", favorite:Boolean(row.favorite) }));
      state.current=Math.min(state.current,Math.max(0,state.tracks.length-1)); renderTracks(); if(state.tracks.length) updateUI();
    }).catch(error=>console.warn("Startup library refresh skipped",error));
  } catch (error) {
    console.error("Could not load the local library:", error);
    showToast("Could not load the music library.");
  }
}

async function importMusicFolder() {
  const dialogOpen = window.__TAURI__?.dialog?.open;
  const invoke = window.__TAURI__?.core?.invoke;
  if (!dialogOpen || !invoke) {
    $("#file-input").click();
    return;
  }
  try {
    const folders = await dialogOpen({ directory: true, multiple: true, title: "Choose one or more music folders" });
    if (!folders || (Array.isArray(folders) && !folders.length)) return;
    const selectedFolders = Array.isArray(folders) ? folders : [folders];
    showToast("Scanning selected music folders…");
    let result = null;
    for (const folder of selectedFolders) result = await invoke("scan_music_folder", { folderPath: folder });
    const rows = await invoke("get_library");
    const convertFileSrc = window.__TAURI__?.core?.convertFileSrc;
    state.tracks = (rows || []).map((row) => ({ ...row, id:row.id || row.path, durationSeconds:Number(row.duration)||0, duration:durationLabel(Number(row.duration)||0), tone:"#a99b83", src:convertFileSrc ? convertFileSrc(row.path) : "", lrc:row.lyrics||row.lrc||"", favorite:Boolean(row.favorite) }));
    state.current = 0; renderTracks();
    if (state.tracks.length) updateUI({ animate:true });
    showToast(`Library updated · ${state.tracks.length} tracks · ${selectedFolders.length} folders`);
  } catch (error) {
    console.error("Folder scan failed:", error);
    showToast(`Import failed: ${String(error).slice(0, 100)}`);
  }
}

function renderQueue() {
  const container = $("#queue-list");
  if (!container) return;
  const queued = state.queue.map(path => state.tracks.find(track => track.path === path || track.id === path)).filter(Boolean);
  const current = currentTrack();
  const rows = [...(current ? [{...current, queueCurrent:true}] : []), ...queued];
  container.innerHTML = rows.length ? rows.map((track,index) => `<div class="queue-row"><span>${String(index+1).padStart(2,"0")}</span><div><strong>${safeText(track.title)}</strong><small>${safeText(track.artist)}</small></div><button data-remove-queue="${safeText(track.path || track.id)}" ${track.queueCurrent ? "disabled" : ""}>×</button></div>`).join("") : `<p class="settings-note">Your queue is empty. Right-click a track and choose Add to queue.</p>`;
}
function toggleQueue() {
  renderQueue();
  $("#queue-overlay").classList.toggle("open");
  $("#queue-overlay").setAttribute("aria-hidden", $("#queue-overlay").classList.contains("open") ? "false" : "true");
}
function addToQueue(track) {
  if (!track) return;
  state.queue.push(track.path || track.id);
  persistSetting("queue",JSON.stringify(state.queue));
  renderQueue(); showToast(`Added “${track.title}” to queue`);
}

let activeTrackMenu = null;
function closeTrackMenu() {
  if (!activeTrackMenu) return;
  activeTrackMenu.trigger?.setAttribute("aria-expanded", "false");
  activeTrackMenu.menu.remove();
  document.removeEventListener("pointerdown", activeTrackMenu.outsideHandler, true);
  activeTrackMenu = null;
}

async function addTrackToPlaylist(track) {
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke || !track?.path) return;
  let playlists = await invoke("list_playlists");
  if (!playlists.length) {
    const name = prompt("No playlists exist yet. Enter a name for a new playlist:");
    if (!name?.trim()) return;
    const id = await invoke("create_playlist", { name: name.trim() });
    playlists = [{ id, name: name.trim() }];
  }
  const choices = playlists.map((item, index) => `${index + 1}. ${item.name}`).join("\n");
  const selected = Number(prompt(`Add “${track.title}” to which playlist?\n\n${choices}\n\nEnter the playlist number:`));
  const target = playlists[selected - 1];
  if (!target) return;
  await invoke("add_to_playlist", { playlistId: target.id, trackPath: track.path });
  showToast(`Added “${track.title}” to ${target.name}.`);
}

async function editTrackDetails(track) {
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke || !track?.path) return;
  if (!confirm("This will update the embedded tags in the original audio file. Continue?")) return;
  const title = prompt("Track title", track.title); if (title === null) return;
  const artist = prompt("Artist", track.artist); if (artist === null) return;
  const album = prompt("Album", track.album); if (album === null) return;
  const genre = prompt("Genre", track.genre || ""); if (genre === null) return;
  const yearText = prompt("Year (leave blank if unknown)", track.year ?? ""); if (yearText === null) return;
  const trackText = prompt("Track number (leave blank if unknown)", track.trackNumber ?? ""); if (trackText === null) return;
  const year = yearText.trim() ? Number(yearText) : null;
  const trackNumber = trackText.trim() ? Number(trackText) : null;
  if (!title.trim()) { showToast("Track title cannot be empty."); return; }
  if ((year !== null && (!Number.isInteger(year) || year < 0)) || (trackNumber !== null && (!Number.isInteger(trackNumber) || trackNumber < 0))) {
    showToast("Year and track number must be non-negative whole numbers."); return;
  }
  const isCurrent = currentTrack() === track;
  const wasPlaying = isCurrent && state.playing;
  const savedPosition = state.elapsed;
  try {
    // Release the current file before writing tags on Windows.
    if (isCurrent && state.nativeAudio) {
      await invoke("audio_stop");
      state.playing = false;
      state.elapsed = savedPosition;
    }
    await invoke("update_track_metadata", { trackPath: track.path, title: title.trim(), artist: artist.trim(), album: album.trim(), genre: genre.trim(), year, trackNumber });
    Object.assign(track, { title: title.trim(), artist: artist.trim(), album: album.trim(), genre: genre.trim(), year, trackNumber });
    if (isCurrent) {
      state.elapsed = savedPosition;
      updateUI();
      if (wasPlaying) await play();
    } else renderTracks();
    showToast("Audio file tags updated.");
  } catch (error) {
    console.error("Track metadata update failed:", error);
    if (isCurrent && wasPlaying && !state.playing) { state.elapsed = savedPosition; await play(); }
    showToast(`Could not update audio tags: ${String(error).slice(0, 90)}`);
  }
}

async function removeTrackFromLibrary(track) {
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke || !track?.path) return;
  if (!confirm(`Remove “${track.title}” from the MFLAC! library?\n\nThe original music file will remain on your computer.`)) return;
  const index = state.tracks.indexOf(track);
  const isCurrent = currentTrack() === track;
  try {
    if (isCurrent && state.nativeAudio) await invoke("audio_stop");
    await invoke("remove_library_track", { trackPath: track.path });
    state.queue = state.queue.filter(path => path !== track.path && path !== track.id);
    await persistSetting("queue", JSON.stringify(state.queue));
    state.tracks.splice(index, 1);
    if (index >= 0 && index < state.current) state.current -= 1;
    state.current = Math.max(0, Math.min(state.current, state.tracks.length - 1));
    state.viewTrackIndices = null;
    state.page = "Library";
    $("#page-title").textContent = "Your library";
    $("#list-heading").textContent = "All tracks";
    if (isCurrent && state.tracks.length) {
      state.playing = false; state.elapsed = 0;
      await setTrack(state.current, false);
    } else {
      if (!state.tracks.length) {
        state.playing = false; state.elapsed = 0; state.duration = 0;
        $("#now-title").textContent = "Nothing playing";
        $("#now-artist").textContent = "";
        $("#bar-title").textContent = "Nothing playing";
        $("#bar-artist").textContent = "";
        $("#total-time").textContent = "0:00";
        $("#elapsed-time").textContent = "0:00";
      }
      renderTracks(); updateUI();
    }
    renderQueue();
    showToast("Removed from MFLAC!; original file kept.");
  } catch (error) {
    console.error("Library removal failed:", error);
    showToast(`Could not remove track: ${String(error).slice(0, 90)}`);
  }
}

function openTrackMenu(trigger) {
  closeTrackMenu();
  const index = Number(trigger?.dataset.trackMenu ?? trigger?.closest(".track-row-shell")?.dataset.trackIndex);
  const track = state.tracks[index];
  if (!track) return;
  const menu = document.createElement("div");
  menu.className = "track-context-menu";
  menu.setAttribute("role", "menu");
  menu.innerHTML = `
    <button type="button" role="menuitem" data-action="queue">Add to queue</button>
    <button type="button" role="menuitem" data-action="playlist">Add to playlist</button>
    <div class="track-menu-divider"></div>
    <button type="button" role="menuitem" data-action="edit">Edit audio tags</button>
    <button type="button" role="menuitem" data-action="remove" class="danger">Remove from MFLAC! library</button>`;
  document.body.append(menu);
  const rect = trigger.getBoundingClientRect();
  const left = Math.max(10, Math.min(rect.right - 210, window.innerWidth - 220));
  const top = Math.max(10, Math.min(rect.bottom + 4, window.innerHeight - 205));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  trigger.setAttribute("aria-expanded", "true");
  const outsideHandler = event => {
    if (!menu.contains(event.target) && !trigger.contains(event.target)) closeTrackMenu();
  };
  activeTrackMenu = { menu, trigger, outsideHandler };
  document.addEventListener("pointerdown", outsideHandler, true);
  menu.addEventListener("click", async event => {
    const item = event.target.closest("[data-action]");
    if (!item) return;
    const action = item.dataset.action;
    closeTrackMenu();
    if (action === "queue") addToQueue(track);
    else if (action === "playlist") {
      try { await addTrackToPlaylist(track); }
      catch (error) { console.error(error); showToast(`Could not add to playlist: ${String(error).slice(0, 80)}`); }
    } else if (action === "edit") await editTrackDetails(track);
    else if (action === "remove") await removeTrackFromLibrary(track);
  });
}

let miniWindowRequestPending = false;
async function openMiniPlayer({ automatic = false } = {}) {
  const invoke = window.__TAURI__?.core?.invoke;
  if (typeof invoke !== "function") {
    showToast("Mini-player is only available in the installed desktop app.");
    return;
  }
  // A rapid double-click or simultaneous minimize transition must not race
  // two native window-creation requests for the same Tauri label.
  if (miniWindowRequestPending) return;
  miniWindowRequestPending = true;
  try {
    await invoke("set_mini_player_visible", { visible: true, focus: !automatic });
    if (!automatic) autoMiniShown = false;
    publishPlayerState(true, true);
  } catch (error) {
    console.error("Could not open mini-player window:", error);
    showToast(`Mini-player could not open: ${String(error).slice(0, 120)}`);
  } finally {
    miniWindowRequestPending = false;
  }
}

function startMiniPlayerMinimizeWatcher() {
  const mainWindow = window.__TAURI__?.window?.getCurrentWindow?.();
  if (!mainWindow?.isMinimized || minimizeWatchTimer) return;

  let previousMinimized = false;
  let checkInProgress = false;
  const checkMinimizeState = async () => {
    if (checkInProgress) return;
    checkInProgress = true;
    try {
      const minimized = await mainWindow.isMinimized();
      if (minimized && !previousMinimized) {
        setMainWindowBackgroundMode(true);
        if (currentTrack()) {
          autoMiniShown = true;
          await openMiniPlayer({ automatic: true });
        }
      } else if (!minimized && previousMinimized) {
        setMainWindowBackgroundMode(false);
        if (autoMiniShown) {
          await window.__TAURI__?.core?.invoke?.("set_mini_player_visible", { visible: false, focus: false });
          autoMiniShown = false;
        }
      }
      previousMinimized = minimized;
    } catch (error) {
      console.debug("Mini-player minimize detection unavailable:", error);
    } finally {
      checkInProgress = false;
    }
  };

  // Focus/resize events give fast detection; the low-frequency poll covers Windows
  // minimize transitions that do not surface as a normal resize event.
  mainWindow.onFocusChanged?.(() => { void checkMinimizeState(); }).catch?.(() => {});
  mainWindow.onResized?.(() => { void checkMinimizeState(); }).catch?.(() => {});
  minimizeWatchTimer = window.setInterval(checkMinimizeState, 1000);
  void checkMinimizeState();
}

async function persistSetting(key, value) {
  try { await window.__TAURI__?.core?.invoke?.("set_app_state", { key, value:String(value) }); } catch {}
}
async function loadSettings() {
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) return;
  try {
    const accent = await invoke("get_app_state", { key:"accent" });
    const low = await invoke("get_app_state", { key:"lowPower" });
    const queue = await invoke("get_app_state", { key:"queue" });
    const lastPath = await invoke("get_app_state", { key:"lastTrack" });
    const savedSortKey = await invoke("get_app_state", { key:"sortKey" });
    const savedSortDir = await invoke("get_app_state", { key:"sortDir" });
    if (savedSortKey && SORT_DEFAULT_DIR[savedSortKey]) { state.sortKey = savedSortKey; state.sortDir = savedSortDir === "desc" ? "desc" : "asc"; syncSortControls(); renderTracks(); }
    if(queue) { try { state.queue=JSON.parse(queue); renderQueue(); } catch {} }
    if(lastPath) { const index=state.tracks.findIndex(track=>track.path===lastPath); if(index>=0) { state.current=index; updateUI(); const savedPosition=await invoke("get_app_state",{key:"lastPosition"}); if(savedPosition) state.elapsed=Number(savedPosition)||0; } }
    if (accent) { state.accent=accent; document.documentElement.style.setProperty("--accent",accent); $("#accent-colour").value=accent; }
    const followOutput = await invoke("get_app_state", { key:"followOutput" });
    const follow = followOutput !== "false";
    $("#follow-output").checked = follow;
    invoke("set_follow_output_device", { enabled: follow }).catch(() => {});
    if (low !== null && low !== undefined) { state.lowPower=low !== "false"; $("#low-power").checked=state.lowPower; document.documentElement.classList.toggle("reduced-effects",state.lowPower); }
  } catch (error) { console.warn("Settings could not be restored",error); }
}
async function exportBackup() {
  try {
    const invoke = window.__TAURI__.core.invoke;
    const tracks = await invoke("get_library");
    const playlists = await invoke("list_playlists");
    for(const playlist of playlists) { const playlistTracks=await invoke("get_playlist_tracks",{playlistId:playlist.id}); playlist.tracks=playlistTracks.map(track=>track.path); }
    const backup = { format:"mflac-backup", version:1, createdAt:new Date().toISOString(), tracks:tracks.map(t=>({path:t.path,title:t.title,artist:t.artist,album:t.album,genre:t.genre,year:t.year,trackNumber:t.trackNumber,favorite:t.favorite,playCount:t.playCount,lastPlayed:t.lastPlayed,lyrics:t.lyrics})), playlists, preferences:{accent:state.accent,lowPower:state.lowPower,queue:state.queue} };
    const blob = new Blob([JSON.stringify(backup,null,2)],{type:"application/json"});
    const url=URL.createObjectURL(blob); const a=document.createElement("a"); a.href=url; a.download=`MFLAC-backup-${new Date().toISOString().slice(0,10)}.json`; a.click(); URL.revokeObjectURL(url);
    showToast("Library backup exported. Music files are not included.");
  } catch(error) { console.error(error); showToast("Backup export failed."); }
}

function importFiles(files) {
  // Browser-only preview fallback. Native Tauri import uses the persistent folder scanner.
  const audioFiles = [...files].filter((file) => file.type.startsWith("audio/") || /\.(flac|mp3|wav|ogg|m4a|aac)$/i.test(file.name));
  if (!audioFiles.length) return;
  for (const file of audioFiles) {
    const id = crypto.randomUUID?.() || `${file.name}-${file.lastModified}`;
    const url = URL.createObjectURL(file);
    state.objectUrls.set(id, url);
    state.tracks.push({ id, title: file.name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " "), artist: "Local file", album: "Imported music", duration: "—", tone: "#a99b83", art: "", src: url, fileName: file.name });
  }
  state.current = Math.max(0, state.tracks.length - audioFiles.length);
  updateUI({ animate: true });
  showToast(`${audioFiles.length} tracks added for this session`);
}

$("#queue-trigger").addEventListener("click", toggleQueue);
$("#queue-close").addEventListener("click", toggleQueue);
$("#queue-clear").addEventListener("click", () => { state.queue=[]; persistSetting("queue","[]"); renderQueue(); });
$("#queue-list").addEventListener("click", event => {
  const button=event.target.closest("[data-remove-queue]"); if (!button) return;
  const index=state.queue.indexOf(button.dataset.removeQueue); if(index>=0) state.queue.splice(index,1); persistSetting("queue",JSON.stringify(state.queue)); renderQueue();
});
$("#queue-save").addEventListener("click", async () => {
  const name=prompt("Name this playlist:"); if(!name?.trim()) return;
  try {
    const id=await window.__TAURI__.core.invoke("create_playlist",{name:name.trim()});
    for(const path of state.queue) await window.__TAURI__.core.invoke("add_to_playlist",{playlistId:id,trackPath:path});
    showToast("Playlist saved locally.");
  } catch(error) { showToast(`Could not save playlist: ${String(error).slice(0,80)}`); }
});
$("#mini-player-trigger").addEventListener("click",openMiniPlayer);
$("#settings-trigger").addEventListener("click",()=>{ $("#settings-overlay").classList.add("open"); $("#settings-overlay").setAttribute("aria-hidden","false"); });
$("#settings-close").addEventListener("click",()=>{ $("#settings-overlay").classList.remove("open"); $("#settings-overlay").setAttribute("aria-hidden","true"); });
$("#settings-about").addEventListener("click",()=>{ $("#about-overlay").classList.add("open"); $("#about-overlay").setAttribute("aria-hidden","false"); });
$("#about-close").addEventListener("click",()=>{ $("#about-overlay").classList.remove("open"); $("#about-overlay").setAttribute("aria-hidden","true"); });
$("#accent-colour").addEventListener("input",event=>{ state.accent=event.target.value; document.documentElement.style.setProperty("--accent",state.accent); persistSetting("accent",state.accent); });
$("#follow-output").addEventListener("change", event => {
  const enabled = event.target.checked;
  persistSetting("followOutput", enabled);
  window.__TAURI__?.core?.invoke?.("set_follow_output_device", { enabled }).catch(() => {});
  showToast(enabled ? "Audio will follow your system output device." : "Audio stays on the current output device.");
});
$("#low-power").addEventListener("change",event=>{ state.lowPower=event.target.checked; document.documentElement.classList.toggle("reduced-effects",state.lowPower); persistSetting("lowPower",state.lowPower); });
$("#playback-speed").addEventListener("change",event=>{ const speed=Number(event.target.value); if(state.nativeAudio) window.__TAURI__.core.invoke("audio_set_speed",{speed}).then(()=>showToast(`Playback speed ${speed}×`)).catch(error=>showToast(String(error))); else { audio.playbackRate=speed; showToast(`Playback speed ${speed}×`); } });
async function refreshLibraryRoots() {
  const host = $("#library-root-list");
  if (!host) return;
  try {
    const roots = await window.__TAURI__.core.invoke("get_library_roots");
    host.innerHTML = roots.length ? `<strong>Imported folders</strong><ul>${roots.map((root, i) => `<li>${safeText(root)} <button type="button" data-remove-root="${i}" aria-label="Remove imported folder">Remove</button></li>`).join("")}</ul>` : "No imported folders.";
    host.querySelectorAll("[data-remove-root]").forEach(button => button.addEventListener("click", async () => {
      const root = roots[Number(button.dataset.removeRoot)];
      if (!root || !confirm(`Remove this folder from MFLAC! and remove its tracks from the library?\n\n${root}\n\nYour music files will NOT be deleted.`)) return;
      try {
        const rows = await window.__TAURI__.core.invoke("remove_library_root", { folderPath: root });
        const convert = window.__TAURI__.core.convertFileSrc;
        state.tracks = rows.map(row => ({ ...row, id:row.id || row.path, durationSeconds:Number(row.duration)||0, duration:durationLabel(Number(row.duration)||0), tone:"#a99b83", src:convert(row.path), lrc:row.lyrics||"", favorite:Boolean(row.favorite) }));
        state.current = Math.min(state.current, Math.max(0, state.tracks.length - 1));
        renderTracks(); if (state.tracks.length) updateUI();
        await refreshLibraryRoots(); showToast("Folder removed from library. Music files were left untouched.");
      } catch (error) { showToast(`Could not remove folder: ${String(error).slice(0,90)}`); }
    }));
  } catch (error) { host.textContent = `Could not load imported folders: ${String(error).slice(0,80)}`; }
}
$("#manage-folders").addEventListener("click", refreshLibraryRoots);

$("#backup-export").addEventListener("click",exportBackup);
$("#backup-restore").addEventListener("click",()=>$("#backup-file").click());
$("#backup-file").addEventListener("change",async event=>{
  const file=event.target.files?.[0]; if(!file) return;
  try { const content=await file.text(); const count=await window.__TAURI__.core.invoke("restore_backup",{backupJson:content}); await loadLibrary(); await loadSettings(); showToast(`Backup restored · ${count} existing tracks updated`); }
  catch(error){ console.error(error); showToast(`Restore failed: ${String(error).slice(0,90)}`); }
  event.target.value="";
});
function visibleIndicesIn(container) {
  return [...(container?.querySelectorAll(".track-row[data-index]") || [])]
    .map(row => Number(row.dataset.index)).filter(Number.isInteger);
}

function selectedTracks() {
  // Preserve the order shown in the active view (including Recently Added and playlists),
  // then include any selections carried over from another view in library order.
  const ordered = getVisibleTrackEntries().map(item => item.track);
  const seen = new Set();
  const result = [];
  for (const track of [...ordered, ...state.tracks]) {
    if (track?.path && selectedTrackPaths.has(track.path) && !seen.has(track.path)) {
      seen.add(track.path);
      result.push(track);
    }
  }
  return result;
}

function setSelectionMode(enabled, clear = false) {
  selectionMode = Boolean(enabled);
  if (clear) {
    selectedTrackPaths.clear();
    selectionAnchorIndex = null;
  }
  syncMultiSelectionUI();
}

function toggleTrackSelection(index, { shiftKey = false, indices = null } = {}) {
  const track = state.tracks[index];
  if (!track?.path) return;
  selectionMode = true;
  const ordered = Array.isArray(indices) && indices.length ? indices : getVisibleTrackEntries().map(item => item.index);
  if (shiftKey && Number.isInteger(selectionAnchorIndex)) {
    const start = ordered.indexOf(selectionAnchorIndex);
    const end = ordered.indexOf(index);
    if (start >= 0 && end >= 0) {
      const lower = Math.min(start, end), upper = Math.max(start, end);
      for (const rowIndex of ordered.slice(lower, upper + 1)) {
        const rowTrack = state.tracks[rowIndex];
        if (rowTrack?.path) selectedTrackPaths.add(rowTrack.path);
      }
    } else selectedTrackPaths.add(track.path);
  } else {
    if (selectedTrackPaths.has(track.path)) selectedTrackPaths.delete(track.path);
    else selectedTrackPaths.add(track.path);
    selectionAnchorIndex = index;
  }
  syncMultiSelectionUI();
}

function handleMultiSelectionClick(event, container) {
  const selectButton = event.target.closest("[data-track-select]");
  if (selectButton) {
    event.preventDefault();
    event.stopPropagation();
    toggleTrackSelection(Number(selectButton.dataset.trackSelect), {
      shiftKey: event.shiftKey,
      indices: visibleIndicesIn(container),
    });
    return true;
  }
  const row = event.target.closest(".track-row");
  if (row && (selectionMode || event.ctrlKey || event.metaKey || event.shiftKey)) {
    event.preventDefault();
    event.stopPropagation();
    toggleTrackSelection(Number(row.dataset.index), {
      shiftKey: event.shiftKey,
      indices: visibleIndicesIn(container),
    });
    return true;
  }
  return false;
}

function selectionActionTracks() {
  const tracks = selectedTracks();
  if (!tracks.length) showToast("Select at least one track first.");
  return tracks;
}

function addSelectedTracksToQueue(tracks) {
  let added = 0;
  for (const track of tracks) {
    const key = track.path || track.id;
    if (key && !state.queue.includes(key)) {
      state.queue.push(key);
      added += 1;
    }
  }
  void persistSetting("queue", JSON.stringify(state.queue));
  renderQueue();
  showToast(added ? `Added ${added} track${added === 1 ? "" : "s"} to queue.` : "Those tracks are already in the queue.");
}

async function addSelectedTracksToPlaylist(tracks) {
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) return;
  let playlists = await invoke("list_playlists");
  if (!playlists.length) {
    const name = prompt("No playlists exist yet. Enter a name for a new playlist:");
    if (!name?.trim()) return;
    const id = await invoke("create_playlist", { name: name.trim() });
    playlists = [{ id, name: name.trim() }];
  }
  const choices = playlists.map((item, index) => `${index + 1}. ${item.name}`).join("\n");
  const selected = Number(prompt(`Add ${tracks.length} selected tracks to which playlist?\n\n${choices}\n\nEnter the playlist number:`));
  const target = playlists[selected - 1];
  if (!target) return;
  const inserted = await invoke("add_many_to_playlist", {
    playlistId: target.id,
    trackPaths: tracks.map(track => track.path).filter(Boolean),
  });
  showToast(`Added ${inserted} track${inserted === 1 ? "" : "s"} to ${target.name}.`);
}

async function setSelectedTracksFavorite(tracks) {
  const favorite = !tracks.every(track => track.favorite);
  const paths = tracks.map(track => track.path).filter(Boolean);
  await window.__TAURI__.core.invoke("set_many_favorites", { trackPaths: paths, favorite });
  tracks.forEach(track => { track.favorite = favorite; });
  renderTracks();
  updateUI();
  setSelectionMode(false, true);
  showToast(favorite ? `Favourited ${tracks.length} tracks.` : `Removed ${tracks.length} tracks from favourites.`);
}

async function playSelectedTracks(tracks) {
  const first = tracks[0];
  const firstIndex = state.tracks.indexOf(first);
  if (firstIndex < 0) return;
  state.queue = tracks.slice(1).map(track => track.path).filter(Boolean);
  void persistSetting("queue", JSON.stringify(state.queue));
  renderQueue();
  await setTrack(firstIndex, true);
  setSelectionMode(false, true);
}

async function removeSelectedTracksFromLibrary(tracks) {
  const paths = tracks.map(track => track.path).filter(Boolean);
  if (!paths.length) return;
  if (!confirm(`Remove ${paths.length} selected track${paths.length === 1 ? "" : "s"} from the MFLAC! library?\n\nThe original music files will remain on your computer.`)) return;
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) return;
  const currentPath = currentTrack()?.path;
  const removesCurrent = currentPath && selectedTrackPaths.has(currentPath);
  const previousCurrentIndex = state.current;
  const removedBeforeCurrent = state.tracks.slice(0, previousCurrentIndex).filter(track => selectedTrackPaths.has(track.path)).length;
  try {
    if (removesCurrent) {
      if (state.nativeAudio) await invoke("audio_stop");
      else { audio.pause(); audio.removeAttribute("src"); }
      state.playing = false;
      stopNativePolling();
    }
    const removed = await invoke("remove_library_tracks", { trackPaths: paths });
    state.tracks = state.tracks.filter(track => !selectedTrackPaths.has(track.path));
    const removedPathSet = new Set(paths);
    state.queue = state.queue.filter(path => !removedPathSet.has(path));
    await persistSetting("queue", JSON.stringify(state.queue));
    selectedTrackPaths.clear();
    selectionMode = false;
    selectionAnchorIndex = null;
    state.viewTrackIndices = null;
    state.current = removesCurrent
      ? Math.max(0, Math.min(previousCurrentIndex - removedBeforeCurrent, state.tracks.length - 1))
      : Math.max(0, Math.min(state.tracks.findIndex(track => track.path === currentPath), state.tracks.length - 1));
    if (state.tracks.length) {
      setPage("Library");
      if (removesCurrent) await setTrack(state.current, false);
      else updateUI();
    } else {
      state.current = 0;
      state.playing = false;
      state.elapsed = 0;
      state.duration = 0;
      setPage("Library");
      $("#now-title").textContent = "Nothing playing";
      $("#now-artist").textContent = "";
      $("#bar-title").textContent = "Nothing playing";
      $("#bar-artist").textContent = "";
      $("#total-time").textContent = "0:00";
      $("#elapsed-time").textContent = "0:00";
      updateLyricPreview(null, 0);
      window.__TAURI__?.event?.emit?.("mflac:player-state", { title: "Nothing playing", artist: "", duration: 0, elapsed: 0, playing: false, updatedAt: Date.now(), art: "" }).catch(() => {});
    }
    syncMultiSelectionUI();
    renderQueue();
    showToast(`Removed ${removed} track${removed === 1 ? "" : "s"} from MFLAC!; original files kept.`);
  } catch (error) {
    console.error("Bulk library removal failed:", error);
    showToast(`Could not remove selected tracks: ${String(error).slice(0, 100)}`);
  }
}

async function handleTrackCollectionClick(event) {
  if (handleMultiSelectionClick(event, $("#track-list"))) return;
  const menuButton = event.target.closest("[data-track-menu]");
  if (menuButton) { event.preventDefault(); event.stopPropagation(); openTrackMenu(menuButton); return; }
  const playlist = event.target.closest(".playlist-card");
  if (playlist) {
    try {
      const rows = await window.__TAURI__.core.invoke("get_playlist_tracks", { playlistId: Number(playlist.dataset.playlistId) });
      state.viewTrackIndices = rows.map(item => state.tracks.findIndex(track => track.path === item.path)).filter(index => index >= 0);
      state.page = `Playlist: ${playlist.dataset.playlistName}`;
      $("#page-title").textContent = playlist.dataset.playlistName;
      $("#list-heading").textContent = "Playlist tracks";
      $("#see-all").textContent = "Back to playlists";
      $("#playlist-add").hidden = false;
      renderTracks();
    } catch (error) { showToast("Could not open playlist."); console.error(error); }
    return;
  }
  const row = event.target.closest(".track-row");
  if (row) setTrack(Number(row.dataset.index), true);
}

$("#track-list").addEventListener("click", handleTrackCollectionClick);
$("#sort-key").addEventListener("change", (event) => applySort(event.target.value));
$("#sort-dir").addEventListener("click", () => applySort(state.sortKey, state.sortDir === "desc" ? "asc" : "desc"));
syncSortControls();

$("#track-list").addEventListener("contextmenu", async event => {
  const playlist = event.target.closest(".playlist-card");
  if (playlist) {
    event.preventDefault();
    if (confirm(`Delete playlist “${playlist.dataset.playlistName}”?`)) {
      try {
        await window.__TAURI__.core.invoke("delete_playlist", { playlistId: Number(playlist.dataset.playlistId) });
        renderPlaylists(); showToast("Playlist deleted.");
      } catch (error) { showToast(`Could not delete playlist: ${String(error).slice(0, 80)}`); }
    }
    return;
  }
  const row = event.target.closest(".track-row");
  if (!row) return;
  event.preventDefault();
  const button = row.closest(".track-row-shell")?.querySelector("[data-track-menu]");
  if (button) openTrackMenu(button);
});

$("#selection-mode-toggle").addEventListener("click", () => {
  if (selectionMode) setSelectionMode(false, true);
  else setSelectionMode(true, false);
});
$("#multi-select-all").addEventListener("click", () => {
  const searchOpen = $("#search-overlay").classList.contains("open") && $("#search-input").value.trim();
  const source = searchOpen ? $("#search-results") : $("#track-list");
  selectionMode = true;
  for (const index of visibleIndicesIn(source)) {
    const track = state.tracks[index];
    if (track?.path) selectedTrackPaths.add(track.path);
  }
  syncMultiSelectionUI();
});
$("#multi-clear").addEventListener("click", () => setSelectionMode(false, true));
$("#multi-queue").addEventListener("click", () => {
  const tracks = selectionActionTracks();
  if (tracks.length) addSelectedTracksToQueue(tracks);
});
$("#multi-play").addEventListener("click", async () => {
  const tracks = selectionActionTracks();
  if (tracks.length) await playSelectedTracks(tracks);
});
$("#multi-playlist").addEventListener("click", async () => {
  const tracks = selectionActionTracks();
  if (!tracks.length) return;
  try { await addSelectedTracksToPlaylist(tracks); }
  catch (error) { console.error("Bulk playlist addition failed:", error); showToast(`Could not add tracks to playlist: ${String(error).slice(0, 90)}`); }
});
$("#multi-favorite").addEventListener("click", async () => {
  const tracks = selectionActionTracks();
  if (!tracks.length) return;
  try { await setSelectedTracksFavorite(tracks); }
  catch (error) { console.error("Bulk favourites update failed:", error); showToast(`Could not update favourites: ${String(error).slice(0, 90)}`); }
});
$("#multi-remove").addEventListener("click", async () => {
  const tracks = selectionActionTracks();
  if (tracks.length) await removeSelectedTracksFromLibrary(tracks);
});

document
  .querySelectorAll(".nav-item")
  .forEach((button) =>
    button.addEventListener("click", () => setPage(button.dataset.page)),
  );
function enterPlayer() {
  const welcome = $("#welcome-view");
  if (welcome.classList.contains("welcome-hidden")) return;

  welcome.classList.add("welcome-hidden");
  $("#workspace").classList.add("workspace-visible");
  $("#workspace").setAttribute("aria-hidden", "false");
  document.body.classList.add("entered");

  // Freeze the last frame now (keeps the cross-fade smooth), free its memory afterwards.
  releaseIntroVideo();
}
function releaseIntroVideo() {
  const introVideo = $("#intro-video");
  if (!introVideo) return;
  try { introVideo.pause(); } catch {}
  // Wait for the welcome fade-out so there is no black flash, then release decoder + GPU memory.
  setTimeout(() => {
    try {
      introVideo.removeAttribute("src");
      introVideo.querySelectorAll("source").forEach((source) => source.remove());
      introVideo.load();
    } catch {}
    introVideo.remove();
  }, 1500);
}
// Never decode video while the window is hidden/minimized.
document.addEventListener("visibilitychange", () => {
  document.body.classList.toggle("window-hidden", document.hidden);
  setWebviewMemoryMode(document.hidden || mainWindowBackgroundMode);
  if (state.playing && state.nativeAudio) startNativePolling();
  const introVideo = $("#intro-video");
  if (!introVideo) return;
  if (document.hidden) introVideo.pause();
  else if (!document.body.classList.contains("entered")) introVideo.play().catch(() => {});
});

// Any click on the landing screen enters the player, except the Credits control.
$("#welcome-view").addEventListener("click", (event) => {
  if (event.target.closest("#credits-link")) return;
  enterPlayer();
});

$("#credits-link").addEventListener("click", (event) => {
  event.stopPropagation();
  $("#about-overlay").classList.add("open"); $("#about-overlay").setAttribute("aria-hidden","false");
});
$("#import-button").addEventListener("click", importMusicFolder);
$("#file-input").addEventListener("change", (event) => {
  importFiles(event.target.files);
  event.target.value = "";
});
$("#play-button").addEventListener("click", togglePlayback);
$("#feature-play").addEventListener("click", togglePlayback);
$("#previous-button").addEventListener("click", previousTrack);
$("#next-button").addEventListener("click", nextTrack);
$("#shuffle-button").addEventListener("click", () => {
  state.shuffle = !state.shuffle;
  updateUI();
});
$("#repeat-button").addEventListener("click", () => {
  state.repeat = state.repeat === "all" ? "off" : "all";
  updateUI();
  showToast(state.repeat === "all" ? "Repeat all songs" : "Repeat off");
});
$("#repeat-one-button").addEventListener("click", () => {
  state.repeat = state.repeat === "one" ? "off" : "one";
  updateUI();
  showToast(state.repeat === "one" ? "Repeating current song" : "Repeat off");
});
const mainSeek = $("#seek");
mainSeek.addEventListener("pointerdown", () => { mainSeekDragging = true; });
mainSeek.addEventListener("pointercancel", () => {
  mainSeekDragging = false;
  mainSeek.value = state.duration ? String((state.elapsed / state.duration) * 100) : "0";
  $("#elapsed-time").textContent = durationLabel(state.elapsed);
});
mainSeek.addEventListener("input", (event) => {
  const percent = Number(event.target.value) / 100;
  const duration = state.duration || audio.duration || 0;
  const previewSeconds = percent * duration;
  // Update only the local time label while dragging. Do not issue a decoder
  // seek or cross-window event for every pointer movement.
  $("#elapsed-time").textContent = durationLabel(previewSeconds);
});
mainSeek.addEventListener("change", async (event) => {
  const percent = Number(event.target.value) / 100;
  const duration = state.duration || audio.duration || 0;
  const seekTo = Math.max(0, Math.min(duration || Infinity, percent * duration));
  // Keep polling from painting over the user's seek until the single decoder
  // reposition command has completed.
  mainSeekDragging = true;
  try {
    if (state.nativeAudio) await window.__TAURI__.core.invoke("audio_seek", { seconds: seekTo });
    else if (Number.isFinite(audio.duration)) audio.currentTime = seekTo;
    state.elapsed = seekTo;
    $("#elapsed-time").textContent = durationLabel(seekTo);
    publishLyricsState();
    publishPlayerState(false, true);
  } catch (error) {
    console.error("Main player seek failed:", error);
    showToast("Could not seek to that position.");
  } finally {
    mainSeekDragging = false;
  }
});
mainSeek.addEventListener("blur", () => { mainSeekDragging = false; });
$("#volume").addEventListener("input", (event) => {
  audio.volume = Number(event.target.value);
  if (state.nativeAudio) window.__TAURI__.core.invoke("audio_set_volume", { volume: Number(event.target.value) }).catch(console.error);
});
$("#lyrics-toggle").addEventListener("click", openLyrics);
$("#bar-lyrics").addEventListener("click", openLyrics);
$("#expand-player").addEventListener("click", openLyrics);
$("#close-lyrics").addEventListener("click", closeLyrics);
$("#lyrics-overlay").addEventListener("click", (event) => {
  if (event.target.classList.contains("lyrics-backdrop")) closeLyrics();
});
async function toggleFavorite() {
  const track = currentTrack(); if (!track) return;
  try {
    if (state.nativeAudio && track.path) track.favorite = await window.__TAURI__.core.invoke("toggle_favorite", { trackPath: track.path });
    else { track.favorite = !track.favorite; localStorage.setItem("mflac-favorites", JSON.stringify(state.tracks.filter(t => t.favorite).map(trackKey))); }
    $("#favorite-button").textContent = track.favorite ? "♥" : "♡";
    $("#bar-favorite").textContent = track.favorite ? "♥" : "♡";
    $("#favorite-button").classList.toggle("favorited", track.favorite);
    $("#bar-favorite").classList.toggle("favorited", track.favorite);
    if (state.page === "Favourites") renderTracks();
    showToast(track.favorite ? "Added to favourites" : "Removed from favourites");
  } catch (error) { showToast("Could not update favourite state."); console.error(error); }
}
$("#favorite-button").addEventListener("click", toggleFavorite);
$("#bar-favorite").addEventListener("click", toggleFavorite);
$("#playlist-add").addEventListener("click", async () => {
  if (!state.page.startsWith("Playlist:")) return;
  const playlistName = state.page.slice("Playlist:".length).trim();
  try {
    const playlists = await window.__TAURI__.core.invoke("list_playlists");
    const target = playlists.find(item => item.name === playlistName);
    if (!target) throw new Error("Playlist not found.");
    const mode = prompt("Add to playlist:\n1 = Select tracks from your library by visible row numbers\n2 = Import a folder and add every supported audio track in it");
    if (mode === "1") {
      const selection = prompt("Enter track numbers separated by commas (example: 1, 3, 5).");
      if (!selection) return;
      const indices = [...new Set(selection.split(",").map(v => Number(v.trim()) - 1).filter(i => Number.isInteger(i) && i >= 0 && i < state.tracks.length))];
      for (const index of indices) await window.__TAURI__.core.invoke("add_to_playlist", { playlistId: target.id, trackPath: state.tracks[index].path });
    } else if (mode === "2") {
      const choose = window.__TAURI__.dialog?.open;
      if (!choose) throw new Error("Folder selection is unavailable.");
      const chosen = await choose({ directory:true, multiple:false, title:"Choose a music folder to add to this playlist" });
      if (!chosen) return;
      await window.__TAURI__.core.invoke("scan_music_folder", { folderPath: chosen });
      const rows = await window.__TAURI__.core.invoke("get_library");
      const prefix = chosen.replace(/[\\/]+$/, "") + (chosen.includes("\\") ? "\\" : "/");
      const inFolder = rows.filter(row => row.path.startsWith(prefix));
      for (const row of inFolder) await window.__TAURI__.core.invoke("add_to_playlist", { playlistId: target.id, trackPath: row.path });
      const convert = window.__TAURI__.core.convertFileSrc;
      state.tracks = rows.map(row => ({ ...row, id:row.id||row.path, durationSeconds:Number(row.duration)||0, duration:durationLabel(Number(row.duration)||0), tone:"#a99b83", src:convert(row.path), lrc:row.lyrics||"", favorite:Boolean(row.favorite) }));
      showToast(`Added ${inFolder.length} tracks from the selected folder.`);
    } else return;
    const updated = await window.__TAURI__.core.invoke("get_playlist_tracks", { playlistId:target.id });
    state.viewTrackIndices = updated.map(row => state.tracks.findIndex(track => track.path === row.path)).filter(i => i >= 0);
    renderTracks();
  } catch(error) { console.error(error); showToast(`Could not add playlist tracks: ${String(error).slice(0,90)}`); }
});

$("#see-all").addEventListener("click", async () => {
  if(state.page.startsWith("Playlist:")) { setPage("Playlists"); return; }
  else if(state.page === "Playlists") { const name=prompt("New playlist name:"); if(!name?.trim()) return; try { await window.__TAURI__.core.invoke("create_playlist",{name:name.trim()}); renderPlaylists(); showToast("Playlist created."); } catch(error){ showToast(`Could not create playlist: ${String(error).slice(0,70)}`); } }
  else setPage("Library");
});
$("#view-toggle").addEventListener("click", () =>
  $(".track-list").classList.toggle("compact"),
);
function closeSearch() {
  const overlay = $("#search-overlay");
  overlay.classList.remove("open");
  overlay.setAttribute("aria-hidden", "true");
  $("#search-input").value = "";
  $("#search-results").innerHTML = "";
  $("#search-results-meta").textContent = "Search across your local library.";
}

$("#search-trigger").addEventListener("click", () => {
  $("#search-overlay").classList.add("open");
  $("#search-overlay").setAttribute("aria-hidden", "false");
  $("#search-input").focus();
});
$("#close-search").addEventListener("click", closeSearch);
$("#search-overlay").addEventListener("click", event => {
  if (event.target === $("#search-overlay")) closeSearch();
});
$("#search-input").addEventListener("input", event => {
  const query = event.target.value.trim().toLowerCase();
  const results = $("#search-results");
  const meta = $("#search-results-meta");
  if (!query) {
    results.innerHTML = "";
    meta.textContent = "Search across your local library.";
    return;
  }
  const filtered = state.tracks
    .map((track, index) => ({ track, index }))
    .filter(({ track }) => `${track.title} ${track.artist} ${track.album} ${track.genre || ""} ${track.path || ""}`.toLowerCase().includes(query));
  meta.textContent = filtered.length === 1 ? "1 matching track" : `${filtered.length} matching tracks`;
  results.innerHTML = filtered.length
    ? filtered.map(({ track, index }) => trackRowMarkup(track, index)).join("")
    : `<p class="search-empty">No tracks match “${safeText(event.target.value.trim())}”.</p>`;
  syncMultiSelectionUI();
});
$("#search-results").addEventListener("click", async event => {
  if (handleMultiSelectionClick(event, $("#search-results"))) return;
  const menuButton = event.target.closest("[data-track-menu]");
  if (menuButton) { event.preventDefault(); event.stopPropagation(); openTrackMenu(menuButton); return; }
  const row = event.target.closest(".track-row");
  if (!row) return;
  const index = Number(row.dataset.index);
  closeSearch();
  setTrack(index, true);
});

audio.addEventListener("error", () => {
  const error = audio.error;
  if (!error) return;
  console.error("Audio element error:", {
    code: error.code,
    message: error.message,
    source: audio.currentSrc,
    track: currentTrack()?.path || currentTrack()?.title,
  });
  state.playing = false;
  updateUI();
});
audio.addEventListener("waiting", () => {
  // Do not repaint the full interface while the media pipeline buffers.
  showToast("Loading audio…");
});
audio.addEventListener("loadedmetadata", () => {
  state.duration = audio.duration;
  $("#total-time").textContent = durationLabel(audio.duration);
  publishLyricsState();
});
audio.addEventListener("timeupdate", () => {
  state.elapsed = audio.currentTime;
  state.duration = audio.duration || state.duration;
  updateLyricPreview(currentTrack(), audio.currentTime);
  if (!mainSeekDragging) {
    $("#elapsed-time").textContent = durationLabel(audio.currentTime);
    $("#seek").value = audio.duration
      ? (audio.currentTime / audio.duration) * 100
      : 0;
  }
  publishLyricsState();
});
audio.addEventListener("play", () => {
  state.playing = true;
  updateUI();
});
audio.addEventListener("pause", () => {
  if (!audio.ended) {
    state.playing = false;
    updateUI();
  }
});
audio.addEventListener("ended", () => {
  if (state.repeat === "one") {
    audio.currentTime = 0;
    audio.play();
  } else if (state.repeat === "all" || state.current < state.tracks.length - 1)
    nextTrack();
  else pause();
});
window.addEventListener("keydown", (event) => {
  if (event.target.matches("input,textarea,select")) return;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
    const searchOpen = $("#search-overlay").classList.contains("open") && $("#search-input").value.trim();
    const source = searchOpen ? $("#search-results") : $("#track-list");
    event.preventDefault();
    selectionMode = true;
    for (const index of visibleIndicesIn(source)) {
      const track = state.tracks[index];
      if (track?.path) selectedTrackPaths.add(track.path);
    }
    syncMultiSelectionUI();
    return;
  }
  if (!document.body.classList.contains("entered") && (event.key === "Enter" || event.code === "Space")) { event.preventDefault(); enterPlayer(); return; }
  if (event.code === "Space") {
    event.preventDefault();
    togglePlayback();
  }
  if (event.key === "Escape" && $("#search-overlay")?.classList.contains("open")) {
    closeSearch();
    return;
  }
  if (event.key === "Escape" && selectionMode) {
    setSelectionMode(false, true);
    return;
  }
  if (event.key === "Escape") {
    closeLyrics();
    closeSearch();
    closeTrackMenu();
    ["settings-overlay","queue-overlay","about-overlay"].forEach(id=>{ const node=$("#"+id); node?.classList.remove("open"); node?.setAttribute("aria-hidden","true"); });
  }
  if (event.key === "ArrowRight" && (event.altKey || event.ctrlKey)) { event.preventDefault(); nextTrack(); }
  if (event.key === "ArrowLeft" && (event.altKey || event.ctrlKey)) { event.preventDefault(); previousTrack(); }
  if (event.ctrlKey && event.key.toLowerCase() === "f") { event.preventDefault(); $("#search-trigger").click(); }
  if (event.ctrlKey && event.key.toLowerCase() === "q") { event.preventDefault(); toggleQueue(); }
  if (event.ctrlKey && event.key.toLowerCase() === "l") { event.preventDefault(); openLyrics(); }
});

const tauriEvents = window.__TAURI__?.event;
if (tauriEvents?.listen) {
  tauriEvents.listen("mflac:mini-ready", async () => {
    publishPlayerState(true);
    await tauriEvents.emit?.("mflac:mini-background-mode", { enabled: mainWindowBackgroundMode }).catch(() => {});
  });
  tauriEvents.listen("mflac:mini-action", async (event) => {
    const payload = event.payload || {};
    const action = payload.action;
    if (action === "play-pause") await togglePlayback();
    else if (action === "next") await nextTrack();
    else if (action === "previous") await previousTrack();
    else if (action === "seek") {
      const requested = Number(payload.seconds);
      if (!Number.isFinite(requested)) return;
      const duration = Math.max(0, Number(state.duration || currentTrack()?.durationSeconds) || 0);
      const seconds = Math.max(0, duration > 0 ? Math.min(duration, requested) : requested);
      try {
        if (state.nativeAudio) await window.__TAURI__.core.invoke("audio_seek", { seconds });
        else if (Number.isFinite(audio.duration)) audio.currentTime = Math.min(audio.duration, seconds);
        state.elapsed = seconds;
        $("#elapsed-time").textContent = durationLabel(seconds);
        $("#seek").value = duration > 0 ? (seconds / duration) * 100 : 0;
        lastPublishedAt = 0;
        publishPlayerState(false, true);
      } catch (error) {
        console.error("Mini-player seek failed:", error);
        showToast("Could not seek to that position.");
      }
    } else if (action === "open-main") {
      await window.__TAURI__?.window?.getCurrentWindow?.().show?.();
      await window.__TAURI__?.window?.getCurrentWindow?.().setFocus?.();
    }
  });
  tauriEvents.listen("mflac:lyrics-action", async (event) => {
    const payload = event.payload || {};
    if (payload.action !== "seek") return;
    const requested = Number(payload.seconds);
    if (!Number.isFinite(requested)) return;
    const duration = Math.max(0, Number(state.duration || currentTrack()?.durationSeconds) || 0);
    const seconds = Math.max(0, duration > 0 ? Math.min(duration, requested) : requested);
    try {
      if (state.nativeAudio) await window.__TAURI__.core.invoke("audio_seek", { seconds });
      else if (Number.isFinite(audio.duration)) audio.currentTime = Math.min(audio.duration, seconds);
      else return;
      state.elapsed = seconds;
      $("#elapsed-time").textContent = durationLabel(seconds);
      $("#seek").value = duration > 0 ? (seconds / duration) * 100 : 0;
      mainSeekDragging = false;
      lastPublishedAt = 0;
      publishLyricsState();
      publishPlayerState(false, true);
    } catch (error) {
      console.error("Lyrics-window seek failed:", error);
      showToast("Could not seek to that position.");
    }
  });
  tauriEvents.listen("mflac:lyrics-ready", () => publishLyricsState(true));
  tauriEvents.listen("mflac:lyrics-closed", () => { state.lyricsOpen = false; });
  tauriEvents.listen("mflac:lyrics-loaded", (event) => {
    const payload = event.payload || {};
    const track = state.tracks.find((item) => trackKey(item) === payload.trackId);
    if (track && typeof payload.lyrics === "string") {
      track.lrc = payload.lyrics;
      delete track._previewLyricsSource;
      delete track._previewLyricsRows;
      if (track === currentTrack()) updateLyricPreview(track, state.nativeAudio ? state.elapsed : audio.currentTime);
      window.__TAURI__?.core?.invoke?.("save_track_lyrics", { trackPath: track.path, content: payload.lyrics }).catch(console.error);
      publishLyricsState();
      showToast("Lyrics saved to your local library.");
    }
  });
}

renderTracks();
updateUI();
renderQueue();
loadLibrary();
function initialiseGardenText() {
  document.querySelectorAll("[data-garden]").forEach((line, lineIndex) => {
    const text = line.dataset.garden || line.textContent;
    line.textContent = "";
    [...text].forEach((character, index) => {
      const span = document.createElement("span");
      span.className = character === " " ? "garden-space" : "garden-letter";
      span.textContent = character;
      span.style.setProperty("--letter-index", index);
      span.style.setProperty("--line-index", lineIndex);
      line.append(span);
    });
  });
}
initialiseGardenText();
startMiniPlayerMinimizeWatcher();
window.addEventListener("beforeunload", () => {
  for (const url of state.objectUrls.values()) URL.revokeObjectURL(url);
});

}
