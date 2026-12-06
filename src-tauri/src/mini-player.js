import "./mini-player.css";

const app = document.querySelector("#app");
const tauri = window.__TAURI__;
const $ = (selector) => document.querySelector(selector);
const currentWindow = tauri?.webviewWindow?.getCurrentWebviewWindow?.()
  || tauri?.window?.getCurrentWindow?.();
const invoke = tauri?.core?.invoke;

let snapshot = null;
let progressTimer = 0;
let lastElapsedSecond = -1;
let positionSaveTimer = 0;
let isSeeking = false;
let previewElapsed = null;
let miniMode = "full";
let modeChangeInProgress = false;
let backgroundMode = false;

app.innerHTML = `
  <main class="mini-shell" data-mode="full" aria-label="MFLAC mini player">
    <div class="mini-art" id="mini-art" data-tauri-drag-region></div>
    <section class="mini-info" id="mini-drag-surface" data-tauri-drag-region title="Drag here to move the mini-player">
      
      <strong class="mini-title"><span id="mini-title">Nothing playing</span></strong>
      <span class="mini-artist" id="mini-artist">Choose a track in the main window</span>
      <input class="mini-seek" id="mini-seek" type="range" min="0" max="1000" step="1" value="0" aria-label="Seek through current track" title="Seek through current track">
      <div class="mini-times"><span id="mini-elapsed">0:00</span><span id="mini-duration">0:00</span></div>
    </section>
    <div class="mini-wave" id="mini-wave" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></div>
    <div class="mini-controls">
      <button id="mini-previous" aria-label="Previous track" title="Previous">|◀</button>
      <button id="mini-play" class="mini-play" aria-label="Play or pause" title="Play or pause">▶</button>
      <button id="mini-next" aria-label="Next track" title="Next">▶|</button>
      <button id="mini-close" class="mini-close" aria-label="Hide mini-player" title="Hide">×</button>
    </div>
    <span class="mini-measure" id="mini-measure" aria-hidden="true"></span>
    <button id="mini-mode-toggle" class="mini-mode-toggle" type="button" aria-label="Switch mini-player mode" title="Switch mini-player mode">⌁</button>
  </main>`;

function time(value) {
  const seconds = Math.max(0, Math.floor(Number(value) || 0));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function estimatedElapsed() {
  if (!snapshot) return 0;
  const base = Math.max(0, Number(snapshot.elapsed) || 0);
  const drift = snapshot.playing ? Math.max(0, (Date.now() - snapshot.updatedAt) / 1000) : 0;
  const duration = Math.max(0, Number(snapshot.duration) || 0);
  return duration > 0 ? Math.min(duration, base + drift) : base + drift;
}

function paintFrame() {
  if (!snapshot || document.hidden) return;
  const duration = Math.max(0, Number(snapshot.duration) || 0);
  const elapsed = isSeeking && previewElapsed !== null ? previewElapsed : estimatedElapsed();
  const second = Math.floor(elapsed);
  if (second !== lastElapsedSecond) {
    lastElapsedSecond = second;
    $("#mini-elapsed").textContent = time(elapsed);
  }
  const seek = $("#mini-seek");
  if (seek && !isSeeking) seek.value = duration > 0 ? String(Math.round(Math.min(1, elapsed / duration) * 1000)) : "0";
  if (seek) seek.style.setProperty("--seek-progress", `${duration > 0 ? Math.min(100, (elapsed / duration) * 100) : 0}%`);
}

function startProgressUpdates() {
  if (progressTimer || !snapshot?.playing || document.hidden) return;
  paintFrame();
  progressTimer = window.setInterval(paintFrame, backgroundMode ? 1000 : 250);
}
function stopProgressUpdates() {
  if (progressTimer) window.clearInterval(progressTimer);
  progressTimer = 0;
}

function setBackgroundMode(enabled) {
  const next = Boolean(enabled);
  if (backgroundMode === next) return;
  backgroundMode = next;
  document.documentElement.classList.toggle("background-mode", backgroundMode);
  stopProgressUpdates();
  if (snapshot?.playing) startProgressUpdates();
  else paintFrame();
}

function apply(payload) {
  if (!payload) return;
  const changedTrack = snapshot?.trackId !== payload.trackId;
  const artWasSent = Object.prototype.hasOwnProperty.call(payload, "art");
  snapshot = { ...(snapshot || {}), ...payload, updatedAt: Number(payload.updatedAt) || Date.now() };
  const nextTitle = payload.title || "Unknown track";
  const titleChanged = $("#mini-title").textContent !== nextTitle;
  $("#mini-title").textContent = nextTitle;
  $("#mini-artist").textContent = payload.artist || "Unknown artist";
  $("#mini-play").textContent = payload.playing ? "Ⅱ" : "▶";
  $("#mini-play").setAttribute("aria-label", payload.playing ? "Pause" : "Play");
  $("#mini-duration").textContent = time(payload.duration);
  document.documentElement.style.setProperty("--mini-accent", payload.accent || "#9ac9d2");
  $(".mini-shell")?.classList.toggle("is-playing", Boolean(payload.playing));
  if (artWasSent || changedTrack) {
    if (snapshot.art) {
      $("#mini-art").style.backgroundImage = `url("${snapshot.art}")`;
      $("#mini-art").classList.add("has-art");
    } else {
      $("#mini-art").style.backgroundImage = "";
      $("#mini-art").classList.remove("has-art");
    }
  }
  lastElapsedSecond = -1;
  stopProgressUpdates();
  if (payload.playing) startProgressUpdates();
  else paintFrame();
  if (titleChanged) {
    if (miniMode === "island") void refreshIslandSize(true);
    else updateMarquee();
  }
}

function action(actionName, extra = {}) {
  tauri?.event?.emit?.("mflac:mini-action", { action: actionName, ...extra }).catch(() => {});
}

// ── Adaptive sizing ──────────────────────────────────────────────────────────
// Full mode is a compact card. Island mode is a slim pill whose WIDTH follows the title, so
// it covers as little of the screen as possible. Hovering an island "peeks" the controls.
const FULL_SIZE = { width: 300, height: 80 };
const ISLAND_HEIGHT = 38;
const PEEK_EXTRA = 118;
let peeking = false;
let currentSize = { ...FULL_SIZE };
let sizeToken = 0;
let peekTimer = 0;
let marqueeTimer = 0;

function measureTitleWidth(text) {
  const probe = $("#mini-measure");
  if (!probe) return 120;
  probe.textContent = text || "Nothing playing";
  return Math.ceil(probe.getBoundingClientRect().width);
}

function islandTargetSize() {
  const title = snapshot?.title || "Nothing playing";
  const textWidth = Math.min(measureTitleWidth(title), 210);
  // left pad + text + gap + waveform + right pad
  const base = Math.min(300, Math.max(150, 20 + textWidth + 12 + 34 + 16));
  return { width: peeking ? Math.min(base, 220) + PEEK_EXTRA : base, height: ISLAND_HEIGHT };
}

async function resizeWindow(target, animate = true) {
  const LogicalSize = tauri?.dpi?.LogicalSize;
  if (!currentWindow?.setSize || !LogicalSize) return;
  const token = ++sizeToken;
  const from = { ...currentSize };
  const steps = animate ? 7 : 1;
  try {
    for (let step = 1; step <= steps; step += 1) {
      if (token !== sizeToken) return;           // a newer resize superseded this one
      const t = step / steps;
      const eased = 1 - Math.pow(1 - t, 3);      // ease-out
      const width = Math.round(from.width + (target.width - from.width) * eased);
      const height = Math.round(from.height + (target.height - from.height) * eased);
      await currentWindow.setSize(new LogicalSize(width, height));
      currentSize = { width, height };
      if (steps > 1 && step < steps) await new Promise((resolve) => setTimeout(resolve, 18));
    }
  } catch (error) {
    console.warn("Could not resize mini-player window:", error);
  }
}

function updateMarquee() {
  window.clearTimeout(marqueeTimer);
  marqueeTimer = window.setTimeout(() => {
    const holder = document.querySelector(".mini-title");
    const text = $("#mini-title");
    if (!holder || !text) return;
    text.classList.remove("marquee");
    text.style.removeProperty("--marquee-shift");
    const overflow = text.scrollWidth - holder.clientWidth;
    if (overflow > 6) {
      text.style.setProperty("--marquee-shift", `-${overflow + 8}px`);
      text.classList.add("marquee");
    }
  }, 260);   // wait for the window resize animation to settle
}

async function refreshIslandSize(animate = true) {
  if (miniMode !== "island") return;
  await resizeWindow(islandTargetSize(), animate);
  updateMarquee();
}

function setPeek(next) {
  if (miniMode !== "island" || peeking === next) return;
  peeking = next;
  $(".mini-shell").classList.toggle("peek", next);
  void refreshIslandSize(true);
}

async function setMiniMode(nextMode, persist = true) {
  if (modeChangeInProgress) return;
  const mode = nextMode === "island" ? "island" : "full";
  if (mode === miniMode && !persist) return;
  modeChangeInProgress = true;
  const shell = $(".mini-shell");
  const LogicalSize = tauri?.dpi?.LogicalSize;
  shell.dataset.mode = mode;
  shell.classList.remove("peek");
  peeking = false;
  $("#mini-mode-toggle").textContent = mode === "island" ? "⤢" : "⌁";
  $("#mini-mode-toggle").setAttribute("aria-label", mode === "island" ? "Switch to full mini-player" : "Switch to floating island mode");
  $("#mini-mode-toggle").title = mode === "island" ? "Expand mini-player" : "Use floating island mode";
  miniMode = mode;
  try {
    if (currentWindow?.setMinSize && LogicalSize) await currentWindow.setMinSize(new LogicalSize(140, 34));
  } catch (error) {
    console.warn("Could not relax mini-player minimum size:", error);
  }
  if (mode === "island") await refreshIslandSize(Boolean(snapshot));
  else { await resizeWindow(FULL_SIZE, Boolean(snapshot)); updateMarquee(); }
  if (persist && invoke) {
    invoke("set_app_state", { key: "miniPlayerMode", value: mode }).catch((error) => console.debug("Could not save mini-player mode:", error));
  }
  modeChangeInProgress = false;
}

async function loadMiniMode() {
  let savedMode = "full";
  try {
    const saved = await invoke?.("get_app_state", { key: "miniPlayerMode" });
    if (saved === "island" || saved === "full") savedMode = saved;
  } catch (error) {
    console.debug("Mini-player mode preference unavailable:", error);
  }
  await setMiniMode(savedMode, false);
}

const seekControl = $("#mini-seek");
seekControl.addEventListener("pointerdown", () => { isSeeking = true; });
seekControl.addEventListener("pointerup", () => {
  window.setTimeout(() => {
    if (isSeeking) { isSeeking = false; previewElapsed = null; paintFrame(); }
  }, 120);
});
seekControl.addEventListener("pointercancel", () => { isSeeking = false; previewElapsed = null; paintFrame(); });
seekControl.addEventListener("input", () => {
  const duration = Math.max(0, Number(snapshot?.duration) || 0);
  previewElapsed = duration * (Number(seekControl.value) / 1000);
  paintFrame();
});
seekControl.addEventListener("change", () => {
  const duration = Math.max(0, Number(snapshot?.duration) || 0);
  const seconds = duration * (Number(seekControl.value) / 1000);
  isSeeking = false;
  previewElapsed = null;
  if (snapshot) { snapshot.elapsed = seconds; snapshot.updatedAt = Date.now(); }
  lastElapsedSecond = -1;
  paintFrame();
  action("seek", { seconds });
});
seekControl.addEventListener("blur", () => { isSeeking = false; previewElapsed = null; paintFrame(); });

$(".mini-shell").addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || event.target.closest("button, a, input, select, textarea")) return;
  if (!currentWindow?.startDragging) return;
  event.preventDefault();
  currentWindow.startDragging().catch((error) => console.warn("Mini-player drag could not start:", error));
});

const miniShell = $(".mini-shell");
miniShell.addEventListener("pointerenter", () => {
  window.clearTimeout(peekTimer);
  if (miniMode !== "island") return;
  peekTimer = window.setTimeout(() => setPeek(true), 140);
});
miniShell.addEventListener("pointerleave", () => {
  window.clearTimeout(peekTimer);
  if (miniMode !== "island") return;
  peekTimer = window.setTimeout(() => { if (!miniShell.matches(":hover")) setPeek(false); }, 520);
});
miniShell.addEventListener("dblclick", (event) => {
  if (event.target.closest("button, input")) return;
  void setMiniMode(miniMode === "island" ? "full" : "island");
});

const movedSubscription = currentWindow?.onMoved?.(({ payload }) => {
  const x = Number(payload?.x), y = Number(payload?.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  window.clearTimeout(positionSaveTimer);
  positionSaveTimer = window.setTimeout(() => {
    invoke?.("set_app_state", { key: "miniWindowPosition", value: JSON.stringify({ x, y }) }).catch(() => {});
  }, 350);
});
movedSubscription?.catch?.((error) => console.debug("Mini-player move listener unavailable:", error));

$("#mini-previous").addEventListener("click", () => action("previous"));
$("#mini-play").addEventListener("click", () => action("play-pause"));
$("#mini-next").addEventListener("click", () => action("next"));
$("#mini-close").addEventListener("click", async () => { try { await currentWindow?.hide?.(); } catch {} });
$("#mini-mode-toggle").addEventListener("click", () => { void setMiniMode(miniMode === "island" ? "full" : "island"); });

if (tauri?.event?.listen) {
  tauri.event.listen("mflac:player-state", (event) => apply(event.payload));
  tauri.event.listen("mflac:mini-background-mode", (event) => {
    setBackgroundMode(Boolean(event.payload?.enabled));
  }).catch(() => {});
  tauri.event.emit("mflac:mini-ready").catch(() => {});
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopProgressUpdates();
  else if (snapshot?.playing) startProgressUpdates();
  else paintFrame();
});
document.addEventListener("keydown", async (event) => {
  if (event.key === "Escape") { try { await currentWindow?.hide?.(); } catch {} }
});

void loadMiniMode();
