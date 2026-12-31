import "./lyrics-window.css";

const app = document.querySelector("#app");
app.innerHTML = `
  <main class="lyrics-stage" aria-label="Fullscreen synchronized lyrics">
    <div class="lyrics-bg" aria-hidden="true">
      <div class="bg-layer" id="bg-a"></div>
      <div class="bg-layer" id="bg-b"></div>
      <div class="bg-glow"></div>
      <div class="bg-vignette"></div>
    </div>
    <header class="lyrics-topbar" data-tauri-drag-region>
      <div class="lyrics-brand" data-tauri-drag-region>
        <span class="brand-glyph">M</span>
        <span class="brand-word">MFLAC<span> / LIVE LYRICS</span></span>
      </div>
      <div class="lyrics-actions">
        <button class="lyrics-action" id="load-lyrics" type="button">LOAD LRC</button>
        <button class="lyrics-action lyrics-close" id="close-window" type="button" aria-label="Close lyrics window" title="Close lyrics window · Esc">CLOSE <span>×</span></button>
      </div>
      <input id="lrc-file" type="file" accept=".lrc,.txt,text/plain" hidden />
    </header>

    <section class="lyrics-main">
      <aside class="lyrics-cover-panel">
        <div class="cover-frame">
          <img id="cover-img" alt="" hidden draggable="false" />
          <div class="cover-placeholder" id="cover-placeholder">♪</div>
        </div>
        <div class="cover-meta">
          <h2 id="cover-title">Waiting for a track</h2>
          <p id="cover-artist"></p>
          <span id="cover-album"></span>
        </div>
      </aside>
      <div class="lyrics-body">
      <div class="lyrics-trackline">
        <span class="track-pulse" aria-hidden="true"></span>
        <span id="track-title">WAITING FOR A TRACK</span>
        <span class="track-separator">—</span>
        <span id="track-artist">OPEN MFLAC! AND START PLAYING</span>
      </div>

      <div class="lyrics-display" aria-live="polite" aria-atomic="true">
        <div class="lyrics-kicker" id="lyrics-kicker">WAITING FOR PLAYER</div>
        <div class="lyrics-current-wrap" id="lyrics-current-wrap" hidden>
          <p class="lyrics-current" id="lyrics-current">♪</p>
        </div>
        <div class="lyrics-empty" id="lyrics-empty">
          <span class="empty-symbol">♪</span>
          <h1 id="empty-title">Waiting for a track</h1>
          <p id="empty-copy">Start playing music in MFLAC! to display synchronized lyrics here.</p>
          <button id="load-lyrics-empty" type="button">CHOOSE LRC FILE</button>
        </div>
      </div>

      <footer class="lyrics-footer">
        <span id="elapsed">0:00</span>
        <input id="lyrics-seek" class="lyrics-seek" type="range" min="0" max="1000" step="1" value="0" aria-label="Seek through track" disabled />
        <span id="duration">0:00</span>
      </footer>
      </div>
    </section>
    <div class="lyrics-corner-note">ESC TO CLOSE</div>
  </main>
`;

const $ = (selector) => document.querySelector(selector);
const tauri = window.__TAURI__;
const currentWindow = tauri?.window?.getCurrentWindow?.()
  || tauri?.webviewWindow?.getCurrentWebviewWindow?.();
let currentTrack = null;
const lyricsSeek = $("#lyrics-seek");
let lyricsSeekDragging = false;
let lyricRows = [];
let lastActive = -2;
let lastRenderedTrack = "";
let lastPlainLyrics = "";

function formatTime(seconds) {
  const safe = Math.max(0, Math.floor(Number(seconds) || 0));
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, "0")}`;
}

function parseLrc(source) {
  const rows = [];
  const timestampPattern = /\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
  for (const rawLine of String(source || "").split(/\r?\n/)) {
    const matches = [...rawLine.matchAll(timestampPattern)];
    const text = rawLine.replace(timestampPattern, "").trim();
    if (!text || !matches.length) continue;
    for (const match of matches) {
      const fraction = (match[3] || "0").padEnd(3, "0").slice(0, 3);
      const time = Number(match[1]) * 60 + Number(match[2]) + Number(fraction) / 1000;
      rows.push({ time, text });
    }
  }
  return rows.sort((a, b) => a.time - b.time);
}

function showEmpty(title, copy, status = "NO SYNCED LYRICS") {
  $(".lyrics-display").classList.add("is-empty");
  $("#lyrics-current-wrap").hidden = true;
  $("#lyrics-empty").hidden = false;
  $("#empty-title").textContent = title;
  $("#empty-copy").textContent = copy;
  $("#lyrics-kicker").textContent = status;
}

function plainLyricsText(source) {
  return String(source || "")
    .split(/\r?\n/)
    .map((line) => line.replace(/\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g, "").trim())
    .filter((line) => line && !/^\[[a-z]{1,3}:.+\]$/i.test(line))
    .join("\n");
}

function renderLyrics(elapsed = 0) {
  if (!lyricRows.length) {
    const plain = plainLyricsText(currentTrack?.lyrics || "");
    if (plain) {
      // Embedded lyrics without timestamps are still valid lyrics. They cannot
      // be time-highlighted, so show the complete text instead of a blank page.
      // The single-current-line mode remains reserved for timestamped LRC.
      if (lastPlainLyrics === plain && $("#lyrics-current")?.classList.contains("lyrics-plain")) return;
      lastPlainLyrics = plain;
      lastActive = -1;
      const display = $(".lyrics-display");
      display.classList.remove("is-empty");
      $("#lyrics-empty").hidden = true;
      const wrap = $("#lyrics-current-wrap");
      wrap.hidden = false;
      const line = $("#lyrics-current");
      line.className = "lyrics-current lyrics-plain lyric-enter";
      line.textContent = plain;
      void line.offsetWidth;
      line.classList.add("lyric-enter-active");
      $("#lyrics-kicker").textContent = "LOCAL LYRICS · NO TIMESTAMPS";
      return;
    }
    lastPlainLyrics = "";

    showEmpty(
      "No local lyrics loaded",
      "This track has no embedded or saved lyrics. Load an LRC or text lyrics file to display them here.",
      "NO LYRICS AVAILABLE",
    );
    return;
  }

  let active = -1;
  for (let i = 0; i < lyricRows.length; i += 1) {
    if (lyricRows[i].time <= elapsed) active = i;
    else break;
  }

  lastPlainLyrics = "";
  if (active < 0) {
    lastActive = -2;
    showEmpty("Let the song begin", "The first synchronized lyric has not started yet.", "WAITING FOR FIRST LINE");
    return;
  }

  if (active === lastActive) return;
  lastActive = active;
  $(".lyrics-display").classList.remove("is-empty");
  $("#lyrics-empty").hidden = true;
  const wrap = $("#lyrics-current-wrap");
  wrap.hidden = false;
  const line = document.createElement("p");
  line.className = "lyrics-current lyric-enter";
  line.textContent = lyricRows[active].text;
  const previous = $("#lyrics-current");
  previous.replaceWith(line);
  line.id = "lyrics-current";
  void line.offsetWidth;
  line.classList.add("lyric-enter-active");
  $("#lyrics-kicker").textContent = "SING ALONG";
}

function estimatedElapsed() {
  if (!currentTrack) return 0;
  const base = Math.max(0, Number(currentTrack.elapsed) || 0);
  const drift = currentTrack.playing
    ? Math.max(0, (Date.now() - (Number(currentTrack.updatedAt) || Date.now())) / 1000)
    : 0;
  const duration = Math.max(0, Number(currentTrack.duration) || 0);
  return duration > 0 ? Math.min(duration, base + drift) : base + drift;
}

function updateLyricsClock() {
  if (!currentTrack || document.hidden) return;
  const elapsed = estimatedElapsed();
  const duration = Number(currentTrack.duration) || 0;
  $("#elapsed").textContent = formatTime(elapsed);
  $("#duration").textContent = formatTime(duration);
  const progress = duration > 0 ? Math.min(100, (elapsed / duration) * 100) : 0;
  if (!lyricsSeekDragging) lyricsSeek.value = String(Math.round(progress * 10));
  lyricsSeek.disabled = duration <= 0;
  lyricsSeek.style.setProperty("--seek-progress", `${progress}%`);
  renderLyrics(elapsed);
}

lyricsSeek.addEventListener("input", () => {
  lyricsSeekDragging = true;
  const duration = Number(currentTrack?.duration) || 0;
  if (duration <= 0) return;
  const progress = Number(lyricsSeek.value) / 10;
  const previewElapsed = (Number(lyricsSeek.value) / 1000) * duration;
  lyricsSeek.style.setProperty("--seek-progress", `${progress}%`);
  $("#elapsed").textContent = formatTime(previewElapsed);
  renderLyrics(previewElapsed);
});

lyricsSeek.addEventListener("change", async () => {
  const duration = Number(currentTrack?.duration) || 0;
  if (!currentTrack || duration <= 0) {
    lyricsSeekDragging = false;
    updateLyricsClock();
    return;
  }
  const seconds = Math.max(0, Math.min(duration, (Number(lyricsSeek.value) / 1000) * duration));
  try {
    await tauri?.event?.emit?.("mflac:lyrics-action", { action: "seek", seconds });
  } catch (error) {
    console.error("Lyrics-window seek request failed:", error);
  } finally {
    lyricsSeekDragging = false;
    updateLyricsClock();
  }
});

lyricsSeek.addEventListener("pointercancel", () => {
  lyricsSeekDragging = false;
  updateLyricsClock();
});
lyricsSeek.addEventListener("blur", () => {
  if (lyricsSeekDragging) {
    lyricsSeekDragging = false;
    updateLyricsClock();
  }
});

function applyTrack(payload) {
  if (!payload) return;
  const id = payload.trackId || "";
  const changed = id !== lastRenderedTrack;
  const lyricsChanged = changed || (Object.prototype.hasOwnProperty.call(payload, "lyrics") && currentTrack?.lyrics !== payload.lyrics);
  currentTrack = { ...(currentTrack || {}), ...payload };
  if (lyricsChanged) {
    lyricRows = parseLrc(currentTrack.lyrics || "");
    lastActive = -2;
    lastPlainLyrics = "";
    lastRenderedTrack = id;
  }
  $("#track-title").textContent = currentTrack.title || "UNKNOWN TRACK";
  $("#track-artist").textContent = currentTrack.artist || "UNKNOWN ARTIST";
  document.documentElement.style.setProperty("--lyrics-accent", currentTrack.tone || "#b9a98e");
  $("#cover-title").textContent = currentTrack.title || "Unknown track";
  $("#cover-artist").textContent = currentTrack.artist || "Unknown artist";
  $("#cover-album").textContent = currentTrack.album || "";
  if (Object.prototype.hasOwnProperty.call(payload, "cover")) applyCover(payload.cover, payload.coverBg);
  updateLyricsClock();
}

// Cross-fade between two static backdrop layers (opacity only, so it is cheap to animate).
let activeBg = "bg-b";
function applyCover(cover, background) {
  const image = $("#cover-img");
  const placeholder = $("#cover-placeholder");
  if (cover) { image.src = cover; image.hidden = false; placeholder.hidden = true; }
  else { image.removeAttribute("src"); image.hidden = true; placeholder.hidden = false; }

  const next = activeBg === "bg-a" ? "bg-b" : "bg-a";
  const incoming = $(`#${next}`);
  const outgoing = $(`#${activeBg}`);
  incoming.style.backgroundImage = background ? `url("${background}")` : "none";
  incoming.classList.add("on");
  outgoing.classList.remove("on");
  activeBg = next;
}

async function hideLyricsWindow() {
  // Tell the main window first, then ask the backend to close this window entirely so the
  // fullscreen WebView's memory is released (it is recreated on the next open).
  try { await tauri?.event?.emit?.("mflac:lyrics-closed"); } catch {}
  try { await tauri.core.invoke("set_lyrics_window_visible", { visible: false, focus: false }); }
  catch (error) {
    console.debug("Falling back to hiding the lyrics window:", error);
    try { await currentWindow?.hide?.(); } catch {}
  }
}

$("#load-lyrics").addEventListener("click", () => $("#lrc-file").click());
$("#load-lyrics-empty").addEventListener("click", () => $("#lrc-file").click());
$("#close-window").addEventListener("click", hideLyricsWindow);
$("#lrc-file").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  if (!file || !currentTrack) return;
  const text = await file.text();
  currentTrack.lyrics = text;
  lyricRows = parseLrc(text);
  lastActive = -2;
  renderLyrics(estimatedElapsed());
  tauri?.event?.emit?.("mflac:lyrics-loaded", {
    trackId: currentTrack.trackId,
    lyrics: text,
  }).catch(() => {});
  event.target.value = "";
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    hideLyricsWindow();
  }
});

let lyricsClockTimer = 0;
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    if (lyricsClockTimer) window.clearInterval(lyricsClockTimer);
    lyricsClockTimer = 0;
  } else if (!lyricsClockTimer) {
    lyricsClockTimer = window.setInterval(updateLyricsClock, 250);
    updateLyricsClock();
  }
});
if (!document.hidden) lyricsClockTimer = window.setInterval(updateLyricsClock, 250);

if (tauri?.event?.listen) {
  tauri.event.listen("mflac:lyrics-state", (event) => applyTrack(event.payload));
  tauri.event.emit("mflac:lyrics-ready").catch(() => {});
}
