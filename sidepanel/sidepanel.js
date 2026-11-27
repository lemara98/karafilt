// Set to true for verbose console logging during development.
const KF_DEBUG = false;
const dbg = (...args) => { if (KF_DEBUG) console.log(...args); };

const songTitleEl = document.getElementById("song-title");
const sourceBadgeEl = document.getElementById("source-badge");
const statusEl = document.getElementById("status");
const linesEl = document.getElementById("lines");
const googleSearchBtn = document.getElementById("google-search");
const altsBarEl = document.getElementById("alternatives-bar");
const altsToggleEl = document.getElementById("alternatives-toggle");
const altsCountEl = document.getElementById("alternatives-count");
const altsListEl = document.getElementById("alternatives-list");
const refreshBtn = document.getElementById("refresh-lyrics");
const lyricsLoaderEl = document.getElementById("lyrics-loader");

// Status texts that mean "we're actively fetching/processing — show the loader".
// Anything else (e.g. "No lyrics found", source badge text) means we're done.
const LOADING_STATUS_RE = /(loading|looking up|refreshing|searching)/i;

function isLoadingState() {
  if (parsedLines.length > 0 || plainLyrics) return false;
  if (!hasMedia) return false;
  return LOADING_STATUS_RE.test(statusEl.textContent || "");
}

function updateLoaderVisibility() {
  if (!lyricsLoaderEl) return;
  lyricsLoaderEl.style.display = isLoadingState() ? "" : "none";
  if (sourceBadgeEl) {
    sourceBadgeEl.classList.toggle("loading", isLoadingState());
  }
}

let lastCleanedTitle = "";
// Per-song key reported by the content script's site adapter (e.g. Spotify
// "sp:<trackId>"). On such sites the tab URL doesn't change per song, so this
// beats deriveVideoKey(lastKnownUrl) for ratings/usage keying. null elsewhere.
let lastStateVideoKey = null;

// The key everything per-song (ratings, usage reporting) should use.
function currentSongVideoKey() {
  return lastStateVideoKey || deriveVideoKey(lastKnownUrl);
}

// "lyrics" in the language the SONG is written in — keyed off the title's
// script, not the UI locale, so a Hindi song searched from any browser gets
// the query that actually finds Hindi lyric sites.
function lyricsSearchTerm(title) {
  if (/[ऀ-ॿ]/.test(title)) return "गाने के बोल"; // Devanagari
  if (/[฀-๿]/.test(title)) return "เนื้อเพลง"; // Thai
  if (/[㐀-䶿一-鿿豈-﫿]/.test(title)) return "歌詞"; // Han
  if (/[가-힯]/.test(title)) return "가사"; // Hangul
  if (/[ơưđạảềếễệ]/i.test(title)) return "lời bài hát"; // Vietnamese
  return "lyrics";
}

googleSearchBtn.addEventListener("click", () => {
  const q = lastCleanedTitle ? `${lastCleanedTitle} ${lyricsSearchTerm(lastCleanedTitle)}` : "lyrics";
  const url = `https://www.google.com/search?q=${encodeURIComponent(q)}`;
  chrome.tabs.create({ url });
});

function setGoogleButtonVisible(visible) {
  googleSearchBtn.style.display = visible ? "" : "none";
}

let parsedLines = [];
let plainLyrics = null;
let currentLineIndex = -1;
let activeTabId = null;
let hasMedia = false;

// --- Instrumental-gap loading bar -----------------------------------------
// During silences longer than GAP_MIN_SECONDS (the intro before the first
// line, or breaks between word-timed lines) a progress bar fills across the
// wait instead of the panel sitting frozen. Line ends are only knowable when
// word times exist (LRC lines carry start times only), so plain-LRC songs get
// an intro bar but no mid-song bars.
const GAP_MIN_SECONDS = 5;
const GAP_WORD_TAIL_SECONDS = 1.2;
const gapBarEl = document.getElementById("lyric-gap");
const gapFillEl = document.getElementById("lyric-gap-fill");
const gapNumEl = document.getElementById("lyric-gap-num");

function computeLyricGaps(lines) {
  const gaps = [];
  if (!lines || lines.length === 0) return gaps;
  if (lines[0].time > GAP_MIN_SECONDS) {
    gaps.push({ start: 0, end: lines[0].time, nextIndex: 0 });
  }
  for (let i = 0; i < lines.length - 1; i++) {
    const words = lines[i].words;
    if (!words || words.length === 0) continue;
    const lastTime = words[words.length - 1].time;
    if (typeof lastTime !== "number") continue;
    const end = lastTime + GAP_WORD_TAIL_SECONDS;
    if (lines[i + 1].time - end > GAP_MIN_SECONDS) {
      gaps.push({ start: end, end: lines[i + 1].time, nextIndex: i + 1 });
    }
  }
  return gaps;
}

/** In a gap's final second the upcoming line takes the stage early: returns its index, else -1. */
function stagedLineIndex(t) {
  for (const g of lyricGaps()) {
    if (t >= g.end - 1 && t < g.end) return g.nextIndex;
  }
  return -1;
}

// Lazy, identity-cached: parsedLines is reassigned (never mutated in place)
// wherever lyrics change, so a reference check is enough to invalidate.
let lyricGapsCache = { source: null, gaps: [] };
function lyricGaps() {
  if (lyricGapsCache.source !== parsedLines) {
    lyricGapsCache = { source: parsedLines, gaps: computeLyricGaps(parsedLines) };
  }
  return lyricGapsCache.gaps;
}

/** Show/advance/hide the count-in for time `t` (seconds). Returns true while
 * the overlay is up. Karalyr LyricsPlayer parity: the bar FILLS toward the
 * downbeat while the number counts the seconds left; fade-in over 0.45s,
 * smoothstep fade-out between 2s and 1s remaining — fully gone at 1s, when
 * the upcoming line takes the stage (stagedLineIndex). The lyrics behind dim
 * on the same clock. All values are set per update; CSS transitions would
 * retarget every frame and stutter. */
function updateGapBar(t) {
  if (!gapBarEl || !gapFillEl) return false;
  let gap = null;
  for (const g of lyricGaps()) {
    if (t >= g.start && t < g.end - 1) { gap = g; break; }
  }
  if (!gap) {
    gapBarEl.style.opacity = "0";
    if (linesEl) linesEl.style.opacity = "";
    return false;
  }
  const entry = Math.min(1, (t - gap.start) / 0.45);
  const linear = Math.min(1, Math.max(0, (gap.end - t - 1) / 1));
  const exit = linear * linear * (3 - 2 * linear); // smoothstep — gentle ends
  const opacity = Math.min(entry, exit);
  const progress = Math.min(1, Math.max(0, (t - gap.start) / (gap.end - gap.start)));
  gapFillEl.style.width = `${progress * 100}%`;
  if (gapNumEl) gapNumEl.textContent = String(Math.max(1, Math.ceil(gap.end - t)));
  gapBarEl.style.opacity = String(opacity);
  if (linesEl) linesEl.style.opacity = String(1 - 0.78 * opacity);
  return true;
}
let lastPlaybackTime = 0;
// Highlights fire this much ahead of the playback clock (mirrors Karalyr's
// LYRIC_LEAD_MS): the CTC aligner behind word-timed lyrics marks onsets
// 20-60ms late, and the paint lands a frame behind the audio. Applied only
// while playing so paused scrubbing stays exact.
const LYRIC_LEAD_SECONDS = 0.05;
let lastRenderedCount = 0;
let lastRenderedMode = null;  // "synced" | "plain" | null
// Karaoke (focus) view: shows only the active line plus its immediate
// neighbors instead of the full scrolling list. Toggled from the header.
let karaokeMode = false;
// Song duration reported by the content script alongside currentTime. Used
// for the linear scroll on plain (unsynced) lyrics — 0 means unknown
// (e.g. live streams), in which case the auto-scroll is skipped.
let lastPlaybackDuration = 0;
// Full set of matches the LRCLib lookup returned — primary at index 0
// followed by the alternatives. Each entry: {trackName, artistName, source,
// syncedLyrics?, syncedLines?, plainLyrics?}. currentMatchIdx points at the
// match currently rendered in parsedLines/plainLyrics.
let allMatches = [];
let currentMatchIdx = -1;
// The song key allMatches was resolved for. Anything keyed on the *current*
// song (a word-sync request carries both the lyrics and the song's identity)
// must check this first: the tab can move to the next track before the old
// song's lyrics state drains, and the two must never be mixed.
let matchesVideoKey = null;
// Auto-open bookkeeping for the matches picker: the dropdown opens by itself
// once per distinct match list, then closes again after 5s of no interaction
// (keeping the already-rendered default match). altsAutoOpenKey remembers the
// last list we auto-opened for so repeated LYRICS_STATE messages don't re-open
// a picker the user (or the timer) already dismissed. While the timer runs,
// the bar carries .counting, which shows a draining countdown strip (CSS
// animation — its 5s duration must match ALTS_AUTO_CLOSE_MS).
const ALTS_AUTO_CLOSE_MS = 5000;
let altsAutoCloseTimer = null;
let altsAutoOpenKey = "";

function cancelAltsAutoClose() {
  if (altsAutoCloseTimer) {
    clearTimeout(altsAutoCloseTimer);
    altsAutoCloseTimer = null;
  }
  if (altsBarEl) altsBarEl.classList.remove("counting");
}

// --- Title cleaning (shared/song-match.js, loaded before this script) ---
const cleanTitle = (window.KarafiltSongMatch && window.KarafiltSongMatch.cleanTitle)
  || ((s) => (s || "").trim());

// --- Rendering ---
function setStatus(text) {
  if (!text) {
    statusEl.classList.add("hidden");
    statusEl.textContent = "";
  } else {
    statusEl.classList.remove("hidden");
    statusEl.textContent = text;
  }
  updateLoaderVisibility();
}

// The Karalyr K mark (13 lyric-line rects on the family 72x80 grid), used in
// the source badge when word-timed Karalyr lyrics are active. Rows sweep
// top-to-bottom via CSS (.source-badge.karalyr rect).
const KARALYR_K_SVG =
  '<svg viewBox="0 0 72 80" aria-hidden="true">' +
  '<defs><linearGradient id="klrbg" x1="0" y1="0" x2="1" y2="1">' +
  '<stop offset="0%" stop-color="#b46cff"/><stop offset="100%" stop-color="#ff6b9d"/>' +
  "</linearGradient></defs>" +
  '<g fill="url(#klrbg)">' +
  [
    [6, 6, 12], [50, 6, 16], [6, 17, 12], [40, 17, 16], [6, 28, 12], [30, 28, 16],
    [6, 39, 30], [6, 50, 12], [30, 50, 16], [6, 61, 12], [40, 61, 16], [6, 72, 12], [50, 72, 16],
  ]
    .map(([x, y, w]) => `<rect x="${x}" y="${y}" width="${w}" height="8" rx="2"></rect>`)
    .join("") +
  "</g></svg>";

function setSourceBadge(text, karalyrWordSync) {
  if (!text) {
    sourceBadgeEl.classList.remove("visible", "karalyr");
    sourceBadgeEl.textContent = "";
    return;
  }
  sourceBadgeEl.classList.add("visible");
  if (karalyrWordSync) {
    // Word-timed lyrics from the Karalyr library get the distinctive K badge.
    sourceBadgeEl.classList.add("karalyr");
    sourceBadgeEl.innerHTML = `${KARALYR_K_SVG}<span>karalyr · word-sync</span>`;
  } else {
    sourceBadgeEl.classList.remove("karalyr");
    sourceBadgeEl.textContent = text;
  }
}

// --- Rate the Karalyr lyrics (👍/👎 → /api/signal on karalyr.com) ---
// Shown whenever the visible lyrics carry a Karalyr revision id. Votes are
// remembered locally so a revisited song shows the earlier choice and the
// buttons lock; Karalyr dedupes server-side too (a repeat just 409s).
const karalyrRateEl = document.getElementById("karalyr-rate");
const KARALYR_RATED_KEY = "karalyrRatedRevisions";
const KARALYR_RATED_MAX = 500;
let karalyrRatedCache = null; // storage mirror; null until loaded
let karalyrRevisionId = null; // revision the visible lyrics came from
chrome.storage.local.get({ [KARALYR_RATED_KEY]: {} }, (s) => {
  karalyrRatedCache = s[KARALYR_RATED_KEY] || {};
  renderKaralyrRating();
});

function setKaralyrRating(revisionId) {
  karalyrRevisionId =
    Number.isInteger(revisionId) && revisionId > 0 ? revisionId : null;
  renderKaralyrRating();
}

function renderKaralyrRating() {
  if (!karalyrRateEl) return;
  if (!karalyrRevisionId) {
    karalyrRateEl.hidden = true;
    return;
  }
  karalyrRateEl.hidden = false;
  const voted = karalyrRatedCache && karalyrRatedCache[karalyrRevisionId];
  karalyrRateEl.classList.toggle("rated", !!voted);
  for (const btn of karalyrRateEl.querySelectorAll(".karalyr-rate-btn")) {
    btn.setAttribute(
      "aria-pressed",
      String(!!voted && voted.s === btn.dataset.signal),
    );
  }
}

function rememberKaralyrRating(revisionId, signal) {
  if (!karalyrRatedCache) karalyrRatedCache = {};
  karalyrRatedCache[revisionId] = { s: signal, t: Date.now() };
  // Keep only the newest entries so the object can't grow unbounded.
  const keys = Object.keys(karalyrRatedCache);
  if (keys.length > KARALYR_RATED_MAX) {
    keys.sort(
      (a, b) => (karalyrRatedCache[a].t || 0) - (karalyrRatedCache[b].t || 0),
    );
    for (const k of keys.slice(0, keys.length - KARALYR_RATED_MAX)) {
      delete karalyrRatedCache[k];
    }
  }
  chrome.storage.local.set({ [KARALYR_RATED_KEY]: karalyrRatedCache });
}

if (karalyrRateEl) {
  karalyrRateEl.addEventListener("click", (e) => {
    const btn = e.target.closest(".karalyr-rate-btn");
    if (!btn || !karalyrRevisionId) return;
    const revisionId = karalyrRevisionId;
    if (karalyrRatedCache && karalyrRatedCache[revisionId]) return;
    const signal = btn.dataset.signal;
    // Optimistic: lock in instantly; a failed send un-marks so retry works.
    rememberKaralyrRating(revisionId, signal);
    renderKaralyrRating();
    chrome.runtime.sendMessage(
      { type: "SIGNAL_KARALYR", revisionId, signal },
      (res) => {
        if (chrome.runtime.lastError || !res || !res.ok) {
          delete karalyrRatedCache[revisionId];
          chrome.storage.local.set({ [KARALYR_RATED_KEY]: karalyrRatedCache });
          renderKaralyrRating();
        }
      },
    );
  });
}

// Parse an LRC string into [{time, text}, ...]. Mirrors content/lyrics-overlay.js
// — needed here so the side panel can render an alternative without a content-
// script round-trip.
function parseLRC(lrc) {
  const out = [];
  const lineRe = /\[(\d+):(\d+(?:\.\d+)?)\]/g;
  for (const rawLine of (lrc || "").split(/\r?\n/)) {
    let match;
    const timestamps = [];
    lineRe.lastIndex = 0;
    while ((match = lineRe.exec(rawLine)) !== null) {
      const minutes = parseInt(match[1], 10);
      const seconds = parseFloat(match[2]);
      timestamps.push(minutes * 60 + seconds);
    }
    if (timestamps.length === 0) continue;
    const text = rawLine.replace(/\[[^\]]*\]/g, "").trim();
    if (!text) continue;
    for (const t of timestamps) out.push({ time: t, text });
  }
  out.sort((a, b) => a.time - b.time);
  return out;
}

// Render the full match list (primary + alternatives) as a switchable picker.
// Auto-opens whenever there's more than one match so the user can see what
// else is available without having to click the toggle first. The currently-
// rendered match is marked and not re-clickable.
function renderMatchesPicker() {
  if (!altsBarEl) return;
  if (!allMatches || allMatches.length === 0) {
    altsBarEl.style.display = "none";
    altsBarEl.classList.remove("open");
    altsListEl.innerHTML = "";
    cancelAltsAutoClose();
    altsAutoOpenKey = "";
    return;
  }
  altsBarEl.style.display = "";
  // Auto-open once per distinct match list, then close after 5s unless the
  // user interacts — no response means they're fine with the default match.
  const matchKey = allMatches
    .map((m) => `${m.trackName || ""}|${m.artistName || ""}|${m.source || ""}`)
    .join("~");
  if (allMatches.length > 1 && matchKey !== altsAutoOpenKey) {
    altsAutoOpenKey = matchKey;
    altsBarEl.classList.add("open");
    cancelAltsAutoClose();
    // Restart the CSS countdown animation from full width.
    void altsBarEl.offsetWidth;
    altsBarEl.classList.add("counting");
    altsAutoCloseTimer = setTimeout(() => {
      altsAutoCloseTimer = null;
      altsBarEl.classList.remove("open", "counting");
    }, ALTS_AUTO_CLOSE_MS);
  }
  // Header counter shows alternatives only (excluding the current pick).
  altsCountEl.textContent = String(Math.max(0, allMatches.length - 1));
  altsListEl.innerHTML = "";
  allMatches.forEach((m, i) => {
    const isCurrent = i === currentMatchIdx;
    const isSynced = !!m.syncedLyrics;
    const item = document.createElement("button");
    item.className = "alternative-item"
      + (isSynced ? " synced" : "")
      + (isCurrent ? " current" : "");
    const track = document.createElement("span");
    track.className = "alt-track";
    track.textContent = m.trackName || "(unknown track)";
    const meta = document.createElement("span");
    meta.className = "alt-meta";
    meta.textContent =
      (m.artistName || "(unknown artist)") +
      " · " + (isSynced ? "synced" : "plain") +
      (isCurrent ? " · current" : "");
    item.appendChild(track);
    item.appendChild(meta);
    // Clicking a different match switches to it (switchToMatch also closes the
    // dropdown); clicking the already-selected one just closes the dropdown.
    item.addEventListener("click", () => {
      if (isCurrent) altsBarEl.classList.remove("open");
      else switchToMatch(i);
    });
    altsListEl.appendChild(item);
  });
}

function switchToMatch(index) {
  if (index === currentMatchIdx) return;
  const m = allMatches[index];
  if (!m) return;
  currentMatchIdx = index;

  const isSynced = !!m.syncedLyrics;
  if (m.syncedLyrics) {
    const lines = parseLRC(m.syncedLyrics);
    parsedLines = lines.length > 0 ? lines : [];
    plainLyrics = lines.length > 0 ? null : (m.plainLyrics || null);
  } else if (m.plainLyrics) {
    parsedLines = [];
    plainLyrics = m.plainLyrics;
  } else {
    return;
  }
  lastRenderedMode = null;  // force a clean re-render
  lastRenderedCount = 0;
  renderLines(parsedLines.length > 0 ? "synced" : "plain");

  const sourceLabel = (m.source || "match") + (isSynced ? " (synced)" : " (unsynced)");
  setSourceBadge(sourceLabel);
  setKaralyrRating(m.source === "karalyr" ? m.karalyrRevisionId : null);
  setStatus("");
  renderMatchesPicker();
  // Collapse the alternatives dropdown after a manual pick — the user just
  // resolved the picker, so leaving it open obscures the lyrics they wanted.
  if (altsBarEl) altsBarEl.classList.remove("open");
  if (parsedLines.length > 0 && lastPlaybackTime > 0) {
    syncToPlaybackTime(lastPlaybackTime);
  }
}

if (altsToggleEl) {
  altsToggleEl.addEventListener("click", () => {
    cancelAltsAutoClose();
    altsBarEl.classList.toggle("open");
  });
}
// Hovering the open list counts as a response — don't yank it away mid-read.
if (altsListEl) {
  altsListEl.addEventListener("pointerenter", cancelAltsAutoClose);
}

// --- Manual refresh ---
if (refreshBtn) {
  refreshBtn.addEventListener("click", async () => {
    if (refreshBtn.classList.contains("spinning")) return;
    refreshBtn.classList.add("spinning");
    try {
      const tab = await getActiveTab();
      if (!tab) {
        setStatus("No active tab");
        return;
      }
      // Wipe local state immediately so the loader appears.
      parsedLines = [];
      plainLyrics = null;
      allMatches = [];
      currentMatchIdx = -1;
      matchesVideoKey = null;
      currentLineIndex = -1;
      lastPlaybackTime = 0;
      aiLagSeconds = 0;
      lastRenderedCount = 0;
      lastRenderedMode = null;
      setSourceBadge("");
      setKaralyrRating(null);
      setStatus("Refreshing…");
      setGoogleButtonVisible(false);
      renderMatchesPicker();
      renderLines(null);
      try {
        await chrome.tabs.sendMessage(tab.id, { type: "REFRESH_LYRICS" });
      } catch {
        setStatus("No media on this tab");
      }
    } finally {
      // Clear the spin after a beat — the actual fetch result will arrive
      // via LYRICS_STATE shortly. Worst case it spins for ~1s.
      setTimeout(() => refreshBtn.classList.remove("spinning"), 1200);
    }
  });
}

function makeLineEl(line, index) {
  const div = document.createElement("div");
  div.className = "line";
  div.dir = "auto"; // per-line bidi: RTL scripts (Arabic/Hebrew/…) auto-detected
  div.dataset.index = String(index);
  // Word + separator tokens (shared/line-tokens.js): measured word lists map
  // 1:1 onto spans (Chinese char-words sweep per character), unspaced scripts
  // without timing get dictionary segmentation, Latin keeps the classic
  // whitespace split. Separators stay plain text nodes so wrapping behaves.
  const tokens = KarafiltLineTokens.lineTokens(
    line.text || "",
    line.words ? line.words.map((w) => w.text) : null
  );
  for (const tok of tokens) {
    if (!tok.text) continue;
    if (!tok.isWord) {
      div.appendChild(document.createTextNode(tok.text));
    } else {
      const span = document.createElement("span");
      span.className = "word upcoming";
      span.textContent = tok.text;
      div.appendChild(span);
    }
  }
  return div;
}

// Tail duration for the very last line (no nextLine.time to bound it).
const LAST_LINE_TAIL_SECONDS = 4;

function updateWordHighlight(t) {
  if (currentLineIndex < 0 || currentLineIndex >= parsedLines.length) return;
  const lineEl = linesEl.querySelector(`.line.active`);
  if (!lineEl) return;
  const words = lineEl.querySelectorAll(".word");
  if (words.length === 0) return;

  const line = parsedLines[currentLineIndex];
  const lineStart = line.time;
  const next = parsedLines[currentLineIndex + 1];
  const lineEnd = next ? next.time : lineStart + LAST_LINE_TAIL_SECONDS;

  // Measured word timing (Enhanced LRC, e.g. Karalyr word-timed revisions):
  // drive the sweep from real per-word times. Requires the parsed word list
  // to match the rendered spans one-to-one; otherwise fall through to the
  // linear estimate below.
  if (line.words && line.words.length === words.length) {
    for (let i = 0; i < words.length; i++) {
      const start = line.words[i].time;
      const end = i + 1 < line.words.length ? line.words[i + 1].time : lineEnd;
      const cls =
        t >= end ? "word sung" : t >= start ? "word singing" : "word upcoming";
      if (words[i].className !== cls) words[i].className = cls;
      setWordProgress(words[i], cls, start, end, t);
    }
    return;
  }

  const span = Math.max(0.001, lineEnd - lineStart);
  const progress = Math.max(0, Math.min(1, (t - lineStart) / span));
  // Boundary word index: the word currently being sung.
  // floor(progress * N) gives 0..N. Clamp the "singing" marker to N-1.
  const sungBefore = Math.min(words.length, Math.floor(progress * words.length));

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    let cls;
    if (progress >= 1) {
      cls = "word sung";
    } else if (i < sungBefore) {
      cls = "word sung";
    } else if (i === sungBefore) {
      cls = "word singing";
    } else {
      cls = "word upcoming";
    }
    if (w.className !== cls) w.className = cls;
    // Estimated timing: each word occupies an equal 1/N slice of the line,
    // so the singing word's fill is its fractional position in that slice.
    setWordProgress(w, cls, i / words.length, (i + 1) / words.length, progress);
  }
}

// Liquid sweep (KaralyrWordLoader design): the singing word reveals
// left→right; CSS reads --word-progress off the span. Cleared as soon as
// the word stops singing so a re-entry (seek back) starts fresh.
function setWordProgress(el, cls, start, end, t) {
  if (cls === "word singing") {
    const pct =
      end > start
        ? Math.min(100, Math.max(0, (100 * (t - start)) / (end - start)))
        : 100;
    el.style.setProperty("--word-progress", pct.toFixed(1) + "%");
  } else if (el.style.getPropertyValue("--word-progress")) {
    el.style.removeProperty("--word-progress");
  }
}

function renderLines(mode) {
  // Full wipe + rebuild. Use renderIncremental() for the fast path when
  // we're just appending new lines.
  linesEl.innerHTML = "";
  currentLineIndex = -1;
  lastRenderedCount = 0;
  lastRenderedMode = mode;

  if (parsedLines.length === 0 && !plainLyrics) {
    // While a fetch is in flight, the loader covers this area — don't also
    // print "Play a song to see lyrics" alongside the spinner.
    if (!isLoadingState()) {
      const empty = document.createElement("div");
      empty.className = "lines-empty";
      empty.textContent = hasMedia ? "Play a song to see lyrics" : "No media on this tab";
      linesEl.appendChild(empty);
    }
    updateLoaderVisibility();
    return;
  }

  if (plainLyrics && parsedLines.length === 0) {
    linesEl.classList.add("unsynced");
    for (const line of plainLyrics.split(/\r?\n/)) {
      const div = document.createElement("div");
      div.className = "line";
      div.dir = "auto"; // per-line bidi: RTL scripts (Arabic/Hebrew/…) auto-detected
      div.textContent = line;
      linesEl.appendChild(div);
    }
    return;
  }

  linesEl.classList.remove("unsynced");
  parsedLines.forEach((line, i) => {
    linesEl.appendChild(makeLineEl(line, i));
  });
  lastRenderedCount = parsedLines.length;

  // The freshly-rendered lines don't yet carry the focus-page class.
  // Reset the page tracker so the next applyKaraokePage call always re-marks
  // the visible page (its early-bail would otherwise leave the lines blank).
  karaokeCurrentPage = -1;
  // Immediately apply highlight if we have a known playback time — avoids
  // a flash of unhighlighted state while waiting for the next PLAYBACK_TIME.
  if (lastPlaybackTime > 0) {
    syncToPlaybackTime(lastPlaybackTime);
  } else if (karaokeMode) {
    // No playback time yet — show the first page so focus mode isn't blank
    // while waiting for the song to start.
    applyKaraokePage(-1);
  }
  updateLoaderVisibility();
}

// Append new lines to existing DOM without wiping. Used for DOM-scraper mode
// where lines are added progressively as captions appear.
function renderIncremental() {
  for (let i = lastRenderedCount; i < parsedLines.length; i++) {
    linesEl.appendChild(makeLineEl(parsedLines[i], i));
  }
  lastRenderedCount = parsedLines.length;
  // Newly-appended lines don't have the focus-page class; reapply so they
  // join the visible page if they fall within it.
  if (karaokeMode) {
    karaokeCurrentPage = -1;
    applyKaraokePage(currentLineIndex);
  }
}

let scrollAnimRAF = null;
function smoothScrollLines(targetTop, duration = 600) {
  if (scrollAnimRAF) cancelAnimationFrame(scrollAnimRAF);
  const startTop = linesEl.scrollTop;
  const distance = targetTop - startTop;
  if (Math.abs(distance) < 1) {
    linesEl.scrollTop = targetTop;
    return;
  }
  const startTime = performance.now();
  // ease-in-out quadratic — symmetric: gentle start, gentle settle
  const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
  function step(now) {
    const t = Math.min(1, (now - startTime) / duration);
    linesEl.scrollTop = startTop + distance * ease(t);
    if (t < 1) {
      scrollAnimRAF = requestAnimationFrame(step);
    } else {
      scrollAnimRAF = null;
    }
  }
  scrollAnimRAF = requestAnimationFrame(step);
}

// Karaoke (focus) mode shows lyrics in pages of KARAOKE_PAGE_SIZE lines. The
// visible page only swaps when the active line crosses a page boundary, so
// each page stays on screen long enough to read.
const KARAOKE_PAGE_SIZE = 3;
let karaokeCurrentPage = -1;

function applyKaraokePage(index) {
  if (!linesEl) return;
  const safeIndex = index < 0 ? 0 : index;
  const page = Math.floor(safeIndex / KARAOKE_PAGE_SIZE);
  if (page === karaokeCurrentPage) return;
  karaokeCurrentPage = page;
  const pageStart = page * KARAOKE_PAGE_SIZE;
  const pageEnd = pageStart + KARAOKE_PAGE_SIZE;
  for (const el of linesEl.querySelectorAll(".line")) {
    const i = parseInt(el.dataset.index, 10);
    el.classList.toggle("kc-page-current", i >= pageStart && i < pageEnd);
  }
}

function highlightLine(index) {
  if (index === currentLineIndex) return;
  const prev = linesEl.querySelector(".line.active");
  if (prev) prev.classList.remove("active");
  const next = linesEl.querySelector(`.line[data-index="${index}"]`);
  if (next) {
    next.classList.add("active");
    dbg("[KFL-Sidepanel] active line set to", index, "→", next.textContent.slice(0, 60));
    if (karaokeMode) {
      // Karaoke mode: swap the visible 3-line page only at boundaries.
      applyKaraokePage(index);
    } else {
      // List mode: smooth-scroll the active line to vertical center.
      const target = next.offsetTop + next.offsetHeight / 2 - linesEl.clientHeight / 2;
      smoothScrollLines(target);
    }
  } else {
    console.warn("[KFL-Sidepanel] could not find line element for index", index);
  }
  currentLineIndex = index;
}

// Plain-text lyrics have no timing info, so fall back to a linear scroll:
// scrollFraction = currentTime / duration. Drifts when intros/breaks are
// long, but at least the lyrics move in roughly the right direction. Skipped
// when duration is unknown (live streams, ads). Sync toggle controls this
// via the playback-ticker — when Sync is off, PLAYBACK_TIME stops flowing
// and the user can scroll freely.
function autoScrollPlainLyrics(t) {
  if (!plainLyrics || lastPlaybackDuration <= 0) return;
  const maxScroll = linesEl.scrollHeight - linesEl.clientHeight;
  if (maxScroll <= 0) return;
  const fraction = Math.min(1, Math.max(0, t / lastPlaybackDuration));
  linesEl.scrollTop = fraction * maxScroll;
}

let syncLogCount = 0;
function syncToPlaybackTime(t) {
  const adjusted = playbackPaused ? t : t + LYRIC_LEAD_SECONDS;
  updateGapBar(adjusted);
  if (parsedLines.length === 0) {
    autoScrollPlainLyrics(t);
    return;
  }
  // Binary search for the last line with time <= adjusted
  let lo = 0, hi = parsedLines.length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (parsedLines[mid].time <= adjusted) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (syncLogCount++ < 5) {
    dbg(
      `[KFL-Sidepanel] sync t=${adjusted.toFixed(2)}s, lines=${parsedLines.length}, ` +
      `firstTime=${parsedLines[0]?.time?.toFixed(2)}, lastTime=${parsedLines[parsedLines.length - 1]?.time?.toFixed(2)}, ` +
      `found=${found}`
    );
  }
  // Gap ending → show the upcoming line ("get ready": lit, words still dim)
  // instead of leaving the previous one active until the beat drops.
  const staged = stagedLineIndex(adjusted);
  if (staged >= 0) {
    highlightLine(staged);
    updateWordHighlight(adjusted);
  } else if (found >= 0) {
    highlightLine(found);
    updateWordHighlight(adjusted);
  }
}

// --- Active tab tracking ---
async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

function resetDisplay(statusText) {
  parsedLines = [];
  plainLyrics = null;
  if (gapBarEl) gapBarEl.style.opacity = "0";
  if (linesEl) linesEl.style.opacity = "";
  allMatches = [];
  currentMatchIdx = -1;
  matchesVideoKey = null;
  currentLineIndex = -1;
  hasMedia = false;
  lastPlaybackTime = 0;
  aiLagSeconds = 0;
  lastRenderedCount = 0;
  lastRenderedMode = null;
  songTitleEl.textContent = "—";
  setSourceBadge("");
  setKaralyrRating(null);
  setStatus(statusText || "");
  setGoogleButtonVisible(false);
  renderMatchesPicker();
  renderLines(null);
}

// The panel is PINNED to the tab the user invoked Karafilt on — the service
// worker stores boundTabId (storage.session) before opening the panel.
// Falling back to the active tab covers any unforeseen open path.
async function getPinnedTab() {
  try {
    const { boundTabId } = await chrome.storage.session.get({ boundTabId: null });
    if (boundTabId != null) {
      try {
        return await chrome.tabs.get(boundTabId);
      } catch {
        // Tab is gone — fall through to the active tab.
      }
    }
  } catch {}
  return getActiveTab();
}

async function bindToPinnedTab() {
  const tab = await getPinnedTab();
  if (!tab) {
    resetDisplay("No active tab");
    return;
  }
  activeTabId = tab.id;
  lastKnownUrl = tab.url || null;
  resetDisplay("Loading...");
  try {
    await chrome.tabs.sendMessage(tab.id, { type: "REQUEST_LYRICS_STATE" });
  } catch (e) {
    // Content script wasn't injected — common when the tab was open before
    // the extension was enabled or reloaded. Try to inject it on demand,
    // then retry the message.
    if (tab.url && /^https?:/.test(tab.url)) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ["content/lyrics-overlay.js"],
        });
        // Give the script a moment to set up its listener before retrying.
        await new Promise((r) => setTimeout(r, 200));
        await chrome.tabs.sendMessage(tab.id, { type: "REQUEST_LYRICS_STATE" });
        return;
      } catch (injectErr) {
        console.warn("[KFL-Sidepanel] on-demand inject failed:", injectErr);
      }
    }
    resetDisplay("No media on this tab");
  }
}

// --- Message handling ---
chrome.runtime.onMessage.addListener((message, sender) => {
  // Only accept messages from the currently-active tab
  if (!sender.tab) return;
  if (activeTabId != null && sender.tab.id !== activeTabId) return;

  if (message.type === "LYRICS_STATE") {
    const state = message.state || {};
    const cleanedTitle = state.cleanedTitle || cleanTitle(state.title || "");
    lastCleanedTitle = cleanedTitle;
    lastStateVideoKey = state.videoKey || null;
    songTitleEl.textContent = cleanedTitle || "—";
    hasMedia = !!state.hasMedia;

    const newParsed = state.parsedLines || [];
    const newPlain = state.plainLyrics || null;
    const incomingAlts = Array.isArray(state.alternatives) ? state.alternatives : [];
    const incomingPrimary = state.primary || null;
    // Build the unified match list. Primary (if any) is index 0, alternatives
    // follow. If the content script didn't supply primary metadata yet (e.g.
    // YouTube DOM-scraped captions), we still seed allMatches with the alts
    // so the user has something to switch *to*.
    if (incomingPrimary) {
      allMatches = [incomingPrimary, ...incomingAlts];
      currentMatchIdx = 0;
    } else {
      allMatches = incomingAlts;
      currentMatchIdx = -1;
    }
    // Stamp the list with the song it describes (lastStateVideoKey was just
    // refreshed from this very message), so a later tick can tell whether it
    // still belongs to what the tab is playing.
    matchesVideoKey = currentSongVideoKey();
    renderMatchesPicker();

    // Detect whether the new state is a superset of the old (just appended lines).
    // DOM-scraper captions update this way. For incremental updates, we avoid a
    // full re-render so the .active class isn't lost every update.
    const isSuperset =
      lastRenderedMode === "synced" &&
      newPlain === null &&
      plainLyrics === null &&
      newParsed.length > parsedLines.length &&
      parsedLines.every((line, i) =>
        newParsed[i] && newParsed[i].text === line.text
      );

    const prevMode = lastRenderedMode;
    const newMode = newParsed.length > 0 ? "synced" : (newPlain ? "plain" : null);

    parsedLines = newParsed;
    plainLyrics = newPlain;

    if (isSuperset && prevMode === "synced") {
      // Fast path: append new lines without wiping existing DOM (preserves .active)
      renderIncremental();
    } else {
      const contentChanged =
        newMode !== prevMode ||
        newParsed.length !== lastRenderedCount ||
        (newPlain !== null) ||
        (newParsed.length > 0 &&
          linesEl.firstElementChild &&
          linesEl.firstElementChild.textContent !==
            (newParsed[0] && newParsed[0].text));
      if (contentChanged) {
        renderLines(newMode);
      }
    }

    // Status line: show the source badge for synced/plain sources,
    // or a message when nothing is loaded yet.
    if (parsedLines.length > 0 || plainLyrics) {
      setStatus("");
      const karalyrWordSync =
        !!(incomingPrimary && incomingPrimary.source === "karalyr") &&
        parsedLines.some((l) => l.words && l.words.length > 0);
      setSourceBadge(state.status || "", karalyrWordSync);
      setKaralyrRating(
        incomingPrimary && incomingPrimary.source === "karalyr"
          ? incomingPrimary.karalyrRevisionId
          : null,
      );
      setGoogleButtonVisible(false);
    } else {
      setSourceBadge("");
      setKaralyrRating(null);
      setStatus(state.status || (hasMedia ? "Play a song to see lyrics" : "No media on this tab"));
      // Show Google search button if a "no lyrics found" state and we have a media title
      const isNotFound =
        hasMedia &&
        cleanedTitle &&
        (state.status || "").toLowerCase().includes("no lyrics");
      setGoogleButtonVisible(isNotFound);
    }

    // Re-apply highlight in case the state update shifted things
    if (parsedLines.length > 0 && lastPlaybackTime > 0) {
      syncToPlaybackTime(lastPlaybackTime);
    }

    // Show/refresh the per-song rating widget for the current song.
    updateRatingWidget();

    // Views: refresh the playlist "current song" card, and snap back to the
    // lyrics view when a NEW song starts (stats must never cover the words
    // mid-song).
    notifySongMaybeChanged();

    // Song identified and lyrics resolved — request a word-sync right away
    // if Karalyr had nothing (all the guards live inside).
    maybeQueueWordSync(currentSongVideoKey());
  } else if (message.type === "PLAYBACK_TIME") {
    lastPlaybackTime = message.time;
    lastPlaybackWall = performance.now();
    playbackPaused = !!message.paused;
    if (typeof message.duration === "number") {
      lastPlaybackDuration = message.duration;
    }
    syncToPlaybackTime(message.time);
    // Belt-and-braces for sign-in after lyrics loaded or a late storage
    // cache: all guards are cheap early-outs at ~5 ticks/s.
    maybeQueueWordSync(currentSongVideoKey());
    // Word-timed lines animate between the 200ms playback ticks via an
    // extrapolated clock, so the word sweep moves smoothly.
    if (!playbackPaused && wordRafId === null) {
      wordRafId = requestAnimationFrame(wordRafTick);
    }
  }
});

// Frame-level interpolation for the word sweep. Runs only while playing AND
// a line is active (measured word times or the estimated equal-slice sweep);
// otherwise it stops and the next PLAYBACK_TIME tick restarts it if needed.
let lastPlaybackWall = 0;
let playbackPaused = true;
let wordRafId = null;
function wordRafTick() {
  wordRafId = null;
  if (playbackPaused) return;
  const t =
    lastPlaybackTime + (performance.now() - lastPlaybackWall) / 1000 + LYRIC_LEAD_SECONDS;
  const inGap = updateGapBar(t);
  const line =
    currentLineIndex >= 0 && currentLineIndex < parsedLines.length
      ? parsedLines[currentLineIndex]
      : null;
  if (line) {
    updateWordHighlight(t);
  } else if (!inGap) {
    // Nothing animating — stop; the next PLAYBACK_TIME tick restarts us.
    return;
  }
  wordRafId = requestAnimationFrame(wordRafTick);
}

// --- Tab change handling ---
// The panel is tab-pinned: Chrome hides it on other tabs and re-shows it when
// the user returns — no active-tab following. On re-show, re-request state in
// case the song changed while the panel was hidden.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    bindToPinnedTab();
    // The user may have signed in/out on karafilt.com while we were hidden.
    refreshAccountStatus();
  }
});

// Compare URLs by origin + pathname (ignore query-string changes for sync)
function isDifferentPath(oldUrl, newUrl) {
  if (!oldUrl || !newUrl) return oldUrl !== newUrl;
  try {
    const a = new URL(oldUrl);
    const b = new URL(newUrl);
    // YouTube changes ?v= param for different videos — treat those as different too
    if (a.hostname.endsWith("youtube.com")) {
      return (
        a.origin + a.pathname !== b.origin + b.pathname ||
        a.searchParams.get("v") !== b.searchParams.get("v")
      );
    }
    return a.origin + a.pathname !== b.origin + b.pathname;
  } catch (e) {
    return oldUrl !== newUrl;
  }
}

let lastKnownUrl = null;

// When the active tab navigates (YouTube → new video, or different URL entirely)
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (tabId !== activeTabId) return;
  if (changeInfo.url && isDifferentPath(lastKnownUrl, changeInfo.url)) {
    lastKnownUrl = changeInfo.url;
    lastStateVideoKey = null; // navigated away — the adapter key is stale
    // Clear immediately so stale lyrics don't linger
    resetDisplay("Loading...");
    // New song → reset the rating widget (a fresh LYRICS_STATE will re-show it).
    updateRatingWidget();
    // Give the page a moment to load the content script, then rebind
    setTimeout(() => {
      if (tabId === activeTabId) bindToPinnedTab();
    }, 500);
  }
});

// Also listen for explicit LYRICS_RESET messages from the content script
// (fired when YouTube SPA-navigates within the same tab)
chrome.runtime.onMessage.addListener((message, sender) => {
  if (!sender.tab) return;
  if (activeTabId != null && sender.tab.id !== activeTabId) return;
  if (message.type === "LYRICS_RESET") {
    // Song changed: drop the previous song's adapter key so ratings/usage
    // don't briefly attribute to the old track (the next LYRICS_STATE
    // carries the new key).
    lastStateVideoKey = null;
    resetDisplay("Loading...");
  }
});

// --- Highlight toggle ─────────────────────────────────────────────────────
// Lives in the side panel header. Auto-forces ON when the panel opens so the
// content-script ticker is always live whenever the user can see the panel.
const highlightToggle = document.getElementById("highlight-toggle");

function setShowLyrics(value, persist) {
  if (persist) chrome.storage.local.set({ showLyrics: value });
  chrome.runtime.sendMessage({ type: "SET_SHOW_LYRICS", value });
}

if (highlightToggle) {
  highlightToggle.checked = true;
  // Force-on at load — overrides any stale persisted false (debugged in
  // earlier sessions where showLyrics=false silently blocked PLAYBACK_TIME).
  setShowLyrics(true, true);

  highlightToggle.addEventListener("change", () => {
    setShowLyrics(highlightToggle.checked, true);
  });
}

// --- Karaoke (focus) toggle ───────────────────────────────────────────────
// Hides everything except the current line and its immediate neighbors so the
// side panel reads like a karaoke machine instead of a scrolling lyrics list.
const karaokeToggle = document.getElementById("karaoke-toggle");

function applyKaraokeMode(enabled) {
  karaokeMode = !!enabled;
  if (!linesEl) return;
  linesEl.classList.toggle("karaoke-mode", karaokeMode);
  if (karaokeMode) {
    // Initialize the current page based on whatever the active line is.
    karaokeCurrentPage = -1;
    applyKaraokePage(currentLineIndex);
  } else {
    // Drop all page markers and re-center the active line so the user
    // doesn't land mid-scroll from the previous karaoke view.
    karaokeCurrentPage = -1;
    for (const el of linesEl.querySelectorAll(".line.kc-page-current")) {
      el.classList.remove("kc-page-current");
    }
    if (currentLineIndex >= 0) {
      const el = linesEl.querySelector(`.line[data-index="${currentLineIndex}"]`);
      if (el) {
        const target = el.offsetTop + el.offsetHeight / 2 - linesEl.clientHeight / 2;
        smoothScrollLines(target);
      }
    }
  }
}

if (karaokeToggle) {
  chrome.storage.local.get({ karaokeMode: false }, ({ karaokeMode: stored }) => {
    karaokeToggle.checked = !!stored;
    applyKaraokeMode(!!stored);
  });
  karaokeToggle.addEventListener("change", () => {
    chrome.storage.local.set({ karaokeMode: karaokeToggle.checked });
    applyKaraokeMode(karaokeToggle.checked);
  });
}

// --- Lyrics appearance (font family, size, highlight color) ────────────────
// User-tunable look of the lyrics. Applied as CSS variables on #lines and
// persisted in chrome.storage.local. Side panel only — the popup shows no
// lyrics. "Default" font clears the override so the CSS default stack wins.
// Every stack ends in system fonts for Devanagari/Tamil/Thai/CJK so picking
// Serif/Rounded/Mono on non-Latin lyrics degrades to a clean sans fallback
// instead of per-glyph tofu with jumping line heights.
const SCRIPT_FALLBACKS =
  '"Noto Sans Devanagari", "Noto Sans Tamil", "Noto Sans Thai", "Microsoft JhengHei", "PingFang TC", "Noto Sans CJK TC"';
// Broad-coverage Latin faces must sit BEFORE the script fallbacks: when the
// preferred faces are missing (common on Linux), "Noto Sans CJK TC" would
// otherwise claim Latin text too, and it draws š/ć/č as detached marks on
// the wrong letter. One Latin safety net per style, so the degradation keeps
// the chosen look.
const FONT_STACKS = {
  default: "",
  serif: `Georgia, "Times New Roman", "Liberation Serif", "DejaVu Serif", ${SCRIPT_FALLBACKS}, serif`,
  rounded: `"Trebuchet MS", "Segoe UI", Verdana, "Liberation Sans", "DejaVu Sans", ${SCRIPT_FALLBACKS}, sans-serif`,
  mono: `"SF Mono", "Fira Code", "Cascadia Code", "Liberation Mono", "DejaVu Sans Mono", ${SCRIPT_FALLBACKS}, monospace`,
};
const APPEARANCE_DEFAULTS = {
  lyricsFont: "default",
  lyricsFontScale: 100, // percent of the base size
  lyricsHighlight: "#c084fc",
};

const fontFamilySel = document.getElementById("sp-font-family");
const fontSizeInput = document.getElementById("sp-font-size");
const fontSizeValue = document.getElementById("sp-font-size-value");
const highlightInput = document.getElementById("sp-highlight-color");
const resetSettingsBtn = document.getElementById("sp-reset-settings");

function applyLyricsFont(key) {
  if (!linesEl) return;
  const stack = FONT_STACKS[key] || "";
  if (stack) linesEl.style.setProperty("--lyrics-font-family", stack);
  else linesEl.style.removeProperty("--lyrics-font-family");
}
function applyLyricsScale(pct) {
  const n = Number(pct) || 100;
  if (linesEl) linesEl.style.setProperty("--lyrics-font-scale", String(n / 100));
  if (fontSizeValue) fontSizeValue.textContent = n + "%";
}
function applyLyricsHighlight(color) {
  if (!linesEl) return;
  if (color) linesEl.style.setProperty("--lyrics-highlight", color);
  else linesEl.style.removeProperty("--lyrics-highlight");
}

chrome.storage.local.get(APPEARANCE_DEFAULTS, (s) => {
  if (fontFamilySel) fontFamilySel.value = s.lyricsFont;
  if (fontSizeInput) fontSizeInput.value = s.lyricsFontScale;
  if (highlightInput) highlightInput.value = s.lyricsHighlight;
  applyLyricsFont(s.lyricsFont);
  applyLyricsScale(s.lyricsFontScale);
  applyLyricsHighlight(s.lyricsHighlight);
});

if (fontFamilySel) {
  fontFamilySel.addEventListener("change", () => {
    chrome.storage.local.set({ lyricsFont: fontFamilySel.value });
    applyLyricsFont(fontFamilySel.value);
  });
}
if (fontSizeInput) {
  fontSizeInput.addEventListener("input", () => {
    chrome.storage.local.set({
      lyricsFontScale: parseInt(fontSizeInput.value, 10),
    });
    applyLyricsScale(fontSizeInput.value);
  });
}
if (highlightInput) {
  highlightInput.addEventListener("input", () => {
    chrome.storage.local.set({ lyricsHighlight: highlightInput.value });
    applyLyricsHighlight(highlightInput.value);
  });
}
if (resetSettingsBtn) {
  resetSettingsBtn.addEventListener("click", () => {
    chrome.storage.local.set(APPEARANCE_DEFAULTS);
    if (fontFamilySel) fontFamilySel.value = APPEARANCE_DEFAULTS.lyricsFont;
    if (fontSizeInput) fontSizeInput.value = APPEARANCE_DEFAULTS.lyricsFontScale;
    if (highlightInput) highlightInput.value = APPEARANCE_DEFAULTS.lyricsHighlight;
    applyLyricsFont(APPEARANCE_DEFAULTS.lyricsFont);
    applyLyricsScale(APPEARANCE_DEFAULTS.lyricsFontScale);
    applyLyricsHighlight(APPEARANCE_DEFAULTS.lyricsHighlight);
  });
}

// --- Filter controls (shared with the popup) ──────────────────────────────
const $sp = (id) => document.getElementById(id);
const spToggleBtn = $sp("sp-toggle");
const spStatusEl = $sp("sp-status");

if (spToggleBtn && window.bindKaraokeControls) {
  window.bindKaraokeControls({
    // Start/Stop must target the PINNED tab, not whatever tab is active.
    getTabId: () => activeTabId,
    toggleBtn: spToggleBtn,
    btnLabel: spToggleBtn.querySelector(".btn-label"),
    playIcon: spToggleBtn.querySelector(".play-icon"),
    stopIcon: spToggleBtn.querySelector(".stop-icon"),
    statusEl: spStatusEl,
    statusText: spStatusEl.querySelector(".status-text"),
    modeSelect: $sp("sp-mode"),
    modeHint: $sp("sp-mode-hint"),
    mixSlider: $sp("sp-mix"),
    mixValue: $sp("sp-mix-value"),
    transposeSlider: $sp("sp-transpose"),
    transposeValue: $sp("sp-transpose-value"),
    transposeDownBtn: $sp("sp-transpose-down"),
    transposeUpBtn: $sp("sp-transpose-up"),
    settingsToggle: $sp("sp-settings-toggle"),
    settingsPanel: $sp("sp-settings-panel"),
    countdownOverlay: $sp("sp-countdown-overlay"),
    countdownNumber: $sp("sp-countdown-number"),
    countdownCancelBtn: $sp("sp-countdown-cancel"),
    authGate: $sp("auth-gate"),
    authGateSignIn: $sp("auth-gate-signin"),
  });
}

// --- Account chip (karafilt.com session) ──────────────────────────────────
// The service worker probes GET /api/me with the site's session cookie and
// reports sign-in state. When signed in, the chip links to the account page;
// the full-panel auth gate handles the signed-out case.
const accountChipEl = document.getElementById("sp-account");
const accountAvatarEl = document.getElementById("sp-account-avatar");
const accountEmailEl = document.getElementById("sp-account-email");
// Tracked sign-in state (auto word-sync requests only fire when signed in).
let accountSignedIn = false;

function refreshAccountStatus() {
  if (!accountChipEl) return;
  chrome.runtime.sendMessage({ type: "GET_ACCOUNT_STATUS" }, (acc) => {
    accountSignedIn = !chrome.runtime.lastError && !!(acc && acc.signedIn);
    // A fresh sign-in (ACCOUNT_CHANGED broadcast) re-enables auto word-sync
    // after an earlier 401 blocked it for the session.
    if (accountSignedIn) wordSyncAuthBlocked = false;
    if (chrome.runtime.lastError || !acc || acc.disabled) {
      accountChipEl.style.display = "none";
      return;
    }
    if (acc.signedIn) {
      accountChipEl.style.display = "";
      accountChipEl.classList.remove("signed-out");
      accountChipEl.href = acc.accountUrl || "https://karafilt.com/account";
      accountAvatarEl.textContent = ((acc.email && acc.email[0]) || "?").toUpperCase();
      accountEmailEl.textContent = acc.email || "Account";
    } else {
      // Signed out → the auth gate covers the panel; no chip needed.
      accountChipEl.style.display = "none";
    }
  });
}

// Signed-out clicks route through the service worker so it can bring the
// user BACK to this tab once sign-in completes — a plain link would strand
// them on the website. Signed-in clicks keep normal link behaviour (account
// page is intentional browsing).
if (accountChipEl) {
  accountChipEl.addEventListener("click", (e) => {
    if (!accountChipEl.classList.contains("signed-out")) return;
    e.preventDefault();
    chrome.runtime.sendMessage({
      type: "OPEN_LOGIN",
      loginUrl: accountChipEl.href,
      returnTabId: activeTabId,
    });
  });
}

// Re-check when the Website URL setting changes (chip appears/disappears).
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.websiteUrl) refreshAccountStatus();
});

// SW signals sign-in completed (login popup closed). The panel stayed
// visible during the popup flow, so this is the only refresh trigger then.
chrome.runtime.onMessage.addListener((message, sender) => {
  if (sender.tab) return; // only service-worker broadcasts
  if (message.type === "ACCOUNT_CHANGED") refreshAccountStatus();
});

// --- Filter rating (per song) ─────────────────────────────────────────────
// "Did the filter work?" — a like/dislike vote + an optional comment, tied to
// the current song (a stable video key) and the active filter mode. Sent to
// the website via the service worker; one vote per user per song (the backend
// upserts), so re-voting a song updates it.
const ratingSectionEl = document.getElementById("sp-rating");
const communityRatingEl = document.getElementById("sp-community-rating");
const ratingStarsEl = document.getElementById("sp-rating-stars");
const ratingCommentEl = document.getElementById("sp-rating-comment");
const ratingSubmitEl = document.getElementById("sp-rating-submit");
const ratingStatusEl = document.getElementById("sp-rating-status");
const ratingExpandEl = document.getElementById("sp-rating-expand");
const ratingVoteBtns = ratingStarsEl
  ? Array.from(ratingStarsEl.querySelectorAll(".vote"))
  : [];

let selectedVote = null; // "like" | "dislike" | null
let ratingWidgetKey = null; // video key the widget is currently showing

// deriveVideoKey is provided by shared/video-key.js (loaded before this script).
const deriveVideoKey = globalThis.deriveVideoKey;

function paintVote() {
  for (const btn of ratingVoteBtns) {
    const on = btn.dataset.vote === selectedVote;
    btn.classList.toggle("selected", on);
    btn.setAttribute("aria-pressed", String(on));
  }
  if (ratingSubmitEl) ratingSubmitEl.disabled = !selectedVote;
  // Keep it compact until a vote is chosen: reveal the comment + submit only
  // once there's a vote (a fresh click, or a pre-filled existing vote).
  if (ratingExpandEl) ratingExpandEl.style.display = selectedVote ? "" : "none";
}

function resetRatingWidget() {
  selectedVote = null;
  if (ratingCommentEl) ratingCommentEl.value = "";
  if (ratingStatusEl) {
    ratingStatusEl.textContent = "";
    ratingStatusEl.className = "hint";
  }
  paintVote();
}

// Fetch and show the community like/dislike tally for a video key; shows a
// "be the first" prompt when there are no votes.
function loadCommunityRating(key) {
  if (!communityRatingEl) return;
  communityRatingEl.textContent = "";
  communityRatingEl.className = "community-rating";
  chrome.runtime.sendMessage(
    { type: "GET_FILTER_RATING_STATS", keys: [key] },
    (res) => {
      if (chrome.runtime.lastError || !res || !res.ok) return;
      // Guard against a stale response after the song already changed.
      if (key !== ratingWidgetKey) return;
      const stat = res.stats && res.stats[key];
      const likes = (stat && Number(stat.likes)) || 0;
      const dislikes = (stat && Number(stat.dislikes)) || 0;
      if (likes + dislikes > 0) {
        communityRatingEl.textContent = `👍 ${likes} · 👎 ${dislikes}`;
      } else if (stat && Number(stat.count) >= 1 && typeof stat.avg === "number") {
        // Legacy { avg, count } from an old server (no likes/dislikes yet):
        // show the star average rather than a wrong "no votes".
        communityRatingEl.textContent = `★ ${stat.avg.toFixed(1)} · ${stat.count} rating${Number(stat.count) === 1 ? "" : "s"}`;
      } else {
        communityRatingEl.classList.add("cr-empty");
        communityRatingEl.textContent = "No votes yet — be the first.";
      }
    },
  );
}

// Fetch the signed-in user's existing (active) vote for a video key and
// pre-fill the widget, so they can see and update it rather than voting blind.
// Silent when not signed in or not yet voted (the widget stays in its reset
// state). Guards against a stale response after the song already changed.
function loadMyRating(key) {
  chrome.runtime.sendMessage(
    { type: "GET_MY_FILTER_RATING", videoKey: key },
    (res) => {
      if (chrome.runtime.lastError || !res || !res.ok) return;
      if (key !== ratingWidgetKey) return;
      // Prefer the server's liked flag; older servers only send the legacy
      // 1–5 rating, where 4–5 counts as a like.
      let liked = null;
      if (typeof res.liked === "boolean") liked = res.liked;
      else if (Number(res.rating) > 0) liked = Number(res.rating) >= 4;
      if (liked === null) return; // not voted yet — leave the reset widget as-is
      selectedVote = liked ? "like" : "dislike";
      if (ratingCommentEl) ratingCommentEl.value = res.comment || "";
      paintVote();
      if (ratingStatusEl) {
        ratingStatusEl.textContent = `You voted ${
          liked ? "👍" : "👎"
        } — submit to update.`;
        ratingStatusEl.className = "hint";
      }
    },
  );
}

// Show the widget when a song is playing; reset it when the song changes, then
// pre-fill the user's prior rating (if any) so they edit rather than re-rate.
// Tell the service worker which song is playing. The SW times filter usage but
// only sees the tab URL — this gives it the title/artist to label segments with.
// Cheap and idempotent: the SW keys by videoKey and enriches the open segment.
function reportCurrentSong() {
  const videoKey = currentSongVideoKey();
  if (!videoKey) return;
  const match = currentMatchIdx >= 0 ? allMatches[currentMatchIdx] : null;
  chrome.runtime
    .sendMessage({
      type: "SET_CURRENT_SONG",
      song: {
        videoKey,
        videoUrl: lastKnownUrl || null,
        songTitle: lastCleanedTitle || null,
        trackName: (match && match.trackName) || null,
        artistName: (match && match.artistName) || null,
      },
    })
    .catch(() => {});
}

function updateRatingWidget() {
  if (!ratingSectionEl) return;
  const key = hasMedia ? currentSongVideoKey() : null;
  if (!key) {
    ratingSectionEl.style.display = "none";
    ratingWidgetKey = null;
    return;
  }
  ratingSectionEl.style.display = "";
  if (key !== ratingWidgetKey) {
    ratingWidgetKey = key;
    resetRatingWidget();
    loadCommunityRating(key);
    loadMyRating(key);
  }
  reportCurrentSong();
}

for (const btn of ratingVoteBtns) {
  btn.addEventListener("click", () => {
    selectedVote = btn.dataset.vote || null;
    paintVote();
  });
}

if (ratingSubmitEl) {
  ratingSubmitEl.addEventListener("click", () => {
    if (!selectedVote) return;
    const match = currentMatchIdx >= 0 ? allMatches[currentMatchIdx] : null;
    const modeSel = document.getElementById("sp-mode");
    const payload = {
      videoKey: currentSongVideoKey(),
      videoUrl: lastKnownUrl || null,
      songTitle: lastCleanedTitle || null,
      trackName: (match && match.trackName) || null,
      artistName: (match && match.artistName) || null,
      filterMode: (modeSel && modeSel.value) || null,
      vote: selectedVote,
      // Star-scale twin of `vote` so a pre-1.2 server still accepts the
      // submit; the new server ignores it (vote wins when both are present).
      rating: selectedVote === "like" ? 5 : 1,
      comment: (ratingCommentEl && ratingCommentEl.value.trim()) || null,
      extensionVersion: chrome.runtime.getManifest().version,
    };
    if (!payload.videoKey) return;

    ratingSubmitEl.disabled = true;
    ratingStatusEl.textContent = "Submitting…";
    ratingStatusEl.className = "hint";
    chrome.runtime.sendMessage(
      { type: "SUBMIT_FILTER_RATING", rating: payload },
      (res) => {
        if (chrome.runtime.lastError || !res || !res.ok) {
          ratingStatusEl.textContent =
            res && res.status === 401
              ? "Please sign in to vote."
              : "Couldn't submit — try again.";
          ratingStatusEl.className = "hint err";
          ratingSubmitEl.disabled = false;
          return;
        }
        ratingStatusEl.textContent = "Vote saved — thanks!";
        ratingStatusEl.className = "hint ok";
        // Reflect the new vote in the community tally. selectedVote is kept
        // so the chosen button stays lit, ready for a further edit.
        if (payload.videoKey) loadCommunityRating(payload.videoKey);
      },
    );
  });
}

// --- Party mode (header pill) ──────────────────────────────────────────────
// A compact button next to the logo. Click → the service worker creates a room
// (POST /api/party/create) and opens the host player tab, which carries the QR,
// queue and controls — so there's no QR in the panel. While a party is live the
// pill is highlighted and shows the queue count; clicking again re-opens the
// player tab.
(function initPartyMode() {
  const btn = document.getElementById("sp-party-btn");
  if (!btn) return;
  const countEl = document.getElementById("sp-party-count");

  let current = null; // { code, joinUrl, hostTabId }
  let pollTimer = null;

  const playerUrl = (u) => u + (u.includes("?") ? "&" : "?") + "host=1";

  function stopPolling() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }
  function refreshCount() {
    if (!current) return;
    chrome.runtime.sendMessage({ type: "GET_PARTY_COUNT", code: current.code }, (res) => {
      if (chrome.runtime.lastError || !res || !res.ok) return;
      if (res.found === false || res.status === "closed") {
        chrome.runtime.sendMessage({ type: "END_PARTY" }, () => setInactive());
        return;
      }
      if (countEl) {
        const n = res.count ?? 0;
        countEl.textContent = String(n);
        countEl.hidden = n <= 0;
      }
    });
  }
  function setActive(room) {
    current = room;
    btn.classList.add("active");
    btn.title = "Party live — open the player tab";
    refreshCount();
    stopPolling();
    pollTimer = setInterval(refreshCount, 15000);
  }
  function setInactive() {
    current = null;
    stopPolling();
    btn.classList.remove("active");
    btn.title = "Party mode — host a karaoke party";
    if (countEl) { countEl.hidden = true; countEl.textContent = "0"; }
  }
  function openHost() {
    if (!current) return;
    if (current.hostTabId != null) {
      chrome.tabs.update(current.hostTabId, { active: true }).catch(() => {
        chrome.tabs.create({ url: playerUrl(current.joinUrl) });
      });
    } else {
      chrome.tabs.create({ url: playerUrl(current.joinUrl) });
    }
  }

  btn.addEventListener("click", () => {
    if (current) { openHost(); return; } // already live → re-open the player tab
    btn.disabled = true;
    chrome.runtime.sendMessage({ type: "CREATE_PARTY" }, (res) => {
      btn.disabled = false;
      if (chrome.runtime.lastError || !res || !res.ok) {
        btn.title = res && res.status === 401 ? "Please sign in first" : "Couldn't start a party";
        return;
      }
      setActive({ code: res.code, joinUrl: res.joinUrl, hostTabId: res.hostTabId });
    });
  });

  // Restore an in-progress party when the panel (re)opens.
  chrome.runtime.sendMessage({ type: "GET_PARTY" }, (res) => {
    if (chrome.runtime.lastError) return;
    if (res && res.partyRoom && res.partyRoom.code) setActive(res.partyRoom);
  });
})();

// --- Auto word-sync request ────────────────────────────────────────────────
// When a signed-in user has actually listened to a chunk of a song whose
// lyrics were found but carry no word timing yet, silently submit
// {lyrics + video URL + metadata} to the website (QUEUE_WORD_SYNC → the SW
// posts /api/sync-queue), which queues it for alignment. Entirely passive:
// no button, just a small "requested ✓" hint on success.
const SYNC_QUEUE_CACHE_KEY = "syncQueueSubmitted";
const SYNC_QUEUE_CACHE_MAX = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
// How long a cached outcome suppresses re-submission (checked at read time).
// Infinity = permanent. Outcomes missing here (upstream, unavailable,
// queue_full, in_flight) are transient and never cached — retry another day.
const SYNC_QUEUE_TTL_MS = {
  already_synced: Infinity,
  queued: 30 * DAY_MS,
  already_queued: 30 * DAY_MS,
  recently_failed: 7 * DAY_MS,
  bad_lyrics: 7 * DAY_MS,
  unsupported_source: 7 * DAY_MS,
  bad_request: 7 * DAY_MS, // deterministic validation reject — don't re-post
  rate_limited: 1 * DAY_MS,
};
const sessionAttempted = new Set();   // videoKeys already tried this session
let wordSyncAuthBlocked = false;      // saw a 401 — stop trying this session
let syncQueueSubmittedCache = null;   // storage mirror; null until loaded

chrome.storage.local.get({ [SYNC_QUEUE_CACHE_KEY]: {} }, (s) => {
  syncQueueSubmittedCache = s[SYNC_QUEUE_CACHE_KEY] || {};
});
// The old opt-out toggle is gone — requests are always on (signed-in only).
chrome.storage.local.remove("autoQueueWordSync");

// Requests fire as soon as a song is identified with fallback lyrics and no
// word-synced version on Karalyr. The Karalyr-first lookup (by video key,
// then names) is the "already in the database" check, and the server dedupes
// by song identity — a second request for a live want becomes a vote.
/**
 * The link to send with a word-sync request. The server derives the song's
 * video from this URL and ignores the key sent beside it, so it has to point
 * at `key` and nothing else — the tab URL is only right when it agrees.
 * On Spotify it usually doesn't: open.spotify.com shows what is being browsed
 * while the adapter reports what is playing (see shared/video-key.js).
 */
function urlForSongKey(key, tabUrl) {
  if (tabUrl && deriveVideoKey(tabUrl) === key) return tabUrl;
  if (key.startsWith("yt:")) return "https://www.youtube.com/watch?v=" + key.slice(3);
  if (key.startsWith("sp:")) return "https://open.spotify.com/track/" + key.slice(3);
  return null;
}

function maybeQueueWordSync(key) {
  // Cheap early-outs, roughly cheapest-first.
  if (!key) return;
  if (wordSyncAuthBlocked || !accountSignedIn) return;
  // Any source Karalyr can key on. This used to be yt: only, because the
  // aligner fetched the audio with yt-dlp; it no longer fetches anything, so
  // Spotify listening should feed the queue too. A request is just demand —
  // how the audio is eventually obtained is decided per song, later.
  if (!key.startsWith("yt:") && !key.startsWith("sp:")) return;
  if (!syncQueueSubmittedCache) return; // storage not loaded yet
  if (sessionAttempted.has(key)) return;
  // Only request for the song these lyrics were actually resolved for. Inside
  // a YouTube mix the tab advances to the next track while the previous
  // song's LYRICS_STATE is still in flight, and a tick landing in that window
  // pairs one song's lyrics with the other's identity. Skipping it costs
  // nothing — the next tick, after the new state arrives, is consistent.
  if (matchesVideoKey !== key) return;
  const m = currentMatchIdx >= 0 ? allMatches[currentMatchIdx] : null;
  if (!m || (!m.syncedLyrics && !m.plainLyrics) || m.wordTimed) return;
  // The queue needs a track identity; some sources (lyrics.ovh) may lack one.
  if (!m.trackName || !m.artistName) return;
  // Word timing can also show up as parsed Enhanced-LRC word arrays (same
  // signal the karalyr badge uses) — nothing to request then either.
  if (parsedLines.some((l) => l.words && l.words.length > 0)) return;
  // The queue rejects lyrics under 4 lines — don't burn the daily budget on a
  // request that is guaranteed to bounce.
  const lyr = m.syncedLyrics || m.plainLyrics || "";
  if (lyr.split("\n").filter((l) => l.trim()).length < 4) return;
  const dur = lastPlaybackDuration;
  const cached = syncQueueSubmittedCache[key];
  if (cached && cached.t) {
    const ttl = SYNC_QUEUE_TTL_MS[cached.r];
    if (ttl === Infinity || (ttl && Date.now() - cached.t < ttl)) return;
  }
  sessionAttempted.add(key);
  chrome.runtime.sendMessage(
    {
      type: "QUEUE_WORD_SYNC",
      request: {
        videoKey: key,
        videoUrl: urlForSongKey(key, lastKnownUrl),
        trackName: m.trackName || null,
        artistName: m.artistName || null,
        songTitle: lastCleanedTitle || null,
        duration: dur > 0 ? dur : null,
        syncedLyrics: m.syncedLyrics || null,
        plainLyrics: m.plainLyrics || null,
      },
    },
    (res) => {
      if (chrome.runtime.lastError || !res) return;
      handleWordSyncResponse(key, res);
    },
  );
}

function handleWordSyncResponse(key, res) {
  const outcome = res.ok ? "queued" : res.reason || "upstream";
  if (outcome === "unauthenticated") {
    // Don't cache — stop trying until the account status says signed-in
    // again (refreshAccountStatus clears the block). Forget the attempt so
    // this song retries after the user signs in.
    wordSyncAuthBlocked = true;
    sessionAttempted.delete(key);
    return;
  }
  if (res.ok) showWordSyncHint();
  if (!(outcome in SYNC_QUEUE_TTL_MS)) return; // transient — not cached
  rememberSyncOutcome(key, outcome);
}

function rememberSyncOutcome(key, outcome) {
  if (!syncQueueSubmittedCache) syncQueueSubmittedCache = {};
  syncQueueSubmittedCache[key] = { t: Date.now(), r: outcome };
  // Keep only the newest entries so the object can't grow unbounded.
  const keys = Object.keys(syncQueueSubmittedCache);
  if (keys.length > SYNC_QUEUE_CACHE_MAX) {
    keys.sort(
      (a, b) =>
        (syncQueueSubmittedCache[a].t || 0) - (syncQueueSubmittedCache[b].t || 0),
    );
    for (const k of keys.slice(0, keys.length - SYNC_QUEUE_CACHE_MAX)) {
      delete syncQueueSubmittedCache[k];
    }
  }
  chrome.storage.local.set({ [SYNC_QUEUE_CACHE_KEY]: syncQueueSubmittedCache });
}

// Transient "Word-sync requested ✓" hint next to the source badge.
const wordSyncHintEl = document.getElementById("wordsync-hint");
let wordSyncHintTimer = null;
function showWordSyncHint() {
  if (!wordSyncHintEl) return;
  wordSyncHintEl.hidden = false;
  requestAnimationFrame(() => wordSyncHintEl.classList.add("visible"));
  if (wordSyncHintTimer) clearTimeout(wordSyncHintTimer);
  wordSyncHintTimer = setTimeout(() => {
    wordSyncHintTimer = null;
    wordSyncHintEl.classList.remove("visible");
    setTimeout(() => { wordSyncHintEl.hidden = true; }, 350);
  }, 4000);
}


// --- Views (Lyrics / Me / Playlists) ───────────────────────────────────────
// Tab strip under the header. Lyrics keeps the panel's historical layout and
// stays the default; a song CHANGE snaps back to it so the side screens can't
// cover the words mid-song. Switching is class-based (.view-active) because
// #view-lyrics needs display:flex (see sidepanel.css).

const VIEWS = ["lyrics", "me", "playlists"];
const viewTabEls = Array.from(document.querySelectorAll(".view-tab"));
let activeView = "lyrics";
// Key of the song the views last saw — notifySongMaybeChanged() compares.
let lastViewSongKey = null;

function switchView(name) {
  if (!VIEWS.includes(name)) return;
  activeView = name;
  for (const tab of viewTabEls) {
    const on = tab.dataset.view === name;
    tab.classList.toggle("view-tab-active", on);
    tab.setAttribute("aria-selected", on ? "true" : "false");
  }
  for (const v of VIEWS) {
    const el = document.getElementById(`view-${v}`);
    if (el) el.classList.toggle("view-active", v === name);
  }
  // The side screens own EVERYTHING below the tab strip — sidepanel.css hides
  // the filter controls and support row off this attribute.
  document.body.dataset.view = name;
  if (name === "me") ensureMeStats(false);
  if (name === "playlists") {
    renderPlaylists();
    updateCurrentSongCard();
  }
}

for (const tab of viewTabEls) {
  tab.addEventListener("click", () => switchView(tab.dataset.view));
}

function notifySongMaybeChanged() {
  const key = currentSongVideoKey();
  if (key === lastViewSongKey) return;
  const hadSong = lastViewSongKey != null;
  lastViewSongKey = key;
  updateCurrentSongCard();
  // Only an actual song-to-song change yanks the user back — the initial
  // detection right after opening the panel shouldn't close a tab they chose.
  if (hadSong && key && activeView !== "lyrics") switchView("lyrics");
}

// "3h 12m" / "12m" / "45s" — matches the site's fmtDuration tone.
function fmtDur(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

// --- Me view (GET_MY_STATS → /api/me/stats) ────────────────────────────────

const meEls = {
  loading: document.getElementById("me-loading"),
  error: document.getElementById("me-error"),
  errorText: document.getElementById("me-error-text"),
  retry: document.getElementById("me-retry"),
  content: document.getElementById("me-content"),
  name: document.getElementById("me-name"),
  time: document.getElementById("me-time"),
  songs: document.getElementById("me-songs"),
  sessions: document.getElementById("me-sessions"),
  rankMonth: document.getElementById("me-rank-month"),
  rankAll: document.getElementById("me-rank-all"),
  achCount: document.getElementById("me-ach-count"),
  badges: document.getElementById("me-badges"),
  next: document.getElementById("me-next"),
};
let meStatsLoaded = false;
let meStatsLoading = false;

function ensureMeStats(force) {
  if (meStatsLoading || (meStatsLoaded && !force)) return;
  meStatsLoading = true;
  meEls.error.style.display = "none";
  if (!meStatsLoaded) meEls.loading.style.display = "";
  chrome.runtime.sendMessage({ type: "GET_MY_STATS" }, (res) => {
    meStatsLoading = false;
    meEls.loading.style.display = "none";
    if (chrome.runtime.lastError || !res || !res.ok) {
      meEls.content.style.display = "none";
      meEls.error.style.display = "";
      meEls.errorText.textContent =
        res && res.status === 401
          ? "Sign in on karafilt.com to see your stats."
          : "Couldn't load your stats — check your connection.";
      return;
    }
    meStatsLoaded = true;
    renderMeStats(res.stats || {});
  });
}

if (meEls.retry) meEls.retry.addEventListener("click", () => ensureMeStats(true));

function setRankCell(el, r) {
  el.textContent = "";
  if (!r) {
    el.textContent = "—";
    el.title = "No eligible singing in this period yet";
    return;
  }
  el.append(`#${r.rank} `);
  const of = document.createElement("span");
  of.className = "rank-of";
  of.textContent = `of ${r.totalSingers}`;
  el.appendChild(of);
  el.title = `${fmtDur(r.totalSeconds)} across ${r.songs} song${r.songs === 1 ? "" : "s"}`;
}

function renderMeStats(stats) {
  meEls.content.style.display = "";
  meEls.name.textContent = stats.displayName || stats.email || "";
  const usage = stats.usage || {};
  meEls.time.textContent = fmtDur(usage.totalSeconds);
  meEls.songs.textContent = String(usage.uniqueSongs ?? 0);
  meEls.sessions.textContent = String(usage.sessionCount ?? 0);
  const rank = stats.rank || {};
  setRankCell(meEls.rankMonth, rank.month);
  setRankCell(meEls.rankAll, rank.all);

  const ach = stats.achievements || {};
  const all = Array.isArray(ach.all) ? ach.all : [];
  meEls.achCount.textContent = all.length ? `${ach.earnedCount ?? 0} / ${all.length}` : "";
  meEls.badges.textContent = "";
  for (const a of all) {
    // Badge art ships with the extension; the key doubles as the file name,
    // so only accept the character set the catalog actually uses.
    if (!/^[a-z0-9_]+$/.test(a.key || "")) continue;
    const cell = document.createElement("div");
    cell.className = `badge-cell ${a.earned ? "badge-earned" : "badge-locked"}`;
    cell.title = `${a.name} — ${a.blurb}${a.earned ? "" : " (not earned yet)"}`;
    const img = document.createElement("img");
    img.src = `../icons/badges/${a.key}.svg`;
    img.alt = "";
    const name = document.createElement("div");
    name.className = "badge-name";
    name.textContent = a.name || a.key;
    cell.append(img, name);
    meEls.badges.appendChild(cell);
  }

  meEls.next.textContent = "";
  const prog = ach.progress || {};
  const parts = [];
  if (prog.nextFilter) {
    const left = Math.max(0, prog.nextFilter.threshold - (prog.soloSeconds || 0));
    parts.push([fmtDur(left), ` more singing to `, prog.nextFilter.name]);
  }
  if (prog.nextParty) {
    const left = Math.max(0, prog.nextParty.threshold - (prog.parties || 0));
    parts.push([`${left}`, ` more hosted ${left === 1 ? "party" : "parties"} to `, prog.nextParty.name]);
  }
  parts.forEach(([count, middle, goal], i) => {
    if (i > 0) meEls.next.appendChild(document.createElement("br"));
    const b1 = document.createElement("b");
    b1.textContent = count;
    const b2 = document.createElement("b");
    b2.textContent = goal;
    meEls.next.append(b1, middle, b2);
  });
}

// Fresh sign-in/out invalidates the cached stats; refetch only if the user is
// looking at (or returns to) the Me tab.
chrome.runtime.onMessage.addListener((message) => {
  if (message.type === "ACCOUNT_CHANGED") {
    meStatsLoaded = false;
    if (activeView === "me") ensureMeStats(true);
  }
});

// --- Playlists view (shared/playlists.js, chrome.storage.local) ────────────

const plEls = {
  currentSong: document.getElementById("pl-current-song"),
  addBtn: document.getElementById("pl-add-btn"),
  addTarget: document.getElementById("pl-add-target"),
  addPick: document.getElementById("pl-add-pick"),
  pickMenu: document.getElementById("pl-pick-menu"),
  addStatus: document.getElementById("pl-add-status"),
  newBtn: document.getElementById("pl-new-btn"),
  newForm: document.getElementById("pl-new-form"),
  newName: document.getElementById("pl-new-name"),
  newCreate: document.getElementById("pl-new-create"),
  lists: document.getElementById("pl-lists"),
  empty: document.getElementById("pl-empty"),
};
// Which card is open; null = follow the active (default target) list.
let plExpandedId = null;
let plAddStatusTimer = null;

// The URL a saved entry reopens. yt:/sp: keys rebuild a canonical URL (on
// Spotify the tab URL is what's being BROWSED, not played); anything else
// falls back to the tab URL captured at add time.
function songUrlFor(videoKey, fallbackUrl) {
  if (typeof videoKey === "string") {
    if (videoKey.startsWith("yt:")) return `https://www.youtube.com/watch?v=${encodeURIComponent(videoKey.slice(3))}`;
    if (videoKey.startsWith("sp:")) return `https://open.spotify.com/track/${encodeURIComponent(videoKey.slice(3))}`;
  }
  return fallbackUrl || null;
}

function currentSongForPlaylist() {
  const videoKey = currentSongVideoKey();
  if (!videoKey || !lastCleanedTitle) return null;
  return {
    videoKey,
    title: lastCleanedTitle,
    url: songUrlFor(videoKey, lastKnownUrl) || "",
  };
}

async function updateCurrentSongCard() {
  if (!plEls.currentSong) return;
  const song = currentSongForPlaylist();
  plEls.currentSong.textContent = song ? song.title : "Nothing playing";
  plEls.currentSong.classList.toggle("pl-none", !song);
  const state = await KarafiltPlaylists.loadCached();
  const active = state.lists.find((l) => l.id === state.activeId) || null;
  plEls.addTarget.textContent = active ? active.name : "playlist";
  plEls.addBtn.disabled = !song;
  plEls.addPick.disabled = !song || state.lists.length === 0;
}

function flashAddStatus(text) {
  plEls.addStatus.textContent = text;
  if (plAddStatusTimer) clearTimeout(plAddStatusTimer);
  plAddStatusTimer = setTimeout(() => {
    plAddStatusTimer = null;
    plEls.addStatus.textContent = "";
  }, 3000);
}

async function addCurrentSong(listId) {
  const song = currentSongForPlaylist();
  if (!song) return;
  const state = await KarafiltPlaylists.load();
  if (state.lists.length === 0) {
    // Nothing to add to yet — open the create form instead of inventing one.
    plEls.newForm.style.display = "";
    plEls.newName.focus();
    flashAddStatus("Create a playlist first.");
    return;
  }
  const res = await KarafiltPlaylists.addSong(song, listId);
  if (res.added) {
    if (listId) await KarafiltPlaylists.setActive(listId); // picked → new default
    flashAddStatus(`Added to ${res.list.name} ✓`);
  } else if (res.reason === "duplicate") {
    flashAddStatus(`Already in ${res.list.name}`);
  } else if (res.reason === "full") {
    flashAddStatus(`${res.list.name} is full`);
  } else if (res.reason === "signed_out") {
    flashAddStatus("Sign in on karafilt.com to save playlists.");
  } else if (res.reason === "network" || res.reason === "port") {
    flashAddStatus("Couldn't save — check your connection.");
  }
  renderPlaylists();
  updateCurrentSongCard();
}

if (plEls.addBtn) plEls.addBtn.addEventListener("click", () => {
  plEls.pickMenu.style.display = "none";
  addCurrentSong(null);
});

if (plEls.addPick) plEls.addPick.addEventListener("click", async () => {
  if (plEls.pickMenu.style.display !== "none") {
    plEls.pickMenu.style.display = "none";
    return;
  }
  const state = await KarafiltPlaylists.load();
  plEls.pickMenu.textContent = "";
  for (const list of state.lists) {
    const item = document.createElement("button");
    item.className = "pl-pick-item";
    item.textContent = `${list.name} (${list.items.length})`;
    item.addEventListener("click", () => {
      plEls.pickMenu.style.display = "none";
      addCurrentSong(list.id);
    });
    plEls.pickMenu.appendChild(item);
  }
  plEls.pickMenu.style.display = "";
});

if (plEls.newBtn) plEls.newBtn.addEventListener("click", () => {
  const show = plEls.newForm.style.display === "none";
  plEls.newForm.style.display = show ? "" : "none";
  if (show) plEls.newName.focus();
});

async function createPlaylistFromForm() {
  const name = plEls.newName.value.trim();
  if (!name) return;
  try {
    const list = await KarafiltPlaylists.createList(name);
    plExpandedId = list.id;
  } catch (err) {
    flashAddStatus(err && err.message ? err.message : "Couldn't save");
  }
  plEls.newName.value = "";
  plEls.newForm.style.display = "none";
  renderPlaylists();
  updateCurrentSongCard();
}

if (plEls.newCreate) plEls.newCreate.addEventListener("click", createPlaylistFromForm);
if (plEls.newName)
  plEls.newName.addEventListener("keydown", (e) => {
    if (e.key === "Enter") createPlaylistFromForm();
  });

// Open a saved song on the panel's bound tab so the running capture and the
// lyrics flow just follow along; a gone tab falls back to a fresh one.
async function playPlaylistSong(item) {
  const url = songUrlFor(item.videoKey, item.url);
  if (!url || !/^https?:/i.test(url)) return;
  let navigated = false;
  if (activeTabId != null) {
    try {
      await chrome.tabs.update(activeTabId, { url, active: true });
      navigated = true;
    } catch {}
  }
  if (!navigated) {
    const tab = await chrome.tabs.create({ url });
    activeTabId = tab.id;
  }
  switchView("lyrics");
}

function renderPlaylistCard(list, state) {
  const card = document.createElement("div");
  card.className = "pl-card" + (list.id === state.activeId ? " pl-active-card" : "");

  const head = document.createElement("button");
  head.className = "pl-card-head";
  const name = document.createElement("span");
  name.className = "pl-card-name";
  name.textContent = list.name;
  const count = document.createElement("span");
  count.className = "pl-card-count";
  count.textContent = `${list.items.length} song${list.items.length === 1 ? "" : "s"}`;
  head.append(name, count);
  if (list.id === state.activeId) {
    const star = document.createElement("span");
    star.className = "pl-active-star";
    star.textContent = "★ default";
    star.title = "The + Add button adds to this playlist";
    head.appendChild(star);
  }
  const expanded = (plExpandedId ?? state.activeId) === list.id;
  head.addEventListener("click", () => {
    plExpandedId = expanded ? "" : list.id; // "" = explicitly none
    renderPlaylists();
  });
  card.appendChild(head);

  if (expanded) {
    const tools = document.createElement("div");
    tools.className = "pl-card-tools";

    if (list.id !== state.activeId) {
      const def = document.createElement("button");
      def.className = "pl-mini-btn";
      def.textContent = "Make default";
      def.title = "The + Add button adds to this playlist";
      def.addEventListener("click", async () => {
        await KarafiltPlaylists.setActive(list.id);
        renderPlaylists();
        updateCurrentSongCard();
      });
      tools.appendChild(def);
    }

    const ren = document.createElement("button");
    ren.className = "pl-mini-btn";
    ren.textContent = "Rename";
    ren.addEventListener("click", () => {
      const input = document.createElement("input");
      input.type = "text";
      input.className = "text-input";
      input.maxLength = KarafiltPlaylists.NAME_MAX;
      input.value = list.name;
      name.replaceWith(input);
      input.focus();
      input.select();
      let done = false;
      const commit = async (save) => {
        if (done) return;
        done = true;
        if (save && input.value.trim()) await KarafiltPlaylists.renameList(list.id, input.value);
        renderPlaylists();
        updateCurrentSongCard();
      };
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") commit(true);
        if (e.key === "Escape") commit(false);
      });
      input.addEventListener("blur", () => commit(true));
    });
    tools.appendChild(ren);

    // Two-step delete: first click arms it, second click (until re-render)
    // actually removes the list.
    const del = document.createElement("button");
    del.className = "pl-mini-btn";
    del.textContent = "Delete";
    del.addEventListener("click", async () => {
      if (del.dataset.armed) {
        await KarafiltPlaylists.deleteList(list.id);
        if (plExpandedId === list.id) plExpandedId = null;
        renderPlaylists();
        updateCurrentSongCard();
      } else {
        del.dataset.armed = "1";
        del.textContent = "Delete? Sure";
      }
    });
    tools.appendChild(del);
    card.appendChild(tools);

    const body = document.createElement("div");
    body.className = "pl-card-body";
    if (list.items.length === 0) {
      const empty = document.createElement("div");
      empty.className = "pl-song-empty";
      empty.textContent = "Empty — play a song and hit + Add.";
      body.appendChild(empty);
    }
    for (const item of list.items) {
      const row = document.createElement("div");
      row.className = "pl-song";
      const open = document.createElement("button");
      open.className = "pl-song-open";
      open.textContent = item.title || item.videoKey;
      open.title = "Play this song";
      open.addEventListener("click", () => playPlaylistSong(item));
      const remove = document.createElement("button");
      remove.className = "pl-song-remove";
      remove.textContent = "✕";
      remove.title = "Remove from playlist";
      remove.addEventListener("click", async () => {
        await KarafiltPlaylists.removeSong(list.id, item.videoKey);
        renderPlaylists();
      });
      row.append(open, remove);
      body.appendChild(row);
    }
    card.appendChild(body);
  }
  return card;
}

async function renderPlaylists() {
  if (!plEls.lists) return;
  const state = await KarafiltPlaylists.load();
  plEls.empty.style.display = state.lists.length === 0 ? "" : "none";
  plEls.empty.textContent = state.signedOut
    ? "Sign in on karafilt.com to use playlists — they follow your account everywhere."
    : "No playlists yet — create one and add the songs you love to sing.";
  if (state.stale) flashAddStatus("Offline — showing your saved copy.");
  plEls.lists.textContent = "";
  for (const list of state.lists) {
    plEls.lists.appendChild(renderPlaylistCard(list, state));
  }
}


// --- Init ---
bindToPinnedTab();
refreshAccountStatus();
updateCurrentSongCard();
