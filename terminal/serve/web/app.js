// serve/web/app.js - the Strata web app: Chat, Monitor, Info, Settings. No framework, no network beyond this server.
// The Monitor tab rebuilds PR #22's dashboard idea (code-martin) on the server's own /metrics.
"use strict";

const $ = (id) => document.getElementById(id);
// the sprite symbols are inlined into the page by the server (serve/server.py, _page_bytes), so a reference is
// same-document and the file is never requested - it used to be re-fetched as new icons appeared while output
// streamed.  Empty on purpose: the "#" in icon() is the whole path.
const SPRITE = "";
const icon = (name, cls = "st-icon") => `<svg class="${cls}" aria-hidden="true"><use href="${SPRITE}#i-${name}"/></svg>`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));
const fmt = (n, d = 0) => (n == null || Number.isNaN(n) ? "–" : Number(n).toLocaleString(undefined, {maximumFractionDigits: d, minimumFractionDigits: d}));
const kfmt = (n) => (n == null ? "–" : n >= 1000 ? `${fmt(n / 1000, n >= 10000 ? 0 : 1)}k` : fmt(n));
// a context size: 32768 -> "32K" (powers of two), else like kfmt
const ctxfmt = (n) => (n && n % 1024 === 0 ? `${fmt(n / 1024)}K` : kfmt(n));
const gb = (b, d = 1) => (b == null ? "–" : fmt(b / 1073741824, d));   // memory: binary GB, as Windows shows it

const store = {
  get(k, d) { try { const v = localStorage.getItem("strata." + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem("strata." + k, JSON.stringify(v)); return true; } catch (e) { return false; } },   // private mode: the caller is told, and decides what to say
};

// ------------------------------------------------------------------ the chat-list spinner (todo #sidebar-spinner-states)
// Off by default: in the chat you are looking at, the streaming answer is the indicator.  Some people want the
// gutter mark anyway, and it is the only place a queued or tool-waiting turn shows up at all.
let showSpin = store.get("showspin", false) === true;
function setSpinAlways(on) {
  showSpin = !!on;
  store.set("showspin", showSpin);
  $("spin-toggle").setAttribute("aria-checked", String(showSpin));
  renderSidebar();
}
$("spin-toggle").onclick = () => setSpinAlways(!showSpin);
$("spin-toggle").setAttribute("aria-checked", String(showSpin));
// The engine's phase moves between polls, and the sidebar is not rebuilt on a poll (a rename in progress
// would be wiped).  Two changes are told apart on purpose: a mark appearing or going away needs a rebuild, but
// a mark only changing colour must NOT rebuild the row - a replaced node starts its spin from 0deg, which reads
// as the turn restarting when it merely changed phase (the owner, 2026-11-22).
// The engine's phase moves between polls.  renderSidebar now reuses the row and mark nodes when the list has
// the same shape, so calling it again recolours in place instead of remaking nodes - which is what makes the
// spin keep turning through a phase change and through a click on another conversation.
let spinPhases = "";
function refreshSpinners() {
  if (renaming) return;                       // a poll must not wipe a field someone is typing in
  const phases = turns.map((t) => `${t.chatId}:${atEngine(t) ? turnPhase() : "queue"}`).join(",") +
                 "|" + chats.map((c) => (c.queue || []).some((q) => !q.held && !turnIn(c.id) ? "q" : "")).join(",") +
                 "|" + showSpin + "|" + chatId;
  if (phases === spinPhases) return;
  spinPhases = phases;
  renderSidebar();
}
// ------------------------------------------------------------------ toasts
function toast(kind, title, text = "", ms = 3500, action = null) {
  const names = {info: "info", success: "check", warn: "warning", error: "error"};
  const el = document.createElement("div");
  el.className = `st-toast st-toast--${kind}`;
  el.innerHTML = `${icon(names[kind] || "info")}<div><div class="st-toast__title"></div><div class="t-text"></div></div>`;
  el.querySelector(".st-toast__title").textContent = title;
  el.querySelector(".t-text").textContent = text;
  if (action) {
    const b = document.createElement("button");
    b.className = "st-btn st-btn--secondary";
    b.style.height = "32px";
    b.style.marginLeft = "auto";
    b.textContent = action.label;
    b.onclick = () => { action.run(); el.remove(); };
    el.appendChild(b);
  }
  $("toasts").appendChild(el);
  setTimeout(() => el.remove(), ms);
}

async function copyText(text, btn, title = "Copied to clipboard") {
  try {
    await navigator.clipboard.writeText(text);
  } catch (e) {                                   // http on another host: no async clipboard
    const ta = document.createElement("textarea");
    ta.value = text; document.body.appendChild(ta); ta.select(); document.execCommand("copy"); ta.remove();
  }
  if (btn) {
    const use = btn.querySelector("use");
    use.setAttribute("href", `${SPRITE}#i-check`);
    setTimeout(() => use.setAttribute("href", `${SPRITE}#i-copy`), 1500);
  }
  toast("success", title, "", 1800);
}

// ------------------------------------------------------------------ theme and tabs
// the system's theme until the user picks one (only a click is saved)
function setTheme(t, save) {
  document.documentElement.dataset.theme = t;
  if (save) try { localStorage.setItem("strata.theme", t); } catch (e) { /* ignore */ }
  const ti = $("theme-icon"); if (ti) ti.setAttribute("href", `${SPRITE}#i-${t === "dark" ? "sun" : "moon"}`);   // the header toggle is gone; the About/Info switch reflects the state
  $("dark-toggle").setAttribute("aria-checked", String(t === "dark"));
}
const flipTheme = () => setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark", true);
$("dark-toggle").onclick = flipTheme;
setTheme(document.documentElement.dataset.theme || "light", false);
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", (e) => {
  let saved = null;
  try { saved = localStorage.getItem("strata.theme"); } catch (err) { /* ignore */ }
  if (!saved) setTheme(e.matches ? "dark" : "light", false);
});

let tab = "chat";
const bootHash = location.hash;                       // the tab asked for in the address, kept for a tab that shows later (Experts)
function showTab(name) {
  tab = ["chat", "monitor", "experts", "about", "settings"].includes(name) ? name : "chat";
  if (tab === "experts" && $("tab-btn-experts").hidden) tab = "chat";          // only when the model saves its expert profile (#5723)
  for (const b of document.querySelectorAll(".st-tab")) b.setAttribute("aria-selected", String(b.dataset.tab === tab));
  for (const v of ["chat", "monitor", "experts", "about", "settings"]) $(`view-${v}`).hidden = v !== tab;
  if (tab === "experts") StrataExperts.start($("view-experts")); else StrataExperts.stop();
  if (location.hash.slice(1) !== tab) history.replaceState(null, "", tab === "chat" ? location.pathname : `#${tab}`);
  if (tab === "chat") $("input").focus();
  if (tab === "monitor") loadMcp();          // status only: the switches and the entry buttons live in Settings
  if (tab === "settings") { mcpSnapshot(); loadMcp(); loadConfig(); renderSysCard(); }
  if (lastMetrics) render(lastMetrics);
  pollNow();                       // the tab we just moved to wants its own kind of answer now (?lite vs full)
}
for (const b of document.querySelectorAll(".st-tab")) b.onclick = () => showTab(b.dataset.tab);
window.addEventListener("hashchange", () => showTab(location.hash.slice(1)));

// ------------------------------------------------------------------ server access
// PORT (upstream): the key lives in a variable as well as in localStorage.  Reading it back from storage on
// every request meant a browser that refuses to write (private mode, quota full) had a key the page never
// used, and saving only on "change" meant a typed key was not live until you clicked away.
let apiKey = store.get("apikey", "");
function headers(json = false) {
  const h = {};
  if (apiKey) h.Authorization = "Bearer " + apiKey;
  if (json) h["Content-Type"] = "application/json";
  return h;
}
$("api-key").value = apiKey;
function saveApiKey(notify = false) {
  apiKey = $("api-key").value.trim();                // usable even when browser storage is blocked or full
  const saved = store.set("apikey", apiKey);
  if (notify) {
    if (saved) toast("success", "API key saved", "Kept in this browser only.");
    else toast("warn", "API key used for this page only", "Browser storage is unavailable. Enter it again after reloading.");
  }
}
$("api-key").oninput = () => saveApiKey();
$("api-key").onchange = () => saveApiKey(true);

// The model name is remembered between visits (todo #offline-web-assets): an exported chat is headed with it,
// and a page opened with the server down has no /health to ask, so without this the export says "strata" - the
// built-in default - instead of the model that actually wrote the answers.
let health = {model: store.get("model", "strata"), family: null, images: false, max_context: 0};
// PORT (upstream #5723/#6680): the thinking levels a model actually has differ, so the selector is drawn from
// what /health says the family is rather than from one fixed ladder.  hy4 answers none/high/max (its "high"
// covers what the others call low and medium, and it has a "max" the others do not); Inkling-2-Mini has its
// own four (none 0, low 0.2, medium 0.7, high 0.9); Qwen keeps the ladder it always showed.
function thinkingForFamily(v, family = health && health.family) {
  if (family === "hy4") {
    if (v === "none" || v === "no_think" || v === "off") return "none";
    if (v === "max" || v === "xhigh") return "max";
    return "high";
  }
  if (family === "inkling2") return v === "max" ? "high" : (v || "low");     // the model's own levels: none (0), low (0.2), medium (0.7), high (0.9)
  return v === "max" ? "high" : (v || "high");
}
function syncThinkingUI() {
  const fam = health && health.family;
  const isHy4 = fam === "hy4";
  if ($("thinking-field")) $("thinking-field").hidden = false;
  if ($("show-thinking-row")) $("show-thinking-row").hidden = false;
  const seg = $("s-thinking");
  if (seg) {
    seg.classList.toggle("seg--3", isHy4);
    for (const b of seg.children) {
      const v = b.dataset.v;
      if (v === "low" || v === "medium") b.hidden = isHy4;
      else if (v === "max") b.hidden = !isHy4;
    }
  }
}
// the texts that depend on which model is loaded are set once /health answers, in loadHealth below
// The server answers the port before the model is up (todo #server-before-model), so loaded:false has three
// meanings and one boolean cannot tell them apart: still loading, unloaded on purpose, or it failed and why.
// While it is loading this keeps asking - every 2 s, the same cadence a failed fetch already uses - so the
// page stops saying "loading" by itself, without the human touching anything.
async function loadHealth() {
  let h;
  try {
    h = await (await fetch("health")).json();
  } catch (e) {
    // Nothing is answering at all - not started, or stopped, and the page was opened from the worker's cache.
    // Say what is true then, rather than leaving the claim the page booted with (todo #offline-web-assets).
    $("chat-empty-sub").textContent = "The server is not running. The chats in this browser are still here.";
    setTimeout(loadHealth, 2000);                     // and the pill still says Connecting
    return;
  }
  health = h;
  store.set("model", health.model);                   // remembered for the next visit, online or not
  updateAttachEnabled();
  syncThinkingUI();                                   // the thinking ladder this model actually has
  // #5723: the Experts tab appears only for a model that actually saves an expert profile, so the tab is
  // hidden until the probe says otherwise - and a #experts link typed in before the answer arrives still
  // lands there once it does.
  StrataExperts.init({headers, timeStr});
  StrataExperts.probe().then((on) => {
    $("tab-btn-experts").hidden = !on;
    if (on && bootHash === "#experts" && tab === "chat") showTab("experts");
  });
  $("chat-empty-sub").textContent =
    health.load_error ? health.load_error
    : health.loading ? `${health.model} is loading; the first start takes a minute or two.`
    : `${health.model} runs on this PC. Nothing leaves it.`;
  if (health.loading) setTimeout(loadHealth, 2000);
  healthPill();
}
// One place decides what the pill says about the model itself, so the metrics poll cannot paint "Idle" over
// it a second later.  Blue for loading: the engine is producing no tokens, which is the state that colour
// already means (LESSONS.md, one colour per state).
function healthPill() {
  if (health.loading) { setPill("reading", "Loading the model"); return true; }
  if (health.load_error) { setPill("queued", "The model did not start"); return true; }
  return false;
}

// ------------------------------------------------------------------ Monitor
const METRICS = [
  {key: "speed", label: "Speed", icon: "gauge", unit: "t/s", series: "tok_s"},
  {key: "gpu", label: "GPU load", icon: "gpu", unit: "%", series: "gpu_util", max: 100},
  {key: "vram", label: "VRAM", icon: "layers", unit: "GB", series: "gpu_mem_used"},
  {key: "temp", label: "GPU temp", icon: "thermometer", unit: "°C", series: "gpu_temp", tone: "warn"},
  {key: "power", label: "Power", icon: "bolt", unit: "W", series: "gpu_power"},
  {key: "pcie", label: "PCIe", icon: "link", unit: "", series: "gpu_pcie_rx_mb", tone: "info"},
  {key: "cpu", label: "CPU", icon: "cpu", unit: "%", series: "cpu", max: 100},
  {key: "disk", label: "Disk read", icon: "disk", unit: "MB/s", series: "disk_read_mb", tone: "info"},
];
$("metrics").innerHTML = METRICS.map((m) => `
  <div class="st-card metric-card"><div class="st-metric">
    <span class="st-metric__label">${icon(m.icon, "st-icon st-icon--sm")}${esc(m.label)}</span>
    ${m.key === "speed" ? `<div class="speed-values">
      <div><span class="st-metric__value" id="mv-speed">-</span><span class="st-metric__sub" id="ms-speed">Decode</span></div>
      <div class="speed-prefill"><span class="st-metric__value" id="mv-prefill">-</span><span class="st-metric__sub" id="ms-prefill">Prefill</span></div>
    </div>` : `<span class="st-metric__value" id="mv-${m.key}">–</span>
    <span class="st-metric__sub" id="ms-${m.key}"></span>`}
    <svg class="st-metric__spark" id="sp-${m.key}" viewBox="0 0 100 32" preserveAspectRatio="none"${m.tone ? ` data-tone="${m.tone}"` : ""}>
      <path class="area" fill="currentColor" opacity=".12"/><path class="line" fill="none" stroke="currentColor"
      stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
      ${m.key === "speed" ? `<g id="sp-prefill" class="speed-prefill"><path class="area" fill="currentColor" opacity=".12"/>
        <path class="line" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"
        stroke-linecap="round" vector-effect="non-scaling-stroke"/></g>` : ""}</svg>
  </div></div>`).join("");

function spark(id, values, max) {
  const svg = $(id);
  const v = (values || []).map((x) => (x == null ? 0 : x));
  if (v.length < 2) { svg.querySelector(".line").setAttribute("d", ""); svg.querySelector(".area").setAttribute("d", ""); return; }
  const top = Math.max(max || 0, ...v, 1);
  const pts = v.map((x, i) => [(i / (v.length - 1)) * 100, 30 - (x / top) * 26]);
  const line = pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(2)},${p[1].toFixed(2)}`).join("");
  svg.querySelector(".line").setAttribute("d", line);
  svg.querySelector(".area").setAttribute("d", `${line}L100,32L0,32Z`);
}
function setMetric(key, value, unit, sub) {
  $(`mv-${key}`).innerHTML = value == null ? "–" : `${esc(value)}${unit ? `<small>${esc(unit)}</small>` : ""}`;
  $(`ms-${key}`).textContent = sub || "";
}

let lastMetrics = null, metricsFailures = 0, keyWarned = false, mcpTick = 0;
let lastLive = null;   // the running request's live metrics from the poll (prompt_tokens, generated) - used for the message's live context (todo #edit-posts)
let reqShowAll = false;   // the Monitor's request table: the last 12, or every one the server keeps (issue #35)
// todo #metrics-lite: /metrics is 7,317 bytes and the Chat tab shows none of it but the header pill, which reads about
// 256 bytes of it.  So: ask for ?lite=1 off the Monitor and About tabs, and go quiet when nothing is happening
// or the window is in another tab.  Measured before the change: one full poll a second whatever the tab and
// whether the page was even visible - about 26 MB an hour per open tab, and the server rebuilt the telemetry
// snapshot and re-read the engine log to do it.
const POLL_FULL_MS = 1000, POLL_LIVE_MS = 1000, POLL_IDLE_MS = 15000, POLL_HIDDEN_MS = 60000;
const ACTIVE_STATES = ["reading", "generating", "running-tool", "queued"];
function pollUrl() {
  if (tab === "monitor") return reqShowAll ? "metrics?requests=all" : "metrics";
  // About draws three blocks: engine facts and the two hardware ones. It has no sparklines, no request table
  // and no conversation cache, so it asks for lite plus hardware rather than the whole answer (todo #metrics-lite).
  if (tab === "about") return "metrics?lite=1&hw=1";
  return "metrics?lite=1";          // the Chat tab: the pill and the projection flag, nothing else
}
function pollDelay(m) {
  if (document.hidden) return POLL_HIDDEN_MS;                    // another window: nothing here is being seen
  if (tab === "monitor") return POLL_FULL_MS;                    // the cards and sparklines need their own cadence
  if (turns.length || (m && ACTIVE_STATES.includes(m.live && m.live.state))) return POLL_LIVE_MS;
  return POLL_IDLE_MS;                                           // idle: the pill has nothing new to say
}
// one scheduler, so a fresh poll can always cancel the pending one: storing the handle is what makes
// pollNow() mean "now" instead of "and also a second chain from here on"
let pollTimer = null;
function schedulePoll(delay) { clearTimeout(pollTimer); pollTimer = setTimeout(poll, delay); }
function pollNow() { schedulePoll(0); }
document.addEventListener("visibilitychange", () => { if (!document.hidden) pollNow(); });

// Hovering the Monitor tab fetches the full answer before the click, so its cards paint at once instead of
// appearing a second later. Only Monitor needs this: Chat and About already poll their own tiers, so their
// data is at most one interval old when you land on them.
// The guard is a throttle, not a debounce: at most one hover fetch per second, so a mouse crossing the tab
// bar cannot stack requests, and the first hover fires at once rather than after a delay. It runs outside
// the poll scheduler, so it cannot fork a second chain (the bug item 40 had to fix).
const HOVER_THROTTLE_MS = 1000;
let lastHoverFetch = 0;
function prefetchFull() {
  fetch("metrics", {headers: headers()})
    .then((r) => (r.ok ? r.json() : null))
    .then((m) => { if (m) lastMetrics = m; })
    .catch(() => {});                          // a failed prefetch is not a failure of anything
}
function hoverTab(name) {
  if (name !== "monitor" || tab === "monitor") return;
  const now = Date.now();
  if (now - lastHoverFetch <= HOVER_THROTTLE_MS) return;
  lastHoverFetch = now;
  prefetchFull();
}
for (const b of document.querySelectorAll(".st-tab")) {
  b.addEventListener("mouseenter", () => hoverTab(b.dataset.tab));
}
async function poll() {
  try {
    const r = await fetch(pollUrl(), {headers: headers()});
    if (r.status === 401) {
      setPill("error", "API key needed");
      if (!keyWarned) { keyWarned = true; toast("warn", "API key needed", "This server needs a key: add it under Info > Settings.", 6000); }
    } else if (r.ok) {
      const m = await r.json();
      const wasDown = metricsFailures >= 3;            // the port answered again after refusing us
      metricsFailures = 0;
      // A server that came back can be a DIFFERENT one: another model, another context, vision on or off.  The
      // tab only read /health once when it opened, so without this it keeps sending the old model's name and
      // keeps refusing a pasted picture because "health.images" says the old server had no encoder.
      if (wasDown) loadHealth();
      // hold the live figures across the gaps between MCP rounds, where the server reports them as null
      // (shown=false when idle between rounds) - otherwise the message's context collapses to ~0 in those windows.
      if (m.live) lastLive = Object.assign({}, lastLive, Object.fromEntries(Object.entries(m.live).filter(([, v]) => v != null)));
      noteLive();                                    // accumulate the turn's output across MCP rounds (todo #edit-posts)
      // a lite answer has no sparklines, request table or cache in it: paint what it does carry, and merge it
      // into the last full answer so a switch to the Monitor paints at once
      if (m.lite) { lastMetrics = {...(lastMetrics || {}), ...m}; renderLite(m); }
      else { lastMetrics = m; render(m); }
      refreshSpinners();                             // the gutter mark follows the engine's phase
      schedulePoll(pollDelay(m));
      if (tab === "monitor" && ++mcpTick % 10 === 0) loadMcp();   // server states change rarely: every 10 s
      return;
    } else {
      throw new Error(`HTTP ${r.status}`);
    }
  } catch (e) {
    if (++metricsFailures === 3) {
      setPill("error", "Server not reachable");
      // Three failed polls means nothing is listening on the port.  A turn that was talking to it cannot finish
      // and cannot error - its reader waits on a connection nobody will write to again - so it stays in `turns`,
      // and send() lines every later message of that chat up behind a turn that can never end: the page looks
      // hung on Submit (the owner's report, 2026-11-28: the server was closed and restarted, the tab was never
      // reloaded).  Stop cleared it by hand; this clears it on its own, three seconds later while a turn runs.
      loseTurns("the server stopped answering");
    }
  }
  schedulePoll(pollDelay(lastMetrics));
}

// End every running turn with a reason.  The turn's own catch reads turn.lost and writes it into the message,
// instead of the AbortError meaning "the user pressed Stop" (m.stopped).
function loseTurns(why) {
  const n = turns.length;
  if (!n) return;
  for (const t of turns) { t.lost = why; t.controller.abort(); }
  toast("error", "The server went away", `${n} turn${n > 1 ? "s" : ""} ended: ${why}. Send again once it is back.`, 6000);
}
// #prompt-progress: the engine reports its read as an absolute position in the prompt (PP <reached> <total>),
// so the prefix it reused is already counted in `prompt_read`.  llama.cpp's rule is to take `cache` out again;
// the server sends it as live.prompt_cached (the request's RESUME figure).  Without that subtraction a chat of
// 169,061 tokens that re-reads 1,931 of them paints "167,130 of 169,061" and reads as a full re-read.
// An older server sends no prompt_cached: then the subtraction is 0 and every number below is what it was.
const promptCached = (live) => Math.min(Math.max(0, live.prompt_cached || 0), live.prompt_total || 0);
const promptUnreused = (live) => Math.max(0, (live.prompt_total || 0) - promptCached(live));
const promptNew = (live) => Math.max(0, (live.prompt_read || 0) - promptCached(live));
// the header pill on its own, which is all a lite answer carries
function renderPill(m) {
  if (healthPill()) return;             // the model's own state outranks what a poll happens to say
  const live = m.live || {};
  if (live.state === "reading") {
    const pct = live.prompt_total ? Math.round((100 * promptNew(live)) / promptUnreused(live)) : null;
    setPill("reading", pct != null ? `Reading prompt · ${pct}%` : "Reading prompt");
  } else if (live.state === "generating") {
    setPill("generating", `Generating · ${fmt(live.tok_s, 1)} tok/s`);
  } else if (live.state === "running-tool") {
    // grey, the Idle colour: the engine is producing nothing, and that is the same fact the Monitor's idle
    // badge and the chat-list mark already show in grey.  It was blue for a while, which made one state
    // ("nothing being generated") two colours across three components (the owner, 2026-11-22).
    setPill("idle", `Waiting · ${live.tool || "a tool"}`);   // todo #waiting-state: an MCP call running is not idle
  } else {
    setPill("idle", "Idle");
  }
  if (live.queued > 0) setPill("queued", `${live.queued} queued`);
}

// what a lite answer can paint: always the pill, and About's cards when the answer asked for them (?lite=1&hw=1).
// It has no sparkline history, no request table and no conversation cache, so the Monitor never asks for lite.
function renderLite(m) {
  renderPill(m);
  if (m.hardware) renderAbout(m.engine || {}, m.hardware, m.hardware_static || {});
}
function setPill(state, text) {
  $("pill").dataset.state = state === "error" ? "queued" : state;
  $("pill-text").textContent = text;
}

function render(m) {
  const live = m.live || {}, hw = m.hardware || {}, st = m.hardware_static || {}, eng = m.engine || {}, h = m.history || {};
  const last = (m.requests || [])[0];
  renderPill(m);                                    // one place decides what the pill says (also used by ?lite)
  if (tab === "monitor") renderMonitor(live, hw, st, eng, h, last, m.requests || [], m.totals, m.requests_kept);
  if (tab === "monitor") renderConvCache(m.conversation_cache);
  if (tab === "about") renderAbout(eng, hw, st);
}

// #596: the conversation cache - the prompt's state the engine keeps between requests (always), and the whole
// conversations it parks in RAM when "--conversation-cache-mib N" is in the run config's args (opt-in)
function since(t) {
  if (!t) return "";
  const s = Math.max(0, Date.now() / 1000 - t);
  return s < 60 ? "just now" : s < 3600 ? `${fmt(s / 60)} min ago` : `${fmt(s / 3600, 1)} h ago`;
}
function renderConvCache(c) {
  $("cc-card").hidden = !c;
  if (!c) return;                                  // an older server
  const pct = (a, b) => (b ? `${Math.min(100, (100 * a) / b)}%` : "0%");
  $("cc-bars").hidden = !c.enabled;
  if (c.enabled) {
    $("cc-slots-text").textContent = `${fmt(c.parked)} / ${fmt(c.slots)}`;
    $("cc-slots-bar").style.width = pct(c.parked, c.slots);
    const budget = c.budget_mib * 1048576;
    $("cc-mem-text").textContent = `${gb(c.bytes)} / ${gb(budget)} GB`;
    $("cc-mem-bar").style.width = pct(c.bytes, budget);
  }
  $("cc-sum").textContent = c.requests ? `${fmt(c.requests_reused)} of ${fmt(c.requests)} requests reused part of their prompt` : "";
  const share = c.prompt_tokens ? ` (${fmt((100 * c.reused_tokens) / c.prompt_tokens)}% of all prompt tokens)` : "";
  const event = c.last_event ? `${c.last_event === "parked" ? "Parked" : "Restored"} ${fmt(c.last_tokens)} tokens, ${since(c.last_at)}` : null;
  facts($("cc-facts"), [
    ["Last request", c.last_prompt != null ? `${fmt(c.last_reused || 0)} of ${fmt(c.last_prompt)} prompt tokens reused` : null],
    ["Reused since start", c.requests ? `${fmt(c.reused_tokens)} tokens${share}` : null],
    ["Parked / restored", c.enabled ? `${fmt(c.parks)} / ${fmt(c.restores)}${c.evictions ? ` · ${fmt(c.evictions)} evicted` : ""}` : null],
    ["Last switch", c.enabled ? event : null],
  ]);
  $("cc-note").textContent = c.enabled
    ? "A request that continues a parked conversation gets its state back instead of reading it again; the oldest goes when the slots or the memory are full."
    : "The engine keeps the last conversation's state, so a follow-up reads only what is new. To keep several conversations (agents taking turns), add \"--conversation-cache-mib\", \"8192\" to the run config's args (docs/DETAILS.md).";
}

function renderTotals(t) {
  if (!t || !t.requests) return "";
  const since = new Date(t.since * 1000).toLocaleString([], {weekday: "short", hour: "2-digit", minute: "2-digit"});
  const read = t.prompt_tokens - t.reused;
  const pSpeed = t.prompt_ms > 0 && read > 0 ? ` at ${fmt(read / (t.prompt_ms / 1000))} tok/s` : "";
  const oSpeed = t.decode_ms > 0 && t.output_tokens > 0 ? ` at ${fmt(t.output_tokens / (t.decode_ms / 1000), 1)} tok/s` : "";
  return `Since ${since}: ${fmt(t.requests)} requests · ${fmt(read)} prompt tokens read${pSpeed} (${fmt(t.reused)} reused) · ` +
         `${fmt(t.output_tokens)} written${oSpeed}`;
}
// PORT (upstream #4636): the Context gauge in parts.  A single fill could not tell the two numbers that matter
// apart - a window full of tokens the engine already had is a different situation from one it is re-reading.
// `cached` is the engine's RESUME figure, so a re-read shows up as the Reading segment growing.
function contextParts(live, eng, last, on) {
  const ctx = eng.max_context || 0;
  let cached = 0, read = 0, answer = 0;
  if (live.state === "reading" || live.state === "generating") {
    const p = live.prompt_tokens || 0;
    cached = Math.min(live.reused || 0, p);
    read = live.state === "generating" ? p - cached
         : Math.min(Math.max(0, (live.prompt_read || 0) - cached), p - cached);
    answer = live.state === "generating" ? Math.max(0, live.generated || 0) : 0;
  } else if (live.state === "idle" && last && !(eng.gen != null && last.gen != null && last.gen !== eng.gen)) {
    cached = (last.prompt_tokens || 0) + (last.output_tokens || 0);
  }
  const used = cached + read + answer, scale = ctx > 0 && used > ctx ? ctx / used : 1;
  const pct = ctx ? Math.round(Math.min(1, used / ctx) * 100) : null;
  return {ctx, cached, read, answer, used, free: Math.max(0, ctx - used), scale, pct,
          tone: ctx > 0 && used > ctx ? "danger" : pct != null && pct >= 85 ? "warn" : "",
          now: on === "reading" ? "read" : on === "generating" ? "answer" : null, queued: on === "queued"};
}

function renderContext(live, eng, last, on) {
  const c = contextParts(live, eng, last, on), ARC = 235.6;
  let at = 0;
  for (const k of ["cached", "read", "answer"]) {
    const len = c.ctx ? ARC * c[k] * c.scale / c.ctx : 0, el = $(`ctx-seg-${k}`);
    el.setAttribute("stroke-dasharray", `${len.toFixed(1)} 314.2`);
    el.setAttribute("stroke-dashoffset", `${(-at).toFixed(1)}`);
    el.style.opacity = len >= 1 ? "1" : "0";
    at += len;
  }
  $("ctx-pct").textContent = c.pct == null ? "–" : `${c.pct}%`;
  $("ctx-pct").dataset.tone = c.tone;
  $("ctx-sub").textContent = c.ctx ? `${kfmt(c.used)} / ${ctxfmt(c.ctx)}` : "–";
  for (const k of ["cached", "read", "answer", "free"]) {
    $(`ctx-leg-${k}`).textContent = c.ctx || k !== "free" ? kfmt(c[k]) : "–";
    $(`ctx-row-${k}`).classList.toggle("is-now", c.now === k);
  }
  $("ctx-note").hidden = !c.queued;
}

function renderMonitor(live, hw, st, eng, h, last, requests, totals, kept) {
  // model state
  const on = live.queued > 0 ? "queued" : live.state;
  for (const b of document.querySelectorAll("#state-badges .st-badge")) b.classList.toggle("on", b.dataset.s === on || b.dataset.s === live.state);
  const prog = $("state-progress");
  let label = "Waiting for a request", detail = "", pct = 0;
  if (live.state === "reading") {
    label = "Reading prompt";
    prog.dataset.tone = "info";
    if (live.prompt_total) {
      const cached = promptCached(live), left = promptUnreused(live);
      pct = left ? (100 * promptNew(live)) / left : 100;
      // the reused prefix is not work.  Say what is being read and what was already in place, so a warm
      // chat's read is not mistaken for re-reading the whole prompt (see promptCached above).
      detail = cached ? `${fmt(promptNew(live))} / ${fmt(left)} new tokens · ${fmt(pct)}% (${fmt(cached)} reused)`
                      : `${fmt(live.prompt_read)} / ${fmt(live.prompt_total)} tokens · ${fmt(pct)}%`;
    } else {
      detail = `${fmt(live.prompt_tokens)} tokens`;
    }
  } else if (live.state === "running-tool") {
    label = `Waiting · ${live.tool || "a tool call"}`;
    prog.dataset.tone = "info";                    // the engine is not producing tokens right now
    pct = 0;
    detail = live.elapsed_s != null ? `${fmt(live.elapsed_s, 1)} s into this turn` : "running";
  } else if (live.state === "generating") {
    label = live.phase ? live.phase[0].toUpperCase() + live.phase.slice(1) : "Generating";
    delete prog.dataset.tone;
    pct = live.max_tokens ? Math.min(100, (100 * live.generated) / live.max_tokens) : 0;
    detail = `${fmt(live.generated)} tokens · ${fmt(live.tok_s, 1)} tok/s`;
  } else if (last) {
    delete prog.dataset.tone;
    detail = `last: ${fmt(last.output_tokens)} tokens${last.decode_tok_s ? ` at ${fmt(last.decode_tok_s, 1)} tok/s` : ""}`;
  }
  $("state-label").textContent = label;
  $("state-detail").textContent = detail;
  $("state-bar").style.width = `${pct}%`;

  // the eight cards
  // Idle: not the last request's speed (one request is noisy) but the run's average from the server's totals
  // (token-weighted, the same figure the engine's DONE lines and Prometheus report). Live stays live.
  const avgDecode = totals && totals.decode_ms > 0 && totals.output_tokens > 0 ? totals.output_tokens / (totals.decode_ms / 1000) : null;
  const readTokens = totals ? totals.prompt_tokens - (totals.reused || 0) : 0;
  const avgPrefill = totals && totals.prompt_ms > 0 && readTokens > 0 ? readTokens / (totals.prompt_ms / 1000) : null;
  const speed = live.state === "generating" ? live.tok_s : avgDecode != null ? avgDecode : last ? last.decode_tok_s : null;
  setMetric("speed", speed == null ? null : fmt(speed, 1), "t/s",
            live.state === "generating" ? "Decode now" : avgDecode != null ? "Decode · run average" : last ? "Decode last request" : "Decode");
  const prefill = live.state !== "idle" ? live.prefill_tok_s_mean
                : avgPrefill != null ? avgPrefill : last && last.prompt_ms > 0 ? Math.max(0, last.prompt_tokens - (last.reused || 0)) / (last.prompt_ms / 1000) : null;
  setMetric("prefill", prefill == null ? null : fmt(prefill), "t/s",
            live.state === "reading" ? "Prefill now" : live.state === "generating" ? "Prefill this request" : avgPrefill != null ? "Prefill · run average" : last ? "Prefill last request" : "Prefill");
  spark("sp-speed", h.tok_s);
  spark("sp-prefill", h.prefill_tok_s_mean);
  // a model split across several cards (issue #112): the cards show their total / mean / hottest, and each card's own
  const per = (f) => (hw.gpus || []).map((g) => `GPU ${g.index} ${f(g)}`).join(" · ");
  const multi = (hw.gpus || []).length > 1;
  setMetric("gpu", hw.gpu_util == null ? null : fmt(hw.gpu_util), "%",
            multi ? per((g) => (g.util == null ? "–" : `${fmt(g.util)}%`)) : st.gpu_name || (st.gpu_note ? "not available" : ""));
  spark("sp-gpu", h.gpu_util, 100);
  setMetric("vram", hw.gpu_mem_used == null ? null : gb(hw.gpu_mem_used), hw.gpu_mem_total ? `/ ${gb(hw.gpu_mem_total, 0)} GB` : "GB",
            multi ? per((g) => (g.mem_used == null ? "–" : `${gb(g.mem_used)} GB`))
                  : eng.expert_slots ? `${fmt(eng.expert_slots)} experts cached` : (st.gpu_note ? "not available on Windows AMD yet" : ""));
  spark("sp-vram", h.gpu_mem_used, hw.gpu_mem_total);
  setMetric("temp", hw.gpu_temp == null ? null : fmt(hw.gpu_temp), "°C",
            multi ? per((g) => (g.temp == null ? "–" : `${fmt(g.temp)}°`)) : "");
  spark("sp-temp", h.gpu_temp, 90);
  setMetric("power", hw.gpu_power == null ? null : fmt(hw.gpu_power), "W", hw.gpu_power_limit ? `of ${fmt(hw.gpu_power_limit)} W limit` : "");
  spark("sp-power", h.gpu_power, hw.gpu_power_limit);
  const gen = hw.gpu_pcie_gen_max || hw.gpu_pcie_gen;
  setMetric("pcie", gen ? `Gen${gen}` : null, hw.gpu_pcie_width ? `x${hw.gpu_pcie_width}` : "",
            hw.gpu_pcie_rx_mb == null ? "" : `to GPU ${fmt(hw.gpu_pcie_rx_mb, hw.gpu_pcie_rx_mb < 10 ? 1 : 0)} MB/s` +
            (hw.gpu_pcie_gen && gen && hw.gpu_pcie_gen < gen ? ` · idle Gen${hw.gpu_pcie_gen}` : ""));
  spark("sp-pcie", h.gpu_pcie_rx_mb);
  setMetric("cpu", hw.cpu == null ? null : fmt(hw.cpu), "%", st.threads ? `${st.cores ? `${st.cores} cores · ` : ""}${st.threads} threads` : "");
  spark("sp-cpu", h.cpu, 100);
  if (hw.disk_read_mb == null) {
    setMetric("disk", null, "", st.psutil ? "" : "needs psutil (setup installs it)");
  } else {
    const big = hw.disk_read_mb >= 1000;
    setMetric("disk", big ? fmt(hw.disk_read_mb / 1024, 2) : fmt(hw.disk_read_mb, hw.disk_read_mb < 10 ? 1 : 0), big ? "GB/s" : "MB/s",
              hw.disk_write_mb == null ? "" : `write ${fmt(hw.disk_write_mb, 1)} MB/s`);
  }
  spark("sp-disk", h.disk_read_mb);

  // context fill: the running request, else the last one, in parts (#4636) - what the engine already had
  // cached, what it is reading now, and the answer so far, with the row of what it is doing in bold
  renderContext(live, eng, last, on);
  const cacheBytes = (eng.expert_cache_mib || 0) * 1048576;
  $("slots-text").textContent = eng.expert_slots ? `${fmt(eng.expert_slots)} · ${gb(cacheBytes)} GB` : "–";
  $("slots-bar").style.width = hw.gpu_mem_total ? `${Math.min(100, (100 * cacheBytes) / hw.gpu_mem_total)}%` : "0%";
  $("ram-text").textContent = hw.ram_total ? `${gb(hw.ram_used)} / ${gb(hw.ram_total, 0)} GB` : "–";
  const ramPct = hw.ram_total ? (100 * hw.ram_used) / hw.ram_total : 0;
  $("ram-bar").style.width = `${ramPct}%`;
  if (ramPct > 92) $("ram-progress").dataset.tone = "danger"; else delete $("ram-progress").dataset.tone;
  $("temp-text").textContent = hw.gpu_temp == null ? "–" : `${fmt(hw.gpu_temp)} °C`;
  $("temp-bar").style.width = hw.gpu_temp == null ? "0%" : `${Math.min(100, hw.gpu_temp)}%`;

  // recent requests
  const body = $("req-body");
  if (!requests.length) {
    body.innerHTML = `<tr><td colspan="9" class="muted">No requests yet</td></tr>`;
  } else {
    const badge = {stop: ["", "Done"], length: ["", "Max tokens"], cancel: ["st-badge--queued", "Stopped"],
                   disconnect: ["st-badge--queued", "Closed"], error: ["st-badge--error", "Error"]};
    body.innerHTML = requests.slice(0, reqShowAll ? requests.length : 12).map((r) => {
      const [cls, text] = badge[r.finish] || ["", r.finish || "–"];
      const t = new Date(r.time * 1000).toLocaleTimeString([], {hour: "2-digit", minute: "2-digit", second: "2-digit"});
      const proj = r.projection == null ? "" : ` <span class="st-badge${r.projection ? " st-badge--reading" : ""}" title="experimental speed projection ${r.projection ? "on" : "off"}">${r.projection ? "ESP" : "stock"}</span>`;
      // #588: the VRAM share; the PCIe share (--pcie-frac) beside it when there is one
      const hit = r.hit_rate == null ? "–" : `${(r.hit_rate * 100).toFixed(1)}%` +
        (r.pcie_share ? ` <span class="muted" title="routed experts the GPU read over PCIe (--pcie-frac) or another GPU computed">+${(r.pcie_share * 100).toFixed(1)}% PCIe</span>` : "");
      // Reused tokens are not prefetched again. Match the Monitor's existing Prefill metric.
      const fresh = r.prompt_tokens == null ? null : Math.max(0, r.prompt_tokens - (r.reused || 0));
      const prefillRate = fresh > 0 && r.prompt_ms > 0 ? fresh / (r.prompt_ms / 1000) : null;
      return `<tr><td>${esc(t)}</td><td><span class="st-badge ${cls}">${esc(text)}</span>${proj}</td><td class="num">${fmt(r.prompt_tokens)}</td>
        <td class="num">${fmt(r.reused)}</td><td class="num">${fmt(r.output_tokens)}</td><td class="num">${fmt(prefillRate)}</td><td class="num">${fmt(r.decode_tok_s, 1)}</td>
        <td class="num">${hit}</td><td class="num">${fmt(r.duration_s, 1)} s</td></tr>`;
    }).join("");
  }
  const all = $("req-all");
  kept = kept == null ? requests.length : kept;
  all.hidden = kept <= 12;
  all.textContent = reqShowAll ? "Show fewer" : `Show all (${kept})`;
  $("req-wrap").classList.toggle("all", reqShowAll);
  $("req-totals").textContent = renderTotals(totals);
}

function facts(el, rows) {
  el.innerHTML = rows.filter((r) => r[1] != null && r[1] !== "").map(([k, v, copy]) =>
    `<dt>${esc(k)}</dt><dd>${copy ? `<code>${esc(v)}</code><button class="st-btn st-btn--icon" data-copy="${esc(v)}" aria-label="Copy">${icon("copy")}</button>` : esc(v)}</dd>`).join("");
}
// INFO cvec=project:4-44[:singleL] | add:A-B | 0
function projectionText(c) {
  if (!c || c === "0" || c === 0) return null;
  const [mode, range, single] = String(c).split(":");
  const [a, b] = (range || "").split("-");
  return `${mode === "project" ? "Projection" : "Additive"} control vector on layers ${a}–${b}` +
         `${single ? ` (layer ${single.replace("single", "")}'s direction)` : ""}. Per chat in Sampling. Its package ` +
         "describes the vector as a refusal-direction projection; measure the speed yourself";
}
function renderAbout(eng, hw, st) {
  const kv = {int8: "8-bit", q4_0: "4-bit (Hadamard-rotated)", fp16: "16-bit"}[eng.kv] || eng.kv;
  facts($("facts-engine"), [
    ["Model", eng.model],
    ["Engine", eng.version ? `v${eng.version}` : "built from source"],
    ["Context", eng.max_context ? `${fmt(eng.max_context)} tokens` : null],
    ["KV cache", kv ? `${kv}${eng.kv_resident ? `, streamed: ${fmt(eng.kv_resident)} positions per layer in VRAM, the rest in RAM` : ", all in VRAM"}` : null],
    ["Experts in VRAM", eng.expert_slots ? `${fmt(eng.expert_slots)} (${gb((eng.expert_cache_mib || 0) * 1048576)} GB)` : null],
    ["Speculation", eng.spec ? `MTP drafts up to ${Math.max(0, (eng.mtp_max || eng.spec) - 1)} tokens${eng.lookup ? ", prompt lookup on" : ""}` : null],
    ["Images", eng.images ? "on" : "off"],
    ["Experimental speed projection", projectionText(eng.cvec)],
  ]);
  facts($("facts-hw"), [
    ["GPU", st.gpu_name ? `${st.gpu_name}${hw.gpu_mem_total ? `, ${gb(hw.gpu_mem_total, 0)} GB` : ""}` : (st.gpu_note || "not readable (NVML)")],
    ["CPU", st.cpu_name ? `${st.cpu_name}${st.threads ? `, ${st.threads} threads` : ""}` : null],
    ["RAM", hw.ram_total ? `${gb(hw.ram_total, 0)} GB` : null],
  ]);
  const base = location.origin;
  facts($("facts-api"), [
    ["OpenAI base URL", `${base}/v1`, true],
    ["Anthropic base URL", base, true],
    ["Model name", eng.model, true],
  ]);
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-copy]");
  if (b) copyText(b.dataset.copy, b);
});
$("req-all").addEventListener("click", () => { reqShowAll = !reqShowAll; if (lastMetrics) render(lastMetrics); });

// ------------------------------------------------------------------ MCP servers (GET /mcp)
// Tools from the MCP servers in the run config: the chat offers them to the model (opt-in per request,
// "strata_mcp": true, which only this page sends); the Monitor lists the servers and what they offer.
let mcpInfo = {servers: [], tools: 0}, mcpRetry = null;
async function loadMcp() {
  try {
    const r = await fetch("mcp", {headers: headers()});
    if (!r.ok) return;
    mcpInfo = await r.json();
  } catch (e) { return; /* an older server: no MCP */ }
  renderMcp();
  clearTimeout(mcpRetry);                          // right after the start, servers may still be starting (npx downloads)
  if ((mcpInfo.servers || []).some((s) => s.status === "starting")) mcpRetry = setTimeout(loadMcp, 3000);
}
const MCP_STATE = {ready: ["st-badge--generating", "Connected"], starting: ["st-badge--reading", "Starting"],
                   failed: ["st-badge--error", "Failed"], stopped: ["st-badge--queued", "Stopped"], idle: ["", "Waiting"]};
// The tools a conversation was built with are part of its prompt (the tools block is the first system turn), so
// every chat carries its own list - on the record, so it survives a reload (todo #mcp-chat-tools).  A chat with no
// stored list takes the current one, which is the whole migration; if that differs from the list its cached prompt
// was built with, its next message reads its history once.
// One MCP state: the run config, as the running hub holds it.  The Monitor card and the wrench panel are two
// views of that one thing - the human's words: the wrench is "a symlink to the monitor page... nothing is
// different" - so both read the same mcpInfo and write it with the same POST.  There is no per-chat tool list:
// a switch is a switch for every conversation.  What that costs is said once, in the note under the card: a
// conversation whose tool list changed reads its history again on its next message.
// A server the config has off is not in the hub at all, so its card comes from "configured", not the live list.
function mcpServers() {
  const cfg = mcpInfo.configured || {}, live = mcpInfo.servers || [];
  const names = live.map((s) => s.name).concat(Object.keys(cfg).filter((n) => !live.some((s) => s.name === n)));
  return names.map((n) => {
    const s = live.find((x) => x.name === n) || {name: n, status: "off", tools: []};
    const c = cfg[n] || {};
    const offTools = c.disabled_tools || [];
    const tools = (s.tools || []).map((t) => ({...t, enabled: t.enabled !== false}));
    return {...s, off: c.disabled === true, tools,
            chips: tools.length ? tools : offTools.map((t) => ({tool: t, name: `${n}__${t}`, enabled: false, description: ""}))};
  });
}
// Switches apply at once (the human's call), so the escape hatch is an Undo that puts everything back the way
// it was when this view was opened.  mcpBaseline is that snapshot: taken when the wrench panel or the Monitor
// card is opened, kept until it is used, and it survives the periodic refresh so a poll cannot quietly close
// the window you are undoing.
// What a switch costs is said where the switches are: the tool list is the first system turn of every
// conversation, so a conversation whose list changed reads its history again on its next message.
let mcpBaseline = null;                       // server name -> {off, on: Set(own tool names)}
const mcpLiveOn = (s) => new Set(s.chips.filter((c) => c.enabled).map((c) => c.tool));
const sameSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));
function mcpSnapshot() {
  if (mcpBaseline) return;                    // an outstanding Undo window stays open across views and polls
  mcpBaseline = new Map(mcpServers().map((s) => [s.name, {off: s.off, on: mcpLiveOn(s)}]));
}
function mcpChangedServers() {
  if (!mcpBaseline) return [];
  return mcpServers().filter((s) => {
    const b = mcpBaseline.get(s.name);
    return !b || b.off !== s.off || !sameSet(b.on, mcpLiveOn(s));
  });
}
// Undo: send the baseline back, in one request, for every server that moved since the view was opened
async function mcpUndo() {
  const back = [];
  for (const s of mcpChangedServers()) {
    const b = mcpBaseline.get(s.name);
    if (!b) continue;
    if (b.off !== s.off) back.push({server: s.name, disabled: b.off});
    if (!b.off && s.status !== "off") back.push({server: s.name, tools: [...b.on]});
  }
  if (!back.length) return;
  await mcpPostAll(back, "Reverted");
  mcpBaseline = null;
}
// one write path for every MCP change, whichever control sent it: the config and the running hub change
// together, no restart.  The body is {mcp: [...]} for the switches and/or {mcp_aliases: {...}} for the pairs.
async function mcpWrite(body, label) {
  try {
    const r = await fetch("mcp", {method: "POST", headers: headers(true), body: JSON.stringify(body)});
    const b = await r.json();
    if (!r.ok) throw new Error((b.error || {}).message || `HTTP ${r.status}`);
    if ((b.changed || []).length) toast("success", label || "Applied", (b.changed || []).join(", "));
    await loadMcp();
    return b;
  } catch (err) {
    toast("error", "Not changed", String(err.message || err), 6000);
    return null;
  }
}
async function mcpPostAll(changes, label) { await mcpWrite({mcp: changes}, label); }
const mcpPost = (change) => mcpPostAll([change]);
// ------------------------------------------------------------------ the tools the model is offered
// Names are the ones the model sees ("server__tool").
// PORT (upstream, #mcp-one-state): this page used to pin a tool list per chat (todo #prompt-inspector, and
// `strata_mcp_tools` on the request): a chat kept the tools that were loaded when it started, so its tools
// block - the first system turn - never changed and it never re-read its history.  Upstream's design won:
// one MCP state, the run config, and a switch is a switch for every conversation.  The owner does not use
// per-chat tool lists, so the pinning (chatToolNames / pinChatTools / toolsDiffer / chatToolOn / setChatTool /
// updateToolDot, and the dot on the wrench) is gone rather than carried.  What is still here is the cost
// statement below: changing a switch still re-reads the history, and that is said where the switches are.
// liveToolNames stays: the alias box needs it to tell a pair with a tool behind it from a dead one.
const liveToolNames = () => mcpServers().filter((s) => !s.off)
  .flatMap((s) => s.chips.filter((c) => c.enabled).map((c) => c.name));

// The cost of what you just did, in the number that matters - and nothing at all until you do something.
// (AGENTS.md: no UI text that states what the user already knows.)
const chatPromptTokens = () => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const u = messages[i].usage;
    if (u && u.prompt_tokens) return u.prompt_tokens;
  }
  return (lastLive && lastLive.prompt_tokens) || 0;
};
// The cost a change carries is a promise about the NEXT message: the conversation reads its history once.  Once
// this conversation has sent one with the new list, it has paid, and the note goes quiet on its own.  It used to
// stay: the number sat there after the re-read had already happened, which is the opposite of "only when true".
// In memory, keyed by chat id - it is a fact about this page session, not part of the conversation, and a chat
// with no history has nothing to re-read (chatPromptTokens answers 0 for that, so the note is empty anyway).
const mcpPaid = new Map();                 // chat id -> the tool-list signature its last turn used
const mcpSignature = () => mcpServers().map((s) => `${s.name}${s.off ? "-off" : "-on"}` +
  `:${[...mcpLiveOn(s)].sort().join(",")}`).join("|");
function mcpCostText() {
  if (!mcpChangedServers().length) return "";             // nothing moved since this view opened
  if (mcpPaid.get(chatId) === mcpSignature()) return "";  // and this conversation has already read it back
  const n = chatPromptTokens();
  return n ? `This re-reads ${fmt(n)} tokens in this conversation.` : "";
}
// One fact, not a flag: the note shows the same thing Undo does - whether the live list still differs from the
// one this view started with.  Click a chip twice and you are back where you began, so both go quiet on their
// own; there is nothing to remember and nothing to clear.
function mcpUndoRow() {
  const n = mcpChangedServers().length;
  return `<p class="mcp-note" title="Undo everything changed since you opened this.">` +
    `<button class="st-btn st-btn--secondary" data-mcp-undo${n ? "" : " disabled"}>Undo</button>` +
    `<span class="mcp-note-text muted small">${mcpCostText()}</span></p>`;
}
// The server card, in the one place that changes servers (todo #mcp-settings-page): the Settings tab.  The
// Monitor carries no MCP card at all now - status, switches, chips and the entry buttons are all in Settings,
// and the composer's wrench panel is a shortcut to that same state.
function mcpCardHtml(s) {
  const [cls, text] = s.off ? ["st-badge--queued", "Off"] : (MCP_STATE[s.status] || ["", s.status]);
  const info = s.info && s.info.name ? ` · ${s.info.name}${s.info.version ? ` ${s.info.version}` : ""}` : "";
  return `<div class="mcp-server" data-mcp-server="${esc(s.name)}"><div class="mcp-server__head">` +
    `<button class="st-toggle" role="switch" data-mcp-toggle aria-checked="${String(!s.off)}" ` +
    `aria-label="Use the MCP server ${esc(s.name)}"></button>` +
    `<span class="st-badge ${cls}">${esc(text)}</span>` +
    `<strong>${esc(s.name)}</strong>` +
    `<span class="muted small">${esc(s.transport || "")} · ${fmt(s.tools.length)} tools${esc(info)}</span>` +
    `<span class="mcp-server__actions">` +
    `<button class="st-btn st-btn--secondary" data-mcp-edit type="button">Edit</button>` +
    `<button class="st-btn st-btn--secondary" data-mcp-del type="button">Delete</button></span>` +
    `</div>` +
    (s.error ? `<div class="msg-error">${esc(s.error)}</div>` : "") +
    (s.chips.length ? `<div class="mcp-server__tools">` + s.chips.map((c) =>
      `<button class="chip mcp-tool${c.enabled ? "" : " off"}" data-mcp-tool="${esc(c.tool)}" ` +
      `aria-pressed="${String(c.enabled)}" title="${esc(c.name)}${esc(c.description ? " — " + c.description : "")}">` +
      `${esc(c.tool || c.name)}</button>`).join("") + `</div>` : "") +
    (s.off ? `<p class="mcp-note muted small">off in the config; its tools are not listed until it starts again</p>` : "") +
    `</div>`;
}
function renderMcp() {
  const list = mcpServers();
  $("mcp-set-card").hidden = !list.length;          // the Settings tab: the one place that changes servers
  $("mcp-row").hidden = !list.length;
  $("mcp-btn").hidden = !list.length;              // the wrench is the same control, reachable from the composer
  const ready = list.filter((s) => s.status === "ready" || s.status === "stopped");
  const off = list.filter((s) => s.off).length;
  $("mcp-set-sum").textContent = list.length ? `${fmt(mcpInfo.tools)} tools · ${ready.length} of ${list.length} servers connected`
                        + (off ? ` · ${fmt(off)} off` : "") : "";
  $("mcp-row-sub").textContent = mcpInfo.tools ? `${fmt(mcpInfo.tools)} tools from ${ready.map((s) => s.name).join(", ")}; the model calls them when it decides to`
                                               : "no server is connected yet (see Settings)";
  $("mcp-set-list").innerHTML = list.map((s) => mcpCardHtml(s)).join("") + mcpUndoRow();
  renderMcpAliases();
}
// ------------------------------------------------------------------ tool name aliases (GET/POST /mcp, todo #mcp-tool-alias)
// The model writes a tool name wrong often enough to be worth fixing by hand: easyMCP__fs_run_cmd for
// easyCMP__run_cmd, or a bare run_cmd with the server's name left off.  A pair is "the name = the tool it
// means", and it is consulted ONLY for a call that routes to nothing (serve/mcp.py, McpHub.resolve), so it can
// never hide a real tool.  That is also why changing one costs a conversation nothing: no alias is ever named
// to the model, so no tools block changes and nothing re-reads.
// The pairs are read back out of the textarea rather than from the server, because what is on screen may be
// half-typed; the server's copy fills the box only when nobody is editing it.
const ALIAS_LINE = /^([^=]+)=(.*)$/;
function aliasPairs(text) {
  const out = {};
  for (const line of String(text || "").split("\n")) {
    const m = ALIAS_LINE.exec(line);
    if (!m) continue;
    const a = m[1].trim(), t = m[2].trim();
    if (a && t) out[a] = t;
  }
  return out;
}
const aliasText = (map) => Object.entries(map || {}).sort().map(([a, t]) => `${a} = ${t}`).join("\n");
// what the hub can route to right now: exactly the names resolve() can land on, so a pair pointing outside it
// is one that would never fire (todo #mcp-tool-alias)
function renderMcpAliases() {
  const box = $("mcp-alias-box");
  const saved = aliasText(mcpInfo.configured_aliases || {});
  // the file's pairs fill the box only while nobody is typing in it, so a poll cannot eat a half-written line
  if (!box._edited && box.value !== saved) box.value = saved;
  // the last thing known to be saved.  Seeded from the FILE, not from the box: a box that already holds a
  // half-typed line when this view first paints must still offer Save, not read as "already saved".
  if (box._was === undefined) box._was = saved;
  const pairs = aliasPairs(box.value);
  const names = Object.keys(pairs);
  // A pair is dead when the name on the right is not a tool the model can call - saved or not, because saving
  // it would create a pair that never fires.  Judging the box rather than the file is what stops a retargeted
  // pair reading as broken until you press Save.  A good pair gets no tooltip: it already reads
  // `the name -> the tool`, and its server is the card it sits under (AGENTS.md).
  const on = new Set(liveToolNames());
  const dead = names.filter((a) => !on.has(pairs[a]));
  $("mcp-alias-sum").textContent = names.length
    ? `${fmt(names.length)} pair${names.length === 1 ? "" : "s"}` +
      `${dead.length ? ` · ${fmt(dead.length)} with no tool behind it` : ""}`
    : "none";
  $("mcp-alias-list").innerHTML = names.map((a) => {
    const bad = dead.includes(a);
    return `<span class="mcp-alias__row${bad ? " dead" : ""}"` +
           `${bad ? ` title="there is no tool named ${esc(pairs[a])} to reach"` : ""}>` +
           `${esc(a)} → ${esc(pairs[a])}</span>`;
  }).join("");
  $("mcp-alias-save").disabled = aliasText(pairs) === box._was;
}
async function mcpAliasSave() {
  const box = $("mcp-alias-box");
  const b = await mcpWrite({mcp_aliases: aliasPairs(box.value)}, "Aliases saved");
  if (!b) return;                       // a 400 keeps the box and the button as they were, so the line that was
  box._edited = false;                  // refused can be fixed and saved again
  box._was = undefined;                 // re-seed from what the server now says, which is what was written
  renderMcpAliases();
}
// The wrench panel: the same servers, the same switches, the same writes.  Nothing here is per conversation.
function openMcpPicker(anchor) {
  if (activePopover && activePopover.classList.contains("mcp-picker")) { closePopover(); return null; }
  closePopover();
  mcpSnapshot();                                   // the window Undo can take back starts here
  const panel = node("div", "chat-menu mcp-picker");
  for (const s of mcpServers()) {
    const row = node("div", "mcp-server");
    row.setAttribute("data-mcp-server-card", s.name);
    const head = node("div", "mcp-server__head");
    const sw = node("button", "st-toggle");
    sw.setAttribute("data-mcp-server", s.name); sw.setAttribute("role", "switch");
    sw.setAttribute("aria-checked", String(!s.off));
    sw.setAttribute("aria-label", `Use the MCP server ${s.name}`);
    sw.title = s.off ? `Start ${s.name} and offer its tools` : `Stop ${s.name} and take its tools away`;
    head.appendChild(sw);
    head.appendChild(node("strong", "", s.name));
    head.appendChild(node("span", "muted small", `${s.chips.filter((c) => c.enabled).length} of ${s.chips.length} tools on`));
    // the same three entry points as the Settings list (todo #mcp-picker-entry-points): the panel is a shortcut,
    // so it must not be a shorter one.  The name rides on the button, so no ancestor lookup is involved.
    const acts = node("span", "mcp-server__actions");
    const ed = node("button", "st-btn st-btn--secondary", "Edit");
    ed.type = "button";
    ed.setAttribute("data-mcp-edit", s.name);
    const del = node("button", "st-btn st-btn--secondary", "Delete");
    del.type = "button";
    del.setAttribute("data-mcp-del", s.name);
    acts.append(ed, del);
    head.appendChild(acts);
    row.appendChild(head);
    panel.appendChild(row);
    const box = node("div", "mcp-server__tools");
    for (const c of s.chips) {
      const on = c.enabled;                         // one MCP state: what Settings says is what this chat offers
      const b = node("button", `chip mcp-tool${on ? "" : " off"}`, c.tool);
      b.setAttribute("data-mcp-pick", c.name); b.setAttribute("role", "switch");
      b.setAttribute("aria-checked", String(on));
      b.title = `${c.name}${c.description ? " — " + c.description : ""}`;
      box.appendChild(b);
    }
    panel.appendChild(box);
  }
  document.body.appendChild(panel);
  activePopover = panel;
  placePopover(panel, anchor);
  const rebuild = () => { const a = anchor; closePopover(); openMcpPicker(a); };
  const n = mcpChangedServers().length;
  const foot = node("div", "mcp-picker__foot");
  const undo = node("button", "st-btn st-btn--secondary", "Undo");
  undo.setAttribute("data-mcp-undo", "1");
  undo.disabled = !n;
  undo.title = "Put back everything as it was when you opened this.";
  foot.appendChild(undo);
  foot.appendChild(node("span", "mcp-picker__cost muted small", mcpCostText()));
  const add = node("button", "st-btn st-btn--secondary", "Add server");
  add.type = "button";
  add.setAttribute("data-mcp-add", "1");
  foot.appendChild(add);
  panel.appendChild(foot);
  panel.addEventListener("click", (e) => {
    if (e.target.closest("[data-mcp-undo]")) { mcpUndo().then(redrawMcpViews); return; }
    if (e.target.closest("[data-mcp-add]")) { openMcpForm(null); return; }
    const ed = e.target.closest("[data-mcp-edit]");
    if (ed) { openMcpForm(ed.getAttribute("data-mcp-edit")); return; }
    const del = e.target.closest("[data-mcp-del]");
    if (del) { openMcpDelete(del.getAttribute("data-mcp-del")); return; }
    const sw = e.target.closest("[data-mcp-server]"), pick = e.target.closest("[data-mcp-pick]");
    let change = null;
    if (sw) change = {server: sw.getAttribute("data-mcp-server"), disabled: sw.getAttribute("aria-checked") === "true"};
    else if (pick) {
      const name = pick.getAttribute("data-mcp-pick");
      const on = pick.getAttribute("aria-checked") !== "true";
      change = {server: name.split("__")[0], tool: name.slice(name.indexOf("__") + 2), enabled: on};
      // one write to the config, which is the one state: every conversation sees it on its next message
    }
    if (change) mcpPost(change).then(redrawMcpViews);
  });
  return panel;
}
$("mcp-btn").onclick = () => openMcpPicker($("mcp-btn"));
// The Settings list (todo #mcp-server-add): the switches, the chips and Undo, and the two buttons that change
// or remove the entry itself.  The Monitor's card has no controls at all, so it needs no handler.
function mcpListClick(e) {
  if (e.target.closest("[data-mcp-undo]")) { mcpUndo().then(redrawMcpViews); return; }
  const card = e.target.closest(".mcp-server");
  if (!card) return;
  const server = card.dataset.mcpServer;
  if (e.target.closest("[data-mcp-edit]")) { openMcpForm(server); return; }
  if (e.target.closest("[data-mcp-del]")) { openMcpDelete(server); return; }
  const chip = e.target.closest("[data-mcp-tool]"), sw = e.target.closest("[data-mcp-toggle]");
  if (!chip && !sw) return;
  mcpPost(chip ? {server, tool: chip.dataset.mcpTool, enabled: chip.getAttribute("aria-pressed") !== "true"}
               : {server, disabled: sw.getAttribute("aria-checked") !== "false"}).then(redrawMcpViews);
}
$("mcp-set-list").addEventListener("click", mcpListClick);
$("mcp-set-add").onclick = () => openMcpForm(null);
// the alias box: Save writes the whole list at once (a line removed is a pair removed), and the button stays
// grey until what is in the box differs from what was last there
$("mcp-alias-box").addEventListener("input", () => { $("mcp-alias-box")._edited = true; renderMcpAliases(); });
$("mcp-alias-save").onclick = mcpAliasSave;
// After a write, an open panel has to be rebuilt to show the new state.  The card does not: mcpPostAll awaits
// loadMcp, and loadMcp renders it.
function redrawMcpViews() {
  if (activePopover && activePopover.classList.contains("mcp-picker")) {
    const a = $("mcp-btn"); closePopover(); openMcpPicker(a);
  }
}
// The form that writes a whole server entry (todo #mcp-server-add).  A server entry is a command line that runs
// on this PC with the user's rights (SECURITY.md, docs/MCP_SERVER.md "Safety"), so the form shows what will run
// before it writes anything, and nothing is written until Save.  The VALUES of env and headers are never sent to
// the page - GET /mcp gives their names only - so a line naming a value it did not type means "keep what is in
// the file", which is what the server's set_mcp reads as null.
const mcpNames = (v) => (Array.isArray(v) ? v : Object.keys(v || {}));
const mcpLines = (el) => String(el.value || "").split("\n").map((x) => x.replace(/\s+$/, "")).filter((x) => x !== "");
function mcpMapFromLines(el) {
  const out = {};
  for (const line of mcpLines(el)) {
    const at = line.indexOf("=");
    if (at < 0) out[line.trim()] = null;                    // keep the value already in the file
    else out[line.slice(0, at).trim()] = line.slice(at + 1);
  }
  return out;
}
function mcpRunsText(entry) {
  if (entry.url) {
    const h = mcpNames(entry.headers);
    return `Strata connects to ${entry.url}${h.length ? ` (headers: ${h.join(", ")})` : ""}.`;
  }
  const line = [entry.command, ...(entry.args || [])].filter(Boolean).join(" ");
  if (!line) return "Nothing set yet.";
  const e = mcpNames(entry.env);
  return `Runs on this PC with your rights: ${line}${entry.cwd ? ` in ${entry.cwd}` : ""}` +
         `${e.length ? ` (env: ${e.join(", ")})` : ""}.`;
}
function openMcpForm(name) {
  closeModal();
  const editing = !!name;
  const have = (mcpInfo.entries || {})[name] || {};
  const back = node("div", "att-viewer");
  back.onclick = (e) => { if (e.target === back) closeModal(); };
  const panel = node("div", "att-viewer__panel mcp-form");
  panel.appendChild(node("h3", "msg-del__title", editing ? `Change ${name}` : "Add an MCP server"));
  const field = (label, id, value, ph, rows) => {
    const f = node("div", "st-field");
    const l = node("label", "st-label", label);
    l.htmlFor = id;
    const el = document.createElement(rows ? "textarea" : "input");
    if (!rows) el.type = "text";
    el.className = "st-input";
    el.id = id;                                       // the label above points at it (htmlFor needs this)
    el.value = value;
    if (ph) el.placeholder = ph;
    if (rows) el.rows = rows;
    f.append(l, el);
    panel.appendChild(f);
    return el;
  };
  const nameEl = field("Name", "mcp-f-name", name || "", "files");
  if (editing) nameEl.disabled = true;              // renaming means removing this one and adding another
  const cmdEl = field("Command", "mcp-f-command", have.command || "", "npx");
  const argsEl = field("Arguments, one per line", "mcp-f-args", (have.args || []).join("\n"), "", 3);
  const urlEl = field("Or an address (Streamable HTTP)", "mcp-f-url", have.url || "", "http://127.0.0.1:8643/mcp");
  const cwdEl = field("Working folder (optional)", "mcp-f-cwd", have.cwd || "");
  const envEl = field("Environment, NAME=value per line. A name with no = keeps its saved value",
                      "mcp-f-env", mcpNames(have.env).join("\n"), "", 2);
  const headEl = field("Headers, NAME=value per line. A name with no = keeps its saved value",
                       "mcp-f-headers", mcpNames(have.headers).join("\n"), "", 2);
  const runs = node("p", "mcp-form__runs muted small");
  panel.appendChild(runs);
  const read = () => ({command: cmdEl.value.trim(), url: urlEl.value.trim(), cwd: cwdEl.value.trim(),
                       args: mcpLines(argsEl), env: mcpMapFromLines(envEl), headers: mcpMapFromLines(headEl)});
  const paint = () => { runs.textContent = mcpRunsText(read()); };
  [cmdEl, argsEl, urlEl, cwdEl, envEl, headEl].forEach((el) => el.addEventListener("input", paint));
  paint();
  const bar = node("div", "msg-edit__bar");
  const cancel = node("button", "st-btn st-btn--secondary", "Cancel");
  cancel.type = "button";
  cancel.onclick = closeModal;
  const go = node("button", "st-btn st-btn--primary", editing ? "Save" : "Add");
  go.type = "button";
  go.onclick = () => {
    const entry = read(), n = (nameEl.value || "").trim();
    closeModal();                                     // the write happens once, on Save, not as you type
    mcpPostAll([{server: n, [editing ? "edit" : "add"]: entry}], editing ? "Changed" : "Added")
      .then(redrawMcpViews);
  };
  bar.append(cancel, go);
  panel.appendChild(bar);
  back.appendChild(panel);
  document.body.appendChild(back);
  msgModal = back;
}
// A modal, not window.confirm: it names what is being removed by the command that runs, and says once what it
// costs - the tool list is the first system turn, so every conversation whose list changed reads its history
// again (the number is this conversation's own, from its last turn).
function openMcpDelete(name) {
  closeModal();
  const have = (mcpInfo.entries || {})[name] || {};
  const back = node("div", "att-viewer");
  back.onclick = (e) => { if (e.target === back) closeModal(); };
  const panel = node("div", "att-viewer__panel msg-del");
  panel.appendChild(node("h3", "msg-del__title", `Remove ${name}?`));
  panel.appendChild(node("div", "msg-del__quote", mcpRunsText(have)));
  const cost = chatPromptTokens();
  panel.appendChild(node("p", "msg-del__warn",
    "Its tools go out of every conversation." + (cost ? ` This conversation reads its history again on its next ` +
    `message (${fmt(cost)} tokens).` : " Nothing else changes.")));
  const bar = node("div", "msg-edit__bar");
  const cancel = node("button", "st-btn st-btn--secondary", "Cancel");
  cancel.type = "button";
  cancel.onclick = closeModal;
  const go = node("button", "st-btn st-btn--primary", "Remove");
  go.type = "button";
  go.onclick = () => { closeModal(); mcpPostAll([{server: name, remove: true}], "Removed").then(redrawMcpViews); };
  bar.append(cancel, go);
  panel.appendChild(bar);
  back.appendChild(panel);
  document.body.appendChild(back);
  msgModal = back;
}

// ------------------------------------------------------------------ Model settings (GET / POST /config, #564)
// A few documented keys of the run config (strata-<model>.json), for every client, from the next start on.  The
// server lists them, checks every value and keeps every other key of the file as it is.
let cfgKeys = [];
async function loadConfig() {
  let r;
  try { r = await fetch("config", {headers: headers()}); } catch (e) { return; }
  if (!r.ok) { $("cfg-card").hidden = true; return; }       // no run config, an older server, or no key yet
  const c = await r.json();
  cfgKeys = c.keys || [];
  $("cfg-file").textContent = c.file || "";
  $("cfg-form").innerHTML = cfgKeys.map((k, i) => {
    const id = `cfg-${i}`, v = k.value;
    let input;
    if (k.kind === "bool" || k.kind === "enum") {
      const opts = k.kind === "bool" ? [["true", "on"], ["false", "off"]] : k.choices.map((x) => [x, x]);
      const cur = v == null ? "" : String(v);
      input = `<select class="st-input" id="${id}"><option value=""${cur === "" ? " selected" : ""}>default</option>` +
        opts.map(([val, text]) => `<option value="${esc(val)}"${cur === val ? " selected" : ""}>${esc(text)}</option>`).join("") + `</select>`;
    } else {
      const text = v == null ? "" : Array.isArray(v) ? v.join(", ") : String(v);
      input = `<input class="st-input" id="${id}" ${k.kind === "number" ? 'type="number" step="any" min="0"' : 'type="text"'} ` +
        `value="${esc(text)}" placeholder="default" autocomplete="off">`;
    }
    return `<label for="${id}" title="${esc(k.help)}">${esc(k.help)}<code>${esc(k.key)}</code></label>${input}`;
  }).join("");
  $("cfg-card").hidden = false;
}
function configValue(k, el) {
  const s = el.value.trim();
  if (s === "") return null;
  if (k.kind === "bool") return s === "true";
  if (k.kind === "number") return Number(s);
  return s;                                         // enum, or names (the server splits them at commas)
}
$("cfg-save").addEventListener("click", async () => {
  const set = {};
  cfgKeys.forEach((k, i) => {
    const v = configValue(k, $(`cfg-${i}`));
    const old = Array.isArray(k.value) ? k.value.join(", ") : k.value;
    if (JSON.stringify(v) !== JSON.stringify(old ?? null)) set[k.key] = v;
  });
  if (!Object.keys(set).length) { $("cfg-msg").textContent = "Nothing changed."; return; }
  try {
    const r = await fetch("config", {method: "POST", headers: headers(true), body: JSON.stringify({set})});
    const b = await r.json();
    if (!r.ok) throw new Error((b.error || {}).message || `HTTP ${r.status}`);
    $("cfg-msg").textContent = b.changed.length
      ? `Saved (${b.changed.join(", ")}); the earlier file is ${b.file}.bak. Start the model again to use it.` : "Nothing changed.";
    loadConfig();
  } catch (e) {
    $("cfg-msg").textContent = "";
    toast("error", "Not saved", String(e.message || e), 6000);
  }
});

// ------------------------------------------------------------------ the system prompt card (todo #system-prompt)
function renderSysCard() {
  const t = String(store.get("sysdefault", ""));
  if ($("sys-default").value !== t) $("sys-default").value = t;
  const box = $("sys-vars");
  box.innerHTML = "";
  for (const v of SYS_VARS.filter((x) => !x.hidden)) {
    const b = node("button", "sys-vars__b", `{{${v.name}}}`);
    b.type = "button";
    b.title = `Filled in when the chat starts. Now: ${v.get() || "unknown"}`;
    b.onclick = () => {
      const el = $("sys-default"), a = el.selectionStart ?? el.value.length, z = el.selectionEnd ?? a;
      el.value = el.value.slice(0, a) + `{{${v.name}}}` + el.value.slice(z);
      el.focus();
    };
    box.appendChild(b);
  }
}
$("sys-save").onclick = () => {
  const t = $("sys-default").value;
  store.set("sysdefault", t);
  renderSysCard();
  const bad = sysMissing(t);                          // a brace word we do not know stays in the prompt as typed
  $("sys-msg").textContent = bad.length ? `Not filled in: ${bad.join(", ")}` : "";
  if (String(t).trim() && sysNeedHw(t)) sysFetchHw(); // the hardware words need one answer we do not poll for
  toast("success", "System prompt saved", "");        // no body: what a saved prompt does is not something to
  // narrate back to the reader (AGENTS.md), and "chats keep the words they began with" was exactly that
};

// ------------------------------------------------------------------ the prompt inspector (todo #prompt-inspector)
// The same body send() would put on the wire, measured by the server with the same template call and the same
// tokenizer - so the numbers are what the engine sees, not the page's ~4 chars/token guess.  Nothing runs:
// /inspect renders and counts, and answers before the model is asked anything.
async function runInspector() {
  const body = {model: health.model, messages: apiMessages(), stream: false,
                reasoning_effort: settings.thinking,
                strata_mcp: settings.mcp !== false && mcpInfo.tools > 0};
  if (body.strata_mcp && settings.mcpthink === true) body.strata_mcp_thinking = true;
  const btn = $("insp-run");
  btn.disabled = true;
  facts($("insp-sum"), [["The prompt", "measuring"]]);
  try {
    const r = await fetch("inspect", {method: "POST", headers: headers(true), body: JSON.stringify(body)});
    const o = await r.json();
    if (!r.ok) throw new Error((o.error || {}).message || `HTTP ${r.status}`);
    renderInspect(o);
  } catch (e) {
    facts($("insp-sum"), []);
    toast("error", "Could not measure", String((e && e.message) || e), 6000);
  } finally {
    btn.disabled = false;
  }
}
function renderInspect(o) {
  facts($("insp-sum"), [
    ["The prompt", `${fmt(o.prompt_tokens)} tokens`],
    ["Tools block", o.tools_block ? `${fmt(o.tools_block)} tokens · ${o.tools.length} tools` : "none"],
    ["System prompt", o.system_prompt ? `${fmt(o.system_prompt)} tokens` : "none"],
    ["The conversation", `${fmt(o.messages)} tokens`],
  ]);
  $("insp-tools").hidden = !o.tools.length;
  facts($("insp-toollist"), o.tools.map((t) => [t.name, `${fmt(t.tokens)}`]));
  const n = $("insp-note");
  n.hidden = !o.note;
  n.textContent = o.note || "";
}
$("insp-run").onclick = runInspector;

// ------------------------------------------------------------------ Markdown (escaped first, then formatted)
function inline(s) {
  const codes = [];
  s = s.replace(/`([^`\n]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
  s = esc(s)
    // ***both*** first, so the two-star rule below cannot eat half of it
    .replace(/\*\*\*([^*\n]+)\*\*\*/g, "<strong><em>$1</em></strong>")
    // bold, allowing single stars inside: `**3. Pictures the model *types*, ...**` used to fail the whole rule
    // (the content class excluded every asterisk), so the reader saw literal ** around bold-that-contained-italics
    .replace(/\*\*((?:[^*\n]|\*(?!\*))+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?![*\w])/g, "$1<em>$2</em>")
    // `__bold__` is the pair of the `_emphasis_` rule below, with the same guards: an underscore inside a word
    // (strata__mcp__tools, a__b) is part of the identifier, not markup.  Runs before the single-underscore rule;
    // that one cannot match `__x__` anyway (its content excludes _), but the order keeps the two readable.
    .replace(/(^|[^_\w])__([^_\n]+)__(?![_\w])/g, "$1<strong>$2</strong>")
    // `_emphasis_` too, with the same guards: an underscore inside a word (strata_mcp_tools, a_b_c) is part of
    // the identifier, not markup.  Code spans are stashed away before this runs, so `x_y` is already safe.
    .replace(/(^|[^_\w])_([^_\n]+)_(?![_\w])/g, "$1<em>$2</em>")
    .replace(/~~([^~\n]+)~~/g, "<del>$1</del>")
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code class="inline">${esc(codes[+i])}</code>`);
}
// ---------------------------------------------------------------- syntax colouring inside a code fence
// A fence that NAMES a language colours its comments, strings, numbers and keywords.  A fence that names
// nothing, or names something this table does not know, is emitted exactly as it was before: one esc(), no
// spans (item code-syntax-highlight).  No dependency, nothing fetched, no worker - one regex per family, run
// over the block once.  The escape-first rule does not move: every character of the code still reaches the
// output through esc(), a token span is the only markup added here, and textContent - what the copy button
// reads (`$("chat").addEventListener("click")`) - stays byte for byte what was typed.
// Inside a rule every group must be NON-capturing: the compiled regex maps group N to rules[N][0], so a stray
// ( silently shifts every class after it.  serve/test_chat_sidebar.js counts them across the whole table
// instead of trusting whoever adds a row.
const HL = {
  // shell: `#` opens a comment only at a line start or after a space, so the rule carries the space - a
  // coloured space is invisible and textContent is untouched.  A flag does the same, which is why the `-` in
  // `smart-log` is not mistaken for one.
  shell: [
    ["cmt", /(?:^|[\s;&|(])#[^\n]*/],
    ["str", /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/],
    ["flag", /(?:^|[\s;&|(])--?[A-Za-z][\w-]*/],
    ["num", /\b\d+(?:\.\d+)?\b/],
    ["kw", /\b(?:sudo|if|then|else|elif|fi|for|while|until|do|done|case|esac|in|function|return|exit|export|unset|local|declare|readonly|source|eval|exec|set|shift|break|continue|trap|alias|printf|echo|read|test|time)\b/],
  ],
  ps: [
    ["cmt", /(?:^|[\s;&|(])#[^\n]*/],
    ["str", /"[^"\n]*"|'[^'\n]*'/],
    ["var", /\$[\w{}:]+/],
    ["cmd", /\b[A-Z]\w*-[A-Za-z]\w*\b/],
    ["flag", /(?:^|[\s;&|(])--?[A-Za-z][\w-]*/],
    ["num", /\b\d+(?:\.\d+)?\b/],
    ["kw", /\b(?:begin|break|catch|class|continue|do|dynamic|else|elseif|end|filter|finally|for|foreach|from|function|if|in|param|return|switch|throw|try|until|while|workflow|true|false|null)\b/],
  ],
  py: [
    // the strings before the comment rule: a # inside one is part of the string, and the leftmost match wins
    ["str", /"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/],
    ["cmt", /#[^\n]*/],
    ["num", /\b(?:0[xXbBoO][\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?j?)\b/],
    ["kw", /\b(?:False|None|True|and|as|assert|async|await|break|class|continue|def|del|elif|else|except|finally|for|from|global|if|import|in|is|lambda|nonlocal|not|or|pass|raise|return|try|while|with|yield|match|case|self|cls)\b/],
    ["fn", /\b[A-Za-z_]\w*(?=\()/],
  ],
  js: [
    // no `#` comment rule here: in JS that is a private field (this.#count), not a comment
    ["cmt", /\/\/[^\n]*|\/\*[\s\S]*?\*\//],
    ["str", /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/],
    ["num", /\b(?:0[xXbBoO][\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/],
    ["kw", /\b(?:as|async|await|break|case|catch|class|const|continue|debugger|default|delete|do|else|enum|export|extends|finally|for|from|function|get|if|implements|import|in|instanceof|interface|keyof|let|namespace|new|of|package|private|protected|public|readonly|return|satisfies|set|static|super|switch|this|throw|try|type|typeof|undefined|null|true|false|var|void|while|with|yield)\b/],
    ["fn", /\b[A-Za-z_$][\w$]*(?=\()/],
  ],
  json: [
    // a string with a colon after it is a key, so the two rules are one lookahead apart - and the lookahead
    // comes after the closing quote, or a key can never be one
    ["key", /"(?:[^"\\]|\\.)*"(?=[ \t]*:)/],
    ["str", /"(?:[^"\\]|\\.)*"/],
    ["num", /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/],
    ["kw", /\b(?:true|false|null)\b/],
  ],
  clike: [
    // a line that opens with # is C's preprocessor or Rust's attribute, not a comment
    ["meta", /^[ \t]*#[ \t]*[a-z_]+/],
    ["cmt", /\/\/[^\n]*|\/\*[\s\S]*?\*\//],
    ["str", /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/],
    ["num", /\b(?:0[xXbBoO][\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/],
    ["kw", /\b(?:auto|bool|break|case|catch|char|class|const|continue|decltype|default|delete|do|double|elif|else|enum|endif|event|explicit|extern|false|finally|float|for|friend|fn|func|goto|if|i16|i32|i64|i8|impl|import|int|interface|inline|let|long|mutable|namespace|new|nil|null|nullptr|package|private|protected|pub|public|register|return|short|signed|sizeof|static|struct|switch|template|this|throw|throws|true|try|typedef|typename|union|unsigned|use|using|u16|u32|u64|u8|var|void|volatile|where|while)\b/],
    ["fn", /\b[A-Za-z_]\w*(?=\()/],
  ],
  css: [
    ["cmt", /\/\*[\s\S]*?\*\//],
    ["str", /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/],
    ["at", /^[ \t]*@[a-z-]+/],
    ["hex", /#[0-9a-fA-F]{3,8}\b/],
    ["attr", /[-\w]+(?=[ \t]*:)/],
    ["num", /\b\d+(?:\.\d+)?(?:px|em|rem|%|s|ms|vw|vh|vmin|vmax|fr|deg|ch)?\b/],
  ],
  html: [
    ["cmt", /<!--[\s\S]*?(?:-->|$)/],
    ["tag", /<\/?!?[A-Za-z][\w:-]*|\?>|\/?>/],   // the !? so <!doctype html> is one tag, not a stray ">"
    ["attr", /[\w:@.][\w:.-]*(?=[ \t]*=)/],
    ["str", /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/],
  ],
  yaml: [
    ["cmt", /(?:^|[\s])#[^\n]*/],
    ["key", /^[ \t]*["']?[\w.$-]+["']?(?=[ \t]*:)/],
    ["str", /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/],
    // the ] is escaped on purpose: inside a class [\s[],] is "whitespace, [, comma" and then a LITERAL comma,
    // because the first ] closes the class.  That is the same trap that made the old hr rule match only three
    // characters (item markdown-cheatsheet-gaps), so it is spelled out here rather than discovered again.
    ["num", /(?:^|[\s\[,\]])-?\d[\d_]*(?:\.\d+)?/],
    ["kw", /\b(?:true|false|null|yes|no|on|off)\b/],
  ],
  sql: [
    ["cmt", /--[^\n]*|\/\*[\s\S]*?\*\//],
    ["str", /"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'/],
    ["num", /\b\d+(?:\.\d+)?\b/],
    ["kw", /\b(?:all|alter|and|as|asc|avg|begin|between|by|case|cast|check|commit|count|max|min|sum|create|default|delete|desc|distinct|drop|else|end|exists|foreign|from|full|grant|group|having|if|in|index|inner|insert|int|into|is|join|key|left|like|limit|not|null|offset|on|or|order|outer|partition|primary|range|references|returning|revoke|right|row|rows|select|set|table|then|transaction|union|unique|update|using|values|view|when|where|with)\b/],
    ["fn", /\b[A-Za-z_]\w*(?=\()/],
  ],
  rb: [
    ["str", /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/],
    ["cmt", /#[^\n]*/],
    ["num", /\b\d[\d_]*(?:\.\d+)?\b/],
    ["kw", /\b(?:alias|and|begin|break|case|class|def|do|else|elsif|end|ensure|for|if|in|module|next|nil|not|or|redo|require|require_relative|rescue|retry|return|self|super|then|undef|unless|until|when|while|yield|true|false)\b/],
    ["fn", /\b[A-Za-z_]\w*(?=[ \t]*\()/],
  ],
  docker: [
    ["cmt", /(?:^|[\s])#[^\n]*/],
    ["str", /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/],
    ["kw", /\b(?:from|as|run|cmd|label|maintainer|expose|env|add|copy|entrypoint|volume|user|workdir|arg|onbuild|stopsignal|healthcheck|shell)\b/],
    ["var", /\$\{?\w+\}?/],
  ],
  diff: [
    // meta before ins/del, or `--- a/file` would be painted as one long deletion
    ["hunk", /^@@[^\n]*/],
    ["meta", /^(?:diff|index|new file|deleted file|similarity|rename|old mode|new mode|---|\+\+\+)[^\n]*/],
    ["ins", /^\+[^\n]*/],
    ["del", /^-[^\n]*/],
  ],
};
// The fence's info string, lower-cased and cut at the first space, comma, colon or semicolon (the reader wrote
// ```bash , so the label keeps what they typed and the lookup takes the name), to a rule family.
const HL_LANG = {
  bash: "shell", sh: "shell", shell: "shell", shellscript: "shell", zsh: "shell", ksh: "shell", dash: "shell",
  console: "shell", terminal: "shell", prompt: "shell", "shell-session": "shell", bat: "shell", batch: "shell",
  cmd: "shell",
  ps: "ps", ps1: "ps", powershell: "ps", pwsh: "ps",
  python: "py", py: "py", py3: "py", python3: "py",
  js: "js", jsx: "js", mjs: "js", cjs: "js", javascript: "js", node: "js", deno: "js", bun: "js",
  ts: "js", tsx: "js", typescript: "js",
  json: "json", jsonc: "json", json5: "json", jsonl: "json",
  c: "clike", h: "clike", cpp: "clike", cxx: "clike", cc: "clike", "c++": "clike", "cpp++": "clike", hpp: "clike",
  hxx: "clike", cu: "clike", cuda: "clike", objc: "clike", java: "clike", kt: "clike", kts: "clike",
  kotlin: "clike", swift: "clike", rs: "clike", rust: "clike", go: "clike", golang: "clike", cs: "clike",
  csharp: "clike", scala: "clike", dart: "clike", php: "clike", zig: "clike", glsl: "clike", hcl: "clike",
  css: "css", scss: "css", sass: "css", less: "css",
  html: "html", htm: "html", xml: "html", xhtml: "html", svg: "html", vue: "html", tf: "html",
  yaml: "yaml", yml: "yaml", toml: "yaml", ini: "yaml", cfg: "yaml", conf: "yaml", properties: "yaml",
  env: "yaml", dotenv: "yaml",
  sql: "sql", mysql: "sql", postgres: "sql", postgresql: "sql", sqlite: "sql", tsql: "sql", plsql: "sql",
  rb: "rb", ruby: "rb", perl: "rb", pl: "rb",
  docker: "docker", dockerfile: "docker",
  diff: "diff", patch: "diff", udiff: "diff", recheck: "diff",
};
// A streaming answer re-renders only its LAST block per frame (renderBubble / markdownBlocks), so a code fence
// that has not closed yet is re-highlighted as it grows.  Measured on this box with the page's own table (node,
// 20 runs of one python block): 2,000 chars costs 0.12 ms and 175 spans, 8,000 costs 0.21 ms and 713 spans,
// 20,000 costs 0.49 ms and 1,781 spans, 40,000 costs 0.95 ms and 3,564 spans - against the 26 us for an
// 18,000-char answer LESSONS.md records.  The spans are the part that matters, not the string: every one is an
// element the browser builds again on the next frame.  So a block over HL_MAX goes out plain.
const HL_MAX = 20000;
const HL_CACHE = {};
function hlCompiled(family) {
  const rules = HL[family];
  return {re: new RegExp(rules.map((r) => `(${r[1].source})`).join("|"), "gmi"), cls: rules.map((r) => r[0])};
}
// code -> tokens: [{c: class or "", t: text}].  Kept as data rather than as a string so a growing block can be
// grown (growCode) instead of rebuilt - re-assigning the whole <code> every frame is what flashed.
function hlTokens(code, family) {
  if (!family) return code ? [{c: "", t: code}] : [];
  const h = HL_CACHE[family] || (HL_CACHE[family] = hlCompiled(family));
  h.re.lastIndex = 0;
  const out = [];
  let at = 0;
  for (let m; (m = h.re.exec(code));) {
    if (!m[0]) { h.re.lastIndex++; continue; }  // no rule here can match empty; a bad edit must not spin the page
    if (at < m.index) out.push({c: "", t: code.slice(at, m.index)});
    let g = 1; while (g < m.length && m[g] === undefined) g++;
    out.push({c: h.cls[g - 1], t: m[0]});
    at = m.index + m[0].length;
  }
  if (at < code.length) out.push({c: "", t: code.slice(at)});
  return out;
}
// An HTML block carries two other languages inside it: <style> and <script> bodies are coloured with the css
// and js rules, the tags around them with the html ones.  An unclosed <script> - a block still being written -
// runs to the end of the block, so the script is coloured while it streams and not only after.
const HTML_REGION = /(<style[^>]*>)([\s\S]*?)(?:<\/style>|$)|(<script[^>]*>)([\s\S]*?)(?:<\/script>|$)/gi;
function hlToks(code, family) {
  if (family !== "html") return hlTokens(code, family);
  const out = [];
  let at = 0, m;
  HTML_REGION.lastIndex = 0;
  while ((m = HTML_REGION.exec(code))) {
    const open = m[1] || m[3], body = m[1] ? m[2] : m[4];
    const bodyEnd = m.index + open.length + body.length;    // the close tag is what is left of the match, and it
    out.push(...hlTokens(code.slice(at, m.index), "html"), ...hlTokens(open, "html"),
             ...hlTokens(body, m[1] ? "css" : "js"), ...hlTokens(code.slice(bodyEnd, m.index + m[0].length), "html"));
    at = m.index + m[0].length;                            // is NOT part of the body: slicing from the open tag
  }                                                        // would emit the body twice
  // hlTokens, not hlToks, for the pieces: a <style> tag on its own matches HTML_REGION again, and the splitter
  // would call itself forever
  return out.concat(hlTokens(code.slice(at), "html"));
}
const tokHtml = (toks) => toks.map((t) => (t.c ? `<span class="t-${t.c}">${esc(t.t)}</span>` : esc(t.t))).join("");
// where the tokens stop being final.  A token settles only at a boundary the next character cannot join: the
// character after it must be whitespace.  That rule is not caution for its own sake - left-to-right, the text
// `"""a docstring` tokenizes as an EMPTY string `""` plus a stray quote, and once that settles the docstring
// can never be coloured right.  Same for `1` in `1.5`, and for the last token of the text, which by
// definition has nothing after it yet.
// An HTML block's <style>/<script> bodies are a second language, and a slice that starts inside one cannot see
// it: re-tokenizing a tail that begins mid-<script> would colour the js with the html rules.  So the cursor
// never advances past the START of the last region, open or closed - the last region is always re-tokenized
// whole, and every slice begins where the region scanner can see what language it is in.
function regionCap(code) {
  const opens = /<style[^>]*>|<script[^>]*>/gi;
  let last = -1, m;
  while ((m = opens.exec(code))) last = m.index;
  return last < 0 ? code.length : last;
}
function hlSplit(code, family) {
  const toks = hlToks(code, family);
  const cap = family === "html" ? regionCap(code) : code.length;
  let n = 0, len = 0, safe = 0;
  for (; n < toks.length; n++) {
    len += toks[n].t.length;
    if (len < code.length && len <= cap && /\s/.test(code[len])) safe = len;
  }
  let m = 0, acc = 0;
  while (m < toks.length && acc + toks[m].t.length <= safe) { acc += toks[m].t.length; m++; }
  return {keep: toks.slice(0, m), tail: toks.slice(m), safe: acc};
}
function hlRun(code, family) { return tokHtml(hlToks(code, family)); }
// code -> escaped HTML with one span per recognised token.  Unknown or absent language, or a block over HL_MAX:
// exactly the old output, esc(code), no spans.
const hlFamily = (lang) => HL_LANG[String(lang || "").toLowerCase().split(/[\s,;:=]/)[0]];
function highlight(code, lang) {
  const family = hlFamily(lang);
  if (!family || code.length > HL_MAX) return esc(code);
  return hlRun(code, family);
}
// the characters a code block holds, read back out of the HTML codeBlock() wrote: our own spans are the only
// markup in there (esc() turns every < in the source into &lt;), so tags off first, then decode entities -
// that order is what keeps a source "&amp;lt;" from becoming markup
const codeSrc = (body) => body.replace(/<\/?span[^>]*>/g, "")
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
// A fence the reader can LOOK at and not just read: ```html, or an untagged fence whose first characters are a
// document (item html-block-preview, the owner, 2026-11-22).  Only an EMPTY info string is sniffed - a block
// tagged ```txt that happens to contain markup stays source, because the tag is what the author asked for.
const HTML_LANGS = new Set(["html", "htm", "xhtml"]);
const HTML_DOC = /^\s*(?:<!doctype\s+html|<html[\s>]|<body[\s>])/i;
const isLiveHtml = (lang, code) => {
  const name = String(lang || "").toLowerCase().split(/[\s,;:=]/)[0];
  return HTML_LANGS.has(name) || (!name && HTML_DOC.test(code));
};
// The preview is an iframe, and the sandbox is the whole security answer: scripts run (that is what a live view
// is for), but the frame is never given this page's origin - no allow-same-origin - so it cannot read this
// browser's localStorage or the chat records, and it is not the page that is talking to the server.  srcdoc
// carries the escaped source; the browser hands the frame exactly what was typed.
const FRAME_SANDBOX = "allow-scripts allow-modals";
// The block's controls are drawn INLINE rather than referenced from the sprite: the sprite is inlined into the
// page at request time, so a page loaded before a symbol exists renders an empty button, and that is exactly
// what the owner kept seeing.  Same 24x24 grid and stroke as the sprite, so they match the rest of the page.
const SVG = (body) => `<svg class="st-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none">${body}</svg>`;
const ICON = {
  copy: `<rect x="8.5" y="8.5" width="11" height="11" rx="2.5" stroke="currentColor" stroke-width="1.5"/>` +
        `<path d="M15.5 5.5H6.5C5.4 5.5 4.5 6.4 4.5 7.5V16" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>`,
  code: `<path d="M8.5 8L4.5 12L8.5 16M15.5 8L19.5 12L15.5 16M13 6L11 18" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`,
  play: `<path d="M8.5 6L17.5 12L8.5 18Z" fill="currentColor"/>`,
  split: `<rect x="3.5" y="6" width="7" height="12" rx="1.5" stroke="currentColor" stroke-width="1.5"/>` +
         `<rect x="13.5" y="6" width="7" height="12" rx="1.5" stroke="currentColor" stroke-width="1.5"/>`,
  expand: `<path d="M9 4.5H4.5V9M15 4.5H19.5V9M9 19.5H4.5V15M15 19.5H19.5V15" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`,
  close: `<path d="M6.5 6.5L17.5 17.5M17.5 6.5L6.5 17.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>`,
  reload: `<path d="M18.6 12A6.6 6.6 0 1 1 16.5 7.2M18.6 4.6V8.4H14.8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`,
};
// The head, left to right: the language, then copy, and for a live block the reload, the source/preview
// toggle, the split, and maximize (an X once you are maximized).
function codeBlock(lang, code, live) {
  return `<div class="st-code${live ? " st-code--live st-code--run" : ""}" data-lang="${esc(lang || "")}">` +
    `<div class="st-code__head"><span>${esc(lang || "code")}</span>` +
    `<span class="st-code__acts">` +
    `<button class="st-btn st-btn--icon" data-code-copy aria-label="Copy code" title="Copy code">${SVG(ICON.copy)}</button>` +
    (live ? `<button class="st-btn st-btn--icon" data-code-reload aria-label="Reload the page" title="Reload the page">${SVG(ICON.reload)}</button>` +
            `<button class="st-btn st-btn--icon" data-code-mode aria-label="Show the source" title="Show the source">${SVG(ICON.code)}</button>` +
            `<button class="st-btn st-btn--icon" data-code-split aria-label="Source and preview side by side" title="Source and preview side by side">${SVG(ICON.split)}</button>` +
            `<button class="st-btn st-btn--icon" data-code-full aria-label="Full screen" title="Full screen">${SVG(ICON.expand)}</button>` : "") +
    `</span></div>` +
    `<pre><code>${highlight(code, lang)}</code></pre>` +
    (live ? `<iframe class="st-code__frame" tabindex="0" sandbox="${FRAME_SANDBOX}" title="HTML preview" srcdoc="${esc(code)}"></iframe>` : "") +
    `</div>`;
}
// The three states a live block can be in: source (what every block that is not a finished HTML document
// shows), preview (st-code--run), or both (st-code--split).  Full is a modifier, not a fourth state: it
// enlarges whichever of the three is showing, and Escape leaves it.  Which block is full is held here rather
// than looked up with querySelector: one element can be full at a time, and the variable says so.
let codeFull = null;
function codeMode(box, want, btn) {
  box.classList.remove("st-code--split");
  box.classList.toggle("st-code--run", want === "run");
  // switching panes does NOT touch the frame: re-arming it here broke the preview (the owner, 2026-11-22),
  // and a page that keeps running while you read its source is the useful behaviour anyway.  The reload
  // button does it when you ask for it.
  const b = btn || box.querySelector("[data-code-mode]");
  if (b) codeModeIcon(b, want);
  const sp = box.querySelector("[data-code-split]");
  if (sp) sp.setAttribute("aria-pressed", "false");
}
// the button shows the view it will take you to: a code glyph while you are looking at the page, a play
// triangle while you are looking at the source
function codeModeIcon(b, want) {
  const label = want === "run" ? "Show the source" : "Run the page";
  b.setAttribute("aria-label", label);
  b.title = label;
  b.innerHTML = SVG(want === "run" ? ICON.code : ICON.play);
}
// Reload the preview on purpose: put the block's own source back into srcdoc, which makes the browser throw
// away the current document and load a fresh one.  The source comes from the srcdoc attribute the renderer
// wrote, not from a round trip through the rendered spans, so it cannot drift.
function reloadCodeFrame(box) {
  const frame = box.querySelector(".st-code__frame");
  if (!frame) return;
  const src = frame.getAttribute("srcdoc");
  if (src == null) return;
  frame.srcdoc = src;
}
// A pointer click leaves the button focused, and a focused button activates on Space - so after clicking Split,
// the reader's next Space re-toggled Split instead of flapping the game in the preview (the owner, 2026-11-22).
// e.detail === 0 is a click the keyboard fired, and THAT one keeps focus: a keyboard reader is about to move on
// from here, and blurring would strand them where they started.
function codeBtnDone(btn, e) { if (e.detail) btn.blur(); }
function enterCodeFull(box, btn) {
  if (codeFull && codeFull !== box) leaveCodeFull(codeFull);   // one block at a time takes the window
  codeFull = box;
  box.classList.add("st-code--full");
  codeFullIcon(box, true, btn);
}
function leaveCodeFull(box, btn) {
  box.classList.remove("st-code--full");
  if (codeFull === box) codeFull = null;
  codeFullIcon(box, false, btn);
}
// full screen shows an X while you are inside it - the clearest way out, and Escape does the same thing.
// The clicked button is passed in when there is one; the Escape path has no button in hand and finds it.
function codeFullIcon(box, on, btn) {
  const b = btn || box.querySelector("[data-code-full]");
  if (!b) return;
  const label = on ? "Exit full screen" : "Full screen";
  b.setAttribute("aria-label", label);
  b.title = label;
  b.innerHTML = SVG(on ? ICON.close : ICON.expand);
}
function blocks(text) {
  const out = [], lines = text.split("\n");
  let para = [], list = null;
  const flushPara = () => { if (para.length) out.push(`<p>${para.map(inline).join("<br>")}</p>`); para = []; };
  // A list item is a LIST of parts, not one string.  A single text part is exactly what every item was before -
  // the same inline(), the same " " join the continuation rule used - and a code fence inside the item adds a
  // second part of already-built HTML.  Only codeBlock() makes those parts, and it escapes every character of
  // the code itself, so the escape-first rule still holds with a block nested in a bullet.
  const itemHtml = (parts) => {
    let h = "", run = [];
    const flushRun = () => { if (run.length) h += inline(run.join(" ")); run = []; };
    for (const p of parts) { if (p.html) { flushRun(); h += p.v; } else run.push(p.v); }
    flushRun();
    return `<li>${h}</li>`;
  };
  const flushList = () => { if (list) { out.push(`<${list.tag}>${list.items.map(itemHtml).join("")}</${list.tag}>`); list = null; } };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    let m;
    if (!l.trim()) { flushPara(); flushList(); continue; }
    if ((m = l.match(/^(#{1,6})\s+(.*)$/))) { flushPara(); flushList(); out.push(`<${m[1].length <= 2 ? "h3" : "h4"}>${inline(m[2])}</${m[1].length <= 2 ? "h3" : "h4"}>`); continue; }
    // a rule is three or more of the same character, spaces allowed between them.  The old pattern ended in
    // [\s\1]*, and inside a character class \1 is not a backreference but the control character \x01 - so it
    // matched exactly three and failed on ----- and _____ (item markdown-cheatsheet-gaps)
    if (/^\s{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(l)) { flushPara(); flushList(); out.push("<hr>"); continue; }
    if ((m = l.match(/^>\s?(.*)$/))) { flushPara(); flushList(); out.push(`<blockquote>${inline(m[1])}</blockquote>`); continue; }
    if (/^\s*\|.*\|\s*$/.test(l) && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      flushPara(); flushList();
      const cells = (row) => row.trim().replace(/^\||\|$/g, "").split("|").map((c) => inline(c.trim()));
      let html = `<table><thead><tr>${cells(l).map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>`;
      i += 2;
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) html += `<tr>${cells(lines[i++]).map((c) => `<td>${c}</td>`).join("")}</tr>`;
      i--;
      out.push(html + "</tbody></table>");
      continue;
    }
    // A fence indented up to six spaces is still a fence.  markdownBlocks() only strips fences at column 0, so
    // this is the shape a model writes when it puts a command inside a bullet - and before this the opener fell
    // through to the continuation rule below, the backticks were joined into the item's text, and inline() ate
    // one pair: the command came out as a single inline code span with a literal `` on each side and its line
    // breaks gone (the owner's report, 2026-11-22).  The opener's indentation is stripped from every line, and
    // a closer needs at least as many backticks as the opener.  An unclosed one runs to the end of the block,
    // which is what a streaming answer looks like.
    if ((m = l.match(/^(\s{0,6})(`{3,})[ \t]*([^\n`]*)$/))) {
      const ind = m[1].length, ticks = m[2].length, body = [];
      let j = i + 1;
      for (; j < lines.length; j++) {
        const c = lines[j].match(/^\s*(`{3,})[ \t]*$/);
        if (c && c[1].length >= ticks) break;
        body.push(lines[j].slice(ind));
      }
      const lang = m[3].trim(), bodyTxt = body.join("\n"), closed = j < lines.length;
      const html = codeBlock(lang, bodyTxt, closed && isLiveHtml(lang, bodyTxt));
      if (list) list.items[list.items.length - 1].push({v: html, html: true});
      else { flushPara(); out.push(html); }        // an indented fence after a paragraph: the block is its own
      i = j;                                        // the closer, or lines.length when it never closed
      continue;
    }
    if ((m = l.match(/^\s*(?:[-*+]|(\d+)[.)])\s+(.*)$/))) {
      flushPara();
      const tag = m[1] ? "ol" : "ul";
      if (!list || list.tag !== tag) { flushList(); list = {tag, items: []}; }
      list.items.push([{v: m[2]}]);
      continue;
    }
    if (list && /^\s{2,}\S/.test(l)) { list.items[list.items.length - 1].push({v: l.trim()}); continue; }
    flushList();
    para.push(l);
  }
  flushPara(); flushList();
  return out;                          // one entry per top-level element; renderBubble inserts them one by one
}
// the answer as a list of blocks rather than one string: while it streams, only the last block can change, so
// the page writes the earlier ones once and updates the last one in place (see renderBubble)
function markdownBlocks(text) {
  const out = [];
  let rest = text;
  for (;;) {
    const m = rest.match(/(^|\n)```([^\n`]*)\n/);
    if (!m) { out.push(...blocks(rest)); break; }
    out.push(...blocks(rest.slice(0, m.index)));
    rest = rest.slice(m.index + m[0].length);
    const end = rest.match(/(^|\n)```[ \t]*(\n|$)/);
    // still streaming: there is no closer yet.  One trailing newline is dropped so an open block's HTML is byte
    // for byte what it will be the frame the closer lands - otherwise the last block "changes" at that moment
    // and is rebuilt, and the scroll position of anyone reading inside it goes with it
    if (!end) { out.push(codeBlock(m[2].trim(), rest.replace(/\n$/, ""))); break; }
    const body = rest.slice(0, end.index);              // a finished block: this one can be shown, not just read
    out.push(codeBlock(m[2].trim(), body, isLiveHtml(m[2].trim(), body)));
    rest = rest.slice(end.index + end[0].length);
  }
  return out;
}
// the same thing as one string.  renderBubble() does not use it - it inserts the blocks one by one so the
// settled ones keep their elements - but it is what anything else that wants the answer as HTML should call
function markdown(text) { return markdownBlocks(text).join(""); }

// ------------------------------------------------------------------ Chat
const DEFAULTS = {thinking: "high", temperature: 0.6, top_p: 0.95, top_k: 20, max: "", seed: "", show: "live", mdmine: true, mdtheirs: true, esp: true, mcp: true, mcpthink: false, attachments: true};
// Your own messages are formatted as markdown too (the human asked: they typed _Never_ and it came out
// literal).  A browser that has already saved the sampling block keeps whatever it chose - the default only
// covers a fresh one.
// "Show thinking" used to be four switches (show / openthink / opentools / autofold) that overlapped and
// half-contradicted each other.  They are one choice now - "folded" | "live" | "always" - and an old stored
// object still has them as booleans, so map it once on load rather than letting a saved true/false decide
// how the drawer looks.  The old default (thinking open while it streams, calls closed) had no name; it
// becomes the new default, "live".
const SHOWS = ["folded", "live", "always"];
function migrateShow(s) {
  if (SHOWS.includes(s.show)) return s;
  const out = {...s};
  out.show = s.autofold === true ? "live"                                  // the fold switch from earlier today
           : (s.openthink === true || s.opentools === true) ? "always"     // either "keep ... open" switch
           : s.show === false ? "folded"                                   // "Show thinking" off
           : DEFAULTS.show;                                                // the old default
  for (const k of ["openthink", "opentools", "autofold"]) delete out[k];
  return out;
}
// PORT (upstream #6680): "leave sampling alone" - a browser whose temperature/top_p/top_k are still the ones
// the page shipped with is not a user who chose them, so sharedDefaults sends no sampling block for them and
// the model's own defaults win.  OLD_DEFAULT_TEMPERATURE is the value earlier builds used, kept so someone who
// never touched the slider is still read as untouched after the default moves.
const OLD_DEFAULT_TEMPERATURE = 0.6;
function samplingUntouched(s) {
  const t = +s.temperature;
  return (t === DEFAULTS.temperature || t === OLD_DEFAULT_TEMPERATURE) && +s.top_p === DEFAULTS.top_p && +s.top_k === DEFAULTS.top_k;
}
let settings = {...DEFAULTS, ...migrateShow(store.get("sampling", {}))};
let attachments = [];                 // {name, url}
// One turn per chat (todo #queue-other-chats): the server has always queued extra requests behind the running
// one, but the page had a single busy flag, so a turn in one chat stopped you sending in any other.  `turns`
// is the list - the server's FIFO takes them in that order - and `busy` is the one in the chat on screen,
// which is what the composer, the Stop button and the paint path care about.
let turns = [];
let busy = null;                      // turns.find(t => t.chatId === chatId): the open chat's own turn
const turnIn = (id) => turns.find((t) => t.chatId === id) || null;
function rebindBusy() { busy = turnIn(chatId); }

// ------------------------------------------------------------------ the chat list (this browser only, opt-in)
// "strata.history" is the switch and it is off by default: with it off the page keeps one chat under
// "strata.chat" exactly as before. With it on the conversations live in IndexedDB (database "strata", store
// "chats", one record per chat), because a conversation can be several megabytes and localStorage is capped at
// about 5 MB for the whole page. The small keys - the switch and which chat is open - stay in localStorage. A
// browser that only had "strata.chat" gets it as the first record.
const TITLE_MAX = 60;
const node = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls;
  if (text != null) n.textContent = text; return n; };

// ------------------------------------------------------------------ the system prompt (todo #system-prompt)
// Words in double braces are filled in ONCE, when a chat starts, and the result is stored with that chat.
// They are not re-read live on purpose: the system turn is the first thing in the prompt, and the engine
// reuses a prompt only while it starts with exactly the tokens it already holds - so a date that changes
// mid-conversation, or a GPU name that goes missing on a poll, would make the chat read its whole history
// again without anyone asking. A chat with no system prompt sends nothing extra: the default path is untouched.
// {{host}} was dropped 2026-11-22 at the owner's call: it was location.hostname of the PAGE, which is
// "localhost" or "192.168.1.20" for the same PC and says nothing about the machine the model acts on.
// {{context}} stays resolvable - a prompt saved with it must not start leaking braces into the request - but it
// is no longer offered: a window size is a number the model cannot verify and rarely acts on.
const SYS_VARS = [
  {name: "date", get: () => new Date().toLocaleDateString([], {year: "numeric", month: "long", day: "numeric"})},
  {name: "time", get: () => new Date().toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"})},
  {name: "model", get: () => health.model || ""},
  {name: "max_context", get: () => (health.max_context ? fmt(health.max_context) : ""), hidden: true},
  // the old name, kept resolvable so a prompt saved before the rename cannot start leaking braces into the
  // request.  It is not offered: a window size is a fact about the run config, not about the conversation.
  {name: "context", get: () => (health.max_context ? fmt(health.max_context) : ""), hidden: true},
  {name: "gpu", get: () => (lastMetrics && lastMetrics.hardware_static || {}).gpu_name || ""},
  {name: "vram", get: () => gib((lastMetrics && lastMetrics.hardware || {}).gpu_mem_total)},
  {name: "ram", get: () => gib((lastMetrics && lastMetrics.hardware || {}).ram_total)},
  {name: "cpu", get: () => (lastMetrics && lastMetrics.hardware_static || {}).cpu_name || ""},
];
const gib = (n) => n ? `${Math.round(n / 2**30)} GB` : "";
const sysMissing = (t) => (String(t).match(/\{\{\s*([a-z_]+)\s*\}\}/g) || [])
  .map((m) => m.replace(/[{}\s]/g, "")).filter((n) => !SYS_VARS.some((v) => v.name === n));
// The vars that need the server's hardware answer are not in the Chat tab's lite poll, and asking for them
// every page load would be traffic nobody uses - so it is asked for once, and only when the saved prompt
// actually names one.
let sysHwAsked = false;
function sysNeedHw(t) { return /\{\{\s*(gpu|vram|ram|cpu)\s*\}\}/.test(String(t)); }
function sysFetchHw() {
  if (sysHwAsked) return;
  sysHwAsked = true;
  fetch("metrics?lite=1&hw=1", {headers: headers()})
    .then((r) => (r.ok ? r.json() : null))
    .then((m) => { if (m) { lastMetrics = {...(lastMetrics || {}), ...m}; renderLite(m); } })
    .catch(() => {});                                  // no answer: the words resolve to "unknown"
}
function resolveSys(t) {
  return String(t).replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (all, name) => {
    const v = SYS_VARS.find((x) => x.name === name);
    if (!v) return all;                                // a name we do not know stays as written: silently
    const val = v.get();                               // dropping it would hide a typo in the prompt itself
    return val || "unknown";
  });
}

function newChat() {
  const c = {id: `c${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`,
             title: "", time: Date.now(), messages: []};
  const t = store.get("sysdefault", "");               // the prompt this browser starts new chats with
  if (String(t).trim()) c.sys = resolveSys(t);         // absent when empty, so old records and old prompts match
  return c;
}
// a message's own id (todo #edit-posts): editing/deleting a post needs stable identity, not array position,
// which shifts under concurrency (item multi-tab-sync).  It is identity only - the prompt replay
// (apiMessages/assistantMessages) never sends it, so the engine's cached prefix is untouched.
const mid = () => `m${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
// the name in the list: what the user called it, else the first line of their first question
function chatTitle(c) {
  if (c.title) return c.title;
  const first = (c.messages.find((m) => m.role === "user") || {}).text || "";
  return first.split("\n")[0].trim().slice(0, TITLE_MAX) || "New chat";
}

// A tool block's open/closed click is display state, not conversation, and it used to be saved with the chat -
// which is why one tap pinned a call open through every reload after it.  cleanMessages drops it on the way
// out; this drops it on the way in, for records an older page already wrote.  Only the tool's open field is
// touched: a very old record that still carries a picture's data URL is left exactly as it is.
const dropToolOpen = (list) => list.map((m) => (m && m.tools ? {...m, tools: m.tools.map((t) => ({...t, open: undefined}))} : m));
// The IndexedDB record keeps the image data URL and the file text, so a reloaded post can still show and open
// its attachments (todo #store-full-attachments).  There used to be a second path that stripped them for the
// localStorage single chat, which is capped around 5 MB; that mode is gone (todo #drop-single-chat), so there is
// one rule and it keeps the bytes.
const cleanMessages = (list) => list.map((m) => ({...m,
    images: (m.images || []).map((i) => ({name: i.name, url: i.url})),
    files: (m.files || []).map((f) => ({name: f.name, text: f.text})),
    tools: (m.tools || []).map((t) => ({...t, open: undefined}))}));
const cleanChat = (c) => ({...c, messages: cleanMessages(c.messages)});

// the conversations this browser keeps.  There used to be a switch here, with "off" being the old page: one
// chat in localStorage, "New chat" clearing it.  The switch is gone (todo #drop-single-chat) - the list is the
// page now, and a browser that still holds the old "strata.chat" key gets it as the first record (openHistory).
// A browser that refuses IndexedDB (private mode) keeps working with the list in memory and says so.
// The conversations this browser keeps.  There used to be a switch here, with "off" being the old page: one
// chat in localStorage, "New chat" clearing it.  The switch is gone (todo #drop-single-chat) - the list IS the
// page now, and a browser that still holds the old "strata.chat" key gets it as the first record (openHistory).
// A browser that refuses IndexedDB (private mode) keeps working with the list in memory and says so.
let chats = [], chat = null, chatId = "", db = null;
let messages = [];                        // the open chat's messages
let sidebarQuery = "", sidebarOpen = true, storageWarned = false;

// the composer's text is kept per conversation: switching chats swaps it, and a reload finds it back.
// A chat that has no messages yet is keyed as "blank" instead of by its id: newChat() invents a fresh id on
// every page load and blank chats are never written to the store, so an id-keyed draft would be orphaned by a
// reload - and persisting blank chats just to keep an id stable would fill the list with empty chats. One blank
// draft is the right amount, because one blank chat is as good as another (startChat reuses the one it has).
const draftKeyOf = (id, blank) => "draft." + (blank ? "blank" : id);
const draftKey = () => draftKeyOf(chatId, !messages.length);
function saveDraft() { store.set(draftKey(), $("input").value); }
function loadDraft() { const t = store.get(draftKey(), ""); if ($("input").value !== t) { $("input").value = t; autosize(); } }

function warnStorage(text) {
  if (storageWarned) return;
  storageWarned = true;
  toast("warn", "Chat list not saved", text, 6000);
}
function openDb() {
  return new Promise((resolve) => {
    let r;
    try { r = indexedDB.open("strata", 1); } catch (e) { resolve(null); return; }      // private mode: memory only
    r.onupgradeneeded = () => { const d = r.result;
      if (!d.objectStoreNames.contains("chats")) d.createObjectStore("chats", {keyPath: "id"}); };
    // a database already at version 1 does not run onupgradeneeded, so the store may not be there
    r.onsuccess = () => resolve(r.result.objectStoreNames.contains("chats") ? r.result : null);
    r.onerror = () => resolve(null);
    r.onblocked = () => resolve(null);           // another tab holds an older version of the database
  });
}
// ------------------------------------------------------------------ the other tabs (todo #multi-tab-sync)
// Two tabs are two apps over one IndexedDB, and every save writes the WHOLE chat - so today the tab that
// saves last silently overwrites the other's work. This is the cheap half of the fix: say what changed, and
// let the other tab re-read it before it writes. The stream itself cannot be shared - an in-flight answer
// belongs to one tab's fetch and AbortController - and that is item keep-generating, not this.
const TAB_ID = Math.random().toString(36).slice(2);
const chan = (typeof BroadcastChannel === "function") ? new BroadcastChannel("strata") : null;
// chat id -> when it was deleted, seen here or announced by another tab. Without it, a tab that still holds a
// deleted chat writes it back on its next save - the other half of the clobber.
const tombstones = new Map();
const TOMBSTONE_MS = 10 * 60 * 1000;
function tell(kind, id, extra) {
  if (!chan) return;
  try { chan.postMessage({kind, id, tab: TAB_ID, at: Date.now(), ...(extra || {})}); }
  catch (e) { /* a closed channel changes nothing */ }
}
function tombstoned(id) {
  const at = tombstones.get(id);
  if (!at) return false;
  if (Date.now() - at > TOMBSTONE_MS) { tombstones.delete(id); return false; }
  return true;
}
function readChat(id) {
  return new Promise((resolve) => {
    if (!db) return resolve(null);
    let req, t;
    try {
      t = db.transaction("chats", "readonly");
      req = t.objectStore("chats").get(id);
    } catch (e) { return resolve(null); }          // the connection is closed: nothing to read
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => resolve(null);
    t.onabort = () => resolve(null);
  });
}
// Take another tab's version of a chat, unless this tab is the one working on it: a live turn means local is
// ahead, because the other tab cannot see the stream and overwriting here would lose the answer being written.
async function adoptRemote(id, restored) {
  if (!db || turnIn(id) || activeEdit) return;     // never pull an open edit box away
  if (restored) tombstones.delete(id);             // an Undo elsewhere: the chat is back on purpose
  else if (tombstoned(id)) return;
  const rec = await readChat(id);
  if (!rec) return;
  const i = chats.findIndex((c) => c.id === id);
  if (i >= 0) chats[i] = rec; else chats.push(rec);
  if (id === chatId) { chat = rec; chatId = rec.id; messages = rec.messages; renderChat(); }
  else renderSidebar();
}
function dropLocalChat(id) {
  const i = chats.findIndex((c) => c.id === id);
  if (i >= 0) chats.splice(i, 1);
  if (id === chatId) { const next = chats[0] || newChat(); if (!chats.includes(next)) chats.push(next); showChat(next); }
  renderSidebar();
}
if (chan) chan.onmessage = (e) => {
  // "chat" covers created, renamed and edited - every one of those goes through writeChat, and adoptRemote
  // adds a record this tab has never seen. A delete is its own message because the record is gone by the time
  // anyone asks for it.
  const m = (e && e.data) || {};
  if (m.kind === "deleted") { tombstones.set(m.id, m.at || Date.now()); dropLocalChat(m.id); return; }
  if (m.kind === "chat") adoptRemote(m.id, m.restored === true);
};

function allChats() {
  return new Promise((resolve) => {
    // the result is on the request, not on the store: reading it at oncomplete gives nothing
    let req;
    try {
      const t = db.transaction("chats", "readonly");
      req = t.objectStore("chats").getAll();
      req.transaction.onabort = () => resolve([]);
    } catch (e) { return resolve([]); }            // the connection is closed: an empty list, and the page goes on
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => resolve([]);
  });
}
// a request that fails because the storage is full aborts the transaction, so it fires abort rather than error
function onQuota(t) {
  const warn = () => warnStorage(t.error && t.error.name === "QuotaExceededError"
    ? "This browser cannot keep more; the chats on the screen are still there."
    : "The chat list could not be saved; the chats on the screen are still there.");   // a transaction also aborts on a bad record or an I/O error
  t.onerror = warn; t.onabort = warn;
}
// one record per chat: rewriting the whole list for one message is wasteful when a chat is megabytes.
// Another tab's writes do not show up here until that page is reloaded - there is no event for them.
// The transaction call itself is inside the try: a browser that has closed the connection (another tab deleting
// the database, a mobile page evicted in the background) throws here, and that throw used to escape the caller -
// startTurn's milestone write, and so a turn that was otherwise fine.  onQuota catches what IndexedDB reports;
// this catches what it refuses outright.  Nothing is lost by it: the chat is still in memory, and warnStorage
// says the save did not happen.
function writeChat(c, restored) {                  // the record only; the caller renders the list once
  if (!db) return;
  if (tombstoned(c.id) && !restored) return;       // deleted in another tab: this one must not bring it back
  if (restored) tombstones.delete(c.id);           // an Undo is a deliberate act, not a stale tab writing
  c.rev = (c.rev || 0) + 1;                        // a counter another tab can compare against (item multi-tab-sync)
  try {
    const t = db.transaction("chats", "readwrite");
    t.objectStore("chats").put(cleanChat(c));
    onQuota(t);
  } catch (e) {
    warnStorage("The chat list could not be saved; the chats on the screen are still there.");
    return;
  }
  tell("chat", c.id, restored ? {restored: true} : null);
}
function dropRecord(c) {
  if (!db) return;
  tombstones.set(c.id, Date.now());
  try {
    const t = db.transaction("chats", "readwrite");
    t.objectStore("chats").delete(c.id);
    onQuota(t);
  } catch (e) {
    warnStorage("The chat list could not be saved; the chats on the screen are still there.");
    return;
  }
  tell("deleted", c.id);
}
function putChat(c) { writeChat(c); renderSidebar(); }   // memory only: the change still has to show
function dropChat(c) { dropRecord(c); renderSidebar(); }

// ---- chat settings: import / export / delete conversations (todo #import-export) ----
// cheap size estimate (sum of string lengths) - NOT JSON.stringify, which is ruinous when a picker lists
// hundreds of large chats (some 11 MB) and froze the import list (todo #import-export).
const chatSize = (c) => (c.messages || []).reduce((s, m) => s
  + (m.text || "").length + (m.reasoning || "").length
  + (m.images || []).reduce((a, i) => a + (i.url || "").length, 0)
  + (m.files || []).reduce((a, f) => a + (f.text || "").length, 0)
  + (m.tools || []).reduce((a, t) => a + (t.result || "").length
      + (t.images || []).reduce((b, p) => b + (p.url || "").length, 0), 0), 0);
const chatAttCount = (c) => (c.messages || []).reduce((s, m) => s + (m.images || []).length + (m.files || []).length, 0);
function downloadBlob(name, blob) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
function downloadText(name, text) { downloadBlob(name, new Blob([text], {type: "application/x-ndjson"})); }
// build a zip (STORE, no compression - a valid zip, simple and dependency-free) from {name, text} entries.
function crc32(bytes) {
  const t = crc32.t || (crc32.t = (() => { const a = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; a[n] = c >>> 0; } return a; })());
  let c = 0xFFFFFFFF; for (const b of bytes) c = t[(c ^ b) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0;
}
function zipTexts(files) {
  const td = new TextEncoder(); let offset = 0; const parts = [], centrals = [];
  for (const f of files) {
    const name = td.encode(f.name), data = td.encode(f.text), crc = crc32(data);
    const lh = new Uint8Array(30 + name.length); const v = new DataView(lh.buffer);
    v.setUint32(0, 0x04034b50, true); v.setUint16(4, 20, true); v.setUint16(8, 0, true);
    v.setUint32(14, crc, true); v.setUint32(18, data.length, true); v.setUint32(22, data.length, true); v.setUint16(26, name.length, true);
    lh.set(name, 30); parts.push(lh, data);
    const cd = new Uint8Array(46 + name.length); const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(10, 0, true);
    cv.setUint32(16, crc, true); cv.setUint32(20, data.length, true); cv.setUint32(24, data.length, true); cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true); cd.set(name, 46); centrals.push(cd);
    offset += lh.length + data.length;
  }
  const cdStart = offset; let cdSize = 0; for (const c of centrals) cdSize += c.length;
  const eocd = new Uint8Array(22); const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, files.length, true); ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true); ev.setUint32(16, cdStart, true);
  const out = new Uint8Array(cdStart + cdSize + 22); let p = 0;
  for (const part of [...parts, ...centrals, eocd]) { out.set(part, p); p += part.length; }
  return out.buffer;
}
// one chat -> one JSONL line: a llama.cpp-readable `messages` array (OpenAI shape) plus a `strata` block that
// keeps what llama.cpp drops (ids, time, reasoning, tool rounds with at/rat, files, usage) for a lossless round-trip.
function chatToJsonl(c) {
  const messages = c.messages.map((m) => {
    if (m.role === "user") {
      const imgs = (m.images || []).filter((i) => i.url);
      return {role: "user", content: imgs.length ? [{type: "text", text: m.text || ""},
        ...imgs.map((i) => ({type: "image_url", image_url: {url: i.url}}))] : (m.text || "")};
    }
    return {role: "assistant", content: m.text || ""};
  });
  return JSON.stringify({title: chatTitle(c), time: c.time, messages,
    strata: {id: c.id, messages: c.messages.map((m) => ({id: m.id, role: m.role, time: m.time,
      reasoning: m.reasoning, tools: m.tools, images: m.images, files: m.files, usage: m.usage}))}});
}
const stripAtt = (c) => ({...c, messages: (c.messages || []).map((m) => ({...m, images: [], files: []}))});
function exportChatsJsonl(list, withAtt = true, zip = false) {
  if (!list.length) { toast("info", "Nothing selected"); return; }
  const stamp = new Date().toISOString().slice(0, 10);
  if (zip) {
    const files = list.map((c, i) => ({name: `${stamp}_${i + 1}_${safeFileName(chatTitle(c)) || "chat"}.jsonl`, text: chatToJsonl(withAtt ? c : stripAtt(c)) + "\n"}));
    downloadBlob(`strata-chats-${stamp}.zip`, new Blob([zipTexts(files)], {type: "application/zip"}));
  } else {
    downloadText(`strata-chats-${stamp}.jsonl`, list.map((c) => chatToJsonl(withAtt ? c : stripAtt(c))).join("\n") + "\n");
  }
  toast("success", "Exported", `${list.length} conversation${list.length > 1 ? "s" : ""}`);
}
// parse llama.cpp JSONL (one chat per line, `messages` in OpenAI shape). If a `strata` block is present, restore
// full fidelity (ids, thinking, tool rounds, files); otherwise import the plain messages (thinking/tools lost).
function parseChatsJsonl(text) {
  const out = [];
  for (const line of String(text || "").split("\n")) {
    const s = line.trim(); if (!s) continue;
    let obj; try { obj = JSON.parse(s); } catch (e) { continue; }
    const msgs = obj.messages || [];
    const sm = (obj.strata && obj.strata.messages) || [];
    const messages = msgs.map((m, i) => {
      const extra = sm[i] || {};
      const base = {id: extra.id || mid(), role: m.role === "user" ? "user" : "assistant",
                    time: extra.time || obj.time || Date.now(), images: extra.images || [], files: extra.files || [],
                    reasoning: extra.reasoning || "", tools: extra.tools || [], usage: extra.usage};
      if (m.role === "user") {
        base.text = typeof m.content === "string" ? m.content
          : (Array.isArray(m.content) ? m.content.filter((p) => p.type === "text").map((p) => p.text).join("") : "");
        if (!base.images.length && Array.isArray(m.content))
          base.images = m.content.filter((p) => p.type === "image_url").map((p) => ({name: "image", url: p.image_url && p.image_url.url}));
      } else base.text = typeof m.content === "string" ? m.content : "";
      return base;
    });
    out.push({id: (obj.strata && obj.strata.id) || newChat().id, title: obj.title || "",
              time: obj.time || Date.now(), messages});
  }
  return out;
}
function importChats(list, withAtt = true) {
  if (!list.length) { toast("info", "Nothing selected"); return; }
  for (const c of list) { const fresh = {...c, id: newChat().id};
    if (!withAtt) for (const m of fresh.messages || []) { m.images = []; m.files = []; }
    chats.push(fresh); writeChat(fresh); }
  renderSidebar();
  toast("success", "Imported", `${list.length} conversation${list.length > 1 ? "s" : ""}`);
}
function deleteChatsConfirmed(list) {
  if (!list.length) { toast("info", "Nothing selected"); return; }
  if (!confirm(`Delete ${list.length} conversation${list.length > 1 ? "s" : ""}? This cannot be undone.`)) return;
  for (const c of list) {
    if (turnIn(c.id)) continue;                      // never delete a chat that owns a live turn
    const i = chats.indexOf(c); if (i >= 0) chats.splice(i, 1); dropRecord(c);
  }
  if (!chats.some((c) => c.id === chatId)) { const next = chats[0] || newChat(); if (!chats.includes(next)) chats.push(next); showChat(next); }
  renderSidebar();
  toast("success", "Deleted", `${list.length} conversation${list.length > 1 ? "s" : ""}`);
}
// ---- llama.cpp imports (todo #import-export). Three shapes: our own JSONL, the OLD llama.cpp export (a JSON
// array of {conv, messages} with a message tree), and the NEW export (a zip of per-conversation .jsonl, each a
// session header + message-tree lines). Tool rounds are rebuilt into Strata assistant turns with at/rat offsets
// so the next request replays correctly; thinking comes from reasoningContent when present.
function parseLlamaJsonl(text) {
  const lines = String(text || "").split("\n").map((l) => l.trim()).filter(Boolean);
  let session = null; const msgs = [];
  for (const l of lines) {
    let o; try { o = JSON.parse(l); } catch (e) { continue; }
    if (o.type === "session") session = o;
    else if (o.type === "message" && o.message) msgs.push(o.message);
    else if (o.messages) { const c = parseChatsJsonl(l); if (c.length) return c; }   // our own JSONL line
  }
  if (!msgs.length) return [];
  const byId = new Map(); msgs.forEach((m) => byId.set(m.id, m));
  const out = [];
  const branches = (session && session.currNode && byId.has(session.currNode)) ? [session.currNode] : [...byId.keys()];
  for (const leaf of branches) {
    const path = []; let cur = byId.get(leaf), guard = 0;
    while (cur && guard++ < 20000) { path.push(cur); cur = cur.parent ? byId.get(cur.parent) : null; }
    path.reverse();
    const messages = []; let i = 0;
    while (i < path.length) {
      const m = path[i];
      if (m.role === "user") {
        const content = typeof m.content === "string" ? m.content
          : (Array.isArray(m.content) ? m.content.filter((p) => p.type === "text").map((p) => p.text).join("") : "");
        const images = Array.isArray(m.content) ? m.content.filter((p) => p.type === "image_url").map((p) => ({name: "image", url: (p.image_url || {}).url})) : [];
        const files = [];
        for (const ex of (m.extra || [])) {   // llama.cpp attachments: {type:TEXT|IMAGE, name, size, content|base64Url}
          const ty = String(ex.type || "").toUpperCase();
          if (ty === "IMAGE") images.push({name: ex.name || "image", url: ex.base64Url || ex.content || ""});
          else if (ty === "TEXT") files.push({name: ex.name || "file", text: ex.content || ""});
        }
        messages.push({id: mid(), role: "user", text: content, images, files, time: m.timestamp || Date.now()});
        i++;
      } else if (m.role === "assistant") {
        const tools = []; let text = "", reasoning = "";
        let j = i;
        while (j < path.length && (path[j].role === "assistant" || path[j].role === "tool")) {
          const a = path[j];
          if (a.role === "assistant") {
            if (a.reasoningContent) reasoning += (reasoning ? "\n\n" : "") + a.reasoningContent;
            const at = text.length, rat = reasoning.length;
            text += (text ? "\n\n" : "") + (a.content || "");
            for (const tc of (a.toolCalls || [])) {
              let args = {}; try { args = JSON.parse(tc.function && tc.function.arguments || "{}"); } catch (e) {}
              tools.push({id: tc.id, name: (tc.function || {}).name || tc.name || "tool", server: "imported", tool: (tc.function || {}).name || tc.name || "tool",
                          arguments: args, round: tools.length, state: "done", at, rat, result: "", ok: true});
            }
            j++;
            while (j < path.length && path[j].role === "tool") {
              const tr = path[j], call = tools.find((t) => t.id === tr.toolCallId);
              if (call) call.result = typeof tr.content === "string" ? tr.content : JSON.stringify(tr.content);
              j++;
            }
          } else { j++; }   // stray tool result with no preceding assistant in this window
        }
        if (tools.length) messages.push({id: mid(), role: "assistant", text, reasoning, tools, time: m.timestamp || Date.now()});
        else if (text || reasoning) messages.push({id: mid(), role: "assistant", text, reasoning, tools: [], time: m.timestamp || Date.now()});
        i = j;
      } else i++;   // system / root
    }
    if (messages.length) out.push({id: newChat().id, title: (session && session.name) || "", time: (session && session.lastModified) || Date.now(), messages});
  }
  return out;
}
// minimal zip reader for the entries we need (stored or raw-deflate), inflated with the browser's DecompressionStream.
async function unzipEntries(buf) {
  const dv = new DataView(buf), u8 = new Uint8Array(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= 0 && i > buf.byteLength - 66000; i--) { if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; } }
  if (eocd < 0) return [];
  const count = dv.getUint16(eocd + 10, true); let off = dv.getUint32(eocd + 16, true);
  const td = new TextDecoder(), files = [];
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(off, true) !== 0x02014b50) break;
    const method = dv.getUint16(off + 10, true), csize = dv.getUint32(off + 20, true);
    const nlen = dv.getUint16(off + 28, true), elen = dv.getUint16(off + 30, true), clen = dv.getUint16(off + 32, true);
    const lho = dv.getUint32(off + 42, true);
    const name = td.decode(u8.subarray(off + 46, off + 46 + nlen));
    const lnlen = dv.getUint16(lho + 26, true), lelen = dv.getUint16(lho + 28, true);
    const dstart = lho + 30 + lnlen + lelen;
    const raw = u8.subarray(dstart, dstart + csize);
    let bytes;
    if (method === 0) bytes = raw;
    else if (method === 8) bytes = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer());
    if (bytes) files.push({name, text: td.decode(bytes)});
    off += 46 + nlen + elen + clen;
  }
  return files;
}
// parse any supported import: a zip (new llama.cpp), a JSON array (old llama.cpp), or JSONL (new or ours).
async function parseImport(textOrBuf) {
  if (textOrBuf instanceof ArrayBuffer) {
    const u8 = new Uint8Array(textOrBuf);
    if (u8[0] === 0x50 && u8[1] === 0x4b) { const all = []; for (const f of await unzipEntries(textOrBuf)) all.push(...parseLlamaJsonl(f.text)); return all; }
    textOrBuf = new TextDecoder().decode(u8);
  }
  const t = String(textOrBuf || "").trim();
  if (t[0] === "[") { try { const arr = JSON.parse(t); return parseLlamaArray(arr); } catch (e) {} }
  return parseLlamaJsonl(t);
}
// old llama.cpp export: [{conv:{name,lastModified,currNode}, messages:[...tree...]}]
function parseLlamaArray(arr) {
  const out = [];
  for (const e of (Array.isArray(arr) ? arr : [])) {
    const conv = e.conv || {}, msgs = e.messages || [];
    const byId = new Map(); msgs.forEach((m) => byId.set(m.id, m));
    const leaf = conv.currNode && byId.has(conv.currNode) ? conv.currNode : (msgs.length ? msgs[msgs.length - 1].id : null);
    const path = []; let cur = leaf ? byId.get(leaf) : null, guard = 0;
    while (cur && guard++ < 20000) { path.push(cur); cur = cur.parent ? byId.get(cur.parent) : null; }
    path.reverse();
    const fake = JSON.stringify({type: "session", name: conv.name, lastModified: conv.lastModified, currNode: leaf}) + "\n"
      + path.map((m) => JSON.stringify({type: "message", message: m})).join("\n");
    out.push(...parseLlamaJsonl(fake));
  }
  return out;
}
function importChatsFlow(onRun) {
  const inp = document.createElement("input"); inp.type = "file"; inp.accept = ".zip,.jsonl,.json,application/json";
  inp.onchange = async () => {
    const f = inp.files && inp.files[0]; if (!f) return;
    const r = new FileReader();
    r.onload = async () => {
      let parsed = []; try { parsed = await parseImport(r.result); } catch (e) {}
      if (!parsed.length) { toast("warn", "Nothing to import", "No chats found (expected a llama.cpp export: a .zip of .jsonl, a .jsonl, or the older .json)."); return; }
      openChatPicker({title: "Import conversations", verb: "Import", list: parsed, onBack: openChatSettings,
        toggles: [ATT_TOGGLES()], onRun});
    };
    r.readAsArrayBuffer(/\.(zip)$/i.test(f.name) ? f : f);
  };
  inp.click();
}
// the shared "Enable attachments" toggle definition, used by the Export and Import pickers
function ATT_TOGGLES() {
  return {id: "att", label: "Enable attachments", def: settings.attachments !== false,
          onChange: (on) => { settings.attachments = on; store.set("sampling", settings); updateAttachEnabled(); }};
}
// a shared picker: one checkbox per chat (default on), a name filter, a date range (from-only = everything on or
// after; to-only = everything on or before), All/None acting on the VISIBLE rows, and an action that applies to
// every CHECKED chat even if the current filter hides it.
function openChatPicker({title, verb, danger, list, onRun, onBack, toggles}) {
  closeSettingsModal();
  const items = list || chats;
  const idOf = (c) => c.id;
  const checked = new Map(); items.forEach((c) => checked.set(idOf(c), true));
  const togState = new Map(); (toggles || []).forEach((t) => togState.set(t.id, t.def !== false));
  const back = node("div", "att-viewer");
  back.onclick = (e) => { if (e.target === back) closeSettingsModal(); };
  const panel = node("div", "att-viewer__panel chat-picker");
  const head = node("div", "chat-picker__head");
  if (onBack) { const bk = node("button", "st-btn st-btn--icon chat-picker__back", ""); bk.type = "button"; bk.title = "Back"; bk.setAttribute("aria-label", "Back"); bk.innerHTML = icon("chevron", "st-icon st-icon--sm"); bk.onclick = onBack; head.appendChild(bk); }
  head.appendChild(node("h3", "msg-del__title", title || `${verb} conversations`));
  panel.appendChild(head);
  const controls = node("div", "chat-picker__controls");
  const filter = document.createElement("input"); filter.type = "search"; filter.placeholder = "Filter by name"; filter.className = "st-input";
  const from = document.createElement("input"); from.type = "date"; from.title = "From date (inclusive)";
  const to = document.createElement("input"); to.type = "date"; to.title = "To date (inclusive)";
  const allBtn = node("button", "st-btn st-btn--secondary", "All"); allBtn.type = "button";
  const noneBtn = node("button", "st-btn st-btn--secondary", "None"); noneBtn.type = "button";
  controls.append(filter, from, to);
  const row2 = node("div", "chat-picker__row2"); row2.append(allBtn, noneBtn); controls.appendChild(row2);
  panel.appendChild(controls);
  const listBox = node("div", "chat-picker__list"); panel.appendChild(listBox);
  const visible = () => {
    const q = (filter.value || "").toLowerCase();
    const f = from.value ? new Date(from.value + "T00:00:00").getTime() : null;
    const t = to.value ? new Date(to.value + "T23:59:59").getTime() : null;
    return items.filter((c) => {
      if (q && !chatTitle(c).toLowerCase().includes(q)) return false;
      const tm = c.time || 0;
      if (f != null && tm < f) return false;
      if (t != null && tm > t) return false;
      return true;
    });
  };
  const render = () => {
    listBox.innerHTML = "";
    for (const c of visible()) {
      const row = node("label", "chat-picker__row");
      const cb = document.createElement("input"); cb.type = "checkbox"; cb.checked = checked.get(idOf(c)) !== false;
      cb.onchange = () => checked.set(idOf(c), cb.checked);
      row.appendChild(cb);
      row.appendChild(node("span", "chat-picker__name", chatTitle(c)));
      const att = chatAttCount(c);
      row.appendChild(node("span", "chat-picker__meta", `${kfmt(chatSize(c))}B${att ? ` · ${att} attachment${att > 1 ? "s" : ""}` : ""}`));
      listBox.appendChild(row);
    }
  };
  allBtn.onclick = () => { visible().forEach((c) => checked.set(idOf(c), true)); render(); };
  noneBtn.onclick = () => { visible().forEach((c) => checked.set(idOf(c), false)); render(); };
  filter.addEventListener("input", render); from.addEventListener("change", render); to.addEventListener("change", render);
  const togBox = node("div", "chat-picker__toggles");
  for (const t of (toggles || [])) {
    const row = node("label", "toggle-row");
    row.appendChild(node("span", "", t.label));
    const sw = document.createElement("button"); sw.className = "st-toggle"; sw.setAttribute("role", "switch");
    sw.setAttribute("aria-checked", String(togState.get(t.id))); sw.setAttribute("aria-label", t.label);
    sw.onclick = () => { const nv = !togState.get(t.id); togState.set(t.id, nv); sw.setAttribute("aria-checked", String(nv)); if (t.onChange) t.onChange(nv); };
    row.appendChild(sw); togBox.appendChild(row);
  }
  panel.appendChild(togBox);
  const bar = node("div", "msg-edit__bar");
  const bk = node("button", "st-btn st-btn--secondary", "Back"); bk.type = "button"; bk.onclick = onBack || closeSettingsModal;
  const go = node("button", "st-btn st-btn--primary" + (danger ? " danger" : ""), verb); go.type = "button";
  go.onclick = () => { const sel = items.filter((c) => checked.get(idOf(c)) !== false); closeSettingsModal(); onRun(sel, togState); };
  bar.append(bk, go); panel.appendChild(bar);
  back.appendChild(panel); document.body.appendChild(back); settingsModal = back;
  render();
}
let settingsModal = null;
function closeSettingsModal() { if (settingsModal) settingsModal.remove(); settingsModal = null; }
// strip every attachment from the chosen chats (the messages stay) - the "Delete only attachments" action.
function deleteAttachmentsOnly(list) {
  if (!list.length) { toast("info", "Nothing selected"); return; }
  if (!confirm(`Remove attachments from ${list.length} conversation${list.length > 1 ? "s" : ""}? The chats themselves are kept.`)) return;
  let n = 0;
  for (const c of list) { for (const m of c.messages || []) { n += (m.images || []).length + (m.files || []).length; m.images = []; m.files = []; } writeChat(c); }
  renderSidebar(); renderChat();
  toast("success", "Attachments removed", `${n} attachment${n === 1 ? "" : "s"}`);
}
// reflect the global attachments toggle on the composer's attach button
function updateAttachEnabled() {
  const on = settings.attachments !== false, btn = $("attach-btn");
  if (!btn) return;
  btn.disabled = !on;
  btn.title = on ? (health.images ? "Attach a text file or a picture (or drop it here)" : "Attach a text file (or drop it here)")
                 : "Attachments are off (enable in Chat settings)";
}
function openChatSettings() {
  closeSettingsModal();
  const back = node("div", "att-viewer");
  back.onclick = (e) => { if (e.target === back) closeSettingsModal(); };
  const panel = node("div", "att-viewer__panel settings-modal");
  panel.appendChild(node("h3", "msg-del__title", "Chat settings"));
  const wrap = node("div", "settings-actions");
  const mk = (label, cls, fn) => { const b = node("button", "st-btn " + cls, label); b.type = "button"; b.onclick = fn; wrap.appendChild(b); };
  const go = (opts) => openChatPicker(Object.assign({onBack: openChatSettings}, opts));
  mk("Export conversations", "st-btn--secondary", () => go({verb: "Export",
    toggles: [ATT_TOGGLES(), {id: "zip", label: "Zip (one .jsonl per chat)", def: false}],
    onRun: (sel, t) => exportChatsJsonl(sel, t.get("att") !== false, t.get("zip"))}));
  mk("Import conversations", "st-btn--secondary", () => importChatsFlow((sel, t) => importChats(sel, t.get("att") !== false)));
  mk("Delete conversations", "st-btn--primary danger", () => go({verb: "Delete", danger: true,
    toggles: [{id: "attOnly", label: "Delete only attachments (keep the chats)", def: false}],
    onRun: (sel, t) => t.get("attOnly") ? deleteAttachmentsOnly(sel) : deleteChatsConfirmed(sel)}));
  panel.appendChild(wrap);
  back.appendChild(panel); document.body.appendChild(back); settingsModal = back;
}
$("sidebar-settings").onclick = openChatSettings;

// turning the switch on: the chat on the screen becomes the first record. Only when the switch is flipped in
// this session: on a page load the list is the list, so a fresh chat stays empty and "strata.chat" is read once,
// when the store is empty.
async function openHistory(fromScreen) {
  db = await openDb();
  chats = db ? await allChats() : [];
  // a tool block's open/closed click is display state, not conversation, and an older page saved it with the
  // chat (see dropToolOpen).  Stripped where the records arrive, in place: the array from getAll is ours.
  for (const c of chats) c.messages = dropToolOpen(c.messages || []);
  for (const c of chats) for (const q of (c.queue || [])) q.held = true;
  // a queued post that came back from the record waits for a click: firing on page load would spend tokens
  // nobody just asked for, and a reload is not a request to continue (the owner, 2026-11-22)
  // records written before message ids existed get one on load (identity only; never sent to the server)
  for (const c of chats) for (const m of c.messages) if (!m.id) m.id = mid();
  if (!chats.length) {
    const old = fromScreen ? messages : dropToolOpen(store.get("chat", []));   // the single chat from before the sidebar
    if (old.length) {
      const c = {...newChat(), messages: old, time: old[old.length - 1].time || Date.now()};
      chats = [c];
      if (db) putChat(c);                                   // the migrated chat is a record like the others
    }
  }
  chat = chats.find((c) => c.id === store.get("chatId", "")) || chats[0] || newChat();
  if (!chats.includes(chat)) chats.push(chat);
  chatId = chat.id;
  messages = chat.messages;
  if (!store.get(draftKey(), "")) saveDraft();      // text typed before the store opened belongs to this chat
  loadDraft();
  if (!db) warnStorage("This browser will not keep IndexedDB; the list lives in memory until the page is closed.");
}

function saveChat(c = chat) {
  // No timestamp here. saveChat runs at every milestone of a turn (todo #crash-recovers-last-turn), and the
  // sidebar sorts on time - so stamping here made two running chats leapfrog over each other several times a
  // turn. The stamp belongs to the moment you send (startTurn), not to the moment the model answers.
  putChat(c);                                       // the chat that owns the turn, which may not be the open one
}
function timeStr(t) { return new Date(t).toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"}); }

function groupName(t) {
  // calendar days, not a 24-hour count.  The old `Math.floor((Date.now() - t) / 86400000)` put a chat from
  // 23:59 yesterday in "Today" for the whole of today, and never said "Yesterday" until a chat was 24-48 hours
  // old.  Compare local midnights instead (timeStr shows local times, so the group must match the day the reader
  // sees); Math.round absorbs the 23/25-hour day a DST change makes.  A future timestamp (clock skew) is "Today".
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return "Older";        // a record with no/invalid time: there is no quarter to name
  const midnight = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((midnight(new Date()) - midnight(d)) / 86400000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days <= 7) return "Previous 7 days";
  if (days <= 30) return "Previous 30 days";
  // past 30 days the buckets are calendar quarters (todo #sidebar-quarter-groups), e.g. "2026 Q4", not one flat
  // "Older".  The list is already sorted newest-first and a heading is emitted only when the group changes, so
  // the quarters come out most-recent-first with no extra work.
  return `${d.getFullYear()} Q${Math.floor(d.getMonth() / 3) + 1}`;
}
// Which phase this row's turn is in (todo #sidebar-spinner-states), in the colours the pill and the Monitor
// already use for the same states: blue while the engine reads the prompt, green once tokens are arriving,
// grey while it waits on something outside the engine (an MCP call), amber while it waits behind another
// request.  live.state describes the engine, and this page runs one turn at a time, so it belongs to the chat
// that owns busy - unless the engine says it is idle under us, which means our request has not reached it.
const PHASE_OF = {reading: "read", generating: "gen", "running-tool": "wait", queued: "queue"};
const PHASE_TIP = {read: "reading the prompt", gen: "answering", wait: "waiting on a tool",
                   queue: "waiting behind another request"};
// Which of the page's turns the engine actually holds.  The server says, through live.conv (from the
// strata_conv each request carries): the FIFO is released between MCP rounds, so a second chat really can be
// running while the first is in a tool call - and "the first one sent" painted a running chat amber for the
// whole turn (the owner, 2026-11-22).  An older server sends no conv: fall back to the FIFO order, which is
// right until a tool opens the gap.
const atEngine = (t) => {
  const c = (lastMetrics && lastMetrics.live && lastMetrics.live.conv) || null;
  return c ? c === t.chatId : turns[0] === t;
};
function turnPhase() {
  const live = (lastMetrics && lastMetrics.live) || null;
  if (!live) return "gen";                       // nothing polled yet: the plain green spinner, as it was
  const p = PHASE_OF[live.state];
  if (p) return p;
  // the engine says idle under us.  That is amber only when something really is queued: between the rounds of
  // one MCP turn the engine also reports idle, and calling that "queued" would be a lie.
  return live.queued > 0 ? "queue" : "gen";
}
// What the gutter mark should say for this chat: a phase for a turn or a waiting queue, the unread dot, or
// nothing.  Extracted so a row can be updated in place - the mark is a real child node, not part of the row's
// innerHTML string, because a node that is thrown away and made again starts its spin from 0deg, and clicking
// a conversation was recreating every mark on the list (the owner, 2026-11-22).
function markFor(c) {
  const own = turnIn(c.id);
  const waiting = !own && queueWaiting(c);              // work pending behind a turn that ended
  const running = (own || waiting) && (c.id !== chatId || showSpin);
  const phase = running ? (own ? (atEngine(own) ? turnPhase() : "queue") : "queue") : "";
  if (phase) return {cls: `run ${phase}`, tip: PHASE_TIP[phase]};
  if (c.unread) return {cls: "new", tip: "unread reply"};
  return {cls: "", tip: ""};
}
function paintMark(row, c) {
  const want = markFor(c);
  const mark = (row.children ? [...row.children] : []).find((x) => (x.className || "").split(/\s+/).includes("chat-item__state"));
  if (!want.cls) { if (mark) mark.remove(); return; }
  if (!mark) {
    const n = node("span", `chat-item__state ${want.cls}`);
    n.setAttribute("title", want.tip);
    n.setAttribute("aria-hidden", "true");
    row.appendChild(n);
    return;
  }
  mark.className = `chat-item__state ${want.cls}`;   // the same node: the spin does not restart
  mark.setAttribute("title", want.tip);
}
function paintRow(row, c) {
  const t = chatTitle(c), drafted = !!String(store.get(draftKeyOf(c.id, !c.messages.length), "")).trim();
  const want = markFor(c);
  row.className = `chat-item${c.id === chatId ? " on" : ""}`;
  const btn = (row.children ? [...row.children] : []).find((x) => (x.className || "").split(/\s+/).includes("chat-item__title"));
  if (btn) {
    btn.className = `chat-item__title${drafted ? " draft" : ""}`;
    btn.textContent = t;
    btn.setAttribute("title", `${t}${want.tip ? ` (${want.tip})` : ""}${drafted ? " (has draft)" : ""}`);
  }
  paintMark(row, c);
}
function chatItem(c) {
  const t = chatTitle(c);
  const drafted = !!String(store.get(draftKeyOf(c.id, !c.messages.length), "")).trim();
  // Every part of the row is a node in its own right, not one innerHTML string: the list reuses rows between
  // renders so a mark's spin survives a re-render, and a string would have to be thrown away and re-parsed to
  // change anything (the owner: clicking a conversation restarted every spinner).
  // run and new sit in the row's left gutter, absolutely placed, so they cost no title width at all; a draft is
  // an asterisk on the name itself, because it belongs to the text rather than to what is happening to the
  // conversation.  A reply you have not read outranks a draft in the gutter: go read beats go type.
  const row = node("div", `chat-item${c.id === chatId ? " on" : ""}`);
  row.dataset.id = c.id;
  const btn = node("button", `chat-item__title${drafted ? " draft" : ""}`);
  btn.setAttribute("data-open-chat", "");
  btn.textContent = t;
  const more = node("button", "st-btn st-btn--icon chat-item__more", "⋮");
  more.setAttribute("data-chat-menu", "");
  more.setAttribute("aria-haspopup", "menu");
  more.setAttribute("aria-label", "Chat actions");
  more.setAttribute("title", "Chat actions");
  const acts = node("span", "chat-item__actions");
  acts.appendChild(more);
  row.append(btn, acts);
  paintMark(row, c);                                   // a node of its own, so it can be recoloured in place
  paintRow(row, c);                                    // and the title's tip carries the phase
  return row;
}
function renderSidebar() {
  // the search reads every chat's message text, so the whole store is in memory after the first load
  const q = sidebarQuery.trim().toLowerCase();
  const list = chats.filter((c) => !q || chatTitle(c).toLowerCase().includes(q) ||
                                   c.messages.some((m) => (m.text || "").toLowerCase().includes(q)))
                     .sort((a, b) => b.time - a.time);
  const box = $("sidebar-list");
  // the plan of nodes this render wants: a group heading when the bucket changes, then its rows
  const plan = [];
  let group = "";
  for (const c of list) {
    const g = groupName(c.time);
    if (g !== group) { group = g; plan.push({head: g}); }
    plan.push({chat: c});
  }
  const kids = box.children;
  // a row is reusable only while it is still the shape chatItem made: renameChat swaps the title button for a
  // field, and that row has to be built again (the owner's rename must show, not linger as a field)
  const hasTitle = (r) => (r.children ? [...r.children] : []).some((c) => (c.className || "").split(/\s+/).includes("chat-item__title"));
  const sameShape = plan.length === kids.length && plan.every((p, i) =>
    p.head ? (kids[i].textContent || "") === p.head
           : (kids[i].dataset || {}).id === p.chat.id && hasTitle(kids[i]));
  if (sameShape) {                                     // same rows in the same places: update, do not remake
    plan.forEach((p, i) => { if (p.chat) paintRow(kids[i], p.chat); });
  } else {
    box.innerHTML = "";
    if (!plan.length) box.appendChild(node("p", "muted small sidebar-empty", q ? "No chat matches" : "No chats yet"));
    else for (const p of plan)
      box.appendChild(p.head ? node("p", "sidebar-group", p.head) : chatItem(p.chat));
  }
  $("sidebar-foot").textContent = `${fmt(chats.length)} chat${chats.length === 1 ? "" : "s"} · kept in this browser`;
}

function showChat(c) {
  if (c.id !== chatId) saveDraft();            // what you typed belongs to the chat you are leaving
  chat = c; chatId = c.id; messages = c.messages;
  rebindBusy();                     // the chat being entered may have its own turn running (todo #queue-other-chats)
  setBusy();                        // and the composer follows it: Send disabled only if THIS chat is answering
  store.set("chatId", chatId);
  c.unread = false;           // opening it is how a reply stops being unread
  writeChat(chat);            // renderChat renders the list, so the write here does not render it again
  loadDraft();                // and the box takes on the text that belongs to the chat you are entering
  renderChat();
  renderMcp();                // the MCP card's "use the current tools" button is about THIS chat: its label and
                              // whether it is greyed out follow whichever conversation is on screen (no fetch)
}
function openChat(id) {
  // no busy guard: the answer keeps streaming into its own message object, and paint() finds the row again when
  // you come back, so reading another conversation mid-turn is safe (todo #switch-while-running)
  if (!confirmDiscardEdit()) return;                 // an open edit box is not silently lost on a chat switch (todo #edit-posts)
  const c = chats.find((x) => x.id === id);
  if (c) showChat(c);
}
function startChat() {
  if (!messages.length) { $("input").focus(); return; }        // already a fresh chat
  if (!confirmDiscardEdit()) return;                           // don't lose an open edit when starting a new chat
  const prev = chatId;
  // one blank chat is as good as another: making a second one only fills the list with rows that all say
  // "New chat", and each would then want its own draft. Reuse the blank one the list already has.
  const blank = chats.find((c) => !c.messages.length);
  if (blank) {
    showChat(blank);
    $("input").focus();
    toast("info", "New chat", "You already had a blank chat - it is in the list on the left.", 6000,
          {label: "Undo", run: () => openChat(prev)});
    return;
  }
  const c = newChat();
  chats.push(c);
  showChat(c);
  $("input").focus();
  toast("info", "New chat", "The one you were in is in the list on the left.", 6000,
        {label: "Undo", run: () => openChat(prev)});
}
function deleteChat(c) {
  if (turnIn(c.id)) { toast("warn", "Still writing", "Stop the answer first."); return; }
  if (!confirm(`Delete "${chatTitle(c)}"?`)) return;   // deleting a chat is destructive; an Undo is offered for the session
  const i = chats.indexOf(c), wasOpen = c.id === chatId;
  if (i < 0) return;                                // the list only ever passes a chat it holds
  chats.splice(i, 1);
  const dkey = draftKeyOf(c.id, !c.messages.length);   // a delete that is undone should not cost you the text
  const draft = store.get(dkey, "");                   // you were typing into it
  store.set(dkey, "");
  dropRecord(c);                                    // the record; the Undo puts it back
  if (wasOpen) {
    const next = chats[0] || newChat();
    if (!chats.includes(next)) chats.push(next);
    showChat(next);
  } else renderSidebar();
  toast("info", "Chat deleted", chatTitle(c), 6000, {label: "Undo", run: () => {
    if (chats.includes(c)) return;                  // already put back
    chats.splice(Math.min(i, chats.length), 0, c);  // the display is sorted by time, so only the index matters
    if (draft) store.set(dkey, draft);                // before showChat, which reads the draft back
    // an Undo is deliberate: clear this tab's tombstone and write with the restored flag, so the other tabs
    // clear theirs too instead of refusing a chat they saw deleted
    tombstones.delete(c.id);
    writeChat(c, true);
    if (wasOpen) showChat(c); else renderSidebar();
  }});
}
// duplicate the conversation (todo #chat-row-menu, and the shared core of item fork-chat): a second chat with
// the same messages, a new id and a fresh time, sitting beside the first - not nested, not a clipboard copy.
// Display/ephemeral state (unread, draft) must not carry over to the clone.
function cloneChat(c) {
  const copy = {...c, id: newChat().id, time: Date.now(), unread: false};
  delete copy.draft;
  copy.messages = (c.messages || []).map((m) => ({...m}));
  chats.push(copy);
  writeChat(copy);
  renderSidebar();
  toast("success", "Duplicated", chatTitle(c));
  return copy;
}
// export one conversation as Markdown, the same builder and file name the export button uses (todo #chat-row-menu)
function exportChatMd(c) {
  if (!c.messages.length) { toast("info", "Nothing to save yet"); return; }
  const md = c.messages.map((m) => m.role === "user" ? `## You\n\n${m.text}\n` : `## ${health.model}\n\n${turnMarkdown(m)}`).join("\n");
  const name = `${safeFileName(chatTitle(c))}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.md`;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([md], {type: "text/markdown"}));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
// the row's three-dot menu (todo #chat-row-menu).  A fixed-position popover appended to <body>, not a child of
// the row: #sidebar-list is a scroll container and would clip a menu placed inside a row.  openChatMenu anchors
// it under the button and flips it above when it would run past the bottom of the viewport.
// A single fixed-position popover on <body> (todo #chat-row-menu, #edit-posts).  #sidebar-list and #chat-scroll
// are scroll containers that would clip a menu placed inside a row, so the popover lives on <body> and is
// positioned at the anchor's rect, flipping above when it would run past the bottom of the viewport.  Only one is
// open at a time; a click outside it or Escape closes it.
let activePopover = null;
function closePopover() { if (activePopover) activePopover.remove(); activePopover = null; }
// Put a popover on the side of its anchor with more room, and cap its height to that room so a long list
// scrolls inside the window instead of running off the bottom (the MCP panel with 31 tools did exactly that).
function placePopover(el, anchor) {
  if (!anchor.getBoundingClientRect) return;               // the harness stub has no layout; skip geometry
  const r = anchor.getBoundingClientRect(), w = el.offsetWidth || 168, vh = innerHeight || 0;
  const below = vh - r.bottom - 8, above = r.top - 8;
  const bottomSide = below >= above, room = Math.max(120, bottomSide ? below : above);
  el.style.maxHeight = `${room}px`;                        // .mcp-picker / .chat-menu scroll their own body
  el.style.left = `${Math.max(4, Math.min(r.left, Math.max(4, (innerWidth || 0) - w - 4)))}px`;
  // Pin the edge NEAREST the button, never the far one.  Then the panel cannot cover the button that opened it
  // however tall it turns out to be - and nothing depends on measuring the rendered height, which is what made
  // the old version land on top of it (a 0 measurement put the panel's top at the button's top).
  if (bottomSide) { el.style.bottom = ""; el.style.top = `${r.bottom + 6}px`; }
  else { el.style.top = ""; el.style.bottom = `${Math.max(4, vh - r.top + 6)}px`; }
}
function openPopover(anchor, items, onPick) {
  closePopover();
  const menu = node("div", "chat-menu");
  menu.setAttribute("role", "menu");
  for (const [act, label, danger] of items) {
    const b = node("button", `chat-menu__item${danger ? " danger" : ""}`, label);
    b.setAttribute("data-chat-act", act); b.setAttribute("role", "menuitem");
    menu.appendChild(b);
  }
  menu.addEventListener("click", (e) => {
    const b = e.target.closest("[data-chat-act]");
    if (b) { closePopover(); onPick(b.getAttribute("data-chat-act")); }
  });
  document.body.appendChild(menu);
  activePopover = menu;
  placePopover(menu, anchor);
  return menu;
}
function chatMenuAction(act, row, c) {
  if (act === "rename") renameChat(row, c);
  else if (act === "copy") cloneChat(c);
  else if (act === "export") exportChatMd(c);
  else if (act === "delete") deleteChat(c);
}
function openChatMenu(row, c, btn) {
  openPopover(btn, [["rename", "Rename", false], ["copy", "Duplicate", false],
                    ["export", "Export", false], ["delete", "Delete", true]],
              (act) => chatMenuAction(act, row, c));
}
// the edit-mode choice for a turn that made tool calls (todo #edit-posts): editing its text would break the
// per-round offsets (at/rat), so offer two safe modes - keep the tool rounds and edit only the final answer, or
// replace the whole turn and drop the calls.
function openEditModeMenu(m, el, anchor) {
  openPopover(anchor, [["final", "Edit final output only", false],
                       ["entire", "Edit entire (drops its tool calls)", true],
                       ["cancel", "Cancel", false]],
              (act) => { if (act === "final") openEditBox(el, m, "final"); else if (act === "entire") openEditBox(el, m, "entire"); });
}
// view an attachment (todo #edit-posts): an image enlarges, a text file shows in a scrollable box.  A reloaded
// post's attachments are stored name-only (bytes not kept in the browser - item store-full-attachments), so those
// show a note instead of the content.  Backdrop click or Escape closes it.
let viewerEl = null;
function closeViewer() { if (viewerEl) viewerEl.remove(); viewerEl = null; }
function openViewer(a) {
  closeViewer();
  const back = node("div", "att-viewer");
  back.onclick = (e) => { if (e.target === back) closeViewer(); };
  const panel = node("div", "att-viewer__panel");
  const head = node("div", "att-viewer__head");
  head.appendChild(node("span", "att-viewer__name", a.name || "attachment"));
  const x = node("button", "st-btn st-btn--icon", "×"); x.type = "button"; x.setAttribute("aria-label", "Close");
  x.onclick = closeViewer;
  head.appendChild(x);
  panel.appendChild(head);
  if (a.kind === "image" || a.url) {
    if (a.url) {
      const im = document.createElement("img"); im.src = a.url; im.alt = a.name || ""; im.className = "att-viewer__img";
      im.title = "Open in a new tab"; im.style.cursor = "pointer"; im.onclick = () => openImageTab(a); panel.appendChild(im);
    }
    else panel.appendChild(node("p", "muted", "This picture's data is not kept in the browser (see store-full-attachments)."));
  } else {
    const pre = node("pre", "att-viewer__text");
    pre.textContent = a.text != null ? a.text : "(this file's contents are not kept in the browser — see store-full-attachments)";
    panel.appendChild(pre);
  }
  back.appendChild(panel);
  document.body.appendChild(back);
  viewerEl = back;
}
// open an image in a new tab.  A data: URL cannot be a top-level navigation (the browser blocks it), so turn it
// into a blob: URL first.  If the pop-up is blocked, say so rather than failing silently.
function openImageTab(a) {
  if (!a || !a.url) return;
  try {
    const comma = a.url.indexOf(",");
    const mime = ((a.url.slice(0, comma).match(/data:([^;]+)/) || [])[1]) || "image/png";
    const bin = atob(a.url.slice(comma + 1));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    if (!window.open(URL.createObjectURL(new Blob([bytes], {type: mime})), "_blank"))
      toast("warn", "Pop-up blocked", "Allow pop-ups to open the image in a new tab.");
  } catch (e) { toast("warn", "Can't open image", String((e && e.message) || e)); }
}
// rename: the row turns into a field; Enter or a click outside keeps the name, Escape gives it up
let renaming = false;   // a poll must not wipe a field someone is typing in (see refreshSpinners)
function renameChat(row, c) {
  renaming = true;
  const title = row.querySelector(".chat-item__title");
  const input = node("input", "st-input chat-item__input");
  input.value = chatTitle(c);
  input.setAttribute("aria-label", "Name for this chat");
  title.replaceWith(input);
  input.focus(); input.select();
  let done = false;
  const finish = (keep) => {
    if (done) return;
    done = true;
    renaming = false;
    if (keep) { c.title = input.value.trim(); putChat(c); } else renderSidebar();
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); finish(true); }
    else if (e.key === "Escape") { e.preventDefault(); finish(false); }
  });
  input.addEventListener("blur", () => finish(true));
}

function setSidebar(open, save) {
  sidebarOpen = open;
  $("sidebar").dataset.open = String(open);
  if (save) store.set("sidebar", open);
}
$("sidebar-toggle").onclick = () => setSidebar(!sidebarOpen, true);
// How wide the chat list is belongs to the reader, not to the page (todo #sidebar-resize): drag the edge
// between the list and the chat, or arrow-key it with the handle focused, and the width is back on the next
// load.  Three things about where it lives:
//   - its own localStorage key, NOT the "sampling" settings object: the drawer does not manage a width, and a
//     key the drawer does not manage must not reach drawerDirty() (LESSONS.md - a non-drawer key in DEFAULTS
//     made the panel read as permanently dirty).  It also never goes to the server.
//   - the width is set as the --sidebar-w custom property, never as style.width: an inline width would beat
//     the collapsed rail's own rule (app.css .chat-sidebar[data-open="false"]) and the rail would stay wide.
//     With no property set, app.css falls back to 260px, which is exactly the last release's page.
//   - a stored width is checked, not trusted.  A hand-edited key, a stale value from another build, or the
//     same profile on a much smaller screen all look like a number; anything that is not a plausible pixel
//     count is rejected and the default width is used rather than a narrow, unusable rail.
const SIDEBAR_W_DEFAULT = 260, SIDEBAR_MIN = 180, SIDEBAR_MAX = 560;
// never wider than the screen leaves: the chat needs room of its own
const sidebarMaxW = () => Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, (innerWidth || 1200) - 320));
function storedSidebarW() {
  const v = store.get("sidebarw", null);
  if (typeof v !== "number" || !Number.isFinite(v) || v < SIDEBAR_MIN || v > SIDEBAR_MAX) return null;
  return Math.min(v, sidebarMaxW());
}
let sidebarW = SIDEBAR_W_DEFAULT;
function setSidebarW(w, save) {
  sidebarW = Math.min(sidebarMaxW(), Math.max(SIDEBAR_MIN, w));
  const side = $("sidebar"), grip = $("sidebar-resize");
  side.style.setProperty("--sidebar-w", sidebarW + "px");
  grip.setAttribute("aria-valuenow", String(sidebarW));
  grip.setAttribute("aria-valuemin", String(SIDEBAR_MIN));
  grip.setAttribute("aria-valuemax", String(sidebarMaxW()));
  if (save) store.set("sidebarw", sidebarW);
}
$("sidebar-resize").addEventListener("pointerdown", (e) => {
  if (!sidebarOpen) return;                 // a collapsed rail has no width to change
  e.preventDefault();
  const from = e.clientX, was = sidebarW;
  const move = (ev) => setSidebarW(was + (ev.clientX - from), false);
  const up = () => {
    document.removeEventListener("pointermove", move);
    document.removeEventListener("pointerup", up);
    document.removeEventListener("pointercancel", up);
    $("sidebar-resize").classList.remove("dragging");
    document.body.style.userSelect = "";
    setSidebarW(sidebarW, true);            // one write on release, not one per pixel
  };
  document.addEventListener("pointermove", move);
  document.addEventListener("pointerup", up);
  document.addEventListener("pointercancel", up);
  $("sidebar-resize").classList.add("dragging");
  document.body.style.userSelect = "none";
});
$("sidebar-resize").addEventListener("keydown", (e) => {
  const step = e.shiftKey ? 40 : 10;
  if (e.key === "ArrowLeft") setSidebarW(sidebarW - step, true);
  else if (e.key === "ArrowRight") setSidebarW(sidebarW + step, true);
  else if (e.key === "Home") setSidebarW(SIDEBAR_W_DEFAULT, true);
  else return;
  e.preventDefault();
});
$("sidebar-new").onclick = startChat;
$("sidebar-search").addEventListener("input", () => { sidebarQuery = $("sidebar-search").value; renderSidebar(); });
$("sidebar-list").addEventListener("click", (e) => {
  // a click inside the rename field is caret placement, not a click on the row: the row's handler would
  // open the chat, which re-renders the list and takes the field away mid-click
  if (e.target.closest(".chat-item__input")) return;
  const row = e.target.closest(".chat-item");
  if (!row) return;
  const c = chats.find((x) => x.id === row.dataset.id);
  if (!c) return;
  if (e.target.closest("[data-chat-menu]")) { openChatMenu(row, c, e.target.closest("[data-chat-menu]")); return; }
  openChat(c.id);
});
// a click anywhere outside an open popover, or Escape, dismisses it (todo #chat-row-menu, #edit-posts).  The
// popover lives on <body> (not in a clipped scroll container), so this listener is on document.  A click on an
// opener (the row overflow, or a message Edit button) is not an outside click.
document.addEventListener("click", (e) => {
  // a modal opened from a popover (the MCP form and delete confirm open from the Settings list and from the
  // wrench panel) is not an outside click: closing the popover under it would drop the view the modal edits
  if (activePopover && !e.target.closest(".chat-menu") && !e.target.closest("[data-chat-menu]") &&
      !e.target.closest("[data-msg-edit]") && !e.target.closest("#mcp-btn") &&
      !e.target.closest(".att-viewer")) closePopover();
});
document.addEventListener("keydown", (e) => { if (e.key !== "Escape") return; if (codeFull) { leaveCodeFull(codeFull); return; } if (settingsModal) closeSettingsModal(); else if (msgModal) closeModal(); else if (viewerEl) closeViewer(); else if (activePopover) closePopover(); });

// There used to be a "Chat history" switch under About, with off meaning the old page: one chat in
// localStorage.  It is gone (todo #drop-single-chat); the store is always opened at start-up, and the old
// "strata.chat" key is migrated into it as a record (openHistory).

// markdown for one message: its own choice (the "md" button in its meta row) wins; otherwise the default for its
// author - mine off (the page draws exactly what you typed, as it always did), the model's on (also as before).
// The choice is stored on the message (m.md), so it is kept with the chat and survives a reload.
const msgMd = (m) => (m.md === undefined ? (m.role === "user" ? settings.mdmine === true : settings.mdtheirs !== false) : !!m.md);
const mdBtn = (m) => `<button class="st-btn st-btn--md" data-md-toggle role="switch" aria-checked="${msgMd(m)}"` +
  ` title="Render this message as markdown (${msgMd(m) ? "on" : "off"})">md</button>`;
// editing a post (todo #edit-posts).  Every post is editable; a turn that made tool calls opens a mode menu first
// (openEditModeMenu) because its rounds are offsets into its own text (at/rat) and editing the whole text would
// break the replay - so it offers "edit final output only" (rounds kept) or "edit entire" (rounds dropped).
const editBtn = (m) => `<button class="st-btn st-btn--icon" data-msg-edit aria-label="Edit this message" title="Edit">${icon("edit")}</button>`;
const delBtn = (m) => `<button class="st-btn st-btn--icon" data-msg-delete aria-label="Delete this message" title="Delete">${icon("trash")}</button>`;
const copyBtn = (m) => `<button class="st-btn st-btn--icon" data-msg-copy aria-label="Copy the message" title="Copy">${icon("copy")}</button>`;
// only one edit box at a time (todo #edit-posts): opening another asks to discard the current one, and the
// editing row hides its own Edit button so it cannot be pressed twice.
let activeEdit = null;
// the inline edit box (todo #edit-posts).  mode: "full" = the whole text (user post or a plain answer);
// "final" = only the answer after the last tool call (the tool rounds and their at/rat offsets stay valid);
// "entire" = the whole text, and saving drops the tool calls (a tool turn becomes a plain answer).  Save edits
// in place and keeps everything below it; Submit (user posts only) deletes after it and resends; Cancel/Escape
// confirm only when the text changed.
function openEditBox(el, m, mode) {
  mode = mode || "full";
  el.classList.add("editing");                          // CSS hides this row's Edit button while its box is open
  const bubble = el.querySelector(".st-bubble");
  if (bubble) bubble.hidden = true;
  // the text being edited and the part that stays fixed (the tool rounds' text, for "final")
  const finalStart = mode === "final" ? (m.tools || []).reduce((mx, t) => Math.max(mx, t.at || 0), 0) : 0;
  const head = mode === "final" ? (m.text || "").slice(0, finalStart) : "";
  const editable = mode === "final" ? (m.text || "").slice(finalStart) : (m.text || "");
  const form = node("div", "msg-edit");
  const ta = document.createElement("textarea");
  ta.className = "st-input msg-edit__ta"; ta.value = editable; ta.setAttribute("aria-label", "Edit message");
  // grow with the text like the composer does, so the box is never smaller than what it holds (capped so it
  // cannot push the whole chat off screen); the CSS gives it a roomy minimum to start.
  const grow = () => { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, (innerHeight || 800) * 0.6) + "px"; };
  ta.addEventListener("input", grow);
  // a post that has thinking gets a "Delete the model's thinking" toggle (option B): keep it by default, but
  // default to delete for "entire" (which already drops the tool calls, so the old thinking no longer fits).
  let think = null;
  if (m.role === "assistant" && m.reasoning) {
    think = document.createElement("label"); think.className = "msg-edit__think";
    const cb = document.createElement("input"); cb.type = "checkbox"; cb.checked = mode === "entire";
    think.appendChild(cb); think.appendChild(document.createTextNode(" Delete the model's thinking"));
    think._cb = cb;
  }
  // attachments (user posts only): start from the post's existing images/files; the box can remove them or add
  // new ones via the same addFiles path.  A reloaded post's images/files are stored name-only (no data URL), so
  // they show as removable chips but their original bytes cannot be re-attached - item store-full-attachments.
  let edits = null, attachBox = null, fileIn = null, attachBtn = null;
  if (m.role === "user") {
    edits = [...(m.images || []).map((im) => ({kind: "image", name: im.name, url: im.url})),
             ...(m.files || []).map((fl) => ({kind: "file", name: fl.name, text: fl.text}))];
    attachBox = node("div", "attachments");
    fileIn = document.createElement("input"); fileIn.type = "file"; fileIn.multiple = true; fileIn.hidden = true;
    fileIn.onchange = () => { addFiles(fileIn.files, edits, attachBox); fileIn.value = ""; };
    attachBtn = node("button", "st-btn st-btn--icon msg-edit__attach", ""); attachBtn.type = "button";
    attachBtn.title = "Attach a file"; attachBtn.setAttribute("aria-label", "Attach a file");
    attachBtn.innerHTML = icon("attach");
    attachBtn.onclick = () => { if (fileIn.click) fileIn.click(); };
    renderAttachments(edits, attachBox);
  }
  const bar = node("div", "msg-edit__bar");
  if (mcpServers().length) {                        // the same picker, anchored here: an edit that resends is the
    const mcpBtn = node("button", "st-btn st-btn--secondary", "Tools");   // wrong-tools moment, so the control
    mcpBtn.type = "button"; mcpBtn.onclick = () => openMcpPicker(mcpBtn); // belongs in the box as well
    bar.appendChild(mcpBtn);
  }
  const save = node("button", "st-btn st-btn--secondary", "Save"); save.type = "button";
  const cancel = node("button", "st-btn st-btn--secondary", "Cancel"); cancel.type = "button";
  // close() rebuilds the whole row, not just the bubble: an edit can change the text, the thinking, the tool
  // calls, AND the attachments (thumbnails/chips live outside the bubble), so a full row rebuild is what makes
  // every part reflect the edit without a reload.  It uses the closure's own form/el, not a re-query.
  const close = () => {
    form.remove(); el.classList.remove("editing"); if (activeEdit && activeEdit.m === m) activeEdit = null;
    const i = messages.indexOf(m);
    if (i >= 0) el.replaceWith(msgRow(m, i));
    else if (bubble) { bubble.hidden = false; redrawBubble(el, m, bubble); }
  };
  activeEdit = {m, el, close};
  // apply writes the edited text, attachments, and (optionally) dropped thinking onto the message.
  const apply = () => {
    const t = ta.value.trim();
    if (mode === "final") { if (!t && !head.trim()) return false; m.text = head + t; }
    else { if (!t && !(edits && edits.length)) return false; m.text = t; if (mode === "entire") m.tools = []; }
    if (think && think._cb.checked) { m.reasoning = ""; m.thinkSecs = null; }   // option B: drop the thinking on request
    if (edits) {   // write the post's attachments back from the edited list
      m.images = edits.filter((a) => a.kind === "image").map((a) => ({name: a.name, url: a.url}));
      m.files = edits.filter((a) => a.kind === "file").map((a) => ({name: a.name, text: a.text}));
    }
    return true;
  };
  save.onclick = () => { if (!apply()) return; close(); saveChat(); };
  cancel.onclick = () => { if (ta.value.trim() !== (editable || "").trim() && !confirm("Discard your changes?")) return; close(); };
  bar.appendChild(save);
  // Submit (user posts only): save the edit, delete every message after it, and resend to the model.  Assistant
  // posts get Save only - there is nothing to resend them as.
  if (m.role === "user") {
    const submit = node("button", "st-btn st-btn--primary", "Submit"); submit.type = "button";
    submit.onclick = () => { if (!apply()) return; close(); confirmResend(m, messages.indexOf(m)); };
    bar.appendChild(submit);
  }
  bar.appendChild(cancel);
  form.appendChild(ta);
  if (attachBox) { form.appendChild(attachBox); form.appendChild(attachBtn); form.appendChild(fileIn); }
  if (think) form.appendChild(think);
  form.appendChild(bar);
  el.appendChild(form);
  ta.focus();
  grow();                                              // size to the existing text on open
  if (form.scrollIntoView) form.scrollIntoView({block: "nearest"});   // keep the whole box (incl. its buttons) in view
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.preventDefault(); cancel.onclick(); }
    else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save.onclick(); }
  });
}
function redrawBubble(el, m, bubble) {
  if (m.role === "user") { if (msgMd(m)) bubble.innerHTML = markdown(m.text || ""); else bubble.textContent = m.text; }
  // force a full rebuild for the assistant: an edit can add or remove parts (e.g. "Edit entire" drops the tool
  // calls), and the incremental parts-sync can leave a removed block on screen until a reload.  Clearing the
  // parts makes renderBubble rebuild every part from the current message.
  else { bubble.innerHTML = ""; bubble._parts = null; bubble._blocks = []; updateAssistant(el, m, false); }
}
// switching conversations or starting a new one while an edit box is open (todo #edit-posts): prompt to discard
// first, so the edit is not silently lost.  (Keeping the box open across chats would need it saved per chat.)
function confirmDiscardEdit() {
  if (!activeEdit) return true;
  if (!confirm("Discard the edit you are working on?")) return false;
  activeEdit.close();
  return true;
}
// delete a post (todo #edit-posts): a modal, not a bare confirm - a "delete all messages below" checkbox (default
// on, the safe case), and a warning that it removes ~N tokens and the conversation re-reads from here.  Deleting
// one message alone (checkbox off) leaves the turns after it, which is why "below" is the default.
let msgModal = null;
function closeModal() { if (msgModal) msgModal.remove(); msgModal = null; }
const deletePostTokens = (index, below) =>
  Math.round((below ? messages.slice(index) : [messages[index]])
    .reduce((s, x) => s + (x.text || "").length + (x.reasoning || "").length, 0) / 4);
function openDeletePostModal(m, index) {
  closeModal();
  const back = node("div", "att-viewer");
  back.onclick = (e) => { if (e.target === back) closeModal(); };
  const panel = node("div", "att-viewer__panel msg-del");
  panel.appendChild(node("h3", "msg-del__title", "Delete this message?"));
  panel.appendChild(node("div", "msg-del__quote", (m.text || "").trim().slice(0, 160) || "(empty)"));
  const lbl = node("label", "msg-del__below");
  const cb = document.createElement("input"); cb.type = "checkbox"; cb.checked = true;
  lbl.appendChild(cb); lbl.appendChild(document.createTextNode(" Delete all messages below this one")); lbl._cb = cb;
  panel.appendChild(lbl);
  const warn = node("p", "msg-del__warn");
  const updateWarn = () => { warn.textContent = `This cannot be undone. It removes about ${fmt(deletePostTokens(index, cb.checked))} tokens, and the conversation will be re-read from here.`; };
  cb.addEventListener("change", updateWarn); updateWarn();
  panel.appendChild(warn);
  const bar = node("div", "msg-edit__bar");
  const cancel = node("button", "st-btn st-btn--secondary", "Cancel"); cancel.type = "button"; cancel.onclick = closeModal;
  const del = node("button", "st-btn st-btn--primary", "Delete"); del.type = "button";
  del.onclick = () => { const below = cb.checked; closeModal(); messages.splice(index, below ? messages.length - index : 1); saveChat(); renderChat(); };
  bar.appendChild(cancel); bar.appendChild(del);
  panel.appendChild(bar);
  back.appendChild(panel);
  document.body.appendChild(back);
  msgModal = back;
}
// resubmitting an edited post (todo #edit-posts): confirm first, like delete - it drops every message after the
// edited one and rebuilds the prompt from there (a re-read), so it should not fire on a stray click.
function confirmResend(m, index) {
  closeModal();
  const back = node("div", "att-viewer");
  back.onclick = (e) => { if (e.target === back) closeModal(); };
  const panel = node("div", "att-viewer__panel msg-del");
  panel.appendChild(node("h3", "msg-del__title", "Resend from this message?"));
  panel.appendChild(node("div", "msg-del__quote", (m.text || "").trim().slice(0, 160) || "(empty)"));
  const removed = messages.length - index - 1;
  panel.appendChild(node("p", "msg-del__warn",
    `This removes the ${removed} message${removed === 1 ? "" : "s"} after it and re-reads the conversation from here (about ${fmt(deletePostTokens(index, true))} tokens).`));
  const bar = node("div", "msg-edit__bar");
  const cancel = node("button", "st-btn st-btn--secondary", "Cancel"); cancel.type = "button"; cancel.onclick = closeModal;
  const go = node("button", "st-btn st-btn--primary", "Send"); go.type = "button"; go.onclick = () => { closeModal(); send(m); };
  bar.appendChild(cancel); bar.appendChild(go);
  panel.appendChild(bar);
  back.appendChild(panel);
  document.body.appendChild(back);
  msgModal = back;
}

// msgEl, guarded: a row that cannot be built still occupies its place in the chat and keeps the index that
// rowOf()/the click handler use, so one bad message cannot hide the ones after it.  The reason is printed in the
// row, because a blank chat with nothing to read is what made this undebuggable the first time.
function msgRow(m, i) {
  try { return msgEl(m, i); } catch (e) {
    console.error("chat: this message could not be drawn", e);
    const el = document.createElement("div");
    el.className = `st-msg st-msg--${(m && m.role) || "assistant"}`;
    el.dataset.i = i;
    el.innerHTML = `<div class="msg-error" role="status"><span class="msg-error__text"></span></div>` +
                   `<div class="st-msg__meta"><span class="meta-text"></span></div>`;
    el.querySelector(".msg-error__text").textContent =
      `This message could not be drawn (${e && e.message || e}).`;
    el.querySelector(".meta-text").textContent = m && m.role === "user" ? "You" : "Model";
    return el;
  }
}
function msgEl(m, i) {
  const el = document.createElement("div");
  el.className = `st-msg st-msg--${m.role}`;
  el.dataset.i = i;
  if (m.role === "user") {
    if (m.files && m.files.length) {
      const wrap = document.createElement("div");
      wrap.className = "msg-images";
      for (const f of m.files) {
        const c = document.createElement("span");
        c.className = "chip";
        c.innerHTML = icon("attach", "st-icon st-icon--sm");
        c.append(f.name);
        c.title = "View"; c.style.cursor = "pointer"; c.onclick = () => openViewer({kind: "file", name: f.name, text: f.text});
        wrap.appendChild(c);
      }
      el.appendChild(wrap);
    }
    if (m.images && m.images.length) {
      const wrap = document.createElement("div");
      wrap.className = "msg-images";
      for (const im of m.images) {
        if (im.url) { const img = document.createElement("img"); img.src = im.url; img.alt = im.name || "image"; img.title = im.name || "image"; img.style.cursor = "pointer"; img.onclick = () => openViewer({kind: "image", name: im.name, url: im.url}); wrap.appendChild(img); }
        else { const c = document.createElement("span"); c.className = "chip"; c.innerHTML = icon("image", "st-icon st-icon--sm"); c.append(im.name || "image"); c.title = im.name || "image"; c.style.cursor = "pointer"; c.onclick = () => openViewer({kind: "image", name: im.name}); wrap.appendChild(c); }
      }
      el.appendChild(wrap);
    }
    const b = document.createElement("div");
    b.className = "st-bubble";
    // off (the default for my own messages): exactly the characters typed.  on: the answers' renderer, which
    // escapes first (inline() calls esc() before any formatting, codeBlock() escapes the code, and only http(s)
    // targets become anchors), so nothing typed can become markup.  Only the display changes: the prompt is
    // still built from m.text by userText()/apiMessages(), byte for byte.
    if (msgMd(m)) b.innerHTML = markdown(m.text || ""); else b.textContent = m.text;
    el.appendChild(b);
    const meta = document.createElement("div");
    meta.className = "st-msg__meta";
    meta.innerHTML = `<span class="meta-text"></span>${copyBtn(m)}${editBtn(m)}${delBtn(m)}${mdBtn(m)}`;
    meta.querySelector(".meta-text").textContent = `You · ${timeStr(m.time)}`;
    el.appendChild(meta);
  } else {
    // todo #think-per-round: the thinking blocks are parts of the bubble now, in the order the model produced them, so the
    // template only makes the bubble and the row under it.  The error block sits between the bubble and the meta
    // line and starts hidden: a turn that fails fills it in (syncError), so a row never grows an element while it
    // is being painted.
    el.innerHTML = `<div class="st-bubble"></div>` + errorHtml(m) +
      `<div class="st-msg__meta"><span class="meta-text"></span>` +
      `<span class="ctx-pct" hidden></span>` +
      `<button class="st-btn st-btn--icon" data-msg-copy aria-label="Copy the answer"` +
      ` title="Copy the answer - Shift: with the thinking, Ctrl+Shift: everything including the tool calls">${icon("copy")}</button>${editBtn(m)}${delBtn(m)}${mdBtn(m)}</div>`;
    updateAssistant(el, m, false);
  }
  return el;
}
// One MCP tool call in the answer: a compact block (name, state, a one-line preview) that opens to the arguments and
// the result as the model read it.  Its body is built only while open: a result can be 20,000 characters.
const TOOL_STATE = {writing: ["st-badge--reading", "Writing"], running: ["st-badge--generating", "Running"], done: ["", "Done"],
                    error: ["st-badge--error", "Error"], skipped: ["st-badge--queued", "Not run"]};
// A tool block's open state lives on the tool while the turn runs (the answer is rebuilt every frame, so it
// has to survive a repaint).  One control, "Show thinking", decides what happens when nobody has touched one:
// "folded" never opens it, "live" opens a call that is happening and folds it once the model has moved on to
// the next piece of output - not the instant the result lands - "always" opens it and leaves it.  A click, or a
// scroll into the block, wins over the control for the rest of the turn, and no further: it is dropped when the
// turn ends (send) and is never written to the chat record (cleanMessages), because it is how the page is
// showing the work, not part of the conversation.  It used to be written, and that is why one tap pinned a call
// open through every reload after it.
const toolLive = (t) => t.state === "writing" || t.state === "running";
// Has the model moved on from this call yet?  The same two offsets the replay depends on - at = how much
// answer text existed when the call began, rat = the same for the reasoning - are READ here, never written.
// A new thinking round or new answer text grows past them, and a call after this one means the model has
// moved on (todo #tool-fold-on-next-output).
const toolFollowed = (m, t, k) => !!m && ((m.text || "").length > (t.at || 0) ||
  (m.reasoning || "").length > (t.rat || 0) ||
  (k == null ? (m.tools || []).indexOf(t) : k) + 1 < (m.tools || []).length);
// "live" opens a call while it is happening and folds it once the model moves on - not the instant the result
// lands, which took the answer away before the reader had seen it.  When the turn is over nothing more can
// follow, so a finished chat renders exactly as it did before this change.
const toolOpen = (t, m, k, streaming) => t.open !== undefined ? !!t.open
  : settings.show === "always" ? true
  : settings.show === "live" ? (toolLive(t) || (!!streaming && !toolFollowed(m, t, k)))
  : false;
// what an open tool block holds: the arguments, and the result as the model read it.  Built only while the block
// is open - a result can be 20,000 characters - so opening one with a click fills it in here (see the toggle
// listener below), exactly as the thinking body is filled when it opens.
// the strings a tool block shows, in one place: toolHtml() writes them once when the block is made and
// toolSync() compares against them afterwards, so the two can never drift apart
// the arguments as the reader should see them: a finished call's, pretty-printed; while the model is still
// writing one, the raw JSON arriving piece by piece (todo #tool-args-stream) instead of a static "(being written)"
const toolArgsText = (t) => (t.arguments != null ? JSON.stringify(t.arguments, null, 2) : (t.argsText || ""));
const toolArgs = (t) => toolArgsText(t) || "(being written)";
// a finished call previews the result the model saw; one still being written previews the JSON arriving now
const toolPreview = (t) => (t.result != null ? t.result : toolArgsText(t)).replace(/\s+/g, " ").slice(0, 200);
const toolMs = (t) => (t.ms != null && t.state !== "skipped" ? `${fmt(t.ms / 1000, 1)} s` : "");
const toolResultLabel = (t) => (t.result == null ? "" : `${t.ok ? "Result" : "Error"}` +
                               `${t.chars ? ` · ${fmt(t.chars)} characters` : ""}${t.truncated ? ", cut for the model" : ""}`);
function toolImagesHtml(t) {
  return (t.images || []).filter((p) => safeToolMedia(p.url)).map((p) => `<img class="tool-call__img" data-tool-img ` +
                                     `data-tool-name="${esc(t.name || t.tool || "")}" data-tool-src="${esc(p.url)}" ` +
                                     `alt="Image returned by the tool" title="Enlarge" loading="lazy">`).join("");
}
// A tool's picture arrives as the payload itself - a data: URL - because it belongs to the conversation:
// serve/mcp.py writes nothing to the drive any more, so there is no url to fetch and no cache that can move,
// get pruned, or never have existed under an old chat.  That is the same shape a user's own attached picture
// already has in the record, so one representation covers both.
// It is still reduced to ONE object URL per picture: a chat that paints the same image in ten frames would
// otherwise carry the base64 ten times in the DOM (item ai-image-visible).
const mediaBlobs = new Map();
let mediaEpoch = 0;
function clearToolMedia() {
  mediaEpoch++;
  for (const pending of mediaBlobs.values()) pending.then((url) => URL.revokeObjectURL(url), () => {});
  mediaBlobs.clear();
}
window.addEventListener("pagehide", clearToolMedia);
window.addEventListener("pageshow", (event) => { if (event.persisted) hydrateToolImages(document); });
const safeToolMedia = (url) => typeof url === "string" && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(url);
function toolImageBlob(dataUrl) {
  const comma = dataUrl.indexOf(",");
  const mime = dataUrl.slice(5, comma).split(";")[0];
  const bin = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], {type: mime});
}
function hydrateToolImages(root) {
  root.querySelectorAll("[data-tool-src]").forEach((img) => {
    const url = img.getAttribute("data-tool-src"), epoch = mediaEpoch;
    if (!safeToolMedia(url) || img.src) return;
    if (!mediaBlobs.has(url)) {
      let one;
      try { one = Promise.resolve(URL.createObjectURL(toolImageBlob(url))); }
      catch (e) { one = Promise.reject(e); }
      mediaBlobs.set(url, one);
    }
    mediaBlobs.get(url).then((blob) => {
      if (epoch !== mediaEpoch || !img.isConnected) return;
      img.src = blob;                                   // the enlarge handler reads src, so this is all it needs
    }).catch(() => { img.alt = "Image unavailable; try refreshing"; });
  });
}

// no caption: an image inside a tool's result needs no announcement (AGENTS.md - never tell the reader what
// they can already see).  The title only says what a click does, which is not visible.
const toolImagesBlock = (t) => `<div class="tool-call__images">${toolImagesHtml(t)}</div>`;
function toolBodyHtml(t) {
  let body = `<div class="tool-call__label">Arguments</div>` +
             `<pre class="tool-call__pre tool-call__pre-args">${esc(toolArgs(t))}</pre>`;
  if (t.result != null) {
    body += `<div class="tool-call__label tool-call__label-result">${esc(toolResultLabel(t))}</div>` +
            `<pre class="tool-call__pre tool-call__pre-result">${esc(t.result)}</pre>`;
  }
  if ((t.images || []).some((p) => safeToolMedia(p.url))) body += toolImagesBlock(t);
  return body;
}
// The block's own name is the tool that ANSWERED; its tooltip is the name the model wrote, so an alias that
// fired is visible without adding a caption to something the reader can already see (AGENTS.md).  The server
// sets `alias` only when one moved the call, and there it equals the written name - so the test is whether the
// written name differs from the tool that ran.  One helper, because toolHtml and toolSync compare the title
// and must produce the same string (todo #mcp-tool-alias).
function toolTitle(t) {
  return t.alias && t.name !== t.tool ? `${t.name} (an alias for ${t.tool})` : (t.name || "");
}
function toolHtml(t, k, m, streaming) {
  const [cls, label] = TOOL_STATE[t.state] || ["", t.state];
  const open = toolOpen(t, m, k, streaming);
  return `<details class="st-collapse tool-call" data-tool="${k}" data-state="${esc(t.state)}"${open ? " open" : ""}>` +
    `<summary>${icon("tool", "st-icon st-icon--sm")}<span class="tool-call__name" title="${esc(toolTitle(t))}">${esc(t.tool || t.name || "tool")}</span>` +
    `<span class="muted small tool-call__server">${esc(t.server || "")}</span>` +
    `<span class="tool-call__preview muted">${esc(toolPreview(t))}</span>` +
    `<span class="st-badge ${cls}">${esc(label)}</span>` +
    `<span class="muted small tool-call__ms">${esc(toolMs(t))}</span>` +
    `${icon("chevron", "st-icon st-icon--sm st-chev")}</summary><div class="st-collapse__body">${open ? toolBodyHtml(t) : ""}</div></details>`;
}
// the body of an open tool block: built once, then its text is replaced.  Re-parsing a 20,000-character result
// every frame is what made an open block the most expensive part of a paint.
function syncToolBody(box, t) {
  if (!box._built) { box.innerHTML = toolBodyHtml(t); hydrateToolImages(box); box._built = true; box._hasResult = t.result != null;
                     box._hasImages = (t.images || []).some((p) => safeToolMedia(p.url)); return; }
  const args = box.querySelector(".tool-call__pre-args");
  const wantArgs = toolArgs(t);
  // a call being written streams its JSON: follow it the way the thinking follows, only if the reader is at the
  // bottom of that box already (todo #tool-args-stream)
  const follow = t.state === "writing" && nearEnd(args, 48);
  if (args.textContent !== wantArgs) {
    const left = args.scrollLeft;                       // replacing the text clamps a sideways scroll to 0
    args.textContent = wantArgs;
    if (follow) args.scrollTop = args.scrollHeight;
    args.scrollLeft = left;
  }
  if (t.result == null) return;
  if (!box._hasResult) {                                  // the result arrived after the block was first opened
    box.insertAdjacentHTML("beforeend", `<div class="tool-call__label tool-call__label-result"></div>` +
                                        `<pre class="tool-call__pre tool-call__pre-result"></pre>`);
    box._hasResult = true;
  }
  const lab = box.querySelector(".tool-call__label-result"), pre = box.querySelector(".tool-call__pre-result");
  if (lab.textContent !== toolResultLabel(t)) lab.textContent = toolResultLabel(t);
  if (pre.textContent !== t.result) pre.textContent = t.result;
  if ((t.images || []).length && !box._hasImages) {       // the picture arrives with the result, after the open
    box.insertAdjacentHTML("beforeend", toolImagesBlock(t)); hydrateToolImages(box);
    box._hasImages = true;
  }
}
// a tool block already in the page: update only the text that changed.  Its two sprite icons, its summary and
// its pre elements stay the same elements, which is the whole point - they were being remade 60 times a second.
function toolSync(d, t, m, k, streaming) {
  const [cls, label] = TOOL_STATE[t.state] || ["", t.state];
  if (d.dataset.state !== t.state) d.dataset.state = t.state;
  const open = toolOpen(t, m, k, streaming);
  if (d.open !== open) d.open = open;      // fires a toggle event; the listener tells ours from a click by
                                           // comparing the element against toolOpen(), not by consuming a flag
  const name = d.querySelector(".tool-call__name");
  const nm = t.tool || t.name || "tool";
  if (name.textContent !== nm) name.textContent = nm;
  if (name.getAttribute("title") !== toolTitle(t)) name.setAttribute("title", toolTitle(t));
  const server = d.querySelector(".tool-call__server");
  if (server.textContent !== (t.server || "")) server.textContent = t.server || "";
  const prev = d.querySelector(".tool-call__preview");
  const pv = toolPreview(t);
  if (prev.textContent !== pv) prev.textContent = pv;
  const badge = d.querySelector(".st-badge");
  const bc = `st-badge ${cls}`;
  if (badge.className !== bc) badge.className = bc;
  if (badge.textContent !== label) badge.textContent = label;
  const ms = d.querySelector(".tool-call__ms");
  if (ms.textContent !== toolMs(t)) ms.textContent = toolMs(t);
  if (open) syncToolBody(d.querySelector(".st-collapse__body"), t);
}
// where the thinking runs are: a tool call records rat = how long the reasoning was when it started
// (onTool), so the reasoning string is already segmented by round.  Nothing here rewrites m.reasoning:
// those same offsets are what assistantMessages() replays to the server, and a one-character difference
// breaks the engine's prompt prefix (serve/server.py:4470-4481, #2100).
function roundCuts(m) {
  const cuts = [];
  let lastRat = -1;
  (m.tools || []).forEach((t, k) => {
    const rat = t.rat || 0;
    if (rat > lastRat) { cuts.push({first: k, rat}); lastRat = rat; }   // parallel calls share one boundary
  });
  return cuts;
}
function thinkRuns(m) {
  const reas = m.reasoning || "", cuts = roundCuts(m), out = [];
  let from = 0;
  cuts.forEach((c) => { out.push({from, to: c.rat}); from = c.rat; });
  if (reas.length > from) out.push({from, to: reas.length, secs: null});
  return out.map((r, i) => {
    // a run's seconds are stamped (in send) on the last call of the round that run led to, which is the tool
    // whose arrival ended the thinking
    const last = (i < cuts.length ? (i + 1 < cuts.length ? cuts[i + 1].first : (m.tools || []).length) - 1 : -1);
    const secs = last >= 0 && m.tools[last].tsec != null ? m.tools[last].tsec : (i === 0 ? m.thinkSecs : null);
    // cut: a call started at the end of this run, so the thinking that led to it is over even though this is
    // still the last run (the next round's reasoning has not arrived yet).
    // tstart: how much answer text existed when this run began, stamped in send() as m.rts (display only - it
    // touches neither m.text nor m.reasoning, so the replay is untouched).  Text grown past it means the model
    // stopped thinking and started writing.  A run with no stamp - a chat from before this existed - reports
    // null and is never folded by this rule.  "Show thinking: Fold when done" uses cut and tstart.
    return {...r, i, secs, cut: i < cuts.length, tstart: (m.rts || [])[i]};
  });
}
// the answer cut at the calls: each round's text before its call, then the calls.  The last text run has
// no call after it - that is the answer, and it stays outside every container.
function flatParts(m) {
  const text = m.text || "", out = [];
  let lastAt = 0;
  (m.tools || []).forEach((t, k) => {
    const at = Math.min(Math.max(t.at || 0, lastAt), text.length);
    if (at > lastAt) out.push({kind: "text", from: lastAt, to: at});
    lastAt = at;
    out.push({kind: "tool", k});
  });
  if (text.length > lastAt) out.push({kind: "text", from: lastAt, to: text.length});
  return out;
}
// What a turn that failed leaves behind.  The bubble keeps whatever the model actually produced - the thinking,
// every tool call that ran, the half-written answer - and the reason goes in its own block under it, so the
// error is added to the turn instead of replacing it (the owner, 2026-11-28: "the error message replaces all of
// the messages, and not only do I lose all of the message").  The block names what failed in the server's own
// words and offers one way out: Try again, which drops this turn and asks the same question again.
const turnFailed = (m) => !!m && !!m.error;
// Nothing of this turn ever reached the model: no answer, no thinking, no call.  Such a message is a record of a
// failure, not a turn in the conversation, so assistantMessages() leaves it out and the prompt is exactly what it
// was before the attempt - which is what makes deleting the error row safe, and leaving it there free.
const emptyTurn = (m) => !!m && m.role === "assistant" && !(m.text || "").trim() && !(m.reasoning || "").trim() &&
                         !(m.tools || []).length;
function errorHtml(m) {
  return `<div class="msg-error" role="status" hidden><span class="msg-error__text"></span>` +
         `<button class="st-btn st-btn--secondary msg-error__retry" type="button" data-msg-retry` +
         ` title="Drop this turn and send the same message again">Try again</button></div>`;
}
// The error block is a child of the row, between the bubble and the meta line, and it is kept and updated in
// place like every other part: a turn that is still streaming re-paints every frame, and making it again each
// time would flicker and would drop the reader's focus out of its button mid-turn.  msgEl builds it hidden, so
// syncError only has to fill it and switch it on - no element is ever inserted or removed while a turn runs.
function syncError(el, m) {
  const box = el.querySelector(".msg-error");
  if (!box) return;                                   // a user post: it cannot have failed a turn
  box.hidden = !turnFailed(m);
  if (!box.hidden) {
    const t = box.querySelector(".msg-error__text");
    if (t.textContent !== m.error) t.textContent = m.error;
  }
}
// the layout, final after two tries at nesting: everything is top level, in the order it happened - thinking
// run, the text that round wrote, its calls, the next thinking run, and so on, with the answer last.  The
// human's verdict on both nested versions: the container added a click to reach the calls and swallowed the
// narration.  Per-round thinking blocks stayed; the box did not.
function bubbleParts(m) {
  const cuts = roundCuts(m), tools = m.tools || [], runs = thinkRuns(m), flat = flatParts(m);
  const out = [];
  const thinkPart = (i) => ({kind: "think", i, from: runs[i].from, to: runs[i].to, secs: runs[i].secs,
                             cut: runs[i].cut, tstart: runs[i].tstart, runs: runs.length});
  let fi = 0;
  for (let i = 0; i < cuts.length; i++) {
    const stop = i + 1 < cuts.length ? cuts[i + 1].first : tools.length;      // this round's tool range
    if (i < runs.length) out.push(thinkPart(i));
    while (fi < flat.length) {
      const q = flat[fi];
      if (q.kind === "tool") { if (q.k >= stop) break; out.push(q); fi++; continue; }
      const next = flat.slice(fi).find((x) => x.kind === "tool");   // the call this text leads up to
      if (!next || next.k >= stop) break;                           // it leads a later round, or none: leave it
      out.push(q); fi++;
    }
  }
  if (runs.length > cuts.length) out.push(thinkPart(cuts.length));            // thinking before the answer
  for (; fi < flat.length; fi++) out.push(flat[fi]);                          // and the answer itself
  return out;
}
const dropPart = (p) => (p.els || [p.el]).forEach((e) => e && e.remove());
function addBlocks(host, p, blks) {
  for (const b of blks) { host.insertAdjacentHTML("beforeend", b); p.els.push(host.lastElementChild); }
  p.n = blks.length; p.blks = blks; p.last = blks[blks.length - 1] || "";
}
// A code block is the one block the reader scrolls, and the one block that must not be remade.  The update
// below inserts a new element and removes the old one every frame the answer grows - correct for a paragraph,
// and for a fence it threw the <pre> away with everything inside it, scrollTop included, so a block being
// written could not be scrolled at all (the owner, 2026-11-22: "I can't scroll the code blocks when it's
// writing").  So a code block is kept and only the code inside it is written.  The tail is followed only if
// the reader was already at the bottom of the box - the same rule and the same 48 px of slack syncToolBody
// uses for a call's arguments (item tool-args-stream) - and the head is left alone: the fence's language is
// fixed the moment its opener line is complete, and the copy button keeps whatever state it had.
const CODE_BLOCK = /^<div class="st-code"[ >][\s\S]*?<pre><code>([\s\S]*)<\/code><\/pre><\/div>$/;
function syncCode(el, html) {
  if (!(el.className || "").split(/\s+/).includes("st-code")) return false;
  const body = CODE_BLOCK.exec(html);
  if (!body) return false;                       // not the shape codeBlock() writes: fall back to replacing it
  const pre = el.querySelector("pre"), code = el.querySelector("code");
  if (!pre || !code) return false;
  const at = pre.scrollTop, left = pre.scrollLeft, follow = nearEnd(pre, 48);   // geometry read BEFORE the write
  growCode(code, codeSrc(body[1]), hlFamily(el.dataset && el.dataset.lang));
  pre.scrollTop = follow ? pre.scrollHeight : at;
  // and the sideways position: replacing the tail empties the widest content in the box for a moment, and a
  // browser clamps a scroll offset that no longer fits - so scrollLeft fell to 0 every frame and a wide block
  // could not be read across while it streamed (the owner, 2026-11-22).  Vertical has a follow rule; horizontal
  // never does, because nobody wants the line ending dragged past them.
  pre.scrollLeft = left;
  return true;
}
// Grow a code block instead of rebuilding it.  The invariant is simple: the keep span holds the source up to
// `_cut` and is only ever appended to, the tail span holds the rest and is the only thing rewritten.  `_safe`
// is how far the tokens are final - nothing the next character can change - so `_cut` advances to it each
// frame and the settled part is never touched again.  The old path assigned the whole <code> every frame:
// measured on this box, 40 whole-subtree assignments and 336,545 characters of HTML rebuilt to write one
// 6,000-character fence.  That is the flash the owner reported, and it threw away any text selected inside.
function growCode(code, src, family) {
  const prev = code._src !== undefined && src.startsWith(code._src) ? code._src : "";
  if (!prev) {                                   // first grow of this element, or the text is not an extension
    code.innerHTML = `<span class="hl-keep"></span><span class="hl-tail"></span>`;
    code._keep = code.querySelector(".hl-keep");
    code._tail = code.querySelector(".hl-tail");
    code._cut = 0; code._safe = 0;
  }
  const cut = Math.min(code._safe, prev.length);              // final last time is still final
  if (cut > code._cut && code._keep) {
    code._keep.insertAdjacentHTML("beforeend", tokHtml(hlToks(src.slice(code._cut, cut), family)));
    code._cut = cut;
  }
  const s = hlSplit(src.slice(code._cut), family);
  if (code._tail) code._tail.innerHTML = tokHtml(s.keep.concat(s.tail));   // the WHOLE tail region: keep here
  code._src = src; code._safe = code._cut + s.safe;          // is not settled yet, it moves next frame
}
// The answer bubble, updated in place.  A part is one element the page owns and then only edits by text:
// a thinking block, a work container, a tool call, or a run of markdown.  Nothing here re-assigns the
// bubble's innerHTML, which is what used to remake every sprite icon in it 60 times a second (LESSONS.md,
// "The web app's flash is the innerHTML assignment"), and it is why a part is created once and then synced.
//
// Layout (todo #think-per-round, the human's rule): a thinking block is always top level, and the container that holds
// that round's text and calls starts right after it.  So reading down a multi-round turn gives you the
// model's thoughts at arm's reach and the work each thought produced folded under it.
const THINK_SHELL = `<details class="st-collapse think" data-think hidden><summary>${icon("thinking", "st-icon st-icon--sm")}` +
  `<span class="think-title"></span><span class="think-preview muted"></span>` +
  `${icon("chevron", "st-icon st-icon--sm st-chev")}</summary>` +
  `<div class="st-collapse__body thinking"></div></details>`;
// one line of a thinking run for the collapsed summary, the way a tool block previews its result.  The first
// 200 characters are taken and CSS ellipsises what does not fit, so the line never wraps.
const thinkPreview = (t) => t.replace(/\s+/g, " ").trim().slice(0, 200);
// One control, "Show thinking", decides how a thinking block is shown, and the same three answers cover the
// tool calls beside it: "folded" never opens one, "live" opens the work while it is happening and closes it
// when it is done, "always" opens it and leaves it.  A block the reader opened, closed, or scrolled into by hand
// wins over the control for the rest of the turn (det.dataset.touched), and that choice lives on the element only -
// renderChat rebuilds the elements, so after a reload the control decides again.  The open state is worked out
// before the body is filled: filling first leaves an auto-opened block open and blank, because the toggle
// listener skips the fill for an open we asked for ourselves (it sees det._auto).
//
// "Done" for a thought is not "it is the last run": while a tool round runs thinkRuns still reports one run,
// so that rule would hold the thought open through the whole call.  Two signals say it is over - p.cut, a call
// starting exactly where the run ends, and p.tstart, answer text grown past where the run began.
// render a thinking body: markdown (escaped) when md is on and the run has settled, plain text otherwise
// (streaming or md off) so the growing block is not re-parsed every frame (todo #thinking-markdown).
const renderThinkBody = (body, text, mdOn) => {
  if (mdOn) { body.classList.add("md"); body.innerHTML = markdown(text); }
  else { body.classList.remove("md"); body.textContent = text; }
};
function syncThink(det, m, p, streaming) {           // det IS the details: querySelector looks at descendants only
  const thinkingNow = streaming && p.i === p.runs - 1 && !m.text;
  const text = (m.reasoning || "").slice(p.from, p.to);
  det.querySelector(".think-title").textContent = thinkingNow ? "Thinking\u2026" :
    p.secs != null ? `Thought for ${fmt(p.secs, 1)} s` : "Thoughts";
  const prev = det.querySelector(".think-preview");
  const pv = thinkPreview(text);
  if (prev.textContent !== pv) prev.textContent = pv;      // the collapsed line; CSS hides it once open
  const liveRun = p.i === p.runs - 1 && streaming && !p.cut && !(p.tstart != null && m.text.length > p.tstart);
  const wantOpen = settings.show === "always" ? true
    : settings.show === "live" ? liveRun : false;
  if (det.dataset.touched !== "1" && det.open !== wantOpen) { det._auto = true; det.open = wantOpen; }
  const body = det.querySelector(".thinking");
  const follow = streaming && p.i === p.runs - 1 && nearEnd(body, 48);   // only the live block follows its own text
  const mdOn = msgMd(m);   // thinking follows the message's one markdown setting - no separate per-block toggle
  if (det.open || thinkingNow) {
    renderThinkBody(body, text, mdOn && !thinkingNow);   // markdown once settled; plain while it streams
    if (follow) body.scrollTop = body.scrollHeight;
  } else body.dataset.pending = "1";
  det.hidden = !text;
}
function renderBubble(el, m, streaming) {
  const bubble = el.querySelector(".st-bubble");
  // An error no longer replaces the message. It used to: `if (m.error) { bubble.innerHTML = <the error>; return; }`
  // took the thinking, every tool call and the half-written answer off the screen, so the turn that failed looked
  // like the turn that never happened - and the one thing worth reading was the part still in the record. The
  // error is its own block under the bubble (syncError), and the bubble draws whatever the turn produced.
  const plain = !msgMd(m);
  if (bubble._plain !== undefined && bubble._plain !== plain) {   // this message's md button was clicked: redraw
    bubble.innerHTML = ""; bubble._parts = null; bubble._blocks = [];
  }
  bubble._plain = plain;
  const want = bubbleParts(m), have = bubble._parts || [];
  syncLevel(bubble, m, want, have, streaming);
  bubble._parts = have;
  bubble._blocks = have.filter((p) => p.kind === "think");        // the toggle listener fills a block from here
  for (let i = 0; i < have.length; i++) updatePart(bubble, m, have[i], want[i], streaming);
}
// parts are only ever added at the end, so a prefix that matches what is already on screen keeps its elements
// and only the tail is built.  That is safe because a call's place in the text (at) and a thinking run's place
// in the reasoning (rat) are fixed when they are made, and both strings only grow - so a part that has been
// drawn never moves and is never re-created.

function syncLevel(host, m, want, have, streaming) {
  let i = 0;
  while (i < want.length && i < have.length && samePart(want[i], have[i])) i++;
  for (let j = have.length - 1; j >= i; j--) dropPart(have[j]);
  have.length = i;
  for (; i < want.length; i++) have.push(makePart(host, want[i], m, streaming));
}
const samePart = (w, h) => w.kind === h.kind &&
  (w.kind === "tool" ? w.k === h.k : w.kind === "text" ? w.from === h.from : w.i === h.i);
function makePart(host, w, m, streaming) {
  const p = {...w, els: [], _to: w.to};
  if (w.kind === "tool") { host.insertAdjacentHTML("beforeend", toolHtml(m.tools[w.k], w.k, m, streaming)); p.el = host.lastElementChild; }
  else if (w.kind === "think") {
    host.insertAdjacentHTML("beforeend", THINK_SHELL); p.el = host.lastElementChild;
    p.el.dataset.think = w.i;                          // which run this block is: the toggle listener needs it
    p.body = p.el.querySelector(".st-collapse__body thinking");
  } else if (host._plain) {                     // plain text: one element, updated by textContent
    host.insertAdjacentHTML("beforeend", `<div class="md-plain"></div>`);
    p.els = [host.lastElementChild]; p.n = 1; p.plain = true;
  } else addBlocks(host, p, markdownBlocks(m.text.slice(w.from, w.to)));
  return p;
}
function updatePart(host, m, p, w, streaming) {
  if (p.kind === "tool") { toolSync(p.el, m.tools[p.k], m, p.k, streaming); return; }
  if (p.kind === "think") {
    // the live run's slice grows: from/to/runs must come from this paint, not from when the part was made, or
    // the block keeps showing only what it held at creation (the "first word only" bug)
    p.from = w.from; p.to = w.to; p.runs = w.runs;
    p.secs = w.secs; p.cut = w.cut;                     // a run's seconds are stamped when the NEXT run starts, and
                                                       // cut turns true when a call lands at the end of it.  Not
                                                       // tstart: that is fixed when the run begins and makePart
                                                       // copies it, so there is no stale version to refresh
    syncThink(p.el, m, p, streaming);
    return;
  }
  if (p.plain) {
    const t = m.text.slice(p.from, w.to);
    p._to = w.to;
    if (p.els[0].textContent !== t) p.els[0].textContent = t;    // the raw characters, newlines and all
    return;
  }
  if (w.to === p._to) return;                              // nothing new written here: leave its elements alone
  const blks = markdownBlocks(m.text.slice(p.from, w.to));
  p._to = w.to;
  if (blks.length === p.n && blks.length) {                // a settled block cannot change: only the last one
    const last = blks[blks.length - 1];
    if (last !== p.last) {
      const old = p.els[p.els.length - 1];
      if (syncCode(old, last)) { p.last = last; p.blks[p.n - 1] = last; return; }   // a growing fence keeps its
      old.insertAdjacentHTML("afterend", last);            // one element per block, so this is exact
      p.els[p.els.length - 1] = old.nextElementSibling;
      old.remove();
      p.last = last; p.blks[p.n - 1] = last;
    }
    return;
  }
  // The block count changed - a fence closed, or a paragraph started after one.  A block whose HTML is identical
  // is settled and cannot change again, so it keeps its element and only the tail is added or dropped.
  // Rebuilding the whole part used to remake a code block at the moment its fence closed, losing the scroll
  // position of anyone reading inside it.
  let k = 0;
  while (k < p.els.length && k < blks.length && p.blks[k] === blks[k]) k++;
  for (let j = p.els.length - 1; j >= k; j--) p.els[j].remove();
  p.els.length = k;
  for (; k < blks.length; k++) { host.insertAdjacentHTML("beforeend", blks[k]); p.els.push(host.lastElementChild); }
  p.n = blks.length; p.blks = blks; p.last = blks[blks.length - 1] || "";
}
function onTool(m, x) {
  if (x.event === "limit") { m.limit = x.max_rounds; return; }
  m.tools = m.tools || [];
  let t = m.tools.find((y) => y.id === x.id);
  if (!t) { t = {id: x.id, name: x.name, at: m.text.length, rat: m.reasoning.length, state: "writing"}; m.tools.push(t); }
  if (x.event === "call") {
    Object.assign(t, {name: x.name, server: x.server, tool: x.tool, arguments: x.arguments, round: x.round, state: "running"});
    if (x.alias) t.alias = x.alias;         // todo #mcp-tool-alias: the name the model wrote, when an alias moved it
    delete t.argsText;                    // the finished arguments replace the pieces that streamed in
  } else if (x.event === "args") {
    t.argsText = (t.argsText || "") + (x.text || "");     // todo #tool-args-stream: the call's JSON arriving piece by piece
  } else if (x.event === "result") {
    Object.assign(t, {result: x.text, ok: x.ok, chars: x.chars, truncated: x.truncated, ms: x.ms,
                      state: x.skipped ? "skipped" : x.ok ? "done" : "error"});
    // what the tool saw.  Shown in the block, kept with the conversation, and sent back on every later request
    // exactly as the loop put it into the prompt (item ai-image-visible).  serve caches the picture to disk and
    // hands the page a same-origin url: the bytes are fetched lazily for display, and the saved record keeps the
    // short url instead of the base64, so a screenshot costs the record a few dozen characters.
    if (Array.isArray(x.images)) t.images = x.images;
    t.vision = !!x.vision;                   // the gate that decided whether the model saw it at all
  }
}
// the context fill for a finished turn (todo #context-percent): the stream's usage chunk (prompt + completion)
// over the engine's window, with a hover breakdown that names the cached prefix - "54% full" is far more
// actionable when you can see 40 points of it was a reused prefix.  Null until a turn has usage, or when the
// engine has not reported a window size (health.max_context 0 before /health answers).
function ctxInfo(m) {
  const u = m.usage, max = health.max_context || 0;
  if (!u || !max) return null;
  const prompt = u.prompt_tokens || 0, out = u.completion_tokens || 0;
  const cached = (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0;
  const used = prompt + out, pct = used / max * 100, cachedPct = prompt ? cached / prompt * 100 : 0;
  // thinking and tool-call tokens are not in the OpenAI usage chunk, so they are estimates (~4 chars/token);
  // prompt/output/cached are exact.
  const think = Math.round((m.reasoning || "").length / 4);
  const toolRes = Math.round((m.tools || []).reduce((s, t) => s + (t.result || "").length + JSON.stringify(t.arguments || {}).length, 0) / 4);
  const tip = `Context: ${fmt(used)} of ${fmt(max)} tokens (${fmt(pct, 1)}%)` +
              `\nPrompt read: ${fmt(prompt)} tokens` +
              (cached && prompt ? `, ${fmt(cached)} (${fmt(cachedPct, 1)}%) reused from the cache` : "") +
              `\nGenerated: ${fmt(out)} tokens (thinking + answer)` +
              (think ? `\nThinking: ~${fmt(think)} tokens (estimate)` : "") +
              (toolRes ? `\nTool calls: ~${fmt(toolRes)} tokens of arguments + results (estimate)` : "");
  return {pct: fmt(pct, 1), tip};
}
// a live estimate of a streaming turn's meta (todo #edit-posts): tokens/rate/context update about once a second
// as the answer arrives.  These are estimates (token count from characters, ~4/word) - the exact figures come from
// the usage chunk when the turn ends (ctxInfo).
function liveMeta(m) {
  // no stats until thinking or output actually starts (todo #edit-posts)
  if (!(m.reasoning || "").length && !(m.text || "").length && !(m.tools || []).length) return "";   // no stats until thinking or output starts
  // cumulative output for the WHOLE turn: the poll's `generated` is per-round and resets to 0 when a new round
  // starts after a tool call, so noteLive accumulates it across rounds onto m._gen. Fall back to a character
  // estimate before the poll has reported anything.
  const chars = (m.text || "").length + (m.reasoning || "").length;
  const gen = (m._gen != null) ? m._gen : Math.round(chars / 4);
  const secs = m._firstTok ? (Date.now() - m._firstTok) / 1000 : 0;   // generation time only, not the prompt read
  const rate = secs > 0.5 ? ` · ${fmt(gen / secs, 1)} tok/s` : "";
  const ran = (m.tools || []).length;   // count tool calls as soon as they start, not only after they finish
  const calls = ran ? ` · ${ran} tool call${ran > 1 ? "s" : ""}` : "";
  // context: the actual prompt size and output from the poll's live metrics (lastLive); "-" until we know.
  let ctx = " (– context)";
  if (health.max_context) {
    const used = ((lastLive && lastLive.prompt_tokens) || 0) + gen;
    const pct = Math.round(used / health.max_context * 100);
    if (pct > 0) ctx = ` (~${pct}% context)`;
  }
  return `${fmt(gen)} tokens${rate}${calls}${ctx}`;
}
// accumulate the turn's output across MCP rounds: `generated` counts the current round only and drops when a new
// round starts, so add its growth and reset the round baseline when it falls (todo #edit-posts).
function noteLive() {
  if (!busy || !lastLive || lastLive.generated == null) return;
  const m = busy.msg, g = lastLive.generated;
  if (m._roundGen == null) { m._roundGen = g; m._gen = g; }
  else if (g >= m._roundGen) { m._gen += g - m._roundGen; m._roundGen = g; }   // same round, more output
  else { m._gen += g; m._roundGen = g; }                                       // new round: generated reset
}
function updateAssistant(el, m, streaming) {
  renderBubble(el, m, streaming);
  syncError(el, m);
  const bubble = el.querySelector(".st-bubble");
  if (streaming) el.classList.add("streaming"); else el.classList.remove("streaming");   // hides the Edit button mid-turn (CSS)
  // live meta while streaming, refreshed about once a second (not every frame - the context estimate walks the
  // history); the exact figures replace it when the turn ends.
  if (streaming) {
    if (!m._metaAt || Date.now() - m._metaAt > 1000) { m._metaAt = Date.now(); el.querySelector(".meta-text").textContent = liveMeta(m); }
  } else el.querySelector(".meta-text").textContent = m.meta || (m.stopped ? "Stopped" : "");
  // the "(NN% context)" span: shown only once the turn has usage and the window is known, so it is absent while
  // a turn streams and on a stopped turn that never got a usage chunk (updateAssistant runs on reload too, so a
  // saved m.usage brings it back).
  const ctxEl = el.querySelector(".ctx-pct"), ci = ctxInfo(m);
  if (ci) { ctxEl.hidden = false; ctxEl.textContent = `(${ci.pct}% context)`; ctxEl.title = ci.tip; }
  else { ctxEl.hidden = true; ctxEl.textContent = ""; ctxEl.title = ""; }
  const copyEl = el.querySelector("[data-msg-copy]");
  if (copyEl) copyEl.hidden = streaming || (m.role !== "user" && !m.text);   // user posts always have text to copy
  const mdb = el.querySelector("[data-md-toggle]");
  if (mdb) mdb.hidden = !m.text && !m.reasoning && !(m.tools && m.tools.length);   // no md control until something is shown (not while reading the prompt)
  // todo #no-placeholder: nothing that only pretends to be output.  There is no box until the model has produced something
  // real - an answer or a tool call.  Thinking now lives inside the bubble, so a thinking-only message
  // keeps the element (hiding it would hide the thinking with it) and drops its chrome: .thinking-only below.
  // A finished message that delivered nothing keeps its meta row, so a stopped or empty turn is still visible
  // as one.  An error is not output and no longer lives in the bubble, so it does not hold one open either: the
  // error block under the bubble is what says the turn failed.
  const hasOutput = !!m.text || !!(m.tools && m.tools.length);
  bubble.hidden = !hasOutput && !m.reasoning;
  if (!hasOutput && m.reasoning) bubble.classList.add("thinking-only"); else bubble.classList.remove("thinking-only");
  // the meta row stays visible during a streaming turn so the live stats (tokens/rate/context) show even while
  // only thinking has arrived (todo #edit-posts); only a finished turn that produced nothing keeps a bare meta.
  el.querySelector(".st-msg__meta").hidden = false;
}
// A message waiting behind this chat's turn (todo #queue-other-chats). It is not a conversation message: it
// never enters `messages`, so the replay and the engine's prefix never see it until it fires. One row per
// pending message, with Cancel; a post that came back from the record also gets Send, because it waits for
// the click rather than firing itself on page load.
function queuedEl(q) {
  const bits = [];
  if ((q.images || []).length) bits.push(`${q.images.length} picture${q.images.length > 1 ? "s" : ""}`);
  if ((q.files || []).length) bits.push(`${q.files.length} file${q.files.length > 1 ? "s" : ""}`);
  const row = node("div", "st-msg st-msg--user queued");
  row.dataset.qid = q.id;
  row.innerHTML = `<div class="st-bubble">${esc(q.text || "")}</div>` +
    (bits.length ? `<div class="muted small">${bits.join(" · ")}</div>` : "") +
    `<div class="queued__bar"><span class="muted small">queued</span>` +
    `<button class="st-btn st-btn--secondary" data-q-send type="button"${q.held ? "" : " hidden"}>Send</button>` +
    `<button class="st-btn st-btn--secondary" data-q-cancel type="button">Cancel</button></div>`;
  return row;
}
// Cancel gives the text back to the box instead of eating it; Send is the click that fires a held post.
function queuedClick(e) {
  const row = e.target.closest(".queued");
  if (!row) return false;
  const send = e.target.closest("[data-q-send]"), cancel = e.target.closest("[data-q-cancel]");
  if (!send && !cancel) return false;               // only the two buttons: never swallow a click inside the
  const q = (chat.queue || []).find((x) => x.id === row.dataset.qid);   // row that might belong to something else
  if (!q) return true;                              // the row is stale: change nothing
  if (cancel) {
    chat.queue = chat.queue.filter((x) => x.id !== q.id);
    writeChat(chat);
    $("input").value = q.text;
    autosize();
    saveDraft();
    renderChat();
  } else {
    chat.queue = chat.queue.filter((x) => x.id !== q.id);
    writeChat(chat);
    renderChat();
    startTurn(chat, q);                              // the click is the ask; nothing fires on its own here
  }
  return true;
}

function renderChat() {
  const box = $("chat");                          // `box`, not `chat`: the queue below belongs to the chat object
  box.querySelectorAll(".st-msg").forEach((e) => e.remove());
  box.querySelectorAll(".sysrow").forEach((e) => e.remove());
  const sys = sysRowHtml();
  if (sys) box.insertAdjacentHTML("beforeend", sys);   // before the messages below, which is what puts it first
  $("chat-empty").hidden = messages.length > 0;
  // One message that fails to draw must not take the rest of the chat with it.  This loop used to call msgEl()
  // bare, and an exception anywhere inside it - in markdown(), in a part sync, in a record with a field the page
  // does not expect - left every row after it undrawn: the chat went blank from that message on, and the same
  // throw blanked it again on every redraw, so no amount of deleting fixed it (the owner, 2026-11-28: "the error
  // message replaces all of the messages... the conversation is no longer resumable").  The row that failed is
  // replaced by a line naming it, and the conversation keeps everything else it has.
  messages.forEach((m, i) => box.appendChild(msgRow(m, i)));
  for (const q of (chat.queue || [])) box.appendChild(queuedEl(q));   // waiting behind the turn, in order
  hydrateToolImages(box);                             // tool pictures are fetched lazily, once per url
  renderSidebar();                                // the name in the list follows the first question
  // A chat that starts with a system prompt should look exactly as it did without one: the prompt is above the
  // first message, and the view opens with that message at the top. Once the conversation is longer than the
  // first exchange, the normal follow-the-bottom rule applies - scrolling to the top of a 400-message chat on
  // open would be the opposite of useful.
  if (sys && messages.length <= 2 && scrollToFirstMessage()) return;
  scrollDown(true);
}
// Put the first message at the top of the scroll box.  Measured from rects rather than offsetTop, because
// offsetTop is relative to the nearest positioned ancestor and #chat is not one.  Returns false when there is
// nothing to measure (the harness stub has no layout) so the caller falls back to the usual behaviour.
function scrollToFirstMessage() {
  const s = $("chat-scroll"), row = $("chat").querySelector(".st-msg");
  if (!s || !row || !row.getBoundingClientRect || !s.clientHeight) return false;
  const top = row.getBoundingClientRect().top - s.getBoundingClientRect().top + s.scrollTop;
  s.scrollTop = Math.max(0, top);
  autoTop = s.scrollTop;      // read back: a browser clamps it, and our own scroll must not look like a fight
  return true;
}
// The system prompt of the chat on screen (todo #system-prompt): visible text above the first message, not a
// fold - the whole point is that you scroll up and read what the conversation was told.  It appears once the
// chat has a message: on a blank chat there is nothing it belongs to yet, and the row would be the only thing
// on the page.  No caption beside it - the label says what it is (AGENTS.md: never state what the reader
// already sees).
function sysRowHtml() {
  const t = String((chat && chat.sys) || "");
  if (!t.trim() || !messages.length) return "";
  return `<div class="sysrow"><div class="sysrow__head"><span class="sysrow__label">System prompt</span>` +
         `<button class="st-btn st-btn--secondary" data-sys-edit type="button">Edit</button></div>` +
         `<div class="sysrow__text">${esc(t)}</div></div>`;
}
// Editing it re-reads: the system turn is the first thing in the prompt, so the conversation reads its history
// once with the new words.  The number is said, not hidden (AGENTS.md), and it is the same figure the MCP
// toggle note uses.
function editSysRow() {
  const row = $("chat").querySelector(".sysrow");
  if (!row || !chat) return;
  if (row._editing) return;                             // already open; a second click does not stack boxes
  row._editing = true;                                  // a flag on the node, not a querySelector: the harness
  // stub invents a node for any selector it cannot find, and a browser returns null - the flag is true in both
  const head = row.querySelector(".sysrow__head");
  const body = row.querySelector(".sysrow__text");
  const ta = document.createElement("textarea");
  ta.className = "st-input sysrow__area";
  ta.value = chat.sys || "";
  // big enough to read a whole prompt in, and it grows as you type: a system prompt is a paragraph, and a
  // four-line box makes editing one a game of scrolling (the owner, 2026-11-22)
  ta.rows = Math.min(24, Math.max(10, (chat.sys || "").split("\n").length + 2));
  const grow = () => {
    if (!ta.scrollHeight) return;                      // no layout to measure (a hidden box, the test stub)
    ta.style.height = "auto";
    ta.style.height = `${Math.max(220, ta.scrollHeight)}px`;
  };
  ta.addEventListener("input", grow);
  grow();
  ta.setAttribute("aria-label", "System prompt for this chat");
  const n = chatPromptTokens();
  const acts = document.createElement("div");
  acts.className = "sysrow__acts";
  const save = document.createElement("button");
  save.className = "st-btn st-btn--primary"; save.type = "button"; save.textContent = "Save";
  const cancel = document.createElement("button");
  cancel.className = "st-btn st-btn--secondary"; cancel.type = "button"; cancel.textContent = "Cancel";
  const cost = document.createElement("span");
  cost.className = "muted small";
  cost.textContent = n ? `This re-reads ${fmt(n)} tokens in this conversation.` : "";
  acts.append(save, cancel, cost);
  body.replaceWith(ta);
  head.replaceWith(acts);
  ta.focus();
  save.onclick = () => {
    const v = ta.value;
    if (String(v).trim() === String(chat.sys || "").trim()) { renderChat(); return; }   // nothing changed, nothing to pay
    chat.sys = v;
    writeChat(chat);
    renderChat();
    toast("success", "System prompt set", String(v).trim() && n
      ? `The next message reads ${fmt(n)} tokens again.` : "");
  };
  cancel.onclick = () => renderChat();
}
// the row for a message in the chat currently on screen.  send() used to capture one element and paint into it
// for the whole turn, which broke the moment the chat was re-rendered - renderChat() removes every .st-msg, so
// the stream kept painting a detached node and the answer vanished (LESSONS.md, "Four traps in that same render
// path", trap 1).  Resolving it each frame is what makes switching chats safe.
function rowOf(m, c = chat) {
  if (!c || c.id !== chatId) return null;           // another chat is on screen: nothing to paint into
  const i = c.messages.indexOf(m);                  // -1 when the message is not in this conversation
  if (i < 0) return null;
  // +e.dataset.i: dataset values are text in a real DOM and numbers in the stub; neither should matter
  return Array.from($("chat").children).find((e) => +e.dataset.i === i) || null;
}
// how far from the bottom of a scroll container still counts as "at the bottom"
const nearEnd = (s, px) => s.scrollHeight - s.scrollTop - s.clientHeight < px;
function nearBottom() { return nearEnd($("chat-scroll"), 120); }
// The page follows the bottom while an answer streams, and that follow has 120 px of slack - so a reader who
// scrolls up a little is dragged back to the bottom every frame, which is what item autoscroll-cooldown is
// about.  A scroll that leaves the chat above where the PAGE put it is the reader fighting it: hold the follow
// off for a few seconds, and resume the moment they come back down (or when the hold expires, if they never
// do).  The test is a comparison against where we put the chat, not a consumed flag: the page's own scroll
// fires this same event, and a browser queues it (LESSONS.md).  autoTop is read back after the assignment,
// because a real browser clamps scrollTop to the bottom - recording scrollHeight would make our own follow
// look like the reader scrolling up.
const FOLLOW_HOLD_MS = 2500, FIGHT_PX = 24;
let followHeldUntil = 0, autoTop = -1;
function stickBottom() { const s = $("chat-scroll"); s.scrollTop = s.scrollHeight; autoTop = s.scrollTop; }
const following = () => nearBottom() && performance.now() >= followHeldUntil;
function scrollDown(force) { if (force) { followHeldUntil = 0; stickBottom(); } else if (following()) stickBottom(); }
$("chat-scroll").addEventListener("scroll", () => {
  const s = $("chat-scroll");
  if (autoTop < 0) return;                                  // the page has not moved the chat in this visit
  if (s.scrollTop < autoTop - FIGHT_PX) followHeldUntil = performance.now() + FOLLOW_HOLD_MS;
  else followHeldUntil = 0;                                 // back at the bottom: follow again
});

$("chat").addEventListener("click", (e) => {
  if (queuedClick(e)) return;                        // a queued post: Cancel gives the text back, Send fires it
  if (e.target.closest("[data-sys-edit]")) { editSysRow(); return; }   // the chat's own system prompt
  const cc = e.target.closest("[data-code-copy]");
  if (cc) { copyText(cc.closest(".st-code").querySelector("pre").textContent, cc); codeBtnDone(cc, e); return; }
  // A live HTML block (item html-block-preview): Code/Run flips the pane, Split shows both, Full takes the
  // window.  The state is a class on the block and nothing else - no per-message record - so a reload returns
  // every block to its default, the same rule a tool block's open state already follows.
  const cmo = e.target.closest("[data-code-mode]");
  if (cmo) {
    const box = cmo.closest(".st-code");
    codeMode(box, box.classList.contains("st-code--run") ? "code" : "run", cmo);
    codeBtnDone(cmo, e);
    return;
  }
  const csp = e.target.closest("[data-code-split]");
  if (csp) {
    const box = csp.closest(".st-code"), on = box.classList.toggle("st-code--split");
    if (on) box.classList.remove("st-code--run");      // split is source AND preview: the source stays shown
    csp.setAttribute("aria-pressed", String(on));
    codeBtnDone(csp, e);
    return;
  }
  const crl = e.target.closest("[data-code-reload]");
  if (crl) { reloadCodeFrame(crl.closest(".st-code")); codeBtnDone(crl, e); return; }
  const cfl = e.target.closest("[data-code-full]");
  if (cfl) {
    const box = cfl.closest(".st-code");
    if (box.classList.contains("st-code--full")) leaveCodeFull(box, cfl);
    else enterCodeFull(box, cfl);
    codeBtnDone(cfl, e);
    return;
  }
  const ti = e.target.closest("[data-tool-img]");        // a picture the tool returned (item ai-image-visible)
  if (ti) { openViewer({kind: "image", name: ti.getAttribute("data-tool-name") || "image",
                        url: ti.getAttribute("src")}); return; }
  const mc = e.target.closest("[data-msg-copy]");
  if (mc) {
    const m = messages[+mc.closest(".st-msg").dataset.i];
    // plain click = the answer (as it always was); Shift = the answer and the thinking; Ctrl/Cmd+Shift =
    // everything, the tool calls and their results included.  A user post goes as the model saw it: its text
    // plus the contents of the files attached to it (fileBlock is what put them in the prompt), so a copy and
    // paste of that post carries the attachment instead of quietly dropping it.  A picture cannot ride in plain
    // text, and the toast says so rather than letting the paste come back short.
    const level = (e.ctrlKey || e.metaKey) && e.shiftKey ? 2 : (e.shiftKey ? 1 : 0);
    const txt = m.role === "user" ? userText(m) : (level ? turnMarkdown(m, level) : (m.text || ""));
    const nimg = (m.images || []).length;
    const title = m.role === "user"
      ? (nimg ? `Copied your message; its ${nimg > 1 ? nimg + " pictures" : "picture"} cannot go in text` : "Copied your message")
      : ["Copy the answer", "Copied the answer and the thinking",
         `Copied everything (${fmt(txt.length)} characters, tool calls included)`][level];
    copyText(txt, mc, title);
    return;
  }
  const rt = e.target.closest("[data-msg-retry]");
  if (rt) {
    const el = rt.closest(".st-msg"), m = messages[+el.dataset.i];
    retryTurn(m);
    return;
  }
  const mb = e.target.closest("[data-md-toggle]");
  if (mb) {
    const el = mb.closest(".st-msg"), m = messages[+el.dataset.i];
    if (!m) return;
    m.md = !msgMd(m);                                   // this message now has a choice of its own
    mb.setAttribute("aria-checked", String(m.md));
    mb.title = `Render this message as markdown (${m.md ? "on" : "off"})`;
    if (m.role === "user") {
      const b = el.querySelector(".st-bubble");
      if (m.md) b.innerHTML = markdown(m.text || ""); else b.textContent = m.text;
    } else renderBubble(el, m, !!busy && busy.msg === m);   // the parts machinery redraws it, mode and all
    if (!busy) saveChat();                              // the choice belongs to the chat, not to this page load
    return;
  }
  const me = e.target.closest("[data-msg-edit]");
  if (me) {
    if (busy) { toast("info", "Can't edit yet", "Stop the answer first."); return; }   // editing mid-turn would fight the stream
    const el = me.closest(".st-msg"), m = messages[+el.dataset.i];
    if (!m) return;
    if (activeEdit && activeEdit.m === m) return;       // this post is already being edited - a second click does nothing
    if (activeEdit) {                                   // another box is open: ask to discard it before switching
      if (!confirm("Discard the edit you are working on?")) return;
      activeEdit.close();
    }
    if (m.role === "assistant" && m.tools && m.tools.length) openEditModeMenu(m, el, me);
    else openEditBox(el, m, "full");
    return;
  }
  const md = e.target.closest("[data-msg-delete]");
  if (md) {
    if (busy) { toast("info", "Can't delete yet", "Stop the answer first."); return; }   // can't delete a live turn
    if (!confirmDiscardEdit()) return;                                                    // don't delete under an open edit
    const el = md.closest(".st-msg"), i = +el.dataset.i, m = messages[i];
    if (m) openDeletePostModal(m, i);
    return;
  }
  // tool blocks are not opened here: a click handler that prevented the default and asked for a rebuild lost the
  // click whenever the rebuild replaced the node between mousedown and mouseup, which is most of the time while
  // the answer streams.  The browser opens them; the toggle listener below remembers it.
});
$("chat").addEventListener("toggle", (e) => {
  const d = e.target;
  if (d.tagName !== "DETAILS") return;
  if (d.classList.contains("tool-call")) {
    const el = d.closest(".st-msg"), m = messages[+el.dataset.i];
    const t = m && m.tools && m.tools[+d.dataset.tool];
    if (!t) return;
    // Is this the reader, or us?  toolSync sets d.open itself, and a browser queues the toggle event, so a
    // one-shot flag is not safe: with two events in flight the first eats the flag and the second - our own
    // change - is read as a click.  That sets t.open, toolOpen short-circuits on it, and the block never folds
    // again until send() clears it at the end of the turn.  Compare instead: if the element now holds what the
    // rule already wants, nobody clicked.
    if (d.open === toolOpen(t, m, +d.dataset.tool, !!(busy && busy.msg === m))) return;
    t.open = d.open;                                  // no longer undefined: this block's own choice decides now
    if (d.open) syncToolBody(d.querySelector(".st-collapse__body"), t);   // built only while open: a result can be 20,000 characters
    return;
  }
  if (!d.classList.contains("think")) return;
  if (d._auto) { d._auto = false; return; }          // our own open/close, not the user's
  d.dataset.touched = "1";                           // and from here on the page never touches this one again
  const body = d.querySelector(".thinking");
  if (d.open && body.dataset.pending) {              // a block that was closed while it streamed fills on opening
    const el = d.closest(".st-msg"), m = messages[+el.dataset.i];
    const p = (el.querySelector(".st-bubble")._blocks || []).find((x) => x.i === +d.dataset.think);
    if (p && m) renderThinkBody(body, (m.reasoning || "").slice(p.from, p.to), msgMd(m) && !(busy && busy.msg === m));
    delete body.dataset.pending;
  }
}, true);
// A block the reader has scrolled into is a block they are reading, and the fold control must not take it away
// under them (todo #keep-boxes-open-on-interact).  A click already said so - dataset.touched for a thought,
// t.open for a call - but a scroll did not, so scrolling into a long thought and then having it collapse at the
// end of the run was the reported bug.  scroll does not bubble, so this is on #chat in the capture phase, like
// the toggle listener above.  Whose scroll is it?  The page follows its own output by moving a body to its end
// (syncThink, syncToolBody), and that leaves the body near its end - which is where the reader already was when
// the follow began - so a body that ends up near its end is not read as the reader moving it.  A comparison
// against intent, not a consumed flag: a browser queues scroll events the way it queues toggle events.
$("chat").addEventListener("scroll", (e) => {
  const box = e.target;
  if (!box || !box.classList || !box.closest) return;
  const det = box.closest(".st-collapse");
  if (!det || det === box || nearEnd(box, 48)) return;      // 48px: the same slack the follow rule uses
  if (det.classList.contains("think")) {
    det.dataset.touched = "1";                              // syncThink leaves this block alone for the turn
  } else if (det.classList.contains("tool-call")) {
    const el = det.closest(".st-msg"), m = messages[+el.dataset.i];
    const t = m && m.tools && m.tools[+det.dataset.tool];
    if (t) t.open = true;                                   // the reader's choice: held for the turn, never saved
  }
}, true);

function apiMessages(c = chat) {
  const out = [];
  // The chat's own system prompt, frozen when it started (todo #system-prompt). The template merges a leading
  // system message into the first system turn, after the tools block (serve/chat_template.jinja:84), so the
  // tools block and the pinned prefix keep matching and only that chat pays if it changes.
  if (c && String(c.sys || "").trim()) out.push({role: "system", content: c.sys});
  const t = turnIn(c.id);                        // the answer being asked for now is not history yet, and it
  for (const m of c.messages) {                  // belongs to whichever chat is asking
    if (m.role === "user") {
      const imgs = (m.images || []).filter((i) => i.url);
      const text = userText(m);
      out.push({role: "user", content: imgs.length ? [{type: "text", text},
        ...imgs.map((i) => ({type: "image_url", image_url: {url: i.url}}))] : text});
    } else if (!(t && t.msg === m)) {
      out.push(...assistantMessages(m, settings.mcpthink === true));
    }
  }
  return out;
}
// An answer that used MCP tools goes back as the model wrote it: per round the text before the calls, the calls and
// their results (as the model read them), then the rest - so the next question can build on what the tools found.
function assistantMessages(m, keepThinking) {
  // A turn that delivered nothing at all - no answer, no thinking, no call - is not part of the conversation. It
  // is what a failed turn leaves behind (todo #error-not-replace-chat), and it used to go back as an empty
  // assistant turn, which the server then dropped (serve/frontend.py, #843) - so the round trip cost a message
  // in the browser's record for no effect on the prompt. Leaving it out here makes the history exactly what it
  // was before the attempt, whether or not the reader deletes the error row: the conversation stays resumable,
  // which is the half of the report that deleting the message did not fix.
  if (emptyTurn(m)) return [];
  const ran = (m.tools || []).filter((t) => t.round != null && t.result != null && t.state !== "skipped");
  // #1392: a turn with no answer text (only reasoning, a stop before the first content token, or an error) still goes
  // back as an assistant turn, so the history keeps alternating and a reasoning model sees that it already answered.
  // The server leaves such a turn out of the prompt itself (serve/frontend.py, #843); reasoning_content rides along.
  if (!ran.length) {
    const msg = {role: "assistant", content: m.text || ""};
    // The engine decoded this turn's thinking as tokens of its own. If the replay leaves it out the template renders
    // an EMPTY thinking block for the turn, the exact-prefix reuse breaks at this turn's boundary, and every later
    // request re-reads from the last checkpoint before it - for the first answer of a chat, the whole conversation.
    // With the switch off the prompt stays small, exactly as it was (#2100).
    if (keepThinking && m.reasoning) msg.reasoning_content = m.reasoning.trim();
    else if (!m.text && m.reasoning) msg.reasoning_content = m.reasoning;   // #1392: a thinking-only turn rides along either way
    return [msg];
  }
  const out = [];
  let pos = 0, rpos = 0;
  const reas = m.reasoning || "";
  for (const r of [...new Set(ran.map((t) => t.round))]) {
    const calls = ran.filter((t) => t.round === r);
    const at = Math.min(Math.max(pos, calls[0].at || 0), m.text.length);
    const msg = {role: "assistant", content: m.text.slice(pos, at).trim(),
                 tool_calls: calls.map((t) => ({id: t.id, type: "function", function: {name: t.name, arguments: JSON.stringify(t.arguments || {})}}))};
    // #2100: only when the switch is on does the round's thinking go back, and it must match what the server put in
    // the prompt for that round (serve/server.py, run_with_mcp): the two rebuilds have to tokenize identically, or the
    // engine's checkpoint stops matching and the chat re-reads everything past the first tool round.  t.rat is the
    // thinking length when the call started, which is where this round's thinking ends.
    if (keepThinking) {
      const rat = Math.min(Math.max(rpos, calls[0].rat || 0), reas.length);
      const think = reas.slice(rpos, rat).trim();
      if (think) msg.reasoning_content = think;
      rpos = rat;
    }
    out.push(msg);
    // The picture rides back in the shape a CLIENT sends (image_url), which openai_to_messages turns into the same
    // internal part run_with_mcp built for the model.  Sending the internal shape back gets a 400, and sending only
    // the text makes the next request stop matching the tokens the engine already holds at this message, so the
    // chat re-reads everything after it and the model forgets what it saw (item ai-image-visible).
    for (const t of calls) {
      // replayed as the payload, the way the loop built it: the bytes are in this record, so the round's prompt
      // is the same one the engine already read and the prefix keeps matching.  It used to send
      // strata-tool-media:<file> and let serve resolve the file - which only worked while that folder still
      // existed, and only on a server that had ever had one.
      // Gated on t.vision because that is what decided whether the picture went to the model at all.
      const pics = t.vision ? (t.images || []).filter((p) => safeToolMedia(p.url)) : [];
      out.push({role: "tool", tool_call_id: t.id,
                content: pics.length
                         ? [{type: "text", text: t.result},
                            ...pics.map((p) => ({type: "image_url", image_url: {url: p.url}}))]
                         : t.result});
    }
    pos = at;
  }
  // The thinking after the LAST call is the run that led to the answer, and the engine decoded that too. Leaving it
  // out makes the template render an empty thinking block for this turn, so the next request's prefix breaks at this
  // turn's boundary: the answer's own thinking, the answer and the new message all go back through prefill.
  const rest = m.text.slice(pos).trim(), tail = keepThinking ? reas.slice(rpos).trim() : "";
  if (rest || tail) {
    const msg = {role: "assistant", content: rest};
    if (tail) msg.reasoning_content = tail;
    out.push(msg);
  }
  return out;
}

// closing the tab or reloading mid-request ends the request: the server sees the disconnect and stops the
// model, so nothing you were waiting for is kept.  While one is running the browser is asked to confirm first.
// The listener exists only while a request is running - a permanent one is what makes a browser refuse to
// keep the page in its back/forward cache.
function warnOnLeave(e) {
  e.preventDefault();
}
function setBusy() {
  const mine = !!busy || queueWaiting(chat);   // a turn in the chat you are looking at, or posts waiting behind one
  $("stop-btn").hidden = !mine;
  $("send-btn").disabled = false;            // a second message in this chat queues behind its turn instead
  // of being refused - and another chat's turn never stopped this one anyway
  $("composer-hint").textContent = mine ? "" : "Shift+Enter: new line";
  // the warning covers every turn: leaving the page loses them all, not just the visible one
  if (turns.length) window.addEventListener("beforeunload", warnOnLeave);
  else window.removeEventListener("beforeunload", warnOnLeave);
  renderSidebar();                           // the list shows which conversations are answering
}

// editOf (todo #edit-posts): resend from an edited user post.  It is changed in place, everything after it is
// dropped (the old answer and all later turns), and a fresh turn is generated - so the edited post is the last
// user turn the model sees.  With no editOf, send() works exactly as before (composer + attachments).
async function send(editOf) {
  if (editOf) {
    if (turnIn(chatId)) return;
    if (!(editOf.text || "").trim() && !(editOf.images || []).length && !(editOf.files || []).length) return;   // the box saved text/attachments onto editOf
    const idx = messages.indexOf(editOf);
    if (idx < 0) return;                             // it is no longer in this conversation
    messages.length = idx + 1;                       // drop the old answer and everything after it
    return startTurn(chat, null);                    // the edited post is already the last user message
  }
  const text = $("input").value.trim();
  if (!text && !attachments.length) return;
  const key = draftKey();                            // taken before the message lands: a blank chat is keyed differently
  const item = {text, images: attachments.filter((a) => a.kind !== "file"),
                files: attachments.filter((a) => a.kind === "file")};
  attachments = [];
  renderAttachments();
  $("input").value = "";
  autosize();
  store.set(key, "");                                // sent: that draft is spent
  if (turnIn(chatId)) { queuePush(chat, item); return; }   // this chat is answering: line up behind its turn
  return startTurn(chat, item);
}
// The queue inside one chat (todo #queue-other-chats).  A pending message lives on the chat record, not in
// `messages`, so it is not part of what gets sent until its turn comes - and it survives a crash or a reload
// for the same reason.  Queued in this session fires on its own when the turn ahead of it ends; a queued post
// that came back from the record waits for a click, because firing itself on page load spends tokens nobody
// asked for (the owner's call, 2026-11-22).
// Posts this chat is holding back for its next turn (todo #queue-other-chats). A held post waits for a Send
// click - which is also what Stop does to them, so "stopped" means stopped.
const queueWaiting = (c) => (((c || {}).queue) || []).some((q) => !q.held);   // c is null before the store opens
function queuePush(c, item) {
  (c.queue = c.queue || []).push({id: mid(), text: item.text, images: item.images || [],
                                  files: item.files || [], time: Date.now()});
  writeChat(c);
  if (c.id === chatId) renderChat();
  renderSidebar();
}
function queueTake(c) {                              // the next message this chat will send by itself
  const q = c.queue || [];
  const i = q.findIndex((x) => !x.held);
  if (i < 0) return null;
  const [item] = q.splice(i, 1);
  writeChat(c);
  return item;
}
// One way out of a failed turn (the owner, 2026-11-28).  The question stays, the failed answer goes, and the same
// request is made again - the same operation as editing a post and resending (send(editOf)) with nothing changed,
// and one click rather than a retype, because whatever failed (the image encoder, the engine, a connection that
// died) has usually recovered by the time the reason is on the screen.  What the failed turn had already produced
// goes with it: a retry starts the answer over.
function retryTurn(m) {
  if (!m || m.role !== "assistant") return;
  if (turns.some((t) => t.msg === m)) { toast("info", "Still answering", "Stop the answer first."); return; }
  const c = chats.find((x) => (x.messages || []).includes(m));   // the chat that holds it, not the one on screen
  if (!c) return;
  const i = c.messages.indexOf(m);
  if (!(i > 0 && c.messages[i - 1].role === "user")) {
    // the post it was answering is gone (deleted with "below" off), so there is no question left to re-ask
    toast("info", "Nothing to resend", "The message this turn was answering is no longer in the chat.");
    return;
  }
  c.messages.splice(i, 1);
  if (c.id === chatId) { messages = c.messages; renderChat(); }
  writeChat(c);
  startTurn(c, null);                                // its last message is the question, which is what gets asked
}

// How long an open stream may say nothing at all before the turn is given up on.  The server keeps a quiet
// stream alive on purpose every QUEUE_BEAT_S/KEEPALIVE_S = 10 s (server.py), so 60 s of silence is a dead
// connection rather than a slow model - and a turn that never ends holds its chat's queue behind it.
const TURN_QUIET_S = 60;
// The turn itself, for whichever chat asked - the open one or one answering in the background. Everything
// that used to read the module-level chat/messages now reads the chat the turn belongs to.
async function startTurn(c, item) {
  const msgs = c.messages;
  c.time = Date.now();                              // the chat moves to the top when YOU send, and stays there
                                                    // while the answer arrives (the owner, 2026-11-22)
  if (item) msgs.push({id: mid(), role: "user", text: item.text, images: item.images, files: item.files,
                       time: Date.now()});
  const m = {id: mid(), role: "assistant", text: "", reasoning: "", time: Date.now(), turnStart: Date.now()};
  msgs.push(m);
  if (c.id === chatId) renderChat();
  // mark the new turn's row streaming right away (Edit button hidden from the first frame, no flicker) and show a
  // first live meta, so stats appear during thinking, not only once output arrives (todo #edit-posts).
  const asstEl = rowOf(m, c);                        // look it up by index, not lastElementChild (that capture is unsafe - #switch-while-running)
  if (asstEl) { asstEl.classList.add("streaming"); asstEl.querySelector(".meta-text").textContent = liveMeta(m); }
  const controller = new AbortController();
  const turn = {controller, msg: m, chat: c, chatId: c.id};   // which conversation this turn belongs to, not which is open
  turn.mcpSig = mcpSignature();                      // the list this turn will be read against; see mcpPaid
  turns.push(turn);                                  // the server's FIFO takes them in this order
  rebindBusy();                                      // the open chat's turn, if this is it
  lastLive = null;                                   // new turn: drop the previous turn's held live figures
  setBusy();
  pollNow();               // todo #poll-on-enter: pressing Enter must not wait for the next idle poll (up to
                           // POLL_IDLE_MS = 15 s away, so the pill reads Idle while the engine is already
                           // working).  schedulePoll clears the pending timer first, so this cannot fork a
                           // second chain (the metrics-lite lesson).


  let firstAt = null, thinkStart = null, usage = null, frame = 0;
  let lastSave = 0;
  let quiet = null;
  const persist = (force = false) => {
    const now = Date.now();
    if (!force && now - lastSave < 1000) return;
    lastSave = now;
    saveChat(c);
  };
  // Everything from writing the question to the record through the end of the stream, in one try.  A throw in the
  // part BEFORE the fetch used to escape startTurn as an unhandled rejection with the turn still in `turns`, and
  // send() then queued every later message of this chat behind a turn that had already stopped existing: the
  // conversation could not be resumed, and deleting the message that showed the error changed nothing, because
  // what was blocking it was here and not in the messages (the owner, 2026-11-28).  One real way to throw there:
  // writeChat's db.transaction(), which throws outright when the browser has closed the connection.  The catch
  // below already turns a failed request into a reason on the message; now it does that for a failed
  // request-build too, and the turn always ends.
  try {
    persist(true);                                     // the question is on disk before the answer starts
    const body = {model: health.model, messages: apiMessages(c), stream: true,
                  reasoning_effort: settings.thinking,
                  // which conversation this is (item turn-lock-per-conversation): the server cannot tell two
                  // requests for one chat from two for different chats, and a second request must not start
                  // while this chat's turn is mid-tool-call.  A body field, not prompt content: it costs no
                  // tokens and cannot re-read anything.
                  strata_conv: c.id};
    if (settings.temperature > 0) {
      Object.assign(body, {temperature: +settings.temperature, top_p: +settings.top_p, top_k: +settings.top_k});
    } else {
      body.temperature = 0;
    }
    if (settings.seed) body.seed = +settings.seed;
    if (settings.max) body.max_tokens = +settings.max;
    if (projectionLoaded()) body.experimental_speed_projection = !!settings.esp;
    if (settings.mcp !== false && mcpInfo.tools > 0) {          // this server may run MCP tools for it
      body.strata_mcp = true;
      // PORT (upstream, one MCP state): no per-chat tool list goes on the request any more.  The tools block is
      // the first system turn, so a switch moved in Settings now reaches this conversation on its next message
      // and it reads its history once - which is what the note under the switches says, in tokens.
      body.strata_mcp_args = true;               // todo #tool-args-stream: show the call's JSON as it is written, not "(being written)"
      // #2100: the same choice assistantMessages() renders with, so the two rebuilds of a tool turn agree
      body.strata_mcp_thinking = settings.mcpthink === true;
    }
    // the row is looked up every frame: switching chats rebuilds them, and a captured node would keep painting a
    // detached element.  No row means another chat is on screen - the turn keeps running, it just does not paint.
    // follow is measured BEFORE the DOM grows (LESSONS.md, "Four traps", trap 4): a big block - a tool call, a
    // table - can add thousands of pixels in one frame, and measuring the gap after updateAssistant leaves the
    // reader past the 120 px slack, so the follow switched itself off and never came back.  This is what the
    // thinking body already does (nearEnd before assigning textContent).
    const paint = () => { frame = 0; const el = rowOf(m, c); if (el) { const follow = following(); updateAssistant(el, m, true); if (follow) stickBottom(); } };
    // A stream that says NOTHING at all is a dead connection, not a slow model.  A healthy one is never quiet:
    // the server sends a keep-alive every QUEUE_BEAT_S (10 s) while a request waits its turn, every KEEPALIVE_S
    // (10 s) while a tool argument is held back, and tokens in between.  So TURN_QUIET_S with no byte at all
    // means nobody will ever write again - the server was stopped mid-answer, the laptop slept on a socket that
    // never got closed - and reader.read() would sit there forever with this chat's queue behind it.  The one
    // silence that is normal is a tool the server is running, so the timer re-arms while one is in flight.
    const hush = () => { clearTimeout(quiet);
      quiet = setTimeout(() => {
        if ((m.tools || []).some((t) => t.state === "running")) return hush();
        turn.lost = `the server said nothing for ${TURN_QUIET_S} s`;
        controller.abort();
      }, TURN_QUIET_S * 1000); };
    const r = await fetch("v1/chat/completions", {method: "POST", headers: headers(true), body: JSON.stringify(body),
                                                   signal: controller.signal});
    if (!r.ok) {
      let msg = `HTTP ${r.status}`;
      try { msg = (await r.json()).error.message || msg; } catch (e) { /* not json */ }
      if (r.status === 401) msg = "This server needs an API key: add it under Info > Settings.";
      throw new Error(msg);
    }
    const reader = r.body.getReader(), dec = new TextDecoder();
    let buf = "";
    hush();                                                // from here the stream has to keep talking
    for (;;) {
      const {value, done} = await reader.read();
      if (value) hush();                                   // any byte is proof the connection is still alive
      if (done) break;
      buf += dec.decode(value, {stream: true});
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue;              // ": keep-alive" comments while a long prompt is read
        const data = line.slice(5).trim();
        if (data === "[DONE]") continue;
        let j;
        try { j = JSON.parse(data); } catch (e) { continue; }
        if (j.error) throw new Error(j.error.message || "the engine reported an error");
        if (j.usage) usage = j.usage;
        if (j.strata_mcp) {
          onTool(m, j.strata_mcp);
          // a tool that ran and answered is the expensive thing to lose - it cannot be undone by re-asking -
          // so it is written through the floor.  Token milestones stay throttled: a chat record is megabytes.
          if (j.strata_mcp.event === "result" || j.strata_mcp.event === "call") persist(true);
        }
        const d = (j.choices && j.choices[0] && j.choices[0].delta) || {};
        const lastTool = m.tools && m.tools.length ? m.tools[m.tools.length - 1] : null;   // a new round after a tool
        if (d.reasoning_content) {
          if (!firstAt) { firstAt = performance.now(); persist(); }   // the first token is a milestone
          if (!m._firstTok) m._firstTok = Date.now();   // tok/s clock starts at the first token, not at send (excludes the prompt read)
          if (!thinkStart) thinkStart = performance.now();
          const newRun = !m.reasoning || (lastTool && lastTool.rat === m.reasoning.length);
          if (lastTool && m.reasoning && lastTool.rat === m.reasoning.length) {
            m.reasoning += "\n\n";                   // the separator assistantMessages() replays: keep it as it was
            if (thinkStart) {                        // and that closes the previous thinking run: stamp its seconds
              lastTool.tsec = (performance.now() - thinkStart) / 1000;
              thinkStart = performance.now();
            }
          }
          // A thinking run starts here: remember how much answer text already existed, which is what tells a
          // later paint the thought is over as soon as the model writes again.  roundCuts(m).length is the index
          // of the run this chunk begins - 0 with no calls yet, one past the last call's round after one.
          // Display only: m.rts holds numbers, never text, so the replay is untouched.
          if (newRun) (m.rts = m.rts || [])[roundCuts(m).length] = m.text.length;
          m.reasoning += d.reasoning_content;
        }
        if (d.content) {
          if (!firstAt) { firstAt = performance.now(); persist(); }
          if (!m._firstTok) m._firstTok = Date.now();
          if (thinkStart && m.thinkSecs == null) { m.thinkSecs = (performance.now() - thinkStart) / 1000; persist(); }
          if (lastTool && m.text && lastTool.at === m.text.length) m.text += "\n\n";
          m.text += d.content;
        }
        if (!frame) frame = requestAnimationFrame(paint);
      }
    }
  } catch (e) {
    if (turn.lost) m.error = turn.lost;                    // the server went away or went quiet - not a Stop
    else if (e.name === "AbortError") m.stopped = true;
    else { m.error = e.message || String(e); toast("error", "The request failed", m.error, 6000); }
  } finally {
    clearTimeout(quiet);                                   // the turn is over: nothing left to time out
  }
  if (thinkStart && m.thinkSecs == null) m.thinkSecs = (performance.now() - thinkStart) / 1000;
  if (usage) m.usage = usage;                         // todo #context-percent: kept on the message (and in the record) so the fill survives a reload
  const n = usage ? usage.completion_tokens : null;
  if (n && firstAt) {
    const secs = (performance.now() - firstAt) / 1000;
    m.meta = `${fmt(n)} tokens${secs > 0.25 ? ` · ${fmt(n / secs, 1)} tok/s` : ""}${m.stopped ? " · stopped" : ""}` +
             (projectionLoaded() ? (settings.esp ? " · projection on" : " · projection off") : "");
  } else if (m.stopped) {
    // a stopped turn never gets a usage chunk; keep the held live figures so tokens/tok/s/context survive the
    // stop instead of collapsing to just "Stopped" (todo #edit-posts).
    const gen = (lastLive && lastLive.generated) || 0, prompt = (lastLive && lastLive.prompt_tokens) || 0;
    const secs = m.turnStart ? (Date.now() - m.turnStart) / 1000 : 0;
    m.meta = `Stopped · ${fmt(gen)} tokens${secs > 0.25 ? ` · ${fmt(gen / secs, 1)} tok/s` : ""}`;
    if (prompt) m.usage = {prompt_tokens: prompt, completion_tokens: gen, prompt_tokens_details: {cached_tokens: (lastLive.reused || 0)}};
  }
  for (const t of m.tools || []) if (t.state === "writing" || t.state === "running") { t.state = "skipped"; t.ms = null; }
  // a click on a tool block holds for the turn and no further (todo #click-not-persisted): the open choice is
  // dropped here, before the final paint below re-decides it from "Show thinking", and cleanMessages keeps it
  // out of the saved record.  A click on a finished message's block still holds until the chat is redrawn.
  for (const t of m.tools || []) delete t.open;
  const ran = (m.tools || []).filter((t) => t.state === "done" || t.state === "error").length;
  if (ran) m.meta = `${m.meta ? `${m.meta} · ` : ""}${ran} tool call${ran > 1 ? "s" : ""}`;
  if (m.limit) m.meta = `${m.meta || ""} · stopped at the limit of ${m.limit} tool rounds (mcp.max_rounds)`;
  turns = turns.filter((t) => t !== turn);           // this turn is done; another chat's may still run
  rebindBusy();                                      // the open chat's turn, if it has one now
  // a reply that landed in a conversation you are not looking at is worth a mark (todo #chat-state-marker); set
  // it before setBusy(), which is what redraws the list
  if (turn.chat && turn.chatId !== chatId) turn.chat.unread = true;
  setBusy();                                         // the spinner clears; elsewhere a dot appears
  if (frame) cancelAnimationFrame(frame);
  const fin = rowOf(m, c);
  if (fin) { const follow = following(); updateAssistant(fin, m, false); if (follow) stickBottom(); }
  saveChat(turn.chat);                              // write it into ITS chat, not whichever one is open now
  // the re-read a tool-list change promised has now happened for this conversation, so the note goes quiet by
  // itself - and comes back the moment something else moves (todo #mcp-live-toggles)
  if (turn.mcpSig) mcpPaid.set(turn.chatId, turn.mcpSig);
  renderMcp();
  // the queue moves up: the next message this chat was holding fires on its own, whether or not you are
  // looking at it.  A post that came back from the record (held) waits for a click instead (todo #queue-other-chats)
  const next = turn.chat && !turnIn(turn.chatId) ? queueTake(turn.chat) : null;
  if (next) startTurn(turn.chat, next);
}

$("composer").onsubmit = (e) => { e.preventDefault(); send(); };
// Stop belongs to the chat you are looking at: it aborts that chat's turn AND holds the posts waiting behind
// it, so a conversation you stopped does not fire a queued message the moment the abort lands. Another chat's
// turn and another chat's queue are untouched - they were never this button's business (the owner, 2026-11-22).
$("stop-btn").onclick = () => {
  if (busy) busy.controller.abort();
  let held = 0;
  for (const q of (chat.queue || [])) if (!q.held) { q.held = true; held++; }
  if (held) { writeChat(chat); renderChat(); renderSidebar(); }
};
$("input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
});
function autosize() { const t = $("input"); t.style.height = "auto"; t.style.height = `${Math.min(t.scrollHeight, innerHeight * 0.4)}px`; }
$("input").addEventListener("input", () => { autosize(); saveDraft(); });

$("new-btn").onclick = () => startChat();     // the chat you are in stays in the list (there is no other mode)
// The saved chat follows the screen: the same parts, in the same order, from bubbleParts().  The old export
// wrote three piles instead - all thinking, then every call, then the text - so a saved multi-round turn lost
// which thought led to which call.  One source for the order means the two cannot drift again.
function toolMarkdown(t) {
  const ms = t.ms != null && t.state !== "skipped" ? ` · ${fmt(t.ms / 1000, 1)} s` : "";
  return `<details><summary>Tool ${t.server ? `${t.server} / ` : ""}${t.tool || t.name}${ms}${t.ok ? "" : " (error)"}</summary>\n\n` +
    `\`\`\`json\n${JSON.stringify(t.arguments || {}, null, 2)}\n\`\`\`\n\n\`\`\`\n${t.result}\n\`\`\`\n\n</details>\n\n`;
}
// One walk, one format, three sizes.  The export takes everything (level 2, the default) and so does
// Ctrl+Shift+copy; Shift+copy takes the thinking and the text but not the calls; a plain copy stays the bare
// answer, which the caller passes straight from m.text.  Keeping a single builder is the point - the screen,
// the saved file and the clipboard cannot then disagree, and the clipboard gets the same <details> blocks the
// file has.  The order comes from bubbleParts(), the same parts the bubble draws.
function turnMarkdown(m, level = 2) {
  const out = [];
  for (const p of bubbleParts(m)) {
    if (p.kind === "think") {
      if (level < 1) continue;
      const t = (m.reasoning || "").slice(p.from, p.to).trim();
      if (t) out.push(`<details><summary>${p.secs != null ? `Thought for ${fmt(p.secs, 1)} s` : "Thoughts"}</summary>\n\n${t}\n\n</details>\n\n`);
    } else if (p.kind === "text") {
      const t = (m.text || "").slice(p.from, p.to).trim();
      if (t) out.push(`${t}\n\n`);
    } else if (level >= 2 && m.tools[p.k].result != null) {
      out.push(toolMarkdown(m.tools[p.k]));          // a call that never finished is not in the record
    }
  }
  if (m.error && level >= 1) out.push(`> ${m.error}\n\n`);   // an error is part of the turn, not a footnote
  return out.join("");
}

// a file named for the conversation, not just for the day: a folder full of strata-chat-*.md says nothing.
// A title can carry anything the model or the user typed, so drop what a filesystem refuses, trim the tail
// Windows dislikes (dots and spaces), and cap the length.
function safeFileName(t) {
  let s = String(t || "").replace(/[<>:"/\\|?*\u0000-\u001f\u0060]/g, " ")   // \u0060 = backtick: titles carry them
    .replace(/\s+/g, " ").trim().replace(/[. ]+$/, "");
  if (s.length > 48) {                                  // cut at a word boundary, not mid-word
    s = s.slice(0, 48);
    const cut = s.lastIndexOf(" ");
    if (cut >= 24) s = s.slice(0, cut);
  }
  return s.trim() || "strata-chat";
}
$("export-btn").onclick = () => {
  if (!messages.length) { toast("info", "Nothing to save yet"); return; }
  const md = messages.map((m) => m.role === "user" ? `## You\n\n${m.text}\n` : `## ${health.model}\n\n${turnMarkdown(m)}`).join("\n");
  const name = `${safeFileName(chatTitle(chat || {title: "", messages}))}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.md`;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([md], {type: "text/markdown"}));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
};

// pictures and text files: the attach button, dropping them on the chat, or pasting a picture (issue #30)
const TEXT_EXT = /\.(txt|md|markdown|rst|tex|py|pyi|ipynb|js|mjs|cjs|ts|tsx|jsx|vue|svelte|json|jsonl|csv|tsv|log|ya?ml|toml|ini|cfg|conf|env|xml|html?|css|scss|less|c|cc|cpp|cxx|h|hh|hpp|cu|cuh|rs|go|java|kt|kts|swift|rb|php|pl|lua|r|jl|scala|sql|sh|bash|zsh|fish|ps1|psm1|bat|cmd|diff|patch|gradle|cmake|mk|dockerfile|gitignore|proto|graphql)$/i;
const MAX_TEXT_FILE = 512 * 1024;
function isTextFile(f) {
  return f.type.startsWith("text/") || /json|xml|javascript|yaml|toml|x-sh|x-python/.test(f.type) ||
         TEXT_EXT.test(f.name) || /(^|[\\/])(makefile|dockerfile|readme|license)$/i.test(f.name);
}
// read chosen files into an attachment list (images as data URLs, text files as text).  Defaults to the
// composer's global list; the edit box (todo #edit-posts) passes its own list/container to attach to a post.
function addFiles(files, list = attachments, box = $("attachments")) {
  if (settings.attachments === false) { toast("info", "Attachments are off", "Enable them in Chat settings."); return; }   // global toggle (todo #import-export)
  for (const f of files) {
    if (f.type.startsWith("image/")) {
      if (!health.images) { toast("warn", "Pictures are off", "This model was set up for text only."); continue; }
      if (f.size > 20e6) { toast("warn", "Picture too large", `${f.name} is over 20 MB.`); continue; }
      const r = new FileReader();
      r.onload = () => { list.push({kind: "image", name: f.name || "pasted image", url: r.result}); renderAttachments(list, box); };
      r.readAsDataURL(f);
      continue;
    }
    if (!isTextFile(f)) { toast("warn", "Not a text file", `${f.name}: attach text files (code, notes, logs, data)${health.images ? " or pictures" : ""}.`); continue; }
    if (f.size > MAX_TEXT_FILE) { toast("warn", "File too large", `${f.name} is over 512 KB.`); continue; }
    const r = new FileReader();
    r.onload = () => {
      const text = String(r.result);
      if (text.includes("\u0000")) { toast("warn", "Not a text file", `${f.name} looks like a binary file.`); return; }
      list.push({kind: "file", name: f.name, text});
      renderAttachments(list, box);
    };
    r.readAsText(f);
  }
}
// a file's text in the message, fenced with more backticks than it contains itself
function fileBlock(f) {
  const longest = Math.max(2, ...(f.text.match(/`+/g) || []).map((s) => s.length));
  const fence = "`".repeat(longest + 1);
  return `File: ${f.name}\n${fence}\n${f.text}\n${fence}`;
}
function userText(m) {
  const files = (m.files || []).filter((f) => f.text != null);
  return [m.text, ...files.map(fileBlock)].filter((s) => s).join("\n\n");
}
// render a chip list of attachments with a remove button on each.  Defaults to the composer's global list;
// the edit box (todo #edit-posts) passes its own list and container so it can remove/add attachments on a post.
function renderAttachments(list = attachments, box = $("attachments")) {
  box.hidden = !list.length;
  box.innerHTML = "";
  list.forEach((a, i) => {
    const c = document.createElement("span");
    c.className = "chip";
    if (a.kind === "image" && a.url) { const th = document.createElement("img"); th.className = "chip__thumb"; th.src = a.url; th.alt = ""; c.appendChild(th); }
    else c.innerHTML = icon(a.kind === "file" ? "attach" : "image", "st-icon st-icon--sm");
    c.append(a.name);
    c.title = "View"; c.style.cursor = "pointer"; c.setAttribute("data-att-index", i);
    c.onclick = (e) => { if (e.target.closest && e.target.closest("button")) return; openViewer(a); };   // click the chip body to view
    const x = document.createElement("button");
    x.type = "button"; x.className = "st-btn st-btn--icon"; x.setAttribute("aria-label", "Remove");
    x.innerHTML = icon("trash");
    x.onclick = () => { list.splice(i, 1); renderAttachments(list, box); };
    c.appendChild(x);
    box.appendChild(c);
  });
}
$("attach-btn").onclick = () => $("file").click();
// drop files on the chat or the message box
for (const id of ["chat", "composer"]) {
  const el = $(id);
  el.addEventListener("dragover", (e) => {
    if (![...(e.dataTransfer || {}).types || []].includes("Files")) return;
    e.preventDefault();
    $("composer").classList.add("dragging");
  });
  el.addEventListener("dragleave", () => $("composer").classList.remove("dragging"));
  el.addEventListener("drop", (e) => {
    $("composer").classList.remove("dragging");
    if (!e.dataTransfer || !e.dataTransfer.files.length) return;
    e.preventDefault();
    addFiles(e.dataTransfer.files);
    $("input").focus();
  });
}
$("file").onchange = () => { addFiles($("file").files); $("file").value = ""; };
$("input").addEventListener("paste", (e) => {
  // Anything on the clipboard that IS a file becomes an attachment: a picture copied from a browser or a
  // screenshot tool, and a file copied from the file manager.  It used to take images only, and only while
  // health.images happened to be true - which a tab that outlived a server restart does not know - so a paste
  // could do nothing at all, with no word about why.  addFiles says why it refused one.
  const files = [...(e.clipboardData || {}).files || []];
  if (!files.length) return;                       // plain text: the browser pastes it, as always
  e.preventDefault();
  addFiles(files);
});

// ------------------------------------------------------------------ the sampling drawer
function openDrawer(open) {
  $("drawer").dataset.open = String(open);
  $("drawer").setAttribute("aria-hidden", String(!open));
  $("scrim").hidden = !open;
  if (open) { loadDrawer(); loadShared(); loadMcp(); }
}
function loadDrawer(s = settings) {
  for (const b of $("s-thinking").children) b.setAttribute("aria-checked", String(b.dataset.v === s.thinking));
  $("s-temp").value = s.temperature; $("s-topp").value = s.top_p; $("s-topk").value = s.top_k;
  $("s-max").value = s.max; $("s-seed").value = s.seed;
  for (const b of $("s-show").children) b.setAttribute("aria-checked", String(b.dataset.v === s.show));
  $("s-mdmine").setAttribute("aria-checked", String(s.mdmine === true));
  $("s-mdtheirs").setAttribute("aria-checked", String(s.mdtheirs !== false));
  $("s-esp").setAttribute("aria-checked", String(s.esp !== false));
  $("esp-row").hidden = !projectionLoaded();
  $("s-mcp").setAttribute("aria-checked", String(s.mcp !== false));
  $("s-mcpthink").setAttribute("aria-checked", String(s.mcpthink === true));
  $("mcp-think-row").hidden = !(mcpInfo.tools > 0);
  $("s-share").setAttribute("aria-checked", String(sharedOn));
  outputs();
}
// "Use for other apps too": the server keeps these settings as every client's defaults (GET/POST /settings)
let sharedOn = false;
async function loadShared() {
  try {
    const r = await fetch("settings", {headers: headers()});
    if (r.ok) sharedOn = !!(await r.json()).shared;
  } catch (e) { /* an older server: the switch just stays off */ }
  $("s-share").setAttribute("aria-checked", String(sharedOn));
}
function sharedDefaults(s) {
  const fam = typeof health !== "undefined" && health ? health.family : null;
  const eff = fam === "hy4"
    ? (s.thinking === "none" || s.thinking === "no_think" || s.thinking === "off" ? "none"
       : (s.thinking === "max" || s.thinking === "xhigh") ? "max" : "high")
    : (s.thinking === "max" ? "high" : s.thinking);
  const d = {reasoning_effort: eff};
  if (!(+s.temperature > 0)) d.temperature = 0;
  else if (!samplingUntouched(s)) Object.assign(d, {temperature: +s.temperature, top_p: +s.top_p, top_k: +s.top_k});
  if (s.seed) d.seed = +s.seed;
  if (s.max) d.max_tokens = +s.max;
  if (projectionLoaded()) d.experimental_speed_projection = s.esp !== false;
  return d;
}
async function saveShared(on, s) {
  const r = await fetch("settings", {method: "POST", headers: headers(true),
                                      body: JSON.stringify({defaults: on ? sharedDefaults(s) : null})});
  if (!r.ok) {
    let msg = `HTTP ${r.status}`;
    try { msg = (await r.json()).error.message || msg; } catch (e) { /* not json */ }
    throw new Error(msg);
  }
  sharedOn = !!(await r.json()).shared;
}
// the engine was started with the experimental-speed-projection control vector (INFO cvec=...)
function projectionLoaded() {
  const c = lastMetrics && lastMetrics.engine ? lastMetrics.engine.cvec : 0;
  return !!c && c !== "0";
}
function outputs() {
  const t = +$("s-temp").value;
  $("o-temp").textContent = t === 0 ? "0 · greedy" : t.toFixed(2);
  $("o-topp").textContent = (+$("s-topp").value).toFixed(2);
  $("o-topk").textContent = $("s-topk").value;
  const sel = [...$("s-thinking").children].find((b) => b.getAttribute("aria-checked") === "true");
  $("o-thinking").textContent = sel ? {none: "answers right away", low: "short", medium: "medium", high: "thorough (default)"}[sel.dataset.v] : "";
  const sh = [...$("s-show").children].find((b) => b.getAttribute("aria-checked") === "true");
  $("o-show").textContent = sh ? {folded: "closed, click to read", live: "open while it happens (default)",
                                  always: "open, and stays open"}[sh.dataset.v] : "";
  for (const id of ["s-topp", "s-topk"]) $(id).disabled = t === 0;
}
for (const b of $("s-thinking").children) b.onclick = () => { for (const x of $("s-thinking").children) x.setAttribute("aria-checked", String(x === b)); outputs(); };
for (const id of ["s-temp", "s-topp", "s-topk"]) $(id).oninput = outputs;
for (const b of $("s-show").children) b.onclick = () => { for (const x of $("s-show").children) x.setAttribute("aria-checked", String(x === b)); outputs(); };
$("s-mdmine").onclick = () => $("s-mdmine").setAttribute("aria-checked", String($("s-mdmine").getAttribute("aria-checked") !== "true"));
$("s-mdtheirs").onclick = () => $("s-mdtheirs").setAttribute("aria-checked", String($("s-mdtheirs").getAttribute("aria-checked") !== "true"));
$("s-esp").onclick = () => $("s-esp").setAttribute("aria-checked", String($("s-esp").getAttribute("aria-checked") !== "true"));
$("s-mcp").onclick = () => $("s-mcp").setAttribute("aria-checked", String($("s-mcp").getAttribute("aria-checked") !== "true"));
// #2100: flipping this changes how a tool turn is rebuilt, so the next request in every chat that used tools stops
// matching the tokens the engine holds and re-reads its history once.  Say so before allowing it.
$("s-mcpthink").onclick = () => {
  const on = $("s-mcpthink").getAttribute("aria-checked") !== "true";
  const warn = on
    ? "Turn tool-round thinking ON?\n\nThe model re-reads its own reasoning on later tool rounds, and the chat grows by that thinking every round.\n\nThe next request in each chat that used tools re-reads its history once."
    : "Turn tool-round thinking OFF?\n\nLater tool rounds no longer see the reasoning of earlier ones, and the chat stops growing by it.\n\nThe next request in each chat that used tools re-reads its history once.";
  if (!confirm(warn)) return;
  $("s-mcpthink").setAttribute("aria-checked", String(on));
};
$("s-share").onclick = () => $("s-share").setAttribute("aria-checked", String($("s-share").getAttribute("aria-checked") !== "true"));
// what the drawer's controls say, without applying it.  Apply and the "you have unapplied changes" check both
// read through this, so the two can never drift apart (the same reason toolSync compares against toolHtml's
// helpers rather than re-deriving the strings).
function drawerSettings() {
  // the two segmented controls (Thinking, Show thinking) are read the same way; `on` is for the switches
  const seg = (id, d) => { const b = [...$(id).children].find((x) => x.getAttribute("aria-checked") === "true");
                           return b ? b.dataset.v : d; };
  const on = (id) => $(id).getAttribute("aria-checked") === "true";
  return {thinking: seg("s-thinking", DEFAULTS.thinking), temperature: +$("s-temp").value,
          top_p: +$("s-topp").value, top_k: +$("s-topk").value, max: $("s-max").value.trim(),
          seed: $("s-seed").value.trim(), show: seg("s-show", DEFAULTS.show),
          mdmine: on("s-mdmine"), mdtheirs: on("s-mdtheirs"),
          esp: on("s-esp"), mcp: on("s-mcp"), mcpthink: on("s-mcpthink")};
}
// only Apply writes, so closing the panel with switches changed throws the changes away.  The share switch is
// counted too: it decides what Apply sends the server, and until Apply it is worth nothing.
function drawerDirty() {
  const d = drawerSettings();
  if (Object.keys(DEFAULTS).some((k) => k in d && String(d[k]) !== String(settings[k]))) return true;   // only keys the drawer actually manages
  return ($("s-share").getAttribute("aria-checked") === "true") !== sharedOn;
}
function closeDrawer() {
  if (drawerDirty() && !confirm("Discard the changes in this panel?\n\nThey take effect only when you press Apply, so closing now leaves every setting as it was.")) return;
  openDrawer(false);
}
$("s-reset").onclick = () => loadDrawer(DEFAULTS);
$("s-apply").onclick = async () => {
  const mdWas = settings.mdmine, thWas = settings.mdtheirs;
  settings = drawerSettings();
  store.set("sampling", settings);
  // these two switches are about how the messages on the screen are drawn, so redraw them - but not while an
  // answer is streaming: the turn would be rebuilt under the reader mid-frame. (It is no longer unsafe the way
  // it was - paint() resolves its row each frame now - it is just a jump for no benefit.)
  if ((settings.mdmine !== mdWas || settings.mdtheirs !== thWas) && !busy) renderChat();
  const share = $("s-share").getAttribute("aria-checked") === "true";
  openDrawer(false);
  if (share || sharedOn) {
    try {
      await saveShared(share, settings);
      toast("success", "Sampling saved", share ? "Other apps (omp, API clients) use these settings from their next request."
                                               : "Other apps use their own settings again.");
    } catch (e) {
      toast("error", "Saved here, but not for other apps", e.message, 6000);
    }
    return;
  }
  toast("success", "Sampling saved", settings.temperature === 0 ? "Greedy: the same question gives the same answer." : "");
};
$("sampling-btn").onclick = () => openDrawer(true);
$("drawer-close").onclick = closeDrawer;
$("scrim").onclick = closeDrawer;
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && $("drawer").dataset.open === "true") closeDrawer(); });

// ------------------------------------------------------------------ start
// A page that fails quietly is undebuggable.  Reported here 2026-11-28: "the error message replaces all of the
// messages", and the whole chat went blank - and nothing on that path throws a name anyone could read, so the
// report could not be reproduced from the code.  An uncaught error or a rejected promise used to reach only the
// browser's console, which nobody looks at while a chat is missing.  So: say what failed, where, in the toast the
// reader is already looking at, and keep the line in the console for the full stack.  This is an instrument, not
// a fix - it cannot see a failure that never throws, and it does not claim the chat is safe.
const pageErrors = [];                       // deduplicated: one broken page says so once, not on every poll
function reportPageError(where, err) {
  const reason = err && (err.reason !== undefined ? err.reason : err);
  const m = String((reason && reason.message) || reason || "unknown");
  // an ErrorEvent carries the place on its own (filename/lineno); a rejected promise only has a stack, whose
  // first line is the message, so the second is the frame worth naming.
  const frame = String((reason && reason.stack) || "").split("\n")[1] || "";
  const at = err && err.filename ? `${err.filename}:${err.lineno || 0}` : frame.trim().slice(0, 120);
  console.error(where + ":", err);
  const line = m + "|" + at;
  if (pageErrors.includes(line)) return;     // the same failure again adds nothing the reader can act on
  if (pageErrors.length >= 3) return;        // and a page that keeps failing is one report, not an endless one
  pageErrors.push(line);
  toast("error", where, at ? `${m} (${at})` : m, 10000);
}
window.addEventListener("error", (e) => reportPageError("Something on the page failed", e));
window.addEventListener("unhandledrejection", (e) => reportPageError("Something on the page failed", e));
setBusy(false);
// a narrow screen starts with the list closed so the chat has room
setSidebar(store.get("sidebar", true) && !matchMedia("(max-width: 760px)").matches, false);
const sidebarW0 = storedSidebarW();         // the reader's width, when the stored one looks real;
if (sidebarW0 !== null) setSidebarW(sidebarW0, false);   // with none stored, app.css keeps its 260px and nothing is written
$("sidebar").hidden = false;                           // the list is always the page now (todo #drop-single-chat)
$("new-btn").title = "New chat (the one you are in stays in the list)";
openHistory(false).then(renderChat);                      // read the store, then draw the chat it picked
const startQuestion = new URLSearchParams(location.search).get("q");   // /?q=... starts a chat (a shortcut)
if (startQuestion) history.replaceState(null, "", location.pathname + location.hash);
loadHealth().then(loadMcp).then(() => { if (startQuestion) { $("input").value = startQuestion; send(); } });
showTab(location.hash.slice(1) || "chat");
// The page opens when nothing is listening on the port (todo #offline-web-assets): the worker caches the page
// and its files and answers from that cache only when the network call fails.  Registered here rather than
// from a script tag so the harness can drive it.  Both ways it can be unavailable are normal and silent - a
// browser that is not a secure context (this page opened from a LAN address over http) refuses to register,
// and a server older than the worker answers 404 - and neither is something the reader can act on.
if (window.isSecureContext && "serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js", {scope: "./"}).catch(() => {});
}
// showTab scheduled the first poll (it calls pollNow), so there is no second one here: one scheduler, one chain
