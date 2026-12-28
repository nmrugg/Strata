// serve/web/app.js - the Strata web app: Chat, Monitor, About. No framework, no network beyond this server.
// The Monitor tab rebuilds PR #22's dashboard idea (code-martin) on the server's own /metrics.
"use strict";

const $ = (id) => document.getElementById(id);
// PORT (fork, sprite inlining): the symbols are inlined into the page by the server (serve/server.py,
// _page_bytes), so a reference is same-document and the file is never requested - it used to be re-fetched
// as new icons appeared while output streamed. Empty on purpose: the "#" in icon() is the whole path.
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
  set(k, v) { try { localStorage.setItem("strata." + k, JSON.stringify(v)); return true; } catch (e) { return false; } },
};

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

async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
  } catch (e) {                                   // http on another host: no async clipboard
    const ta = document.createElement("textarea");
    ta.value = text; document.body.appendChild(ta); ta.select(); document.execCommand("copy"); ta.remove();
  }
  if (btn) {
    // Not every copy button carries a sprite icon.  A button built from inline SVG (<rect/><path/>, no <use>)
    // answers querySelector("use") with null, and this used to call setAttribute on it: the text went onto the
    // clipboard and the page then reported "Something on the page failed" for a copy that had worked.  The icon
    // tick is a nicety; the copy is the contract.  Harness case 154 - and note the stub's querySelector invents
    // a node for any selector, so only a fixture that answers null reproduces it.
    const use = btn.querySelector("use");
    if (use) {
      use.setAttribute("href", `${SPRITE}#i-check`);
      setTimeout(() => use.setAttribute("href", `${SPRITE}#i-copy`), 1500);
    }
  }
  toast("success", tr("toast.copied", "Copied to clipboard"), "", 1800);
}

// ------------------------------------------------------------------ theme and tabs
// the system's theme until the user picks one (only a click is saved)
function setTheme(t, save) {
  document.documentElement.dataset.theme = t;
  if (save) try { localStorage.setItem("strata.theme", t); } catch (e) { /* ignore */ }
  if ($("theme-icon")) $("theme-icon").setAttribute("href", `${SPRITE}#i-${t === "dark" ? "sun" : "moon"}`);
  $("dark-toggle").setAttribute("aria-checked", String(t === "dark"));
  refreshPreviews();                                  // the preview frames carry the page's colours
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
  tab = ["chat", "images", "monitor", "experts", "about", "settings"].includes(name) ? name : "chat";
  if (tab === "experts" && $("tab-btn-experts").hidden) tab = "chat";          // only when the model saves its expert profile (#5723)
  for (const b of document.querySelectorAll(".st-tab")) b.setAttribute("aria-selected", String(b.dataset.tab === tab));
  for (const v of ["chat", "images", "monitor", "experts", "about", "settings"]) $(`view-${v}`).hidden = v !== tab;
  if (tab === "experts") StrataExperts.start($("view-experts")); else StrataExperts.stop();
  if (tab === "images") $("img-prompt").focus();
  if (location.hash.slice(1) !== tab) history.replaceState(null, "", tab === "chat" ? location.pathname : `#${tab}`);
  if (tab === "chat") $("input").focus();
  // Settings is where the controls live now - MCP state, the run config, the system prompt, the inspector -
  // so opening it reads what they show. mcpSnapshot marks the point an Undo can go back to.
  if (tab === "settings") { mcpSnapshot(); loadMcp(); loadConfig(); renderSysCard(); }
  if (tab === "monitor") loadMcp();
  if (tab === "about") loadConfig();
  if (lastMetrics) render(lastMetrics);
}
for (const b of document.querySelectorAll(".st-tab")) b.onclick = () => showTab(b.dataset.tab);
window.addEventListener("hashchange", () => showTab(location.hash.slice(1)));

// ------------------------------------------------------------------ server access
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

// PORT (fork, item offline-web-assets): a page opened from the worker's cache never gets a /health to ask, so
// the model name is remembered here, and `down` says whether this page has actually spoken to a server. Both
// feed the one sentence the empty chat says out loud - "runs on this PC" is not true with nothing answering.
let health = {model: store.get("model", "strata"), family: null, images: false, max_context: 0, down: false};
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
// the texts that depend on what this server offers: the empty chat's line and the attach button's hint
function renderEmptyChat() {
  $("attach-btn").title = health.images ? tr("composer.attachPictures", "Attach a text file or a picture (or drop it here)")
                                        : tr("composer.attach", "Attach a text file (or drop it here). Pictures are not available with this model.");
  $("chat-empty-sub").textContent =
    health.load_error ? health.load_error
    : health.loading ? tr("chat.emptyLoading", "{model} is loading; the first start takes a minute or two.", {model: health.model})
    : health.down ? tr("chat.emptyDown", "{model} is not running right now. Start the server, or reload once it is up.", {model: health.model})
    : tr("chat.emptyModel", "{model} runs on this PC. Nothing leaves it.", {model: health.model});
}
async function loadHealth() {
  let h;
  try {
    h = await (await fetch("health")).json();
  } catch (e) {
    // Nothing is answering at all - not started, or stopped, and this page was opened from the worker's cache.
    // Say what is true then, rather than keeping the claim the page booted with (#offline-web-assets), and keep
    // the pill on "Connecting" rather than letting a poll paint "Idle" over a server that is not there.
    health = {...health, down: true, loading: false};
    renderEmptyChat();
    healthPill();
    setTimeout(loadHealth, 2000);
    return;
  }
  try {
    health = {...h, down: false};
    store.set("model", health.model);              // the name a later offline boot will need
    // Inkling-2-Mini: a page that never saved a thinking level starts at the server's own default level (low), not at the Qwen default (high)
    if (health.family === "inkling2" && typeof settings !== "undefined" && !(store.get("sampling", {}) || {}).thinking) settings.thinking = "low";
    renderEmptyChat();
    syncThinkingUI();
    $("tab-btn-images").hidden = !health.image_generation;
    if (location.hash === "#images" && health.image_generation) showTab("images");
    StrataExperts.init({headers, timeStr});
    StrataExperts.probe().then((on) => { $("tab-btn-experts").hidden = !on; if (on && bootHash === "#experts" && tab === "chat") showTab("experts"); fitHeader(); });
    if (health.load_error) {                        // the model did not come up: the reason is the sentence
      $("chat-empty-sub").textContent = health.load_error;
    }
    if (health.loading) setTimeout(loadHealth, 2000);   // still loading: keep asking, and say so meanwhile
    healthPill();
  } catch (e) {
    // a 200 we cannot read is still a server that answered; leave the last good health alone and retry
    setTimeout(loadHealth, 2000);
  }
}

// PORT (fork, item server-before-model): "loaded: false" means three different things once the port answers
// before the model does - still loading, unloaded between requests, and never started (or failed to). The
// server tells them apart with loading / load_error / load_seconds (serve/server.py, /health); without that
// the pill read "Idle" through a two-minute first start, which is what this page's whole first run looks like.
// One place decides what the pill says about the MODEL, so the metrics poll cannot paint "Idle" over it a
// second later. Blue for loading: the engine is producing no tokens, which is what that colour already means
// (LESSONS.md: one colour per state).
function healthPill() {
  if (health.down) { setPill("reading", tr("pill.connecting", "Connecting…")); return true; }
  if (health.loading) { setPill("reading", tr("pill.loadingModel", "Loading the model")); return true; }
  if (health.load_error) { setPill("queued", tr("pill.loadFailed", "The model did not start")); return true; }
  return false;
}

// ------------------------------------------------------------------ Monitor
const METRICS = [
  {key: "model", label: "Model", icon: "info", unit: ""},
  {key: "speed", label: "Speed", icon: "gauge", unit: "t/s", series: "tok_s"},
  // #5484: what the load is (NVML, amdgpu and the Mac report time busy, not compute in use)
  {key: "gpu", label: "GPU load", icon: "gpu", unit: "%", series: "gpu_util", max: 100,
   hint: "Share of the time the GPU had work to do. It does not say how much of its compute is in use."},
  {key: "vram", label: "VRAM", icon: "layers", unit: "GB", series: "gpu_mem_used"},
  {key: "temp", label: "GPU temp", icon: "thermometer", unit: "°C", series: "gpu_temp", tone: "warn"},
  {key: "power", label: "Power", icon: "bolt", unit: "W", series: "gpu_power"},
  {key: "pcie", label: "PCIe", icon: "link", unit: "", series: "gpu_pcie_rx_mb", tone: "info"},
  {key: "cpu", label: "CPU", icon: "cpu", unit: "%", series: "cpu", max: 100},
  {key: "disk", label: "Disk read", icon: "disk", unit: "MB/s", series: "disk_read_mb", tone: "info"},
];
$("metrics").innerHTML = METRICS.map((m) => `
  <div class="st-card metric-card${m.key === "model" ? " model-card" : ""}"><div class="st-metric">
    <span class="st-metric__label" id="ml-${m.key}"${m.hint ? ` title="${esc(m.hint)}"` : ""}>${icon(m.icon, "st-icon st-icon--sm")}${esc(m.label)}</span>
    ${m.key === "speed" ? `<div class="speed-values">
      <div><span class="st-metric__value" id="mv-speed">-</span><span class="st-metric__sub" id="ms-speed">Decode</span><span class="st-metric__sub speed-range" id="sr-speed"></span></div>
      <div class="speed-prefill"><span class="st-metric__value" id="mv-prefill">-</span><span class="st-metric__sub" id="ms-prefill">Prefill</span><span class="st-metric__sub speed-range" id="sr-prefill"></span></div>
    </div>` : m.key === "model" ? `<span class="st-metric__value model-card__name" id="mv-model">–</span>
    <span class="st-metric__sub" id="ms-model"></span>` : `<span class="st-metric__value" id="mv-${m.key}">–</span>
    <span class="st-metric__sub" id="ms-${m.key}"></span>${m.key === "temp" || m.key === "power" ? `<span class="st-metric__sub speed-range" id="sr-${m.key}"></span>` : ""}`}
    ${m.key === "model" ? `<div class="model-card__facts" id="model-facts"></div>` : `<svg class="st-metric__spark" id="sp-${m.key}" viewBox="0 0 100 32" preserveAspectRatio="none"${m.tone ? ` data-tone="${m.tone}"` : ""}>
      <path class="area" fill="currentColor" opacity=".12"/><path class="line" fill="none" stroke="currentColor"
      stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
      ${m.key === "speed" ? `<g id="sp-prefill" class="speed-prefill"><path class="area" fill="currentColor" opacity=".12"/>
      <path class="line" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"
      stroke-linecap="round" vector-effect="non-scaling-stroke"/></g>` : ""}</svg>`}</div></div>`).join("");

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
// A PCIe link that retrains itself down is not a fact about the wiring, it is a fact about this minute - and
// until now the only place it appeared was a tooltip nobody opens.  The owner, 2026-12-16: "my system
// downthrottles the pcie speed often... I want Strata to show a warning message when that occurs."  So the
// Monitor says it out loud when the link falls below the speed it trained at: ONCE per change, not once per
// poll (the Monitor asks every second, and a warning that fires sixty times a minute is noise, not news).
// Nothing new is read from the machine - the figures are already in /metrics (gpu_pcie_gen / gpu_pcie_gen_max,
// gpu_pcie_width / gpu_pcie_width_max, and gpu_pcie_bottleneck naming the weakest card); the page only has to
// notice the change.  It shows on the Monitor, which is the tab that asks for the hardware figures; the Chat
// tab's poll is lite and carries none.  English literals, not tr(): serve/test_web_monitor_windows.py refuses
// a catalog key in a Monitor tooltip, and the cards' own labels are literals too.
let pcieSlowSeen = null;
function pcieAlert(slow, full) {
  if (!slow) {
    if (!pcieSlowSeen) return;                      // never warned: nothing to un-say
    pcieSlowSeen = null;
    toast("success", "The PCIe link is back up",
          `Gen${full.gen || "?"}${full.width ? ` x${full.width}` : ""}, the speed it trained at.`, 5000);
    return;
  }
  const key = `${slow.gen}/${slow.gen_max}/${slow.width}/${slow.width_max}`;
  if (pcieSlowSeen === key) return;                 // this exact shortfall has already been said
  pcieSlowSeen = key;
  toast("warn", "The PCIe link is running slow",
        `It is at Gen${slow.gen || "?"} x${slow.width || "?"}; it trained at Gen${slow.gen_max || "?"} ` +
        `x${slow.width_max || "?"}. A long prompt reads the model's experts across that link, so prefill and the ` +
        "first answer are slower by about that factor. It often recovers on its own; if it stays down, check the " +
        "slot, any riser, and the board's PCIe power-saving setting.", 9000);
}
function setMetric(key, value, unit, sub, why) {
  $(`mv-${key}`).innerHTML = value == null ? "–" : `${esc(value)}${unit ? `<small>${esc(unit)}</small>` : ""}`;
  $(`ms-${key}`).textContent = sub || "";
  // why a card has no reading (the server's gpu_note), on its line and as its tooltip (#5457)
  $(`ms-${key}`).title = why || "";
}

let lastMetrics = null, metricsFailures = 0, keyWarned = false, mcpTick = 0;
// PORT (fork, todo #edit-posts): the running request's live figures from the poll (prompt_tokens, generated).
// Between MCP rounds the server reports them as null, and a message's context would collapse to ~0 in those
// windows - so the last known value is held, and noteLive() accumulates the output across rounds.
let lastLive = null;
let metricsEpoch = 0;
// PORT (fork, todo #metrics-lite): /metrics is ~7 KB and the Chat tab shows none of it but the header pill,
// which reads about 256 bytes of it. Upstream asked for the whole answer once a second whatever the tab and
// whether the page was even visible - about 26 MB an hour per open tab, and the server rebuilt the telemetry
// snapshot and re-read the engine log to answer it. The server has answered ?lite=1 and &hw=1 all along
// (serve/server.py:8475); this is the half that asks.
const POLL_FULL_MS = 1000, POLL_LIVE_MS = 1000, POLL_IDLE_MS = 15000, POLL_HIDDEN_MS = 60000;
const ACTIVE_STATES = ["reading", "generating", "running-tool", "queued", "pictures"];
function pollUrl() {
  if (tab === "monitor") return reqShowAll ? "metrics?requests=all" : "metrics";
  // About draws three blocks: engine facts and the two hardware ones. No sparklines, no request table, no
  // conversation cache - so it asks for lite plus hardware rather than the whole answer.
  if (tab === "about") return "metrics?lite=1&hw=1";
  return "metrics?lite=1";          // the Chat tab: the pill and the projection flag, nothing else
}
function pollDelay(m) {
  if (document.hidden) return POLL_HIDDEN_MS;                    // another window: nothing here is being seen
  if (tab === "monitor") return POLL_FULL_MS;                    // the cards and sparklines keep their own cadence
  if (turns.length || (m && ACTIVE_STATES.includes(m.live && m.live.state))) return POLL_LIVE_MS;
  return POLL_IDLE_MS;                                           // idle: the pill has nothing new to say
}
// ONE scheduler, so a fresh poll always cancels the pending one: holding the handle is what makes pollNow()
// mean "now" instead of "and also a second chain of polls from here on".
let pollTimer = null;
function schedulePoll(delay) { clearTimeout(pollTimer); pollTimer = setTimeout(poll, delay); }
function pollNow() { schedulePoll(0); }
document.addEventListener("visibilitychange", () => { if (!document.hidden) pollNow(); });

// PORT (fork, todo #metrics-lite): hovering the Monitor tab fetches the full answer before the click, so its
// cards paint at once instead of a second later. Chat and About already poll their own tiers, so only Monitor
// needs this. A THROTTLE, not a debounce: at most one hover fetch a second, so a mouse crossing the tab bar
// cannot stack requests, and the first hover fires at once. It runs outside the poll scheduler, so it cannot
// fork a second chain.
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
for (const b of document.querySelectorAll(".st-tab")) b.addEventListener("mouseenter", () => hoverTab(b.dataset.tab));
// After Load or Unload returns, a poll that started earlier can still say the opposite. Hold the POST's state until a later
// poll agrees, or until the first poll that started after the POST arrives. (PR #3550 by sakuumomo)
let metricsHold = null;
let reqShowAll = false;   // the Monitor's request table: the last 12, or every one the server keeps (issue #35)
function metricsAgree(live, state) {
  const s = (live && live.state) || "";
  if (state === "unloaded") return s === "unloaded";
  return s !== "" && s !== "unloaded";
}
// #7063: the 401 messages say where the key comes from, in one more sentence
const keyFrom = () => tr("toast.keyFrom", "That is the key the server was started with: --api-key, STRATA_API_KEY, the run config's api_key, or the sk-strata- key that strata launch made when sharing beyond this computer.");
async function poll() {
  const epoch = ++metricsEpoch;
  try {
    const r = await fetch(pollUrl(), {headers: headers()});
    if (r.status === 401) {
      setPill("error", tr("pill.keyNeeded", "API key needed"));
      if (!keyWarned) { keyWarned = true; toast("warn", tr("pill.keyNeeded", "API key needed"), tr("toast.keyAbout", "This server needs a key: add it under Settings.") + " " + keyFrom(), 12000); }
    } else if (r.ok) {
      const m = await r.json();
      if (metricsHold && epoch <= metricsHold.after && !metricsAgree(m.live, metricsHold.state)) {
        schedulePoll(POLL_LIVE_MS);            // a Load/Unload POST is still deciding: ask again soon
        return;
      }
      if (metricsHold && (metricsAgree(m.live, metricsHold.state) || epoch > metricsHold.after)) metricsHold = null;
      const wasDown = metricsFailures >= 3;                       // the port answered again after refusing us
      metricsFailures = 0;
      // A server that came back can be a DIFFERENT one: another model, another context, vision on or off. The
      // tab read /health once when it opened, so without this it keeps sending the old model's name and keeps
      // refusing a pasted picture because health.images says the old server had no encoder.
      if (wasDown) loadHealth();
      if (m.live) lastLive = Object.assign({}, lastLive, Object.fromEntries(
        Object.entries(m.live).filter(([, v]) => v != null)));
      noteLive();                                    // accumulate the turn's output across MCP rounds
      // a lite answer carries no sparklines, request table or cache: paint what it does carry, and merge it
      // into the last full answer so switching to the Monitor paints at once rather than a poll later
      if (m.lite) { lastMetrics = {...(lastMetrics || {}), ...m}; renderLite(m); }
      else { lastMetrics = m; render(m); }
      refreshSpinners();                             // the chat list's mark follows the engine's phase
      schedulePoll(pollDelay(m));
      if (tab === "monitor" && ++mcpTick % 10 === 0) loadMcp();   // server states change rarely: every 10 s
      return;
    } else {
      throw new Error(`HTTP ${r.status}`);
    }
  } catch (e) {
    if (++metricsFailures === 3) {
      setPill("error", tr("pill.unreachable", "Server not reachable"));
      // PORT (fork, item dead-turn-recovers): three failed polls means nothing is listening on the port. A
      // turn that was talking to it cannot finish and cannot error - its reader waits on a connection nobody
      // will write to again - so it stayed in `turns` and every later message of that chat lined up behind a
      // turn that could never end. The page looked hung on Submit; Stop was the only way out (the owner's
      // report, 2026-11-28: the server was closed and restarted, the tab never reloaded). This clears it.
      loseTurns(tr("turn.lostServer", "the server stopped answering"));
    }
  }
  schedulePoll(pollDelay(lastMetrics));
}

// End every running turn with a reason. The turn's own catch reads turn.lost and writes it into the message,
// instead of letting the AbortError mean "the user pressed Stop" (m.stopped).
function loseTurns(why) {
  const n = turns.length;
  if (!n) return;
  for (const t of turns) { t.lost = why; t.controller.abort(); }
  toast("error", tr("turn.serverGone", "The server went away"),
        tr("turn.serverGoneText", "{n} turn(s) ended: {why}. Send again once it is back.",
           {n: n, why: why}), 6000);
}

function setPill(state, text) {
  $("pill").dataset.state = state === "error" ? "queued" : state;
  $("pill-text").textContent = text;
  // a poll re-sets the sentence every second; refit only when its text changed
  if (text !== lastPillText) { lastPillText = text; fitHeader(); }
}
let lastPillText = null;
// The pill's sentence is the first thing the header row can spare when it runs out of room.
function fitHeader() {
  const header = document.querySelector(".st-header");
  if (!header) return;
  header.classList.remove("st-header--clip");
  if (header.scrollWidth > header.clientWidth) header.classList.add("st-header--clip");
}
window.addEventListener("resize", fitHeader);

// ------------------------------------------------------------------ Load / Unload (POST /load, /unload: the header button)
// Metrics stay "unloaded" until the engine is READY, so a turn or an image job on this page has to paint Loading itself.
// modelOp covers the button's own POST, which returns before the next poll can agree.
let modelOp = null;
let imageBusy = false;
function pageBusy() { return busy != null || imageBusy; }
// "generating an image" is the job a refresh can see. imageBusy is this page's POST before that phase is published. A chat
// phase already on the metrics wins, because Stop still stops that reply.
function imageLive(live) {
  if (live && live.phase === "generating an image") return true;
  const state = live && live.state;
  if (state === "reading" || state === "generating") return false;
  return imageBusy;
}
function paintLive() { if (lastMetrics) render(lastMetrics); }
function turnBlocksUnload(live) {
  const state = (live && live.state) || "";
  return pageBusy() || state === "reading" || state === "generating" || (live && live.queued > 0);
}
function setModelButton(text, title, disabled) {
  const btn = $("unload-btn");
  btn.textContent = text; btn.title = title; btn.disabled = disabled;
  fitHeader();
}
function modelButton(live) {
  if (modelOp === "load") return setModelButton(tr("model.loading", "Loading…"), tr("model.loadingTitle", "The model is loading"), true);
  if (modelOp === "unload") return setModelButton(tr("model.unloading", "Unloading…"), tr("model.unloadingTitle", "The model is unloading"), true);
  const state = (live && live.state) || "";
  const metricsBusy = state === "reading" || state === "generating" || (live && live.queued > 0);
  const imageNow = imageLive(live);
  const unload = tr("model.unload", "Unload");
  if (state === "unloaded") {
    if (imageNow) return setModelButton(tr("model.loading", "Loading…"), tr("model.imageLoading", "An image is already loading the model"), true);
    if (pageBusy()) return setModelButton(tr("model.loading", "Loading…"), tr("model.replyLoading", "A reply is already loading the model"), true);
    return setModelButton(tr("model.load", "Load"), tr("model.loadTitle", "Load the model now. A message also loads it."), false);
  }
  if (imageNow) return setModelButton(unload, tr("model.imageBusy", "An image is generating. It finishes on its own."), true);
  if (!state) return setModelButton("…", tr("model.waiting", "Waiting for the server"), true);
  if (metricsBusy || pageBusy()) return setModelButton(unload, tr("model.stopFirst", "Stop the reply, then unload"), true);
  return setModelButton(unload, tr("model.unloadTitle", "Unload the model and free the GPU"), false);
}
$("unload-btn").onclick = async () => {
  if (modelOp) return;
  const live = (lastMetrics && lastMetrics.live) || {};
  const loading = live.state === "unloaded";
  const busyCopy = (sample, stillLoading) => stillLoading
    ? (imageLive(sample) ? tr("model.imageLoadingDot", "An image is already loading the model.") : tr("model.replyLoadingDot", "A reply is already loading the model."))
    : (imageLive(sample) ? tr("model.imageBusy", "An image is generating. It finishes on its own.") : tr("model.stopFirstDot", "Stop the reply, then unload."));
  if (loading ? pageBusy() : turnBlocksUnload(live)) {
    toast("warn", tr("model.busy", "Model is busy"), busyCopy(live, loading));
    return;
  }
  if (!loading && !confirm(tr("model.confirmUnload", "Unload the model and free the GPU? Load, or the next message, brings it back."))) return;
  // confirm() blocks the poll. Yield so a sample that arrived during the dialog is applied. A confirmed Unload stays an unload.
  if (!loading) {
    modelOp = "unload";
    modelButton(live);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  const now = (lastMetrics && lastMetrics.live) || {};
  const loadingNow = loading;
  if (loadingNow ? pageBusy() : turnBlocksUnload(now)) {
    modelOp = null;
    if (lastMetrics) render(lastMetrics); else modelButton(now);
    toast("warn", tr("model.busy", "Model is busy"), busyCopy(now, loadingNow));
    return;
  }
  modelOp = loadingNow ? "load" : "unload";
  modelButton(now);
  if (loadingNow) toast("info", tr("model.loadingToast", "Loading the model"), tr("model.fewMinutes", "This can take a few minutes."));
  const remember = (state) => {
    if (!lastMetrics) lastMetrics = {};
    lastMetrics.live = Object.assign({}, lastMetrics.live, {state, queued: 0});
    metricsHold = {state, after: metricsEpoch};
  };
  try {
    const r = await fetch(loadingNow ? "load" : "unload", {method: "POST", headers: headers(true), body: "{}"});
    let body = {};
    try { body = await r.json(); } catch (e) { /* the connection dropped */ }
    const status = body.status || "";
    const msg = (body.error && body.error.message) ||
                (r.status === 401 ? tr("toast.keyAbout2", "API key needed: add it under Settings.") + " " + keyFrom() : tr("toast.httpAnswer", "The server answered HTTP {code}.", {code: r.status}));
    const failTitle = loadingNow ? tr("model.loadFailed", "Load failed") : tr("model.unloadFailed", "Unload failed");
    if (loadingNow) {
      if (r.ok && status === "loaded") {
        remember("idle");
        toast("success", tr("model.loaded", "Model loaded"), tr("model.gpuInUse", "The GPU is in use."));
      } else {
        toast("error", failTitle, msg);
      }
    } else if (status === "unloaded" || status === "not loaded") {
      remember("unloaded");
      toast(status === "unloaded" ? "success" : "info",
            status === "unloaded" ? tr("model.unloaded", "Model unloaded") : tr("model.alreadyUnloaded", "Already unloaded"),
            tr("model.gpuFree", "The GPU is free. Load, or the next message, brings it back."));
    } else if (r.status === 409 || status === "busy") {
      let sample = (lastMetrics && lastMetrics.live) || {};
      try {
        const mr = await fetch("metrics", {headers: headers()});
        if (mr.ok) {
          const m = await mr.json();
          if (m && m.live) { sample = m.live; lastMetrics = m; }
        }
      } catch (e) { /* the 409 body has no phase */ }
      toast("warn", tr("model.busy", "Model is busy"), imageLive(sample)
        ? tr("model.imageBusy", "An image is generating. It finishes on its own.") : tr("model.stopFirstDot", "Stop the reply, then unload."));
    } else if (status === "unsupported") {
      toast("error", tr("model.unsupported", "Unload is not available"), "");
    } else {
      toast("error", failTitle, msg);
    }
  } catch (e) {
    toast("error", loadingNow ? tr("model.loadFailed", "Load failed") : tr("model.unloadFailed", "Unload failed"), tr("model.noAnswer", "The server did not answer."));
  } finally {
    modelOp = null;
    if (lastMetrics) render(lastMetrics); else modelButton({});
  }
};

// PORT (fork): what a prompt read actually covers. The engine reports prompt_read as an absolute position in
// the prompt, including the prefix it reused from the cache; prompt_cached is that prefix. The reader wants the
// new part, so every "reading" figure on the page subtracts the same two numbers.
const promptCached = (live) => live.prompt_cached || 0;
const promptNew = (live) => Math.max(0, (live.prompt_read || 0) - promptCached(live));
const promptUnreused = (live) => Math.max(0, (live.prompt_total || 0) - promptCached(live));

// PORT (fork, todo #import-export): conversations as files - out to llama.cpp and back in. A .jsonl line is
// OpenAI `messages` so any other tool can read it, plus a `strata` sidecar carrying what OpenAI's shape has
// no room for (message ids, thinking, tool calls, attachments, usage) - so a chat that leaves this page can
// come back without losing the parts that make it editable.
const safeFileName = (t) => String(t || "").replace(/[\\/:*?"<>|]+/g, "_").trim().slice(0, 60) || "chat";
function chatToJsonl(c) {
  const messages = c.messages.map((m) => {
    if (m.role === "user") {
      const imgs = (m.images || []).filter((i) => i.url);
      return {role: "user", content: imgs.length ? [{type: "text", text: m.text || ""},
        ...imgs.map((i) => ({type: "image_url", image_url: {url: i.url}}))] : (m.text || "")};
    }
    return {role: "assistant", content: m.text || ""};
  });
  return JSON.stringify({title: H.chatTitle(c, untitled()), time: c.time, messages,
    strata: {id: c.id, messages: c.messages.map((m) => ({id: m.id, role: m.role, time: m.time,
      reasoning: m.reasoning, tools: m.tools, images: m.images, files: m.files, usage: m.usage}))}});
}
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
                    reasoning: extra.reasoning || "", tools: extra.tools || []};
      if (extra.usage) base.usage = extra.usage;
      if (m.role === "user") {
        base.text = typeof m.content === "string" ? m.content
          : (Array.isArray(m.content) ? m.content.filter((x) => x.type === "text").map((x) => x.text).join("") : "");
      } else base.text = typeof m.content === "string" ? m.content : "";
      return base;
    });
    if (messages.length) out.push({id: (obj.strata && obj.strata.id) || H.newChat().id,
                                   title: obj.title || "", time: obj.time || Date.now(), messages});
  }
  return out;
}
// llama.cpp's own session format: a `session` header naming the current node, then `message` rows linked by
// `parent`, each with `toolCalls` / `toolCallId` and `reasoningContent`, and attachments under `extra`
// (TEXT -> file, IMAGE -> image). Walking from the current node back to the root gives the conversation as
// llama.cpp was actually reading it - a branch that was not current stays out. Its rounds are then folded
// back into the one Strata message they belong to, so an imported chat is editable here rather than a chain
// of half-turns: the assistant text is the last one in the round, the tool results attach by call id, and
// the reasoning carries over.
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
  const leaf = (session && session.currNode && byId.has(session.currNode))
    ? session.currNode : msgs[msgs.length - 1].id;
  const path = []; let node2 = byId.get(leaf), guard = 0;
  while (node2 && guard++ < 10000) { path.unshift(node2); node2 = node2.parent ? byId.get(node2.parent) : null; }
  const parseArgs = (raw) => { try { return JSON.parse(raw || "{}"); } catch (e) { return {}; } };
  const out = [];
  let cur = null;
  for (const m of path) {
    if (m.role === "system") continue;                 // the root and the system turn are not conversation
    if (m.role === "user") {
      const u = {id: mid(), role: "user", text: typeof m.content === "string" ? m.content : "",
                 time: m.timestamp || Date.now(), images: [], files: [], reasoning: "", tools: []};
      for (const a of (m.extra || [])) {
        // llama.cpp has used both spellings across versions; accept either rather than dropping the attachment
        if (a.type === "TEXT") {
          u.files.push({name: a.file_name || a.name || "file.txt",
                        text: a.file_text !== undefined ? a.file_text : (a.content || "")});
        } else if (a.type === "IMAGE") {
          u.images.push({name: a.image_name || a.name || "image.png",
                         url: a.image_url || a.base64Url || a.url || ""});
        }
      }
      out.push(u); cur = null;
    } else if (m.role === "assistant") {
      if (!cur) { cur = {id: mid(), role: "assistant", text: "", time: m.timestamp || Date.now(),
                         images: [], files: [], reasoning: "", tools: []}; out.push(cur); }
      const re = m.reasoningContent || m.reasoning || "";
      if (re) cur.reasoning = cur.reasoning ? `${cur.reasoning}\n\n${re}` : re;
      // where this round's calls sit in the text and the reasoning. The replay (apiMessages/assistantMessages)
      // rebuilds the turn from these offsets, and a chat imported without them cannot be re-sent as the
      // engine read it - so an imported conversation would break the prefix on its very next message.
      const atPos = cur.text.length, ratPos = cur.reasoning.length;
      if (m.content) cur.text = m.content;
      for (const tc of (m.toolCalls || [])) {
        cur.tools.push({id: tc.id || mid(), name: (tc.function || {}).name, arguments: parseArgs((tc.function || {}).arguments),
                        at: atPos, rat: ratPos, state: "running"});
      }
    } else if (m.role === "tool") {
      const t = cur && cur.tools.find((x) => x.id === m.toolCallId);
      if (t) { t.result = typeof m.content === "string" ? m.content : ""; t.ok = true; t.state = "done"; }
    }
  }
  if (!out.length) return [];
  return [{...H.newChat(), title: (session && session.name) || "", messages: out}];
}

// A zip written STORED (method 0): the browser can inflate a Deflate entry on the way in, but there is no
// streaming deflater in the DOM, and hand-rolling one inside a single-file app is not worth it. What llama.cpp
// and every other unzipper needs is a correct archive, not a compressed one.
let CRC_TABLE = null;
function crc32(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function zipTexts(files) {
  const td = new TextEncoder(); let offset = 0; const parts = [], centrals = [];
  for (const f of files) {
    const name = td.encode(f.name), data = td.encode(f.text), crc = crc32(data);
    const lh = new Uint8Array(30 + name.length); const v = new DataView(lh.buffer);
    v.setUint32(0, 0x04034b50, true); v.setUint16(4, 20, true); v.setUint16(8, 0, true);
    v.setUint32(14, crc, true); v.setUint32(18, data.length, true); v.setUint32(22, data.length, true);
    v.setUint16(26, name.length, true);
    lh.set(name, 30); parts.push(lh, data);
    const cd = new Uint8Array(46 + name.length); const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(10, 0, true);
    cv.setUint32(16, crc, true); cv.setUint32(20, data.length, true); cv.setUint32(24, data.length, true);
    cv.setUint16(28, name.length, true); cv.setUint32(42, offset, true); cd.set(name, 46); centrals.push(cd);
    offset += lh.length + data.length;
  }
  let cdSize = 0; for (const c of centrals) cdSize += c.length;
  const eocd = new Uint8Array(22); const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, centrals.length, true); ev.setUint16(10, centrals.length, true);
  ev.setUint32(12, cdSize, true); ev.setUint32(16, offset, true);
  return new Blob([...parts, ...centrals, eocd], {type: "application/zip"});
}
// Read a zip back: central directory first, then each local header. A Deflate entry (what llama.cpp and every
// command-line zip write) is inflated with DecompressionStream, which is in every current browser; a stored
// entry is the bytes as they are.
async function unzipEntries(input) {
  const buf = (input && typeof input.arrayBuffer === "function") ? await input.arrayBuffer() : input;
  const dv = new DataView(buf), u8 = new Uint8Array(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= 0 && i > buf.byteLength - 66000; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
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
    let text = null;
    try {
      if (method === 0) text = td.decode(raw);
      else if (method === 8 && typeof DecompressionStream === "function") {
        const ds = new DecompressionStream("deflate-raw");
        const stream = new Blob([raw]).stream().pipeThrough(ds);
        text = await new Response(stream).text();
      }
    } catch (e) { text = null; }
    if (text !== null) files.push({name, text});
    off += 46 + nlen + elen + clen;
  }
  return files;
}
function downloadBlob(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
// one conversation as Markdown - the same builder and file name the composer's export button uses, so the
// screen, the button and the row menu cannot drift into three different files
// One turn as markdown, in the order the screen draws it: the thought that led to a call, what the model said
// before it, the call, the next thought, the answer.  PORT of the fork's turnMarkdown / toolMarkdown - retired
// at the merge, restored 2026-12-10 at the owner's request - but built on this branch's round primitives
// (thinkRuns / roundCuts / t.at) instead of the fork's part objects, because those ARE the ordering answerHtml
// uses.  The clipboard and the saved file call this one function, so a copy and an export cannot drift into two
// different versions of the same turn.
function toolMarkdown(t) {
  return `<details><summary>Tool ${t.server ? `${t.server} / ` : ""}${t.tool || t.name}${t.ok ? "" : " (error)"}</summary>\n\n` +
    `\`\`\`json\n${JSON.stringify(t.arguments || {}, null, 2)}\n\`\`\`\n\n\`\`\`\n${t.result || ""}\n\`\`\`\n\n</details>\n\n`;
}
function turnMarkdown(m, level = 2) {
  const out = [];
  const run = (r) => {
    if (!r || level < 1) return;
    const t = (m.reasoning || "").slice(r.from, r.to).trim();
    if (!t) return;
    const at = r.secs != null ? tr("think.for", "Thought for {s} s", {s: fmt(r.secs, 1)}) : tr("think.done", "Thoughts");
    out.push(`<details><summary>${at}</summary>\n\n${t}\n\n</details>\n\n`);
  };
  const tools = m.tools || [];
  let tail = m.text || "";
  if (!tools.length) run(thinkRuns(m)[0]);
  else {
    const runs = thinkRuns(m), cutFirst = new Map(roundCuts(m).map((c, i) => [c.first, i]));
    let pos = 0, ri = 0;
    const flushTo = (upto) => { while (ri <= upto && ri < runs.length) run(runs[ri++]); };
    tools.forEach((t, k) => {
      if (cutFirst.has(k)) flushTo(cutFirst.get(k));
      const at = Math.min(Math.max(t.at || 0, pos), (m.text || "").length);
      if (at > pos) out.push(`${(m.text || "").slice(pos, at).trim()}\n\n`);
      pos = at;
      if (level >= 2 && t.result != null) out.push(toolMarkdown(t));   // a call that never ran is not in the record
    });
    flushTo(runs.length);
    tail = (m.text || "").slice(pos);
  }
  if (tail.trim()) out.push(`${tail.trim()}\n\n`);
  if (m.error && level >= 1) out.push(`> ${m.error}\n\n`);      // an error is part of the turn, not a footnote
  return out.join("");
}
// the saved file: the same builder as the clipboard, so the two cannot disagree about what a turn was
function chatMarkdown(c) {
  return c.messages.map((m) => m.role === "user" ? `## You\n\n${m.text}\n`
    : `## ${health.model}\n\n${turnMarkdown(m, 2)}`).join("\n");
}
function exportChatMd(c) {
  if (!(c.messages || []).length) { toast("info", tr("export.nothing", "Nothing to save yet")); return; }
  downloadBlob(new Blob([chatMarkdown(c)], {type: "text/markdown"}),
    `${safeFileName(H.chatTitle(c, untitled()))}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.md`);
}
async function exportChatsJsonl(list, zip) {
  const chatsToWrite = list.length ? list : [];
  if (!chatsToWrite.length) { toast("info", tr("export.nothing", "Nothing to save yet")); return; }
  // the JSONL line is OpenAI's shape, and an image part is only real if the bytes are in it: follow the
  // pointers first, or an exported conversation comes back with its attachments gone (chatToJsonl, like
  // apiMessages, keeps images that have a url)
  for (const c of chatsToWrite) await hydrateAttachments(c.messages || []);
  if (!zip) {
    downloadBlob(new Blob([chatsToWrite.map(chatToJsonl).join("\n") + "\n"], {type: "application/x-jsonl"}),
      "strata-conversations.jsonl");
    return;
  }
  downloadBlob(zipTexts(chatsToWrite.map((c) => ({name: `${safeFileName(H.chatTitle(c, untitled()))}.jsonl`,
    text: chatToJsonl(c) + "\n"}))), "strata-conversations.zip");
}

// PORT (fork, todo #import-export): picking WHICH conversations an action applies to. A modal, because the
// action is bulk and irreversible; a filter and a date range, because a year of chats is a long list; All /
// None acting on what is VISIBLE, not on everything, so "filter, then None" is a way to uncheck a set.
const chatAttCount = (c) => (c.messages || []).reduce((n, m) => n + (m.images || []).length + (m.files || []).length, 0);
const chatSize = (c) => JSON.stringify(c).length;
let settingsModal = null;
function closeSettingsModal() { if (settingsModal) settingsModal.remove(); settingsModal = null; }
function openChatPicker({title, verb, danger, list, onRun, onBack, toggles}) {
  closeSettingsModal();
  const items = list || chats;
  const idOf = (c) => c.id;
  const checked = new Map(); items.forEach((c) => checked.set(idOf(c), true));
  const togState = new Map(); (toggles || []).forEach((t) => togState.set(t.id, t.def !== false));
  const back = node("div", "st-modal");
  back.onclick = (e) => { if (e.target === back) closeSettingsModal(); };
  const panel = node("div", "st-modal__panel chat-picker");
  const head = node("div", "chat-picker__head");
  if (onBack) {
    const bk = node("button", "st-btn st-btn--icon chat-picker__back", ""); bk.type = "button";
    bk.title = tr("picker.back", "Back"); bk.setAttribute("aria-label", tr("picker.back", "Back"));
    bk.innerHTML = icon("chevron", "st-icon st-icon--sm"); bk.onclick = onBack; head.appendChild(bk);
  }
  head.appendChild(node("h3", "st-modal__title", title || tr("picker.title", "{verb} conversations", {verb})));
  panel.appendChild(head);
  const controls = node("div", "chat-picker__controls");
  const filter = document.createElement("input");
  filter.type = "search"; filter.placeholder = tr("picker.filter", "Filter by name"); filter.className = "st-input";
  const from = document.createElement("input"); from.type = "date"; from.title = tr("picker.from", "From date (inclusive)");
  const to = document.createElement("input"); to.type = "date"; to.title = tr("picker.to", "To date (inclusive)");
  const allBtn = node("button", "st-btn st-btn--secondary", tr("picker.all", "All")); allBtn.type = "button";
  const noneBtn = node("button", "st-btn st-btn--secondary", tr("picker.none", "None")); noneBtn.type = "button";
  controls.append(filter, from, to);
  const row2 = node("div", "chat-picker__row2"); row2.append(allBtn, noneBtn); controls.appendChild(row2);
  panel.appendChild(controls);
  const listBox = node("div", "chat-picker__list"); panel.appendChild(listBox);
  const visible = () => {
    const q = (filter.value || "").toLowerCase();
    const f = from.value ? new Date(from.value + "T00:00:00").getTime() : null;
    const t = to.value ? new Date(to.value + "T23:59:59").getTime() : null;
    return items.filter((c) => {
      if (q && !H.chatTitle(c, untitled()).toLowerCase().includes(q)) return false;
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
      row.appendChild(node("span", "chat-picker__name", H.chatTitle(c, untitled())));
      const att = chatAttCount(c);
      row.appendChild(node("span", "chat-picker__meta",
        `${kfmt(chatSize(c))}B${att ? ` · ${att} ${att > 1 ? tr("picker.attachments", "attachments") : tr("picker.attachment", "attachment")}` : ""}`));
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
  const bk = node("button", "st-btn st-btn--secondary", tr("picker.back", "Back")); bk.type = "button";
  bk.onclick = onBack || closeSettingsModal;
  const go = node("button", "st-btn st-btn--primary", verb); go.type = "button";
  if (danger) go.classList.add("danger");
  go.onclick = () => { const sel = items.filter((c) => checked.get(idOf(c)) !== false); closeSettingsModal(); onRun(sel, togState); };
  bar.append(bk, go); panel.appendChild(bar);
  back.appendChild(panel); document.body.appendChild(back); settingsModal = back;
  render();
  return settingsModal;
}

// PORT (fork, todo #edit-posts): editing and deleting posts. Upstream has Regenerate / Edit answer / Rewind;
// this adds the inline box (Save keeps everything below, Submit re-asks from here), a mode menu for a turn
// that used tools (its rounds are offsets into its own text, so "edit the final answer only" has to be a
// different operation from "rewrite the whole thing and drop the calls"), a delete modal with a
// "delete all below" checkbox, and one box at a time.
let activeEdit = null;
// PORT (fork, todo #md-per-author / #6): the drawer sets the default per author, and this button overrides
// that choice for ONE message. The message keeps it (m.md), so it survives a redraw and a reload; undefined
// means "follow the drawer", which is what keeps old records and old chats behaving as they did.
const msgMd = (m) => (m.md === undefined
  ? (m.role === "user" ? settings.mdmine === true : settings.mdtheirs !== false)
  : !!m.md);
const mdBtn = (m) => `<button class="st-btn st-btn--md" data-md-toggle role="switch" aria-checked="${msgMd(m)}"` +
  ` title="${esc(tr("post.mdTitle", "Render this message as markdown ({state})", {state: msgMd(m) ? "on" : "off"}))}">md</button>`;
const editBtn = () => `<button class="st-btn st-btn--icon" data-msg-edit aria-label="${esc(tr("post.editAria", "Edit this message"))}" title="${esc(tr("post.edit", "Edit"))}">${icon("edit")}</button>`;
const delBtn = () => `<button class="st-btn st-btn--icon" data-msg-delete aria-label="${esc(tr("post.deleteAria", "Delete this message"))}" title="${esc(tr("post.delete", "Delete"))}">${icon("trash")}</button>`;

// A tool-call turn does not open a box directly: which half to edit is the question.
function openEditModeMenu(m, el, anchor) {
  openPopover(anchor, [["final", tr("post.modeFinal", "Edit final output only"), false],
                       ["entire", tr("post.modeEntire", "Edit entire (drops its tool calls)"), true],
                       ["cancel", tr("cancel", "Cancel"), false]],
    (act) => { if (act === "final" || act === "entire") openEditBox(el, m, act); });
}

// mode: "full" = the whole text (a user post or a plain answer); "final" = only the answer after the last
// tool call, so the rounds' at/rat offsets stay valid; "entire" = the whole text, and saving drops the calls.
function openEditBox(el, m, mode) {
  if (turnIn(chatId)) {
    toast("info", tr("post.cantEdit", "Can't edit yet"), tr("post.cantEditText", "Stop the answer first."));
    return;
  }
  if (activeEdit && activeEdit.m === m) return;      // this post's box is already open: never stack a second
  if (activeEdit && activeEdit.m !== m) {
    if (!confirm(tr("post.discardOther", "Close the other edit box? What you typed in it is not saved."))) return;
    activeEdit.close();
  }
  mode = mode || "full";
  el.classList.add("editing");                          // CSS hides this row's Edit button while its box is open
  const bubble = el.querySelector(".st-bubble");
  if (bubble) bubble.hidden = true;
  const finalStart = mode === "final" ? (m.tools || []).reduce((mx, t) => Math.max(mx, t.at || 0), 0) : 0;
  const head = mode === "final" ? (m.text || "").slice(0, finalStart) : "";
  const editable = mode === "final" ? (m.text || "").slice(finalStart) : (m.text || "");
  const form = node("div", "msg-edit");
  const ta = document.createElement("textarea");
  ta.className = "st-input msg-edit__ta"; ta.value = editable;
  ta.setAttribute("aria-label", tr("post.editAriaBox", "Edit message"));
  const grow = () => { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight || 0, (innerHeight || 800) * 0.6) + "px"; };
  ta.addEventListener("input", grow);
  let think = null;
  if (m.role === "assistant" && m.reasoning) {
    think = document.createElement("label"); think.className = "msg-edit__think";
    const cb = document.createElement("input"); cb.type = "checkbox"; cb.checked = mode === "entire";
    think.appendChild(cb); think.appendChild(document.createTextNode(` ${tr("post.dropThinking", "Delete the model's thinking")}`));
    think._cb = cb;
  }
  // PORT (fork, todo #edit-posts, case 63): a user post's attachments are part of what is being edited.  The
  // fork could only list them as names, because its records kept names; here the bytes are in the attachment
  // store, so a post read back from the record gets its picture and its file contents resolved and put back -
  // an edited post can still be re-asked with what it had.
  let edits = null, attachBox = null, attachBtn = null, fileIn = null;
  if (m.role === "user") {
    edits = [...(m.images || []).map((im) => ({kind: "image", name: im.name, url: im.url, thumb: im.thumb, att: im.att})),
             ...(m.files || []).map((fl) => ({kind: "file", name: fl.name, text: fl.text, att: fl.att}))];
    attachBox = node("div", "attachments");
    fileIn = document.createElement("input");
    fileIn.type = "file"; fileIn.multiple = true; fileIn.hidden = true;
    fileIn.onchange = () => { addFiles(fileIn.files, edits, attachBox); fileIn.value = ""; };
    attachBtn = node("button", "st-btn st-btn--icon msg-edit__attach", ""); attachBtn.type = "button";
    attachBtn.title = tr("edit.attach", "Attach a file");
    attachBtn.setAttribute("aria-label", tr("edit.attach", "Attach a file"));
    attachBtn.innerHTML = icon("attach");
    attachBtn.onclick = () => { if (fileIn.click) fileIn.click(); };
    renderAttachments(edits, attachBox, ta);
    edits.forEach((a) => {
      if (a.att == null || (a.url != null && a.kind !== "file") || a.text != null) return;
      attStore.get(a.att).then((data) => {
        if (data == null || !edits.includes(a)) return;      // cleared, or the box was closed meanwhile
        if (a.kind === "file") a.text = data; else a.url = data;
        renderAttachments(edits, attachBox, ta);
      });
    });
  }
  const bar = node("div", "msg-edit__bar");
  const save = node("button", "st-btn st-btn--secondary", tr("save", "Save")); save.type = "button";
  const cancel = node("button", "st-btn st-btn--secondary", tr("cancel", "Cancel")); cancel.type = "button";
  // close() rebuilds the whole row rather than patching the bubble: an edit can change the text, the thinking
  // and the tool calls at once, and the closure's own nodes are what get replaced (a re-query would land on a
  // row that renderChat had already swapped out).
  const close = () => {
    form.remove(); el.classList.remove("editing"); if (activeEdit && activeEdit.m === m) activeEdit = null;
    const i = messages.indexOf(m);
    if (i >= 0) el.replaceWith(msgRow(m, i));
    else if (bubble) bubble.hidden = false;
  };
  activeEdit = {m, el, close};
  const apply = () => {
    const t = ta.value.trim();
    if (mode === "final") { if (!t && !head.trim()) return false; m.text = head + t; }
    else {
      if (!t && !(edits && edits.length)) return false;      // an attachment-only post is still a post (the fork's rule)
      m.text = t; if (mode === "entire") m.tools = [];
    }
    if (think && think._cb.checked) { m.reasoning = ""; m.thinkSecs = null; }
    if (edits) {   // the post's attachments come back from the edited list; `att` rides along, so the kept
                   // bytes stay reachable and a reloaded post does not lose its picture to an edit
      const keep = (a, fields) => { const o = {name: a.name}; for (const f of fields) if (a[f] != null) o[f] = a[f]; return o; };
      m.images = edits.filter((a) => a.kind === "image").map((a) => keep(a, ["url", "thumb", "att"]));
      m.files = edits.filter((a) => a.kind === "file").map((a) => keep(a, ["text", "att"]));
    }
    return true;
  };
  save.onclick = () => { if (!apply()) return; close(); saveChat(); };
  cancel.onclick = () => {
    if (ta.value.trim() !== (editable || "").trim() && !confirm(tr("post.discardChanges", "Discard your changes?"))) return;
    close();
  };
  bar.appendChild(save);
  if (m.role === "user") {
    // Submit (user posts only): save the edit, drop everything after it, and ask again. An answer gets Save
    // only - there is nothing to resend it as.
    const submit = node("button", "st-btn st-btn--primary", tr("post.submit", "Submit")); submit.type = "button";
    submit.onclick = () => { if (!apply()) return; close(); confirmResend(m, messages.indexOf(m)); };
    bar.appendChild(submit);
  }
  bar.appendChild(cancel);
  form.appendChild(ta);
  if (attachBox) {
    form.appendChild(attachBox); form.appendChild(attachBtn);
    if (fileIn) form.appendChild(fileIn);          // a detached input may not open a picker in every browser
  }
  if (think) form.appendChild(think);
  form.appendChild(bar);
  el.appendChild(form);
  ta.focus();
  grow();
  if (form.scrollIntoView) form.scrollIntoView({block: "nearest"});   // the whole box, buttons included
  ta.addEventListener("keydown", (e) => {
    if (composerIme(e)) return;      // an IME conversion's Enter is the IME's, not the editor's (#5071)
    if (e.key === "Escape") { e.preventDefault(); cancel.onclick(); }
    else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save.onclick(); }
  });
}

// delete a post: a modal, not a bare confirm - a "delete all messages below" checkbox (default on, the safe
// case), and a warning that it removes ~N tokens and the conversation re-reads from here. Deleting one
// message alone leaves the turns after it, which is why "below" is the default.
const deletePostTokens = (index, below) =>
  Math.round((below ? messages.slice(index) : [messages[index]])
    .reduce((sum, x) => sum + (x.text || "").length + (x.reasoning || "").length, 0) / 4);
function openDeletePostModal(m, index) {
  closeModal();
  const back = node("div", "st-modal");
  back.onclick = (e) => { if (e.target === back) closeModal(); };
  const panel = node("div", "st-modal__panel");
  panel.appendChild(node("h3", "st-modal__title", tr("post.deleteTitle", "Delete this message?")));
  panel.appendChild(node("div", "mcp-form__runs muted small",
    (m.text || "").trim().slice(0, 160) || tr("post.emptyQuote", "(empty)")));
  const lbl = node("label", "msg-del__below");
  const cb = document.createElement("input"); cb.type = "checkbox"; cb.checked = true;
  lbl.appendChild(cb); lbl.appendChild(document.createTextNode(` ${tr("post.deleteBelow", "Delete all messages below this one")}`));
  lbl._cb = cb;                                 // the test (and any later caller) reads the checkbox off the label
  panel.appendChild(lbl);
  const warn = node("p", "muted small");
  const updateWarn = () => {
    warn.textContent = tr("post.deleteWarn", "This cannot be undone. It removes about {n} tokens, and the conversation will be re-read from here.",
      {n: fmt(deletePostTokens(index, cb.checked))});
  };
  cb.addEventListener("change", updateWarn); updateWarn();
  panel.appendChild(warn);
  const bar = node("div", "msg-edit__bar");
  const cancel = node("button", "st-btn st-btn--secondary", tr("cancel", "Cancel")); cancel.type = "button";
  cancel.onclick = closeModal;
  const del = node("button", "st-btn st-btn--primary", tr("post.deleteGo", "Delete")); del.type = "button";
  del.onclick = () => { const below = cb.checked; closeModal(); messages.splice(index, below ? messages.length - index : 1); saveChat(); renderChat(); };
  bar.append(cancel, del);
  panel.appendChild(bar);
  back.appendChild(panel);
  document.body.appendChild(back);
  msgModal = back;
}

// resubmitting an edited post: confirm first, like delete - it drops every message after the edited one and
// rebuilds the prompt from there (a re-read), so it should not fire on a stray click.
function confirmResend(m, index) {
  closeModal();
  const back = node("div", "st-modal");
  back.onclick = (e) => { if (e.target === back) closeModal(); };
  const panel = node("div", "st-modal__panel");
  panel.appendChild(node("h3", "st-modal__title", tr("post.resendTitle", "Resend from this message?")));
  panel.appendChild(node("div", "mcp-form__runs muted small",
    (m.text || "").trim().slice(0, 160) || tr("post.emptyQuote", "(empty)")));
  const removed = messages.length - index - 1;
  panel.appendChild(node("p", "muted small", tr("post.resendWarn",
    "This removes the {n} message(s) after it and re-reads the conversation from here (about {t} tokens).",
    {n: removed, t: fmt(deletePostTokens(index, true))})));
  const bar = node("div", "msg-edit__bar");
  const cancel = node("button", "st-btn st-btn--secondary", tr("cancel", "Cancel")); cancel.type = "button";
  cancel.onclick = closeModal;
  const go = node("button", "st-btn st-btn--primary", tr("post.send", "Send")); go.type = "button";
  go.onclick = () => { closeModal(); send(m); };   // the message object itself: resend FROM it, not after it
  bar.append(cancel, go);
  panel.appendChild(bar);
  back.appendChild(panel);
  document.body.appendChild(back);
  msgModal = back;
}

// msgEl, guarded: a row that cannot be built still occupies its place in the chat and keeps the index that
// rowOf() and the click handler use, so one bad message cannot hide the ones after it. The reason is printed
// in the row, because a blank chat with nothing to read is what made this undebuggable the first time.
function msgRow(m, i) {
  try { return msgEl(m, i); } catch (e) {
    console.error("chat: this message could not be drawn", e);
    const el = document.createElement("div");
    el.className = `st-msg st-msg--${(m && m.role) || "assistant"}`;
    el.dataset.i = i;
    el.innerHTML = `<div class="msg-error" role="status"><span class="msg-error__text"></span></div>` +
                   `<div class="st-msg__meta"><span class="meta-text"></span></div>`;
    el.querySelector(".msg-error__text").textContent =
      tr("post.cannotDraw", "This message could not be drawn ({why}).", {why: (e && e.message) || e});
    el.querySelector(".meta-text").textContent = m && m.role === "user" ? tr("chat.you", "You") : tr("chat.model", "Model");
    return el;
  }
}

// The header pill, on its own: it is all a ?lite=1 answer carries, and one place deciding it is what keeps the
// full and the lite paths from disagreeing. modelOp and a local load win over "N queued": with parallel
// requests, queued stays up through ensure_loaded(), and metrics stay "unloaded" until the engine is READY. An
// image POST in that window is still a load.
function renderPill(m) {
  if (healthPill()) return;                        // the model's own state outranks what a poll happens to say
  const live = m.live || {};
  const localLoad = live.state === "unloaded" && (busy != null || imageBusy);
  if (modelOp === "load") {
    setPill("idle", tr("model.loading", "Loading…"));
  } else if (modelOp === "unload") {
    setPill("idle", tr("model.unloading", "Unloading…"));
  } else if (localLoad) {
    setPill("idle", tr("model.loading", "Loading…"));
  } else if (imageLive(live)) {
    setPill("reading", tr("pill.image", "Generating image…"));
  } else if (live.state === "reading") {
    // PORT (fork): "Reading prompt" is the read of the NEW tokens, not of the whole prompt. The engine's PP line
    // is an absolute position - it counts the reused prefix - so the reused part has to come out again, and the
    // server sends it as live.prompt_cached. A 169,061-token chat that reads 1,931 new ones used to paint
    // "167,130 / 169,061 tokens · 99%", which reads exactly like a full re-read of a chat the engine still has.
    const left = promptUnreused(live);
    const pct = left > 0 ? Math.round((100 * promptNew(live)) / left) : null;
    setPill("reading", pct != null ? tr("pill.readingPct", "Reading prompt · {pct}%", {pct}) : tr("pill.reading", "Reading prompt"));
  } else if (live.state === "pictures") {
    // A chat's pictures are read on the CPU BEFORE the engine ever sees the prompt, and a chat carrying a few
    // print-resolution ones spends minutes there. Until now that showed as nothing at all: no log line, no byte
    // of response, `state=queued` with the engine idle - which reads as a bricked chat. The server names the
    // step ("reading picture 2 of 3"); say it here, so the Chat tab is not silent for minutes.
    const step = live.phase || "reading pictures";
    setPill("reading", step[0].toUpperCase() + step.slice(1)
                       + (live.pictures && live.pictures[1] ? ` · ${live.pictures[0]}/${live.pictures[1]}` : ""));
  } else if (live.state === "generating") {
    setPill("generating", tr("pill.generating", "Generating · {rate} tok/s", {rate: fmt(live.tok_s, 1)}));
  } else if (live.state === "running-tool") {
    // PORT (fork, todo #waiting-state): an MCP call running is not idle. The server tracks it as its own state
    // (serve/server.py, /metrics) because live_reqs only covers the engine's turn - between rounds there is no
    // live request record at all, and /metrics answered state=idle in 3 of 3 samples while a 90-second tool ran.
    // Grey, the Idle colour: the engine is producing nothing, which is the same fact the idle badge already
    // shows in grey. It was blue once, which gave one state two colours across three components (the owner,
    // 2026-11-22).
    setPill("idle", tr("pill.waitingTool", "Waiting · {tool}", {tool: live.tool || "a tool"}));
  } else if (live.state === "unloaded") {
    setPill("idle", tr("pill.unloaded", "Unloaded"));
  } else {
    setPill("idle", tr("pill.idle", "Idle"));
  }
  modelButton(live);
  if (!modelOp && !localLoad && live.queued > 0) setPill("queued", tr("pill.queued", "{n} queued", {n: live.queued}));
}

// what a ?lite=1 / lite+hw answer can paint: the pill, and on About the three blocks it carries. Without this
// the lite tiers would be reachable but useless off the Monitor.
function renderLite(m) {
  renderPill(m);
  if (m.hardware) renderAbout(m.engine || {}, m.hardware, m.hardware_static || {});
}

function render(m) {
  const live = m.live || {}, hw = m.hardware || {}, st = m.hardware_static || {}, eng = m.engine || {}, h = m.history || {};
  const last = (m.requests || [])[0];
  renderPill(m);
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
/* The machine's PCIe link for the PCIe card: with several cards the one with the slowest link (gpu_pcie_bottleneck, which the server names
   from ONE card: its generation, width and the generation it can reach), else the top-level fields (one card, or a server from before it).
   gen is the generation the link can reach (NVML reports a lower one while a card is idle), cur the one it runs at now. */
function pcieLink(hw) {
  const b = hw && hw.gpu_pcie_bottleneck;
  if (b && (b.gen || b.gen_max) && b.width) return { gen: b.gen_max || b.gen, cur: b.gen || null, width: b.width, card: b.card };
  if (!hw) return { gen: null, cur: null, width: null, card: null };
  return { gen: hw.gpu_pcie_gen_max || hw.gpu_pcie_gen || null, cur: hw.gpu_pcie_gen || null, width: hw.gpu_pcie_width || null, card: null };
}

// The Speed card's min and max (#4968, from PR #4968 by noahark): the slowest and the fastest of the newest SPEED_KEPT requests, the same
// window the server keeps (GET /metrics?requests=all, newest last in its deque of 500). The page adds every polled request to its own
// map and drops the oldest past SPEED_KEPT, so an extreme the server has let go of is gone here too. A new totals window (a server
// restart) starts the map afresh from one full pull.
const SPEED_KEPT = 500;
let speedWin = new Map(), speedWinSince = null;
function keepNewest(map, cap) {
  if (map.size <= cap) return map;
  const rows = [...map.values()].sort((a, b) => (a.time || 0) - (b.time || 0));
  return new Map(rows.slice(-cap).map((r) => [r.id, r]));
}
const prefillOf = (r) => (r.prompt_ms > 0 && r.prompt_tokens != null && r.prompt_tokens - (r.reused || 0) > 0
                          ? (r.prompt_tokens - (r.reused || 0)) / (r.prompt_ms / 1000) : null);
function speedRange(rows) {
  const out = {};
  for (const [key, get] of [["decode", (r) => r.decode_tok_s], ["prefill", prefillOf]]) {
    const v = rows.map(get).filter((x) => x != null && x > 0);
    out[key] = v.length ? {min: Math.min(...v), max: Math.max(...v), n: v.length} : null;
  }
  return out;
}
async function pullSpeedWindow() {
  try {
    const r = await fetch("metrics?requests=all", {headers: headers()});
    if (r.ok) for (const q of ((await r.json()).requests || [])) if (q.id != null) speedWin.set(q.id, q);
    speedWin = keepNewest(speedWin, SPEED_KEPT);
    fillSpeedRange();
  } catch { /* the window stays as it is; the next polls add to it */ }
}
function fillSpeedRange() {
  const range = speedRange([...speedWin.values()]);
  for (const [id, key, d] of [["sr-speed", "decode", 1], ["sr-prefill", "prefill", 0]]) {
    const r = range[key], el = $(id);
    el.textContent = r ? `min ${fmt(r.min, d)} · max ${fmt(r.max, d)}` : "";
    el.title = r ? `The slowest and the fastest of the last ${fmt(r.n)} requests. The server keeps up to 500.` : "";
  }
}
// Power and temperature averages (#4968): a sample is taken at each poll while the server is working (queued, reading or generating;
// idle time is left out) and weighs the seconds since the poll before it, at most HW_GAP_S, so a page that polled less often (a
// background tab, another tab of this page) neither drops that time nor lets one sample stand for minutes. A new totals window or
// another model starts the averages afresh. They cover what this page has watched, and their tooltip says how long that was.
const HW_GAP_S = 2;
let hwWin = [], hwKey = null, hwLast = null;
function hwAverages(samples) {
  let secs = 0, pw = 0, ps = 0;
  const cols = samples.reduce((n, s) => Math.max(n, s.t.length), 0), tw = Array(cols).fill(0), ts = Array(cols).fill(0);
  for (const s of samples) {
    secs += s.w;
    if (s.p != null) { pw += s.w; ps += s.w * s.p; }
    s.t.forEach((x, c) => { if (x != null) { tw[c] += s.w; ts[c] += s.w * x; } });
  }
  return {seconds: secs, power: pw ? ps / pw : null, temps: tw.map((w, c) => (w ? ts[c] / w : null))};
}
function hwSample(win, last, now, hw, working) {
  const w = last == null ? 1 : Math.min(Math.max(now - last, 0), HW_GAP_S);
  if (!working || !w) return win;
  const g = [...(hw.gpus || [])].sort((a, b) => (a.index || 0) - (b.index || 0));
  if (!g.length && hw.gpu_power == null) return win;
  win.push({w, t: g.map((x) => x.temp), p: hw.gpu_power, names: g.map((x) => x.name)});
  return win.length > 21600 ? win.slice(-18000) : win;
}
const spanText = (s) => (s < 90 ? `${fmt(s)} s` : s < 5400 ? `${fmt(s / 60)} min` : `${fmt(s / 3600, 1)} h`);
function sampleHw(hw, working, key) {
  const now = Date.now() / 1000;
  if (hwKey !== key) { hwWin = []; hwKey = key; hwLast = null; }
  hwWin = hwSample(hwWin, hwLast, now, hw, working);
  hwLast = now;
  const avg = hwAverages(hwWin), span = spanText(avg.seconds);
  const pe = $("sr-power");
  if (pe) {
    pe.textContent = avg.power != null ? `avg ${fmt(avg.power)} W` : "";
    pe.title = avg.power != null ? `Average power while the server was working, over the ${span} this page has watched. Idle time is left out.` : "";
  }
  const te = $("sr-temp");
  if (te) {
    const any = avg.temps.some((x) => x != null);
    te.textContent = any ? `avg ${avg.temps.map((x) => (x == null ? "–" : fmt(x))).join(" / ")}` : "";
    const names = hwWin.length ? hwWin[hwWin.length - 1].names : [];
    const detail = avg.temps.map((x, i) => (x == null || !names[i] ? null : `${names[i]}: ${fmt(x)} °C`)).filter(Boolean).join(" · ");
    te.title = any ? `${detail ? detail + "\n" : ""}Average temperature of each card while the server was working, over the ${span} this page has watched. Idle time is left out.` : "";
  }
}

// The Context fill gauge (#4636, from PR #4636 by thisisspartan): the window split into what the engine already had cached, what is
// being read, the answer so far and what is free. While a request runs it reads the live row (reused is the RESUME prefix; prompt_read
// counts the reused part too); idle, the last request's prompt and answer show as cached, but only while that request's engine
// process is the one running now (after a restart the cache is gone). A request larger than the window scales the parts down and turns
// the percent red; 85 % and above is amber. `on` is the Model-state key: reading and generating light their row, a queued request says so.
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
  // A local turn keeps metrics on "unloaded" for the whole engine start.
  const imageNow = imageLive(live);
  const starting = modelOp === "load" || imageNow || (busy != null && live.state === "unloaded");
  const on = !modelOp && live.queued > 0 ? "queued" : live.state;
  for (const b of document.querySelectorAll("#state-badges .st-badge")) {
    const lit = (b.dataset.s === on || b.dataset.s === live.state) && !(starting && b.dataset.s === "unloaded");
    b.classList.toggle("on", lit);
  }
  const prog = $("state-progress");
  let label = "Waiting for a request", detail = "", pct = 0;
  if (modelOp === "load" || (busy != null && live.state === "unloaded" && !imageNow)) {
    label = "Loading";
    delete prog.dataset.tone;
    detail = "The model is loading.";
  } else if (imageNow && (live.state === "unloaded" || live.state === "reading" || live.state === "generating" || live.state === "idle")) {
    label = live.state === "unloaded" ? "Loading" : "Generating image";
    delete prog.dataset.tone;
    detail = live.state === "unloaded" ? "The model is loading." : "An image is generating. It finishes on its own.";
  } else if (modelOp === "unload") {
    label = "Unloading";
    delete prog.dataset.tone;
    detail = "Freeing the GPU.";
  } else if (live.state === "reading") {
    label = "Reading prompt";
    prog.dataset.tone = "info";
    // PORT (fork): new tokens, not the whole prompt - see promptNew/promptUnreused above. The card has room to
    // say which is which, so it names the reused part instead of quietly leaving it out.
    const cached = promptCached(live), left = promptUnreused(live);
    if (left > 0) {
      pct = (100 * promptNew(live)) / left;
      detail = cached ? `${fmt(promptNew(live))} / ${fmt(left)} new tokens · ${fmt(pct)}% (${fmt(cached)} reused)`
                      : `${fmt(live.prompt_read)} / ${fmt(live.prompt_total)} tokens · ${fmt(pct)}%`;
    } else {
      detail = `${fmt(live.prompt_tokens)} tokens`;
    }
  } else if (live.state === "running-tool") {
    // PORT (fork, todo #waiting-state): the Monitor says what the turn is doing while the engine is not the
    // one working - the same fact the header pill shows, in the card that has room to name the call.
    label = "Waiting";
    prog.dataset.tone = "info";                    // the engine is not producing tokens right now
    pct = 0;
    detail = live.tool ? `${live.tool}${live.elapsed_s != null ? ` · ${fmt(live.elapsed_s, 1)} s into this turn` : ""}`
                       : (live.elapsed_s != null ? `${fmt(live.elapsed_s, 1)} s into this turn` : "running");
  } else if (live.state === "pictures") {
    label = live.phase ? live.phase[0].toUpperCase() + live.phase.slice(1) : "Reading pictures";
    prog.dataset.tone = "info";                    // the engine is not the thing working right now
    pct = live.pictures && live.pictures[1] ? Math.min(100, (100 * live.pictures[0]) / live.pictures[1]) : 0;
    detail = live.pictures ? `${fmt(live.pictures[0])} of ${fmt(live.pictures[1])} read`
                           : "the pictures in this chat are read before the model runs";
  } else if (live.state === "generating") {
    label = live.phase ? live.phase[0].toUpperCase() + live.phase.slice(1) : "Generating";
    delete prog.dataset.tone;
    pct = live.max_tokens ? Math.min(100, (100 * live.generated) / live.max_tokens) : 0;
    detail = `${fmt(live.generated)} tokens · ${fmt(live.tok_s, 1)} tok/s`;
  } else if (live.state === "unloaded") {
    label = "Unloaded";
    delete prog.dataset.tone;
    detail = "Load brings it back. A message does too.";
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
  if (speedWinSince !== (totals && totals.since)) { speedWin = new Map(); speedWinSince = totals && totals.since; pullSpeedWindow(); }
  for (const r of requests) if (r.id != null) speedWin.set(r.id, r);
  speedWin = keepNewest(speedWin, SPEED_KEPT);
  fillSpeedRange();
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
  // #5457: a card the server cannot read (a Mac has no temperature or power without root and no PCIe link; a Windows AMD card)
  // says so, with the server's own reason, whether or not the GPU has a name
  const unread = (v) => v == null && !multi && !!st.gpu_note;
  setMetric("temp", hw.gpu_temp == null ? null : fmt(hw.gpu_temp), "°C",
            multi ? per((g) => (g.temp == null ? "–" : `${fmt(g.temp)}°`)) : unread(hw.gpu_temp) ? "not available" : "",
            unread(hw.gpu_temp) ? st.gpu_note : "");
  spark("sp-temp", h.gpu_temp, 90);
  setMetric("power", hw.gpu_power == null ? null : fmt(hw.gpu_power), "W",
            multi ? per((g) => (g.power == null ? "–" : `${fmt(g.power)} W` +
                                             (g.power_limit ? ` of ${fmt(g.power_limit)} W limit` : "")))
                  : hw.gpu_power_limit ? `of ${fmt(hw.gpu_power_limit)} W limit` : unread(hw.gpu_power) ? "not available" : "",
            unread(hw.gpu_power) ? st.gpu_note : "");
  spark("sp-power", h.gpu_power, hw.gpu_power_limit);
  // each card trains its own link: with several cards the big number is the weakest card's and the line under it
  // names every card, because one card's "Gen5 x8" said nothing about a second card trained down to x4
  // (the per-card words follow the big number's rule: the link the card trained, not the lower one it idles at)
  // a card that runs narrower than it could - capped to x8 in a x16 slot, or trained down by the board - says both,
  // because the narrow number alone reads as a link someone chose
  const link = (g) => { const v = g.pcie_gen_max || g.pcie_gen;
                        return v ? `Gen${v}${g.pcie_width ? ` x${g.pcie_width}` +
                               (g.pcie_width_max > g.pcie_width ? ` of x${g.pcie_width_max}` : "") : ""}` : "–"; };
  // the big number with several cards: the one card whose link carries the least (gpu_pcie_bottleneck); the top-level fields are card 0's
  const slow = multi && hw.gpu_pcie_bottleneck ? hw.gpu_pcie_bottleneck : null;
  const one = slow ? { gen: slow.gen, gen_max: slow.gen_max, width: slow.width, width_max: slow.width_max }
                   : { gen: hw.gpu_pcie_gen, gen_max: hw.gpu_pcie_gen_max, width: hw.gpu_pcie_width, width_max: hw.gpu_pcie_width_max };
  const gen = one.gen_max || one.gen;
  const width = one.width ? `x${one.width}` + (one.width_max > one.width ? ` of x${one.width_max}` : "") : "";
  const rx = hw.gpu_pcie_rx_mb == null ? ""
           : `${fmt(hw.gpu_pcie_rx_mb, hw.gpu_pcie_rx_mb < 10 ? 1 : 0)} MB/s`;
  // A link below the speed it trained at: the board retrained it down (Gen1 of Gen4), or the card sits in a
  // narrower slot than it can use (x4 of x16).  Both are facts about THIS minute, not about the wiring, and
  // both are felt in exactly one place - prefill reads the experts across that link, so a long prompt and the
  // first answer are slower by about that factor.  This box does it on its own: see port/HANDOFF-PERF.md
  // section E, and /metrics reports gpu_pcie_gen 1 against gpu_pcie_gen_max 4 while the card is working.
  const slowLink = (one.gen && one.gen_max && one.gen < one.gen_max) ||
                   (one.width && one.width_max && one.width < one.width_max);
  setMetric("pcie", gen ? `Gen${gen}` : null, width,
            multi ? `${per(link)}${rx ? ` · ${rx} total` : ""}`
                  : rx === "" ? (unread(gen || null) ? "not available" : "") : `to GPU ${rx}` +
                  (slowLink ? ` · ${one.gen < one.gen_max ? `running at Gen${one.gen} of Gen${one.gen_max}`
                                                         : `running at x${one.width} of x${one.width_max}`}`
                            : (hw.gpu_pcie_gen && gen && hw.gpu_pcie_gen < gen ? ` · idle Gen${hw.gpu_pcie_gen}` : "")),
            unread(gen || null) ? st.gpu_note
                                : slowLink ? ("The link is below the speed it trained at. Prefill reads the model's experts " +
                                              "across it, so a long prompt and the first answer are slower by about that factor - " +
                                              "it is the link, not the model. Check the slot, any riser, and the board's PCIe " +
                                              "power-saving setting.")
                                : "");
  const sparkCard = $("sp-pcie");          // not `spark`: that name is the module's sparkline drawer, used below
  if (sparkCard) sparkCard.dataset.tone = slowLink ? "warn" : "info";
  spark("sp-pcie", h.gpu_pcie_rx_mb);
  // below the sparkline on purpose: serve/test_web_monitor_notes.py runs the card's own lines through a small
  // stub, and the toast is not part of that card
  pcieAlert(slowLink ? {gen: one.gen, gen_max: one.gen_max, width: one.width, width_max: one.width_max} : null,
            {gen, width: one.width});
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
  // power and temperature averages (#4968); after the cards block above so that block stays self-contained
  sampleHw(hw, !!live.state && live.state !== "idle" && live.state !== "unloaded", `${totals && totals.since}|${eng.model || ""}`);

  // the model card (#4968, from PR #4968 by noahark): which model this is (the name appears nowhere else on this tab) and the averages of
  // the server's own totals since it started. Tooltips are plain title= text, like the rest of this tab.
  $("ml-model").title = "Which model this server runs. Apps ask for it by this exact name.";
  $("mv-model").textContent = eng.model || "–";
  $("mv-model").title = eng.model || "";
  $("ms-model").textContent = [eng.max_context ? `${ctxfmt(eng.max_context)} context` : null,
                               eng.version ? `engine v${eng.version}` : null].filter(Boolean).join(" · ");
  $("ms-model").title = "The context window this model runs with, and the engine's version.";
  const avg = [];
  if (totals && totals.requests) {
    const read = totals.prompt_tokens - totals.reused;
    avg.push(["Decode avg", totals.decode_ms > 0 && totals.output_tokens ? `${fmt(totals.output_tokens / (totals.decode_ms / 1000), 1)} t/s` : "–",
              "Average answer speed since the server started: answer tokens divided by the time spent writing them. Waiting in the queue and reading the prompt are not counted."]);
    avg.push(["Prefill avg", totals.prompt_ms > 0 && read > 0 ? `${fmt(read / (totals.prompt_ms / 1000))} t/s` : "–",
              "Average prompt speed since the server started, counting only the tokens that were really read. What came from the cache is left out."]);
    avg.push(["Per request", `${fmt(totals.prompt_tokens / totals.requests)} in · ${fmt(totals.output_tokens / totals.requests, 1)} out`,
              "The average prompt and answer length of one request."]);
    avg.push(["Prompt reused", totals.prompt_tokens ? `${fmt((100 * totals.reused) / totals.prompt_tokens)}%` : "–",
              "How much of each prompt came from the engine's cache instead of being read again. High means follow-ups are fast."]);
    const t0 = new Date(totals.since * 1000).toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"});
    avg.push(["Since", `${t0} · ${fmt(totals.requests)} requests`,
              "When this server began counting, and how many requests it has served. Loading or unloading the model does not reset it."]);
  }
  $("model-facts").innerHTML = avg.length
    ? avg.map(([k, v, tip]) => `<span class="mf-k" title="${esc(tip)}">${esc(k)}</span><span class="mf-v">${esc(v)}</span>`).join("")
    : `<span class="mf-k mf-k--wide">Averages start with the first request.</span>`;

  // context fill (#4636): the running request in its parts, else the last one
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
  // #5484: the VRAM hit rate column only when a request has one (a Mac and a model wholly in VRAM have no expert cache to hit)
  const anyHit = requests.some((r) => r.hit_rate != null);
  $("req-hit").hidden = !anyHit;
  if (!requests.length) {
    body.innerHTML = `<tr><td colspan="${anyHit ? 9 : 8}" class="muted">No requests yet</td></tr>`;
  } else {
    const badge = {stop: ["", "Done"], length: ["", "Max tokens"], cancel: ["st-badge--queued", "Stopped"],
                   disconnect: ["st-badge--queued", "Closed"], error: ["st-badge--error", "Error"],
                   timeout: ["st-badge--queued", "Timeout"]};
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
        ${anyHit ? `<td class="num">${hit}</td>` : ""}<td class="num">${fmt(r.duration_s, 1)} s</td></tr>`;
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
    // #5080: the MTP line only when the MTP is the drafter (eng.drafting, strata_control/drafting.py engine_info; an engine too old to say had only the MTP)
    ["Speculation", eng.spec && (eng.drafting == null || eng.drafting === "mtp") ? `MTP drafts up to ${Math.max(0, (eng.mtp_max || eng.spec) - 1)} tokens${eng.lookup ? ", prompt lookup on" : ""}` : null],
    ["Images", eng.images ? "on" : "off"],
    ["Experimental speed projection", projectionText(eng.cvec)],
  ]);
  facts($("facts-hw"), [
    // #5457: the server's reason for the readings it lacks is shown beside a named GPU too (a Mac always has a name)
    ["GPU", st.gpu_name ? `${st.gpu_name}${hw.gpu_mem_total ? `, ${gb(hw.gpu_mem_total, 0)} GB` : ""}${st.gpu_note ? ` · ${st.gpu_note}` : ""}` : (st.gpu_note || "not readable (NVML)")],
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
  mcpSnapshot();          // the state the Undo offers to go back to, taken when the view reads the hub
  renderMcp();
  clearTimeout(mcpRetry);                          // right after the start, servers may still be starting (npx downloads)
  if ((mcpInfo.servers || []).some((s) => s.status === "starting")) mcpRetry = setTimeout(loadMcp, 3000);
}
$("mcp-list").addEventListener("click", mcpListClick);
const MCP_STATE = {ready: ["st-badge--generating", "Connected"], starting: ["st-badge--reading", "Starting"],
                   failed: ["st-badge--error", "Failed"], stopped: ["st-badge--queued", "Stopped"], idle: ["", "Waiting"]};
// ------------------------------------------------------------------ MCP: one state, one write path
// PORT (fork, todo #mcp-live-toggles). Upstream's card is read-only status; the server already accepts
// POST /mcp with {"mcp": [...]} for the server and tool switches and {"mcp_aliases": {...}} for the name
// pairs, and updates the running hub with no restart. Everything below goes through mcpWrite, so there is
// exactly one fetch for every change - two write paths drift apart, and the card and the wrench panel did.
// A switch applies at once, so the escape hatch is an Undo that posts the whole baseline back.
let mcpBaseline = null;                       // server name -> {off, on: Set(own tool names)}
const mcpServers = () => {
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
};
const mcpLiveOn = (s) => new Set(s.chips.filter((c) => c.enabled).map((c) => c.tool));
const sameSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));
function mcpSnapshot() {
  if (mcpBaseline) return;                    // an outstanding Undo window survives polls, so a refresh cannot close it
  mcpBaseline = new Map(mcpServers().map((s) => [s.name, {off: s.off, on: mcpLiveOn(s)}]));
}
function mcpChangedServers() {
  if (!mcpBaseline) return [];
  return mcpServers().filter((s) => {
    const b = mcpBaseline.get(s.name);
    return !b || b.off !== s.off || !sameSet(b.on, mcpLiveOn(s));
  });
}
// What a switch costs, said where the switches are: the tool list is the first system turn of every
// conversation, so a conversation whose list changed reads its history again on its next message.
const mcpPaid = new Map();                 // chat id -> the tool-list signature its last turn used
const mcpSignature = () => mcpServers().map((s) => `${s.name}${s.off ? "-off" : "-on"}` +
  `:${[...mcpLiveOn(s)].sort().join(",")}`).join("|");
function mcpCostText() {
  if (!mcpChangedServers().length) return "";
  if (mcpPaid.get(chatId) === mcpSignature()) return "";   // this conversation has already read it back
  // the figure is the last one THIS conversation actually paid - not the last message's, which after a turn that
  // sent no usage (a stopped stream, an error) would be nothing and leave the note silent when it is owed
  const paid = (m) => (m && m.usage && m.usage.prompt_tokens) || 0;
  let n = 0;
  for (let i = messages.length - 1; i >= 0 && !n; i--) n = paid(messages[i]);
  return n ? `This re-reads ${fmt(n)} tokens in this conversation.` : "";
}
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

// PORT (fork, todo #mcp-server-add): what the fork had on its own Settings tab - add, change and remove a
// server from the page, with a confirm that names the command that would run here. Upstream ships the route
// (POST /mcp takes {"server": n, "add"|"edit"|"remove"}) and never built the controls; the owner's page is
// upstream's Monitor card, so the buttons go on THAT rather than on a fourth tab, and the composer's wrench
// panel stays dropped as decided. Same capability, one fewer place for MCP state to live.
const mcpNames = (map) => Object.keys(map || {}).sort();
const mcpLines = (el) => String(el.value || "").split("\n").map((x) => x.trim()).filter(Boolean);
// A line with no "=" keeps the value that is already saved: the NAMES of a server's env and headers are what
// the page is shown (never their values), so editing the list must not require retyping secrets you cannot see.
function mcpMapFromLines(el) {
  const out = {};
  for (const line of mcpLines(el)) {
    const i = line.indexOf("=");
    if (i < 0) out[line.trim()] = null;
    else out[line.slice(0, i).trim()] = line.slice(i + 1);
  }
  return out;
}
function mcpRunsText(entry) {
  if (entry.url) {
    const h = mcpNames(entry.headers);
    return tr("mcp.runsUrl", "Strata connects to {url}{headers}.",
              {url: entry.url, headers: h.length ? ` (${tr("mcp.headersWord", "headers")}: ${h.join(", ")})` : ""});
  }
  const line = [entry.command, ...(entry.args || [])].filter(Boolean).join(" ");
  if (!line) return tr("mcp.nothingSet", "Nothing set yet.");
  const e = mcpNames(entry.env);
  return tr("mcp.runsLocal", "Runs on this PC with your rights: {line}{cwd}{env}.",
           {line: line, cwd: entry.cwd ? ` ${tr("mcp.inFolder", "in")} ${entry.cwd}` : "",
            env: e.length ? ` (${tr("mcp.envWord", "env")}: ${e.join(", ")})` : ""});
}
let msgModal = null;
function closeModal() { if (msgModal) { msgModal.remove(); msgModal = null; } }
// Escape closes whatever transient surface is open. Four of them exist now - the row/edit popover, the
// confirm modals, the conversation picker, and the attachment viewer - and a keyboard user should not have to
// know which one they opened, so all four answer to the same key. (They use four different variables: a
// handler that closes three of them looks fine until someone opens the fourth. Case 128 drives each.)
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  closePopover(); closeModal(); closeSettingsModal(); closeViewer();
});
window.addEventListener("resize", closeModal);

function openMcpForm(name) {
  closeModal();
  const editing = !!name;
  const have = (mcpInfo.entries || {})[name] || {};
  const back = node("div", "st-modal");
  back.onclick = (e) => { if (e.target === back) closeModal(); };
  const panel = node("div", "st-modal__panel mcp-form");
  panel.appendChild(node("h3", "st-modal__title",
    editing ? tr("mcp.changeTitle", "Change {name}", {name}) : tr("mcp.addTitle", "Add an MCP server")));
  const field = (label, id, value, ph, rows) => {
    const f = node("div", "st-field");
    const l = node("label", "st-label", label);
    l.htmlFor = id;
    const el = document.createElement(rows ? "textarea" : "input");
    if (!rows) el.type = "text";
    el.className = "st-input";
    el.id = id;                                   // the label above points at something a browser can follow
    el.value = value;
    if (ph) el.placeholder = ph;
    if (rows) el.rows = rows;
    f.append(l, el);
    panel.appendChild(f);
    return el;
  };
  const nameEl = field(tr("mcp.fName", "Name"), "mcp-f-name", name || "", "files");
  if (editing) nameEl.disabled = true;            // renaming means removing this one and adding another
  const cmdEl = field(tr("mcp.fCommand", "Command"), "mcp-f-command", have.command || "", "npx");
  const argsEl = field(tr("mcp.fArgs", "Arguments, one per line"), "mcp-f-args", (have.args || []).join("\n"), "", 3);
  const urlEl = field(tr("mcp.fUrl", "Or an address (Streamable HTTP)"), "mcp-f-url", have.url || "", "http://127.0.0.1:8643/mcp");
  const cwdEl = field(tr("mcp.fCwd", "Working folder (optional)"), "mcp-f-cwd", have.cwd || "");
  const envEl = field(tr("mcp.fEnv", "Environment, NAME=value per line. A name with no = keeps its saved value"),
                      "mcp-f-env", mcpNames(have.env).join("\n"), "", 2);
  const headEl = field(tr("mcp.fHeaders", "Headers, NAME=value per line. A name with no = keeps its saved value"),
                       "mcp-f-headers", mcpNames(have.headers).join("\n"), "", 2);
  const runs = node("p", "mcp-form__runs muted small");
  panel.appendChild(runs);
  const read = () => ({command: cmdEl.value.trim(), url: urlEl.value.trim(), cwd: cwdEl.value.trim(),
                       args: mcpLines(argsEl), env: mcpMapFromLines(envEl), headers: mcpMapFromLines(headEl)});
  const paint = () => { runs.textContent = mcpRunsText(read()); };
  [cmdEl, argsEl, urlEl, cwdEl, envEl, headEl].forEach((el) => el.addEventListener("input", paint));
  paint();
  const bar = node("div", "msg-edit__bar");
  const cancel = node("button", "st-btn st-btn--secondary", tr("cancel", "Cancel"));
  cancel.type = "button"; cancel.onclick = closeModal;
  const go = node("button", "st-btn st-btn--primary", editing ? tr("save", "Save") : tr("mcp.addGo", "Add"));
  go.type = "button";
  go.onclick = () => {
    const entry = read(), n = (nameEl.value || "").trim();
    closeModal();                                 // the write happens once, on Save, not as you type
    mcpPostAll([{server: n, [editing ? "edit" : "add"]: entry}], editing ? tr("mcp.changed", "Changed") : tr("mcp.added", "Added"))
      .then(renderMcp);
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
  const back = node("div", "st-modal");
  back.onclick = (e) => { if (e.target === back) closeModal(); };
  const panel = node("div", "st-modal__panel");
  panel.appendChild(node("h3", "st-modal__title", tr("mcp.removeTitle", "Remove {name}?", {name})));
  panel.appendChild(node("div", "mcp-form__runs muted small", mcpRunsText(have)));
  const cost = chatPromptTokens();
  panel.appendChild(node("p", "muted small",
    tr("mcp.removeWarn", "Its tools go out of every conversation.{cost}",
       {cost: cost ? ` ${tr("mcp.removeCost", "This conversation reads its history again on its next message ({n} tokens).", {n: fmt(cost)})}`
                   : ` ${tr("mcp.removeNoCost", "Nothing else changes.")}`})));
  const bar = node("div", "msg-edit__bar");
  const cancel = node("button", "st-btn st-btn--secondary", tr("cancel", "Cancel"));
  cancel.type = "button"; cancel.onclick = closeModal;
  const go = node("button", "st-btn st-btn--primary", tr("mcp.removeGo", "Remove"));
  go.type = "button";
  go.onclick = () => { closeModal(); mcpPostAll([{server: name, remove: true}], tr("mcp.removed", "Removed")).then(renderMcp); };
  bar.append(cancel, go);
  panel.appendChild(bar);
  back.appendChild(panel);
  document.body.appendChild(back);
  msgModal = back;
}
// the largest prompt this conversation has sent: what a tool-list change will cost it, in the server's own figure
function chatPromptTokens() {
  let n = 0;
  for (const m of messages) n = Math.max(n, (m.usage && m.usage.prompt_tokens) || 0);
  return n;
}

function mcpCardHtml(s) {
  const [cls, text] = s.off ? ["st-badge--queued", tr("mcp.off", "Off")] : (MCP_STATE[s.status] || ["", s.status]);
  const info = s.info && s.info.name ? ` · ${s.info.name}${s.info.version ? ` ${s.info.version}` : ""}` : "";
  return `<div class="mcp-server" data-mcp-server="${esc(s.name)}"><div class="mcp-server__head">` +
    `<button class="st-toggle" role="switch" data-mcp-toggle aria-checked="${String(!s.off)}" ` +
    `aria-label="${esc(tr("mcp.useServer", "Use the MCP server {name}", {name: s.name}))}"></button>` +
    `<span class="st-badge ${cls}">${esc(text)}</span>` +
    `<strong>${esc(s.name)}</strong>` +
    `<span class="muted small">${esc(s.transport || "")} · ${fmt(s.tools.length)} tools${esc(info)}</span></div>` +
    (s.error ? `<div class="msg-error">${esc(s.error)}</div>` : "") +
    (s.chips.length ? `<div class="mcp-server__tools">` + s.chips.map((c) =>
      `<button class="chip mcp-tool${c.enabled ? "" : " off"}" data-mcp-tool="${esc(c.tool)}" ` +
      `aria-pressed="${String(c.enabled)}" title="${esc(c.name)}${esc(c.description ? " — " + c.description : "")}">` +
      `${esc(c.tool || c.name)}</button>`).join("") + `</div>` : "") +
    (s.off ? `<p class="mcp-note muted small">${esc(tr("mcp.offNote", "off in the config; its tools are not listed until it starts again"))}</p>` : "") +
    `<div class="mcp-server__edit">` +
    `<button class="st-btn st-btn--secondary" data-mcp-edit="${esc(s.name)}" type="button">${esc(tr("mcp.editGo", "Change"))}</button>` +
    `<button class="st-btn st-btn--secondary" data-mcp-del="${esc(s.name)}" type="button">${esc(tr("mcp.removeGo", "Remove"))}</button>` +
    `</div></div>`;
}
function mcpUndoRow() {
  const n = mcpChangedServers().length;
  return `<p class="mcp-note" title="${esc(tr("mcp.undoTitle", "Put back everything as it was when you opened this."))}">` +
    `<button class="st-btn st-btn--secondary" data-mcp-undo${n ? "" : " disabled"}>${esc(tr("undo", "Undo"))}</button>` +
    `<span class="mcp-note-text muted small">${esc(mcpCostText())}</span></p>`;
}
function mcpListClick(e) {
  if (e.target.closest("[data-mcp-undo]")) { mcpUndo(); return; }
  const ed = e.target.closest("[data-mcp-edit]"), del = e.target.closest("[data-mcp-del]");
  if (ed) { openMcpForm(ed.getAttribute("data-mcp-edit")); return; }
  if (del) { openMcpDelete(del.getAttribute("data-mcp-del")); return; }
  if (e.target.closest("[data-mcp-add]")) { openMcpForm(null); return; }
  const row = e.target.closest("[data-mcp-server]");
  if (!row) return;
  const server = row.getAttribute("data-mcp-server");
  const sw = e.target.closest("[data-mcp-toggle]"), chip = e.target.closest("[data-mcp-tool]");
  if (sw) mcpPost({server, disabled: sw.getAttribute("aria-checked") === "true"});
  else if (chip) {
    const tool = chip.getAttribute("data-mcp-tool");
    const on = chip.getAttribute("aria-pressed") !== "true";
    const keep = (mcpServers().find((s) => s.name === server) || {chips: []}).chips.filter((c) => c.enabled).map((c) => c.tool);
    mcpPost({server, tools: on ? [...new Set([...keep, tool])] : keep.filter((t) => t !== tool)});
  }
}

// The tool-name aliases (todo #mcp-tool-alias). A tool name is code, so the box and its rows use the page's
// monospace treatment. One pair per line, "the name the model writes = the tool it reaches".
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
const liveToolNames = () => mcpServers().filter((s) => !s.off).flatMap((s) => s.chips.filter((c) => c.enabled).map((c) => c.name));
function renderMcpAliases() {
  const box = $("mcp-alias-box");
  const saved = aliasText(mcpInfo.configured_aliases || {});
  // the file's pairs fill the box only while nobody is typing in it, so a poll cannot eat a half-written line
  if (!box._edited && box.value !== saved) box.value = saved;
  // the last thing known to be saved. Seeded from the FILE, not from the box: a box that already holds a
  // half-typed line when this view first paints must still offer Save, not read as "already saved".
  if (box._was === undefined) box._was = saved;
  const pairs = aliasPairs(box.value);
  const names = Object.keys(pairs);
  // A pair is dead when the name on the right is not a tool the model can call - saved or not, because saving
  // it would create a pair that never fires. Judging the box rather than the file is what stops a retargeted
  // pair reading as broken until you press Save. A good pair gets no tooltip: it already reads
  // `the name -> the tool`, and its server is the card it sits under.
  const on = new Set(liveToolNames());
  const dead = names.filter((a) => !on.has(pairs[a]));
  $("mcp-alias-sum").textContent = names.length
    ? `${fmt(names.length)} pair${names.length === 1 ? "" : "s"}` +
      `${dead.length ? ` · ${fmt(dead.length)} with no tool behind it` : ""}`
    : tr("mcp.aliasNone", "none");
  $("mcp-alias-list").innerHTML = names.map((a) => {
    const bad = dead.includes(a);
    return `<span class="mcp-alias__row${bad ? " dead" : ""}"` +
           `${bad ? ` title="${esc(tr("mcp.aliasDead", "there is no tool named {tool} to reach", {tool: pairs[a]}))}"` : ""}>` +
           `${esc(a)} → ${esc(pairs[a])}</span>`;
  }).join("");
  $("mcp-alias-save").disabled = aliasText(pairs) === box._was;
}
async function mcpAliasSave() {
  const box = $("mcp-alias-box");
  const b = await mcpWrite({mcp_aliases: aliasPairs(box.value)}, tr("mcp.aliasesSaved", "Aliases saved"));
  if (!b) return;                       // a 400 keeps the box and the button as they were, so the line that was
  box._edited = false;                  // refused can be fixed and saved again
  box._was = undefined;                 // re-seed from what the server now says, which is what was written
  renderMcpAliases();
}

function renderMcp() {
  const list = mcpServers();
  $("mcp-card").hidden = !list.length;
  $("mcp-row").hidden = !list.length;
  $("mcp-think-row").hidden = !list.length;      // the switch is about tool rounds: no tools, no switch
  const ready = list.filter((s) => s.status === "ready" || s.status === "stopped");
  $("mcp-sum").textContent = list.length ? `${fmt(mcpInfo.tools)} tools · ${ready.length} of ${list.length} servers connected` : "";
  $("mcp-row-sub").textContent = mcpInfo.tools ? `${fmt(mcpInfo.tools)} tools from ${ready.map((s) => s.name).join(", ")}; the model calls them when it decides to`
                                               : tr("mcp.noneYet", "no server is connected yet");
  $("mcp-list").innerHTML = list.map(mcpCardHtml).join("") + mcpUndoRow() +
    `<p class="mcp-note"><button class="st-btn st-btn--secondary" data-mcp-add type="button">${esc(tr("mcp.addTitle", "Add an MCP server"))}</button></p>`;
  renderMcpAliases();
}
$("mcp-alias-box").addEventListener("input", () => { $("mcp-alias-box")._edited = true; renderMcpAliases(); });
$("mcp-alias-save").onclick = mcpAliasSave;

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

// ------------------------------------------------------------------ Markdown (escaped first, then formatted)
function inline(s) {
  const codes = [];
  s = s.replace(/`([^`\n]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
  s = esc(s)
    // PORT (fork, todo #markdown-emphasis): the whole set of emphasis forms a reader actually types.
    // ***both*** first, so the two-star rule below cannot eat half of it.
    .replace(/\*\*\*([^*\n]+)\*\*\*/g, "<strong><em>$1</em></strong>")
    // bold, allowing single stars inside: `**3. Pictures the model *types*, ...**` used to fail the whole rule
    // (the content class excluded every asterisk), so the reader saw literal ** around bold-that-contained-italics
    .replace(/\*\*((?:[^*\n]|\*(?!\*))+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?![*\w])/g, "$1<em>$2</em>")
    // `__bold__` is the pair of the `_emphasis_` rule below, with the same guards: an underscore inside a word
    // (strata__mcp__tools, a__b) is part of the identifier, not markup. Runs before the single-underscore rule;
    // that one cannot match `__x__` anyway (its content excludes _), but the order keeps the two readable.
    .replace(/(^|[^_\w])__([^_\n]+)__(?![_\w])/g, "$1<strong>$2</strong>")
    // `_emphasis_` too, with the same guards: an underscore inside a word (strata_mcp_tools, a_b_c) is part of
    // the identifier, not markup. Code spans are stashed away before this runs, so `x_y` is already safe.
    .replace(/(^|[^_\w])_([^_\n]+)_(?![_\w])/g, "$1<em>$2</em>")
    .replace(/~~([^~\n]+)~~/g, "<del>$1</del>")
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code class="inline">${esc(codes[+i])}</code>`);
}
// An ```svg or ```html block that is complete gets a Preview button (serve/web/preview.js): the block's own code in a sandboxed
// frame, built when it is first opened and again when the theme changes. The state lives on the box (data-preview), so it
// resets if the answer is rebuilt. A page (html) can also be run WITH scripts, after a warning, one block at a time.
function pageTheme() {
  const root = document.documentElement;
  return {dark: root.dataset.theme === "dark", ink: getComputedStyle(root).getPropertyValue("--st-ink").trim()};
}
function fillPreview(fr, scripts, blank) {
  const box = fr.closest(".st-code");
  const doc = blank ? null : StrataPreview.previewDoc(fr.dataset.lang, box.querySelector("pre").textContent, scripts, pageTheme(), window);
  const nf = StrataPreview.makeFrame(doc, {scripts, title: fr.title, lang: fr.dataset.lang});
  fr.replaceWith(nf);
  box.classList.toggle("st-code--run", !!(doc && scripts));
  const rb = box.querySelector("[data-preview-scripts]");
  if (rb) {
    rb.setAttribute("aria-pressed", String(!!(doc && scripts)));
    rb.setAttribute("aria-label", doc && scripts ? tr("preview.stopScripts", "Stop scripts") : tr("preview.runScripts", "Run scripts"));
  }
}
function refreshPreviews() { for (const fr of document.querySelectorAll("iframe[data-opened]")) fillPreview(fr, fr.dataset.scripts === "1"); }

// ------------------------------------------------------------------ syntax highlighting
// PORT from the fork: upstream's components.css already carries the .st-code .t-* token colours and a
// contrast-ratio note for them, but app.js never emitted those classes - the styles were waiting for a
// highlighter that was never wired up. Unknown or absent language, and any block over HL_MAX, fall back
// to plain escaped text, so a huge or unusual block can never slow a frame or produce markup.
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
const HL_MAX = 20000;
const HL_CACHE = {};   // compiled pattern sets, one per family: the regexes carry lastIndex state
function hlCompiled(family) {
  const rules = HL[family];
  return {re: new RegExp(rules.map((r) => `(${r[1].source})`).join("|"), "gmi"), cls: rules.map((r) => r[0])};
}
// code -> tokens: [{c: class or "", t: text}].  Kept as data rather than as a string so a growing block can be
// grown (growCode) instead of rebuilt - re-assigning the whole <code> every frame is what flashed.
const hlFamily = (lang) => HL_LANG[String(lang || "").toLowerCase().split(/[\s,;:=]/)[0]];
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
function regionCap(code) {
  const opens = /<style[^>]*>|<script[^>]*>/gi;
  let last = -1, m;
  while ((m = opens.exec(code))) last = m.index;
  return last < 0 ? code.length : last;
}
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
function hlRun(code, family) { return tokHtml(hlToks(code, family)); }
// code -> escaped HTML with one span per recognised token.  Unknown or absent language, or a block over HL_MAX:
// exactly the old output, esc(code), no spans.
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
const codeSrc = (body) => body.replace(/<\/?span[^>]*>/g, "")
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
// A fence the reader can LOOK at and not just read: ```html, or an untagged fence whose first characters are a
// document (item html-block-preview, the owner, 2026-11-22).  Only an EMPTY info string is sniffed - a block
// tagged ```txt that happens to contain markup stays source, because the tag is what the author asked for.
const CODE_BLOCK = /^<div class="st-code"[ >][\s\S]*?<pre><code>([\s\S]*)<\/code><\/pre><\/div>$/;
function highlight(code, lang) {
  const family = hlFamily(lang);
  if (!family || code.length > HL_MAX) return esc(code);
  return hlRun(code, family);
}
// the characters a code block holds, read back out of the HTML codeBlock() wrote: our own spans are the only
// markup in there (esc() turns every < in the source into &lt;), so tags off first, then decode entities -
// that order is what keeps a source "&amp;lt;" from becoming markup

function codeBlock(lang, code, complete) {
  // A block that is still streaming is shown as plain text and highlighted once it closes. Re-running the
  // tokeniser over a growing block every frame is O(n^2) across the turn, and the partial tokenisation of a
  // half-written string or comment is misleading anyway. The fork avoids this by growing blocks in place
  // (growCode), which needs its whole redraw path; this is the two-line version of the same protection.
  const body = complete ? highlight(code, lang) : esc(code);
  const ok = complete && StrataPreview.canPreview(lang || "", code);
  const kind = ok ? StrataPreview.kindOf(lang) : null;
  const label = kind === "svg" ? tr("preview.showSvg", "Preview the picture") : tr("preview.showPage", "Preview the page");
  const head = `<div class="st-code__head"><span>${esc(lang || tr("code.label", "code"))}</span><span class="st-code__btns">` +
    (kind === "page" ? `<button class="st-btn st-btn--icon" data-preview-scripts aria-label="${esc(tr("preview.runScripts", "Run scripts"))}" aria-pressed="false" title="${esc(tr("preview.runScripts", "Run scripts"))}">${icon("warning")}</button>` : "") +
    (ok ? `<button class="st-btn st-btn--icon" data-preview-toggle data-preview-label="${esc(label)}" aria-label="${esc(label)}" title="${esc(label)}" aria-pressed="false">${icon("image")}</button>` : "") +
    `<button class="st-btn st-btn--icon" data-code-copy aria-label="${esc(tr("code.copy", "Copy code"))}">${icon("copy")}</button></span></div>`;
  const prev = ok ? `<div class="st-code__preview"><iframe sandbox="" title="${esc(kind === "svg" ? tr("preview.titleSvg", "Picture preview") : tr("preview.titlePage", "Page preview"))}" data-lang="${esc(lang)}"></iframe></div>` : "";
  return `<div class="st-code" data-lang="${esc(lang || "")}">${head}<pre><code>${body}</code></pre>${prev}</div>`;
}
function blocks(text) {
  const out = [], lines = text.split("\n");
  let para = [], list = null;
  const flushPara = () => { if (para.length) out.push(`<p>${para.map(inline).join("<br>")}</p>`); para = []; };
  const flushList = () => { if (list) out.push(`<${list.tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join("")}</${list.tag}>`); list = null; };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    let m;
    if (!l.trim()) { flushPara(); flushList(); continue; }
    if ((m = l.match(/^(#{1,6})\s+(.*)$/))) { flushPara(); flushList(); out.push(`<${m[1].length <= 2 ? "h3" : "h4"}>${inline(m[2])}</${m[1].length <= 2 ? "h3" : "h4"}>`); continue; }
    // PORT (fork, item markdown-cheatsheet-gaps): a rule of THREE OR MORE, not exactly three. The old test put
    // the backreference inside a character class ([\s\1]), and in JavaScript that is not a backreference at all -
    // it is a literal "1" - so "-----" and "***" with four stars fell through into a paragraph.
    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(l)) { flushPara(); flushList(); out.push("<hr>"); continue; }
    if ((m = l.match(/^>\s?(.*)$/))) { flushPara(); flushList(); out.push(`<blockquote>${inline(m[1])}</blockquote>`); continue; }
    if (/^\s*\|.*\|\s*$/.test(l) && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      flushPara(); flushList();
      // Split on UNESCAPED pipes only.  A cell written `cell one \| cell two` is one cell containing a
      // literal |, not two cells - splitting on every | turned it into three columns and shifted the rest of
      // the row.  The backslash is consumed here, after the split, because the reader typed a pipe and a
      // pipe is what they should see.
      const splitCells = (row) => {
        const parts = []; let cur = "";
        for (let k = 0; k < row.length; k++) {
          const ch = row[k];
          if (ch === "\\" && row[k + 1] === "|") { cur += "|"; k++; continue; }
          if (ch === "|") { parts.push(cur); cur = ""; continue; }
          cur += ch;
        }
        parts.push(cur);
        const t = row.trim();
        if (t.startsWith("|")) parts.shift();                       // the outer pipes are row delimiters
        if (/[^\\]\|$/.test(t) && parts.length && parts[parts.length - 1] === "") parts.pop();
        return parts;
      };
      const cells = (row) => splitCells(row.trim()).map((c) => inline(c.trim()));
      let html = `<table><thead><tr>${cells(l).map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>`;
      i += 2;
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) html += `<tr>${cells(lines[i++]).map((c) => `<td>${c}</td>`).join("")}</tr>`;
      i--;
      out.push(html + "</tbody></table>");
      continue;
    }
    if ((m = l.match(/^\s*(?:[-*+]|(\d+)[.)])\s+(.*)$/))) {
      flushPara();
      const tag = m[1] ? "ol" : "ul";
      if (!list || list.tag !== tag) { flushList(); list = {tag, items: []}; }
      list.items.push(m[2]);
      continue;
    }
    if (list && /^\s{2,}\S/.test(l)) { list.items[list.items.length - 1] += " " + l.trim(); continue; }
    flushList();
    para.push(l);
  }
  flushPara(); flushList();
  return out.join("");
}
function markdown(text) {
  let html = "", rest = text;
  for (;;) {
    const m = rest.match(/(^|\n)```([^\n`]*)\n/);
    if (!m) { html += blocks(rest); break; }
    html += blocks(rest.slice(0, m.index));
    rest = rest.slice(m.index + m[0].length);
    const end = rest.match(/(^|\n)```[ \t]*(\n|$)/);
    if (!end) { html += codeBlock(m[2].trim(), rest, false); break; }  // still streaming: no preview of a half-written block
    html += codeBlock(m[2].trim(), rest.slice(0, end.index), true);
    rest = rest.slice(end.index + end[0].length);
  }
  return html;
}

// ------------------------------------------------------------------ Chat
// The sampling shown until the user changes it is the model card's thinking set. Untouched, the page sends NO sampling
// fields: the server picks the card's set for the request's thinking state (thinking 1.0 / 0.95 / 20, not thinking
// 0.7 / 0.8 / 20 with a presence penalty). Before 0.1.45 the page sent 0.6 itself; a stored 0.6 with the other two
// values untouched counts as "not set" too.
const DEFAULTS = {thinking: "high", temperature: 1.0, top_p: 0.95, top_k: 20, max: "", seed: "", show: "live", esp: true, mcp: true, math: false,
                  mdtheirs: true, mdmine: false,
                  chatList: true, chatEdit: false, whileBusy: "wait",   // PENDING: owner asked for "queue" as
                  // the default (2026-12-16). Not changed here: flipping the DEFAULT trips a drawer test and
                  // needs the round-thinking switch and the park semantics settled together. See
                  // port/HANDOFF-PERF.md section F.
                  // a paste longer than this goes in as a file rather than into the box; 0 never does.
                  // A wall of text in an autosizing textarea is a layout cost, and the model reads an
                  // attached file as a fenced block either way - but the chip carries "use as text", so a
                  // reader who wants it in the box can still have it.
                  pasteAttach: 2000,
                  // "" = send nothing and let the run config's mcp_keep_round_thinking decide; "keep"/"drop"
                  // override it for this browser (todo #2100, and the drawer switch that goes with it).
                  mcpthink: "",
                  // how wide the conversation and the composer may get, in pixels; 0 fills the window
                  chatMax: 1100};
// PORT (fork, #drawer-one-fold-switch): one control for a question the page used to answer with four
// switches that contradicted each other. Old stored settings are migrated on load, so a browser that has
// "openthink"/"autofold" objects from an earlier page keeps its meaning instead of resetting.
const SHOWS = ["folded", "live", "always"];
function migrateShow(s) {
  if (SHOWS.includes(s.show)) return s;
  const out = {...s};
  out.show = s.autofold === true ? "live"                                  // the fold switch from earlier
           : (s.openthink === true || s.opentools === true) ? "always"     // either "keep ... open" switch
           : s.show === false ? "folded"                                   // "Show thinking" off
           : DEFAULTS.show;                                                // the old default
  for (const k of ["openthink", "opentools", "autofold"]) delete out[k];
  return out;
}
const OLD_DEFAULT_TEMPERATURE = 0.6;
function samplingUntouched(s) {
  const t = +s.temperature;
  return (t === DEFAULTS.temperature || t === OLD_DEFAULT_TEMPERATURE) && +s.top_p === DEFAULTS.top_p && +s.top_k === DEFAULTS.top_k;
}
// The fork's frontend kept this as a BOOLEAN (its DEFAULTS said mcpthink: false), so nearly every browser that
// ever used the old page has one in stored settings.  A value nobody chose is not a choice: an old true/false
// maps to "" (ask the server), which is what the merged line's default is.  Only the three words count.
const migrateThinkReplay = (s) => ({...s, mcpthink: s.mcpthink === "keep" || s.mcpthink === "drop" ? s.mcpthink : ""});
let settings = migrateShow({...DEFAULTS, ...store.get("sampling", {})});   // old stored fold settings keep their meaning
settings = migrateThinkReplay(settings);
// PORT (fork): the reading measure.  Upstream pins the conversation at 1100px, and on a wide window that is
// wrong in both directions at once - too narrow for a table or a wide tool result, too wide to follow a long
// answer across.  It is a number the reader sets, not a switch, and it drives the composer's column too so the
// two never disagree.  0 fills the window.  Kept in this browser, like the chat rail's width.
const CHAT_MAX_MIN = 320, CHAT_MAX_MAX = 4000;
function chatMaxPx(v = settings.chatMax) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;                       // 0: use the whole window
  return Math.max(CHAT_MAX_MIN, Math.min(CHAT_MAX_MAX, Math.round(n)));
}
function applyChatWidth() {
  const n = chatMaxPx();
  document.documentElement.style.setProperty("--st-chat-max", n ? `${n}px` : "100%");
}
// The clamp belongs on the EFFECT, never on the reader's in-progress text.  Normalising the box on every
// keystroke made it unusable: select-all, type "9", and the page wrote 320 back over your digit - so a width
// could not be typed at all, only fought.  "input" therefore leaves the box alone and only moves the page;
// "change" (commit: Tab, Enter, blur) is where the box is set straight to the value actually in use, once.
// Case 155.
$("chat-max").addEventListener("input", () => {
  settings.chatMax = chatMaxPx($("chat-max").value);
  store.set("sampling", settings);
  applyChatWidth();
});
$("chat-max").addEventListener("change", () => {
  settings.chatMax = chatMaxPx($("chat-max").value);
  store.set("sampling", settings);
  applyChatWidth();
  $("chat-max").value = String(settings.chatMax);
});
// a real input's value is always text; assigning a number works in a browser by coercion and nowhere else,
// so the page says the string it means (the harness caught this, and it is the same trap as dataset.i)
$("chat-max").value = String(settings.chatMax);
applyChatWidth();
if (samplingUntouched(settings)) settings.temperature = DEFAULTS.temperature;
let messages = store.get("chat", []);   // the open chat's messages (chats-ui.js: with the saved-chats list on, also that chat's own)
let attachments = [];                 // {name, url}
let busy = null;                      // {controller, msg, cut, cutAfterTool}
// PORT (fork, todo #switch-while-running): a turn belongs to the chat it was started in, not to whichever
// chat is on screen. Switching used to be refused mid-answer, and the reason it could not simply be allowed
// is that send() captured one element and renderChat() destroys them all - so the paint landed on a row from
// another conversation. The row is now resolved every frame, and `busy` follows the chat you are looking at.
const turns = [];
const turnIn = (id) => turns.find((t) => t.chatId === id) || null;
function rebindBusy() { busy = turnIn(chatId); }
function rowOf(m, c = chat) {
  if (!c || c.id !== chatId) return null;           // another chat is on screen: nothing to paint into
  const i = c.messages.indexOf(m);                  // -1 when the message is not in this conversation
  if (i < 0) return null;
  // +e.dataset.i: dataset values are text in a real DOM and numbers in the stub; neither should matter
  return Array.from($("chat").children).find((e) => +e.dataset.i === i) || null;
}
function timeStr(t) { return new Date(t).toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"}); }
// The row shows a short time; the hover carries the full date and time, because "14:32" does not say WHICH
// 14:32 - and a long conversation spans days.  (owner, 2026-12-10)
function timeTitle(t) {
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return "";
  const day = d.toLocaleDateString([], {weekday: "short", year: "numeric", month: "short", day: "numeric"});
  const clock = d.toLocaleTimeString([], {hour: "2-digit", minute: "2-digit", second: "2-digit"});
  const age = Math.round((Date.now() - t) / 60000);
  const rel = age < 1 ? "just now" : age < 60 ? `${age} min ago`
            : age < 1440 ? `${Math.round(age / 60)} h ago` : `${Math.round(age / 1440)} days ago`;
  return `${day} · ${clock}  (${rel})`;
}

// ------------------------------------------------------------------ the attachment viewer
// PORT (fork, todo #edit-posts; HANDOFF-PROMPT Appendix C item 2): click a picture to enlarge it, click a text
// file to read it.  Upstream's frontend shows attachments but never lets you look at one, so this is added as
// new functions and one click handler per surface - nothing inside upstream's render path changed.  Retired as
// harness case 64 while the feature was out; case 130 drives it again.
//
// It never invents content, and it does not narrate itself.  Whatever is there enlarges - the original when
// this browser kept one (attstore.js, fork todo #store-full-attachments; the record carries a pointer, not the
// picture, so opening a chat stays cheap and looking at one does not), otherwise the preview history.js keeps.
// A name with nothing behind it is not clickable.  A file's text goes in as textContent, never as markup: it
// is somebody's text, and a viewer is a poor place to run it.
// Only what can be shown is offered.  A picture or file this visit holds, or one whose bytes this browser kept,
// gets a click; a name on its own - an old record, or a chat imported from elsewhere - stays a name.  The owner
// took the explanatory notes out on 2026-12-09 (work in progress, no backwards compatibility), and a chip that
// does not ask to be clicked says the same thing with no prose and no broken image.
const showable = (a) => a.att != null || a.url != null || a.text != null;
const viewable = (el, a) => {
  if (!showable(a)) return;
  el.title = tr("att.view", "View"); el.style.cursor = "pointer"; el.onclick = () => openViewer(a);
};
let viewerEl = null;
function closeViewer() { if (viewerEl) { viewerEl.remove(); viewerEl = null; } }
function openViewer(a) {
  closeViewer();                                            // one at a time: two backdrops would stack
  const back = node("div", "att-viewer");
  back.onclick = (e) => { if (e.target === back) closeViewer(); };   // the backdrop only, not the panel
  const panel = node("div", "att-viewer__panel");
  const head = node("div", "att-viewer__head");
  head.appendChild(node("span", "att-viewer__name", a.name || tr("att.unnamed", "attachment")));
  const x = node("button", "st-btn st-btn--icon", "×");
  x.type = "button"; x.setAttribute("aria-label", tr("close", "Close")); x.onclick = closeViewer;
  head.appendChild(x);
  panel.appendChild(head);
  const body = node("div", "att-viewer__body");
  panel.appendChild(body);
  back.appendChild(panel);
  document.body.appendChild(back);
  viewerEl = back;

  const isImage = a.kind === "image" || (a.kind !== "file" && !!a.url);
  let shown = a.url || null;      // what the panel holds right now: the original, a preview, or nothing yet
  // Array.from, not .slice(): a browser's .children is a live HTMLCollection with no slice (pinned by
  // test_no_array_method_is_called_on_a_live_collection - the harness's plain array would let it ship).
  const clear = () => { for (const c of Array.from(body.children)) c.remove(); };
  const drawImage = (url) => {
    clear();
    const im = document.createElement("img");
    im.className = "att-viewer__img"; im.src = url; im.alt = a.name || "";
    im.title = tr("att.openTab", "Open in a new tab");
    im.onclick = () => openImageTab({url: shown, name: a.name});     // `shown`, not `a`: it may be the original now
    body.appendChild(im);
  };
  const drawText = (text) => { clear(); body.appendChild(node("pre", "att-viewer__text", text)); };
  const note = (text) => { clear(); body.appendChild(node("p", "att-viewer__note", text)); };
  if (isImage) { if (shown) drawImage(shown); }
  else if (a.text != null) drawText(a.text);
  if (!a.att) return;
  // PORT (fork, todo #store-full-attachments): the record keeps a preview and a pointer.  Resolve the pointer
  // rather than wait on it - the panel opens on what is already in hand and the original replaces it when the
  // store answers, which is a few milliseconds for a picture and a blink for a huge one.  A pointer with
  // nothing behind it is a normal state: refused at attach time, or aged out by the cap, or a chat carried in
  // from another browser.  It gets a sentence, not a broken image.
  attStore.get(a.att).then((data) => {
    if (viewerEl !== back) return;                                  // the reader closed it while the bytes came
    // refused at attach time, aged out by the cap, or a chat carried in from another browser: the same four
    // words for all three, because from here they are one thing.  Only when there is nothing else to show -
    // a preview already on screen speaks for itself.
    if (data == null) {
      if (!shown && a.text == null) note(tr("att.gone", "Not in this browser."));
      return;
    }
    shown = data;
    if (isImage) drawImage(data); else drawText(data);
  });
}
// Open a picture in a new tab.  A data: URL cannot be a top-level navigation - the browser answers "Not allowed
// to navigate top frame to data URL" - so the bytes become a blob: URL first.  A blocked pop-up is reported
// rather than failing silently, because the click looked like it did nothing.
function openImageTab(a) {
  if (!a || !a.url) return;
  const url = a.url;
  const opened = (u) => {
    if (!window.open(u, "_blank"))
      toast("warn", tr("att.popupBlocked", "Pop-up blocked"),
            tr("att.popupBlockedText", "Allow pop-ups to open the picture in a new tab."));
  };
  // Only a data: URL needs decoding - and only a data: URL may be handed to atob.  A blob: URL (what a
  // hydrated tool image's src becomes on the other branch) has no comma to split on and is not base64, so
  // feeding one here produced "Failed to execute 'atob'... not correctly encoded" (2026-12-10).
  if (!/^data:/i.test(url)) { opened(url); return; }
  try {
    const comma = url.indexOf(",");
    const mime = ((url.slice(0, comma).match(/data:([^;,]+)/) || [])[1]) || "image/png";
    const bin = atob(url.slice(comma + 1));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    opened(URL.createObjectURL(new Blob([bytes], {type: mime})));
  } catch (e) { toast("warn", tr("att.openError", "Can't open the picture"),
                      tr("att.openErrorText", "That image could not be decoded. Refresh the chat and try again.")); }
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
        viewable(c, {kind: "file", name: f.name, text: f.text, att: f.att});   // PORT (fork #edit-posts): click to read it
        wrap.appendChild(c);
      }
      el.appendChild(wrap);
    }
    if (m.images && m.images.length) {
      const wrap = document.createElement("div");
      wrap.className = "msg-images";
      for (const im of m.images) {
        const shownSrc = im.url || (StrataHistory.validThumb(im.thumb) ? im.thumb : "");   // a stored preview only when it is one this page makes
        // the session keeps the original, a reloaded chat shows the small preview
        if (shownSrc) { const img = document.createElement("img"); img.src = shownSrc; img.alt = im.name || tr("chat.image", "image");
                        viewable(img, {kind: "image", name: im.name, url: shownSrc, att: im.att}); wrap.appendChild(img); }
        else { const c = document.createElement("span"); c.className = "chip"; c.innerHTML = icon("image", "st-icon st-icon--sm"); c.append(im.name || tr("chat.image", "image"));
               viewable(c, {kind: "image", name: im.name, att: im.att}); wrap.appendChild(c); }
      }
      el.appendChild(wrap);
    }
    const b = document.createElement("div");
    b.className = "st-bubble";
    // "Format my messages" is off by default: what you typed is shown exactly as you typed it. On, it goes
    // through the same renderer the answers use, which escapes first - a tag in your own post stays text.
    if (msgMd(m)) b.innerHTML = markdown(m.text || ""); else b.textContent = m.text;
    el.appendChild(b);
    const meta = document.createElement("div");
    meta.className = "st-msg__meta";
    // a user post gets a copy button too: what the reader copied out of the page should be what the model saw
    meta.innerHTML = `<span class="meta-text" title="${esc(timeTitle(m.time))}">` +
      `${esc(`${tr("chat.you", "You")} · ${timeStr(m.time)}`)}</span>` +
      `<button class="st-btn st-btn--icon" data-msg-copy aria-label="${esc(tr("post.copyMine", "Copy your message"))}" title="${esc(tr("chat.copy", "Copy"))}">${icon("copy")}</button>` +
      editBtn() + delBtn() + mdBtn(m);
    el.appendChild(meta);
  } else {
    el.innerHTML = `<div class="st-bubble"></div><div class="msg-error" hidden></div><div class="st-msg__meta"><span class="meta-text"></span>` +
      `<span class="ctx-pct" hidden></span>` +
      `<button class="st-btn st-btn--secondary msg-finish" type="button" data-msg-finish hidden ` +
      `title="${esc(tr("chat.finishFromThinkingTitle", "Write an answer from what the model worked out before you stopped it. It doesn't think any further."))}">` +
      `${esc(tr("chat.finishFromThinking", "Answer from this thinking"))}</button>` +
      `<button class="st-btn st-btn--icon" data-msg-copy aria-label="${esc(tr("chat.copyAnswer", "Copy the answer"))}" title="${esc(tr("chat.copy", "Copy"))}">${icon("copy")}</button>` +
      editBtn() + delBtn() + mdBtn(m) + `</div>`;
    updateAssistant(el, m, false);
  }
  const actions = msgActions(m, i);                 // edit / regenerate / rewind (chats-ui.js), when switched on
  if (actions) el.appendChild(actions);
  return el;
}

// One MCP tool call in the answer: a compact block (name, state, a one-line preview) that opens to the arguments and
// the result as the model read it.  Its body is built only while open: a result can be 20,000 characters.
const TOOL_STATE = {writing: ["st-badge--reading", () => tr("tool.writing", "Writing")], running: ["st-badge--generating", () => tr("tool.running", "Running")],
                    done: ["", () => tr("tool.done", "Done")], error: ["st-badge--error", () => tr("tool.error", "Error")],
                    skipped: ["st-badge--queued", () => tr("tool.skipped", "Not run")]};
// PORT (fork, todo #keep-tool-calls-open + #tool-fold-on-next-output): the one "Show thinking" control answers
// for the calls as well as for the thinking. Upstream's control reaches only the thinking blocks, which leaves
// "always" meaning "always" for one kind of block and "only if you clicked" for the other - and it strands the
// streamed arguments (#tool-args-stream), which are worth watching while the call is still being written.
// A block the reader has clicked wins over the policy for the rest of the turn: the click records t.open, and
// send() drops it when the next turn starts. "live" opens a call while it is happening and folds it once the
// model moves on - not the instant the result lands, which took the answer away before the reader had seen it.
const toolLive = (t) => t.state === "writing" || t.state === "running";
// Has the model moved on from this call yet?  The same two offsets the replay depends on - at = how much
// answer text existed when the call began, rat = the same for the reasoning - are READ here, never written.
// A new thinking round or new answer text grows past them, and a call after this one means the model has
// moved on.  When the turn is over nothing more can follow, so a finished chat renders as it did before.
const toolFollowed = (m, t, k) => !!m && ((m.text || "").length > (t.at || 0) ||
  (m.reasoning || "").length > (t.rat || 0) ||
  (k == null ? (m.tools || []).indexOf(t) : k) + 1 < (m.tools || []).length);
// A diagnostic, on with one switch: in DevTools,  localStorage.setItem("strata.debugfold", "true")  and reload.
// Then every click on a thinking or call header says out loud what each tier said and what the block ended up
// doing.  Three reports in a row on this rule were argued from outside the page; this makes the page answer.
// one gate for all of it:  localStorage.setItem("strata.debugfold", "true")  in DevTools, then reload.
// Every fold decision, every click on a header, and every wheel/pointer/key inside a block prints the tiers
// it used.  Four rounds of "it always closes" were argued without this; the page knows, so let it say.
function foldTrace(what, detail) {
  if (store.get("debugfold", false) !== true) return;
  console.log("fold: " + what + "  " + detail);
}
function foldDebug(what, clicked, pinned, policy, setting, shown) {
  if (store.get("debugfold", false) !== true) return;
  toast("info", "Fold: " + what,
        "setting=" + setting + "   click=" + clicked + "   scrollPin=" + !!pinned +
        "   live/policy=" + policy + "   ->  open=" + shown, 9000);
}

// three tiers, same as thinkWant: the reader's click, then a scroll they made inside the box, then the policy
const toolOpen = (t, m, k, streaming) => t.open !== undefined ? !!t.open
  : t._touched ? true
  : settings.show === "always" ? true
  : settings.show === "live" ? (toolLive(t) || (!!streaming && !toolFollowed(m, t, k)))
  : false;
function toolHtml(t, k, m, streaming) {
  const [cls, labelOf] = TOOL_STATE[t.state] || ["", () => t.state];
  const label = labelOf();
  const args = t.arguments != null ? JSON.stringify(t.arguments, null, 2) : (t.argsText || "");
  const preview = t.result != null ? t.result : args.replace(/\s+/g, " ");
  const open = toolOpen(t, m, k, streaming);
  let body = "";
  if (open) {
    body = `<div class="tool-call__label">${esc(tr("tool.arguments", "Arguments"))}</div><pre class="tool-call__pre">${esc(args || tr("tool.beingWritten", "(being written)"))}</pre>`;
    if (t.result != null) {
      body += `<div class="tool-call__label">${esc(t.ok ? tr("tool.result", "Result") : tr("tool.error", "Error"))}${t.chars ? ` · ${esc(tr("tool.chars", "{n} characters", {n: fmt(t.chars)}))}` : ""}` +
              `${t.truncated ? esc(tr("tool.cut", ", cut for the model")) : ""}</div><pre class="tool-call__pre">${esc(t.result)}</pre>`;
    }
  }
  return `<details class="st-collapse tool-call" data-tool="${k}" data-state="${esc(t.state)}"${open ? " open" : ""}>` +
    `<summary>${icon("tool", "st-icon st-icon--sm")}<span class="tool-call__name" title="${esc(t.name || "")}">${esc(t.tool || t.name || "tool")}</span>` +
    (t.server ? `<span class="muted small">${esc(t.server)}</span>` : "") +
    `<span class="tool-call__preview muted">${esc(preview.slice(0, 200))}</span>` +
    `<span class="st-badge ${cls}">${esc(label)}</span>${t.ms != null && t.state !== "skipped" ? `<span class="muted small">${fmt(t.ms / 1000, 1)} s</span>` : ""}` +
    `${icon("chevron", "st-icon st-icon--sm st-chev")}</summary><div class="st-collapse__body">${body}</div></details>`;
}
// Tool pictures arrive as data: URLs - the bytes belong to the conversation, not to a folder on the drive
// (serve/mcp.py image_payloads; HANDOFF trap 11 says this is a deliberate divergence from upstream's cached
// tool-media/<sha>.png, and that re-merging mcp.py resurrects the cache unless the page is re-applied too).
// So there is nothing to fetch, no blob to keep alive, and no cache file that can go missing under an old chat.
// What the page checks is the shape it was promised: one of the three image types the server admits, with a
// base64 payload. Anything else - a file path, an http: URL, a tool's own claim about its content type - is
// not rendered.
const TOOL_IMAGE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/;
function toolImages(t) {
  // data-tool-img is the hook the chat's click handler looks for: the block's body is one innerHTML string, so
  // the picture cannot carry a handler of its own.  The name rides along because that is what the reader wants
  // in the viewer's heading - the tool's, not "image".
  return (t.images || []).filter((im) => TOOL_IMAGE.test(im.url || "")).map((im) =>
    `<figure class="tool-image"><img src="${esc(im.url)}" alt="Tool image" title="${esc(tr("att.view", "View"))}" ` +
    `loading="lazy" data-tool-img ` +
    `data-tool-name="${esc(im.name || "tool-image.png")}">` +
    `<figcaption><a class="st-btn" href="${esc(im.url)}" download="${esc(im.name || "tool-image.png")}">Download image</a></figcaption></figure>`).join("");
}
// the answer's text with the tool blocks where the model called them
// math (opt-in, serve/web/math.js): formulas become placeholders before the Markdown runs and are drawn after it
function answerMarkdown(m, text) {
  // Off for this message: exactly the characters it wrote, still wrapped. Note that markdown() escapes
  // before it formats, so turning a switch on was never an injection risk - the choice is about what the
  // reader wants to see, per message as well as per author.
  if (!msgMd(m)) return `<p class="md-plain">${esc(text)}</p>`;
  return settings.math ? StrataMath.markdown(text, markdown) : markdown(text);
}

// ------------------------------------------------------------------ thinking, per round
// PORT (fork, todo #think-per-round) - stage 1, INERT: these derive where each round's thinking starts and
// ends. Nothing renders from them yet. Upstream already records t.rat (the reasoning position at which a call
// began), so the boundaries need no new state on the wire.
//
// Stage 2 (not yet done) stamps t.tsec per round and m.rts, then splices one thinking block per round into
// answerHtml and moves the fold policy onto those blocks. thinkStart today is local to generateReply, so the
// stamping has to be wired there rather than from a module helper.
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

// A thinking block for one round, in the answer's own markup so it sits where the reasoning happened instead
// of in one lump above the work. Open state is read from the message, not the element: the bubble is rebuilt
// every frame, and a reader who opened a block by hand must not have that choice thrown away by the next token.
// The thinking body follows the same markdown setting as the answer, and the fork's rule about when: markdown
// once the run has settled, plain while it is still being written - re-markdownifying a half-written fence on
// every frame jitters and costs (the fork's renderThinkBody: "markdown once settled; plain while it streams").
// The collapsed preview line stays one escaped line either way.
// A WeakMap, not a field on the message: cleanMessages spreads the message into the record, and a cache of
// rendered HTML must never ride along.  A settled run's text cannot change, so keying it by offsets is safe.
const thinkCache = new WeakMap();
function thinkBody(m, r, liveRun) {
  const text = (m.reasoning || "").slice(r.from, r.to);
  // Markdown in thinking, live included.  It used to be plain while the run was streaming ("re-markdownifying
  // a half-written fence jitters"), which read as a broken page: a thought with bold, lists or code in it
  // showed as raw asterisks until the turn ended - and the fold usually ended it before anyone got there.
  // The owner, 2026-12-10: "8099 is not rendering md in thinking."  Render it; the jitter on a half-written
  // emphasis is the cheaper of the two failures.
  const md = msgMd(m);
  const byMsg = thinkCache.get(m) || (thinkCache.set(m, {}), thinkCache.get(m));
  const key = r.from + ":" + r.to + (md ? "|md" : "|plain");
  if (!byMsg[key]) byMsg[key] = `<div class="st-collapse__body thinking${md ? " thinking--md" : ""}">` +
    (md ? answerMarkdown(m, text) : `<p class="md-plain">${esc(text)}</p>`) + `</div>`;
  return byMsg[key];
}

// Whether this round's thinking block is open: the reader's own choice if they made one, otherwise the
// "Show thinking" policy.  Pulled out of thinkHtml so the click handler can flip the SAME value it renders -
// the way toolOpen does for calls.
function thinkLiveRun(m, r, streaming) {
  const last = thinkRuns(m).length - 1;
  return streaming && r.i === last && !r.cut && !(r.tstart != null && (m.text || "").length > r.tstart);
}
// Three tiers, in order: what the reader CLICKED this block to (authoritative for the turn), whether they are
// SCROLLED INTO it (hold it open against the fold, but only while they have not clicked it), and the policy.
// A click and a scroll used to share one field, so releasing the scroll deleted the click - a block you had
// deliberately opened closed again the next time the wheel crossed it (2026-12-10).
// Thinking has two rules, deliberately: the setting decides, and a click on a block overrides it for
// the turn.  Nothing else.  It used to also stay open because the turn was still streaming, and also
// because the reader had touched it - both added to stop "it always folds", and together they produced
// "it never folds".  Calls keep the touched tier because there it behaves; for thoughts, scrolling past
// a block is not a request to keep it open.  (owner, 2026-12-10)
function thinkWant(m, r, streaming) {
  const chosen = m._thinkOpen && m._thinkOpen[r.i];
  if (chosen !== undefined) return !!chosen;              // the reader clicked this block: that stands
  // "Fold when done", one rule for every foldable block - thinking and calls alike: a block folds when the
  // model moves on from it (the next bubble, or output), UNLESS the reader interacted with it while it was
  // being written.  That is the whole rule (owner, 2026-12-10).  A click on a header is a separate,
  // authoritative choice and is checked above.
  if (m._thinkTouched && m._thinkTouched[r.i]) return true;
  return settings.show === "always" ? true
       : settings.show === "live" ? thinkLiveRun(m, r, streaming) : false;
}

function thinkHtml(m, r) {
  if (!r || r.to <= r.from) return "";
  const text = (m.reasoning || "").slice(r.from, r.to);
  const streaming = !!(busy && busy.msg === m);
  const liveRun = thinkLiveRun(m, r, streaming);      // the title says "Thinking…" only while the run is live
  const want = thinkWant(m, r, streaming);
  // with strata.debugfold on, say so when a block changes its mind on its own - the timeline matters as much
  // as the click, and a fold the reader did not ask for is the report I keep getting
  if (store.get("debugfold", false) === true) {
    const seen = (m._dbgFold = m._dbgFold || {});
    if (seen[r.i] !== undefined && seen[r.i] !== want) {
      console.log(`fold: thinking ${r.i} ${seen[r.i]} -> ${want}  (live=${liveRun} click=${m._thinkOpen && m._thinkOpen[r.i]} ` +
                  `touched=${m._thinkTouched && m._thinkTouched[r.i]} streaming=${streaming} show=${settings.show})`);
    }
    seen[r.i] = want;
  }
  const title = liveRun ? tr("think.now", "Thinking…")
            : r.secs != null ? tr("think.for", "Thought for {s} s", {s: fmt(r.secs, 1)}) : tr("think.done", "Thoughts");
  return `<details class="st-collapse think" data-think="${r.i}"${want ? " open" : ""}><summary>` +
    `${icon("thinking", "st-icon st-icon--sm")}<span class="think-title">${esc(title)}</span>` +
    `<span class="think-preview muted">${esc(thinkPreview(text))}</span>` +
    `${icon("chevron", "st-icon st-icon--sm st-chev")}</summary>` +
    thinkBody(m, r, liveRun) + "</details>";
}

function answerHtml(m) {
  // PORT (fork, #think-per-round): each round's thinking goes next to the work it produced. Upstream already
  // interleaves text and calls; this extends that to the reasoning, using t.rat, which it already records.
  const tools = m.tools || [];
  const streaming = !!(busy && busy.msg === m);
  if (!tools.length) return thinkHtml(m, thinkRuns(m)[0]) + answerMarkdown(m, m.text || "");
  const runs = thinkRuns(m), cutFirst = new Map(roundCuts(m).map((c, i) => [c.first, i]));
  let html = "", pos = 0, ri = 0;
  const flushTo = (upto) => { while (ri <= upto && ri < runs.length) { html += thinkHtml(m, runs[ri]); ri++; } };
  tools.forEach((t, k) => {
    if (cutFirst.has(k)) flushTo(cutFirst.get(k));
    const at = Math.min(Math.max(t.at || 0, pos), m.text.length);
    if (at > pos) html += answerMarkdown(m, m.text.slice(pos, at));
    pos = at;
    html += toolHtml(t, k, m, streaming) + toolImages(t);
  });
  flushTo(runs.length);                       // thinking with no call after it
  return html + answerMarkdown(m, m.text.slice(pos));
}
// a tool event from the stream (the `strata_mcp` field of a chunk)
function onTool(m, x) {
  if (x.event === "limit") { m.limit = x.max_rounds; return; }
  m.tools = m.tools || [];
  let t = m.tools.find((y) => y.id === x.id);
  if (!t) {
    t = {id: x.id, name: x.name, at: m.text.length, rat: m.reasoning.length, state: "writing"};
    m.tools.push(t);
    // PORT (fork, #think-per-round): a new call ends the thinking run that led to it. Stamp how long that run
    // took, and how much answer text existed when the NEXT run begins (index = the number of round boundaries
    // so far, including this one). Display only - neither m.text nor m.reasoning changes, so the replay and the
    // engine's prefix are untouched; a chat saved before this existed simply reports null and is never folded
    // by that rule.
    if (m._thinkAt != null) { t.tsec = (performance.now() - m._thinkAt) / 1000; m._thinkAt = null; }
    (m.rts = m.rts || [])[roundCuts(m).length] = (m.text || "").length;
  }
  if (x.event === "args") {
    // PORT (fork, todo #tool-args-stream): the call's JSON arriving piece by piece, so a long argument - a
    // file written out, a command with a heredoc - is readable as it is composed instead of a static
    // "(being written)". The server only sends these for requests that ask.
    t.argsText = (t.argsText || "") + (x.text || "");
  } else if (x.event === "call") {
    delete t.argsText;                    // the finished arguments replace the pieces that streamed in
    Object.assign(t, {name: x.name, server: x.server, tool: x.tool, arguments: x.arguments, round: x.round, state: "running"});
  } else if (x.event === "result") {
    Object.assign(t, {result: x.text, ok: x.ok, chars: x.chars, truncated: x.truncated, ms: x.ms, images: x.images || [], vision: x.vision === true,
                      state: x.skipped ? "skipped" : x.ok ? "done" : "error"});
  }
}
// Did this turn fail? Kept as a predicate so the error block, the retry button and the row's own state all
// agree on one answer (PORT from the fork, todo #error-not-replace-chat).
// PORT (fork): a collapsed thinking block shows one line of what was thought, so you can tell whether it is
// worth opening without opening it. CSS hides it the moment the block is open.
const thinkPreview = (t) => t.replace(/\s+/g, " ").trim().slice(0, 200);
// Is the reader holding a selection inside this element? A live selection means they are trying to read or
// copy something, and rebuilding the subtree throws that work away. Guarded because the node harness has no
// selection API at all.
// The one deferral left in the render path: a frame whose ROW has gone away.  renderChat replaces every row,
// and `if (el)` used to drop such a frame silently - the turn kept writing into the message, the screen kept
// showing the old row, and nothing ever repainted it.  The owner saw that as a freeze on tool calls (2026-12-
// 10): the answer was finished, the row was stale, and only switching chats (which rebuilds the rows) showed
// the truth.  So a missing row now rebuilds the chat and retries, with a bounded number of tries.
// The other deferral - holding the rebuild while the reader had text selected in the bubble - was taken out by
// the owner on the same day: it made selecting a tool block look like the page had stopped working.
const DEFER_RETRY_MS = 400, DEFER_TRIES = 20;   // bounded: a selection held for minutes must not spin the timer
// Keyed by MESSAGE, not by turn: the deferral that matters most is the one on a turn's last chunk, and by then
// the turn is gone from `turns`.  (Found the hard way - a first version that hung the retry off the turn object
// passed every case except the one it was written for.)
const deferredPaints = new Map();               // message -> {chat, tries, timer}
function deferPaint(msg, chat) {
  let d = deferredPaints.get(msg);
  if (!d) { d = {chat, tries: 0, timer: 0}; deferredPaints.set(msg, d); }
  if (!d.timer) d.timer = setTimeout(() => { d.timer = 0; flushDeferredPaints(); }, DEFER_RETRY_MS);
}
function clearDeferredPaint(msg) {
  const d = deferredPaints.get(msg);
  if (d && d.timer) clearTimeout(d.timer);
  deferredPaints.delete(msg);
}
function flushDeferredPaints() {
  for (const [msg, d] of [...deferredPaints]) {
    const el = rowOf(msg, d.chat);
    if (!el) {
      // the row this message owns is gone (a renderChat replaced it): rebuild and try again, rather than
      // dropping frames into the void the way `if (el)` used to
      if (d.chat && d.chat.id === chatId && ++d.tries < DEFER_TRIES) { renderChat(true); deferPaint(msg, d.chat); }
      else clearDeferredPaint(msg);
      continue;
    }
    if (updateAssistant(el, msg, !!(busy && busy.msg === msg))) clearDeferredPaint(msg);
    else if (++d.tries < DEFER_TRIES) deferPaint(msg, d.chat);
    else clearDeferredPaint(msg);                          // give up rather than retry forever; a chat switch repaints
  }
}
// the two events that end a deferral, plus the bounded timer above
document.addEventListener("selectionchange", () => flushDeferredPaints());
document.addEventListener("visibilitychange", () => { if (!document.hidden) flushDeferredPaints(); });
// TRIED AND REVERTED (2026-12-10): holding the rebuild between mousedown and mouseup, so a click that starts
// while an answer is writing still lands.  It did fix the click - and it froze the page.  The flag can be left
// set (a press that ends in a drag, or any release the page never sees), and a set flag means that one bubble
// is never painted again: the stream keeps writing into the message, the row stops updating, and the only way
// back is a chat switch, which builds a new bubble node.  A paint path must not depend on an event that might
// not arrive.  The click problem is real and still open; the fix has to be the render path, not a latch.
// See case 132's replacement note in serve/test_chat_sidebar.js.
// PORT (fork, todo #chat-row-state-marks): the marks follow the engine's phase, which arrives on the poll.
// Repainting the list every second would be wasted work - rows are reused, so nothing restarts - so repaint
// only when something a mark shows has actually changed.
let markSig = "";
function refreshSpinners() {
  if (!listOn) return;                     // the list is off: there is nothing to mark
  if (renaming) return;                    // a rename field is open: do not redraw the list under the caret
  const live = (lastMetrics && lastMetrics.live) || {};
  const sig = `${live.state || ""}|${live.conv || ""}|${turns.map((t) => t.chatId).join(",")}|` +
              `${chats.map((c) => (c.unread ? "u" : "")).join(",")}|${showSpin}|${chatId}`;
  if (sig === markSig) return;
  markSig = sig;
  renderSidebar();
}
// PORT (fork, item code-block-scroll / grow-code): a fence that is still being written is grown, not
// rebuilt. Upstream reassigns the whole bubble every frame, which for a long fence means re-escaping and
// re-making a subtree that only ever gets longer at the end - the flash the owner reported ("it flashes
// with every word"), and it throws away any text selected inside the block. The mitigation that was already
// here is that an OPEN fence is not tokenised at all (highlighting waits for the closing ```), so growing it
// is just appending the new characters - and the <pre>, its scroll position and the reader's selection all
// survive, because nothing but the new text touches the DOM.
//
// The test is deliberately narrow: the last thing in the bubble is a fence, everything BEFORE that fence is
// byte-identical to the last paint, and the fence's content only got longer. Anything else - a new block
// after it, a re-flowed table, a tool call landing - falls back to the normal rebuild.
const OPEN_FENCE = /<pre><code>([\s\S]*?)<\/code><\/pre><\/div>$/;
function growOpenFence(bubble, html) {
  const prev = bubble._html || "";
  const pm = OPEN_FENCE.exec(prev), nm = OPEN_FENCE.exec(html);
  if (!pm || !nm) return false;
  if (prev.slice(0, pm.index) !== html.slice(0, nm.index)) return false;   // something before it changed
  if (!nm[1].startsWith(pm[1])) return false;                              // the fence was re-flowed, not grown
  const codes = bubble.querySelectorAll("code");
  const code = codes[codes.length - 1];
  if (!code) return false;
  const pre = code.closest ? (code.closest("pre") || bubble.closest("pre")) : null;
  // the reader owns a box they have touched: grow it, but never move it
  const follow = pre && nearEnd(pre, 48) && !pre._readerTouched;
  const delta = nm[1].slice(pm[1].length);
  if (delta) code.insertAdjacentHTML("beforeend", delta);   // already escaped: an open fence is never tokenised
  if (pre && follow && !userScrolling()) pre.scrollTop = pre.scrollHeight;
  return true;
}
// The bubble is rebuilt as a string every frame that carries anything new.  It used to be written whole every
// time, which re-created every finished thinking block, every settled tool block and all of their icons dozens
// of times a second - the owner, 2026-12-10: "it seems to be recreating every div on every update... There's
// no reason to redraw old bubbles."  So: write nothing when the markup is identical, and when only the tail
// changed, keep the leading blocks and replace just the tail.  Anything the splitter is not sure about falls
// back to the full write - which is precisely what the page did before, so the worst case is unchanged.
// The splitter is safe on OUR markup because esc() turns every '>' and '"' inside text and attributes into
// entities, so a tag close is never hiding inside a value.
const VOID_TAGS = {img: 1, br: 1, hr: 1, input: 1, source: 1, wbr: 1, area: 1, col: 1, embed: 1, track: 1, param: 1};
function topBlocks(html) {
  const out = []; let depth = 0, start = 0, i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;
    const gt = html.indexOf(">", lt);
    if (gt < 0) return [];                       // unbalanced: do not guess, let the caller rebuild
    const tag = html.slice(lt + 1, gt);
    if (tag.charAt(0) === "/") depth--;
    else if (!tag.endsWith("/")) {
      const name = /^[a-zA-Z][\w-]*/.exec(tag);
      if (name && !VOID_TAGS[name[0].toLowerCase()]) depth++;
    }
    if (depth < 0) return [];                    // a close with no open: not ours
    if (depth === 0) { out.push(html.slice(start, gt + 1)); start = gt + 1; }
    i = gt + 1;
  }
  if (start < html.length) out.push(html.slice(start));
  return out;
}
// A live thinking run grows inside its own body.  Because that block is usually the FIRST block of the turn,
// the block diff starts at zero and the reuse below has nothing in common to keep - so the whole bubble is
// re-made on every token, which is what "it keeps recreating the entire div" and "impossible to select
// anything" describe (2026-12-10).  Grow the body where it stands, the same trick as an open code fence: the
// element, its scroll and any selection in it all survive.
// Two shapes, because thinkBody() renders thinking two ways (app.js thinkBody): plain text wrapped in
// <p class="md-plain">, or markdown output written straight into the body.  The pattern used to require the
// md-plain wrapper, so it never matched a MARKDOWN thinking block - and markdown is the DEFAULT
// (settings.mdtheirs: true).  Measured: THINK_BODY.test() is true for the plain shape and false for the md
// one.  So the one path that keeps the reader's element alive was dead in the default configuration, and every
// frame replaced the whole bubble: the box they were dragging is destroyed mid-gesture and the new one starts at
// 0.  That is the owner's "it's still impossible for me to scroll thinking bubbles" - and it is why the
// snapshot fix in 21a56c884 did not help: preserving an offset does not preserve an element.
// The md pattern captures the body's whole inner HTML and relies on the same prefix test below; a markdown
// re-flow that is not a pure extension falls back to the rebuild, exactly as it does today.
const THINK_BODY = /<div class="st-collapse__body thinking[^"]*"><p class="md-plain">([\s\S]*?)<\/p><\/div>/g;
const THINK_BODY_MD = /<div class="st-collapse__body thinking thinking--md">([\s\S]*?)<\/div>/g;
const THINK_PREVIEW = /<span class="think-preview muted">([\s\S]*?)<\/span>/g;
function lastMatch(s, re) { const all = [...s.matchAll(re)]; return all.length ? all[all.length - 1] : null; }
// The live thinking block is GROWN, not rebuilt, so the scroller survives.  .st-collapse__body.thinking is the
// element with max-height and overflow-y (app.css:103). Rebuilding the bubble throws that element away, and a
// scrollbar drag is attached to a now-detached node: it stops responding and the new element starts at scrollTop
// 0. Restoring an offset afterwards cannot fix a destroyed element - which is why the snapshot work in
// 21a56c884 did not solve "impossible to scroll thinking bubbles while it's thinking".
//
// Two shapes, because thinkBody() renders thinking two ways: plain text wrapped in <p class="md-plain">, or
// MARKDOWN written straight into the body. The grow path used to require the md-plain wrapper, so it never
// matched a markdown block - and markdown is the DEFAULT (settings.mdtheirs: true). Measured: THINK_BODY.test()
// is true for the plain shape, false for the md one. So the one path that kept the reader's element alive was
// dead in the default configuration, and every frame replaced the whole bubble.
//
// Rules, identical for both shapes:
//   - nothing after the block may differ (a later block changed: a real change, fall back to the rebuild)
//   - nothing before it may differ, except the one-line summary preview, which grows with the run
//   - plain: the text must be a pure extension, appended into the <p>
//   - markdown: the block's inner html may change however the parser likes, but it is swapped INSIDE the body
//     element, because a half-written `**bold` re-flows on the next token and requiring pure growth here would
//     put us back to rebuilding the scroller every frame
function thinkingBlock(html, md) {
  const la = lastMatch(html, md ? THINK_BODY_MD : THINK_BODY);
  return la || null;
}
function growThinkingBody(bubble, html) {
  const prev = bubble._html || "";
  if (!prev) return false;
  const md = prev.indexOf('class="st-collapse__body thinking thinking--md"') >= 0;
  if (md) return false;   // markdown re-flows; never grown in place (case 157)
  const la = thinkingBlock(prev, md), lb = thinkingBlock(html, md);
  if (!la || !lb) return false;                      // no live thinking block, or its shape changed: rebuild
  if (prev.slice(la.index + la[0].length) !== html.slice(lb.index + lb[0].length)) return false;
  const pa = prev.slice(0, la.index), pb = html.slice(0, lb.index);
  const va = lastMatch(pa, THINK_PREVIEW), vb = lastMatch(pb, THINK_PREVIEW);
  if (va && vb) {
    if (pa.slice(0, va.index) !== pb.slice(0, vb.index)) return false;
    if (pa.slice(va.index + va[0].length) !== pb.slice(vb.index + vb[0].length)) return false;
  } else if (pa !== pb) return false;
  // The body element that is ALREADY on screen - this is the whole point of the function.  LAST, not first:
  // the HTML match above is lastMatch, and with per-round thinking a bubble holds several thinking blocks -
  // the live one is the last.  querySelector would have appended the newest thought into the FIRST block.
  const bodies = [...bubble.querySelectorAll(".st-collapse__body.thinking")];
  const body = bodies[bodies.length - 1];
  if (!body) return false;
  if (md) {
    if (lb[1] !== la[1]) body.innerHTML = lb[1];     // swapped inside the element: the element itself survives
  } else {
    if (!lb[1].startsWith(la[1])) return false;      // re-flowed plain text is not expected; rebuild instead
    const para = body.querySelector(".md-plain");
    if (!para) return false;
    const delta = lb[1].slice(la[1].length);
    if (delta) para.insertAdjacentHTML("beforeend", delta);   // already escaped: the plain body carries no tags
  }
  if (va && vb && vb[1] !== va[1]) {
    const span = bubble.querySelector(".think-preview");
    if (span) { span.innerHTML = ""; span.insertAdjacentHTML("beforeend", vb[1]); }
  }
  return true;
}
function writeBubble(bubble, html) { bubble.innerHTML = html; bubble._blocks = topBlocks(html); bubble._html = html; }
// A stable identity for every scroll box in a bubble, so an offset is never handed to the wrong box.
// Key = which top-level block the box sits in, and which box within that block.  The top-level block list is
// stable across an open/close (a <details> is one block whether it is open or shut - only its CHILDREN change),
// so this survives exactly the case that broke the old flat index.
// If a box cannot be traced to one of the bubble's own children, it keys on ITSELF: a rebuilt node then finds
// no entry and keeps its own position, which is safe.  Falling back to a positional index there would silently
// restore the old shifted-offset bug.
function scrollBoxKeys(bubble, boxes) {
  const top = Array.from(bubble.children);
  const seen = new Map();
  return boxes.map((b) => {
    let el = b;
    while (el && el !== bubble && el.parentElement !== bubble) el = el.parentElement;
    const owner = (el && el !== bubble) ? el : null;
    const bi = owner === null ? -1 : top.indexOf(owner);
    // Unplaceable: key it on the NODE, not on a position.  A rebuilt node is a different object, so it finds
    // no entry and keeps its own scroll - the safe answer.  A positional fallback here would rebuild the very
    // bug this function exists to fix.
    if (bi < 0) return b;
    const n = seen.get(bi) || 0;
    seen.set(bi, n + 1);
    return bi + ":" + n;
  });
}
function scrollBoxSnapshot(bubble) {
  const boxes = [...bubble.querySelectorAll(SCROLL_BOXES)];
  const keys = scrollBoxKeys(bubble, boxes);
  const out = new Map();
  boxes.forEach((pre, i) => out.set(keys[i], {top: pre.scrollTop, left: pre.scrollLeft,
                                              follow: nearEnd(pre, 48), touched: !!pre._readerTouched,
                                              held: !!pre._clickHeld}));
  return out;
}
function paintBubble(bubble, next) {
  const prev = bubble._html || "";
  if (next === prev) return true;                                  // nothing changed: write nothing
  const blocks = topBlocks(next);
  if (!blocks.length || blocks.some((b) => b.charAt(0) !== "<")) { writeBubble(bubble, next); return false; }
  const old = bubble._blocks || [];
  let k = 0;
  while (k < old.length && k < blocks.length && old[k] === blocks[k]) k++;
  if (k === 0) { writeBubble(bubble, next); return false; }         // nothing in common with what is on screen
  for (let n = old.length - k; n > 0 && bubble.lastElementChild; n--) bubble.lastElementChild.remove();
  bubble.insertAdjacentHTML("beforeend", blocks.slice(k).join(""));
  bubble._blocks = blocks; bubble._html = next;
  return true;                                                     // the settled blocks were left alone
}

function turnFailed(m) { return !!m.error; }
// The reader scrolled inside this box, so the box is theirs for the rest of the turn: record it on the
// message, keyed the same way a click records it (m._thinkOpen by round, t.open by call). Both are stripped
// when the next turn starts and never reach the saved record - the choice holds for the turn it was made in.
// One flag per block: has the reader touched this yet?  Set by any wheel, pointer, key or touch inside it,
// and consulted by the fold policy - a block the reader interacted with is not folded away under them.
// This replaces a whole tier of geometry inference (pinFromScroll, _thinkPinned, t._pinned, "is the box at
// its end?"), which the owner's trace showed could never work: a box whose content fits is always at its end,
// so every interaction they made was measured as atEnd=true and the pin was deleted on the spot.  Four
// reports, three failed fixes, and the simple model was correct all along (2026-12-10).
// A click on a block's header is a request about LAYOUT, not about scrolling.  Two things followed from
// treating it as anything else, both measured in Chrome with serve/browser/scroll_probe.mjs (the node harness
// lays nothing out, so it cannot see either) after the owner's report of 2026-12-16: "when I click on a bubble
// to open or close it the page scrolls to a seemingly random location. It should not do that."
//   1. the restore pass in updateAssistant forced the block's own scroll box to its END - a CLOSED box has
//      scrollHeight 0, which its geometry test reads as "already at its end, so follow the text"; and
//   2. closing a tall block above the reader shortens the document, the browser clamps the container's offset,
//      and the reader loses their place (measured: the page fell 249 px).
// The fix is the same doctrine the fold rule already uses: the click is authoritative, the geometry is not.
// The block's boxes become the reader's, and the header they pressed stays under the eye.
function holdClickBoxes(det) {
  if (!det || !det.querySelectorAll) return;
  for (const bx of det.querySelectorAll(SCROLL_BOXES)) bx._clickHeld = true;
}
// Called before the re-render; returns the settling step that runs after it.  `el` is the ROW, which
// updateAssistant edits in place - its own header is a fresh element by then, so it is found again by
// selector rather than held.
function holdClickedHeader(el, sel) {
  const first = el.querySelector(sel);
  if (!first || typeof first.getBoundingClientRect !== "function") return () => {};
  const before = first.getBoundingClientRect().top;
  return () => {
    const now = el.querySelector(sel);
    if (!now || typeof now.getBoundingClientRect !== "function") return;
    const delta = now.getBoundingClientRect().top - before;
    if (Math.abs(delta) < 3) return;                    // a rounding change: leave the page alone
    const s = $("chat-scroll");
    if (!s) return;
    scrollTrace("#chat-scroll", s.scrollTop, s.scrollTop + delta, "the header you clicked stays put");
    s.scrollTop += delta;
    s._pageTop = s.scrollTop;                           // ours, so the drag detector does not read it as the reader's
    stickToBottom = false;                              // and a page the reader is reading is not following
  };
}
function markBlockTouched(m, det) {
  // "interacts with it WHILE it is being written": only a block that is currently open counts.  Scrolling
  // over a thought or call that already folded must not pop it back open on the next frame.
  if (det.open === false) return;
  if (det.hasAttribute("data-think")) {
    const i = +det.getAttribute("data-think");
    const t = (m._thinkTouched = m._thinkTouched || {});
    if (!t[i]) { t[i] = true; foldTrace(`touch thinking ${i}`, "-> touched: the fold policy will not close it"); }
  } else if (det.hasAttribute("data-tool")) {
    const t = (m.tools || [])[+det.getAttribute("data-tool")];
    if (t && !t._touched) {
      t._touched = true;
      foldTrace(`touch call ${det.getAttribute("data-tool")}`, "-> touched: the fold policy will not close it");
    }
  }
}
function syncError(el, m) {
  const box = el.querySelector(".msg-error");
  if (!box) return;                                     // a user post: it cannot have failed a turn
  box.hidden = !turnFailed(m);
  if (!box.hidden && box.textContent !== m.error) box.textContent = m.error;
}
// PORT (fork, todo #system-prompt): the chat's system prompt is built on the client, ONCE, when the chat
// starts. The template lives in this browser (strata.sysdefault); the brace words are filled in at that
// moment and the result is frozen onto the chat record. That is the whole design: a conversation keeps the
// date, model and hardware it began with, and changing the default never rewrites a running chat - so the
// engine's cached prefix is not disturbed by something the reader did not do to THIS conversation.
const SYS_VARS = [
  {name: "date", get: () => new Date().toLocaleDateString([], {year: "numeric", month: "long", day: "numeric"})},
  {name: "time", get: () => new Date().toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"})},
  {name: "model", get: () => health.model || ""},
  {name: "max_context", get: () => (health.max_context ? fmt(health.max_context) : ""), hidden: true},
  // the old name, kept resolvable so a prompt saved before the rename cannot start leaking braces into the
  // request. It is not offered: a window size is a fact about the run config, not about the conversation.
  {name: "context", get: () => (health.max_context ? fmt(health.max_context) : ""), hidden: true},
  {name: "gpu", get: () => (lastMetrics && lastMetrics.hardware_static || {}).gpu_name || ""},
  {name: "vram", get: () => gib((lastMetrics && lastMetrics.hardware || {}).gpu_mem_total)},
  {name: "ram", get: () => gib((lastMetrics && lastMetrics.hardware || {}).ram_total)},
  {name: "cpu", get: () => (lastMetrics && lastMetrics.hardware_static || {}).cpu_name || ""},
];
const gib = (n) => n ? `${Math.round(n / 2 ** 30)} GB` : "";
const sysMissing = (t) => (String(t).match(/\{\{\s*([a-z_]+)\s*\}\}/g) || [])
  .map((m) => m.replace(/[{}\s]/g, "")).filter((n) => !SYS_VARS.some((v) => v.name === n));
// The hardware words are not in the Chat tab's lite poll, and asking for them on every page load would be
// traffic nobody uses - so they are asked for once, and only when the saved prompt actually names one.
let sysHwAsked = false;
const sysNeedHw = (t) => /\{\{\s*(gpu|vram|ram|cpu)\s*\}\}/.test(String(t));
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

// The system prompt card: the template new chats start with, and the words it can contain. A chip inserts the
// brace at the caret rather than listing values, because the values belong to the moment a chat starts.
function renderSysCard() {
  const t = String(store.get("sysdefault", ""));
  if ($("sys-default").value !== t) $("sys-default").value = t;
  const box = $("sys-vars");
  box.innerHTML = "";
  for (const v of SYS_VARS.filter((x) => !x.hidden)) {
    const b = node("button", "sys-vars__b", `{{${v.name}}}`);
    b.type = "button";
    b.title = tr("sys.varTitle", "Filled in when the chat starts. Now: {v}", {v: v.get() || "unknown"});
    b.onclick = () => {
      const el = $("sys-default"), aPos = el.selectionStart ?? el.value.length, z = el.selectionEnd ?? aPos;
      el.value = el.value.slice(0, aPos) + `{{${v.name}}}` + el.value.slice(z);
      el.focus();
    };
    box.appendChild(b);
  }
}
$("sys-save").onclick = () => {
  const t = $("sys-default").value;
  store.set("sysdefault", t);
  renderSysCard();
  const bad = sysMissing(t);                    // a brace word we do not know stays in the prompt as typed
  $("sys-msg").textContent = bad.length
    ? tr("sys.notFilled", "Not filled in: {names}", {names: bad.join(", ")}) : "";
  if (String(t).trim() && sysNeedHw(t)) sysFetchHw();
  toast("success", tr("sys.saved", "System prompt saved"), "");
  // no body: what a saved prompt does is not something to narrate back ("chats keep the words they began
  // with" was exactly that kind of sentence, and it went)
};

// PORT (fork, todos #edit-posts / #chat-row-menu): a small fixed popover for the choices that belong to one
// row - the edit-mode menu here, the chat list's overflow menu in chats-ui.js. It is appended to <body>, not
// to the row: #sidebar-list and .chat-scroll both scroll and would clip it. The placement is geometric, not
// measured - the edge NEAREST the button is pinned, so the popover can never sit on top of the thing that
// opened it (the human: the cursor ended up under its own Undo button and a second click could not close it).
let activePopover = null;
function closePopover() { if (activePopover) activePopover.remove(); activePopover = null; }
function placePopover(el, anchor) {
  if (!anchor || !anchor.getBoundingClientRect) return;   // no layout to measure (the test stub, a hidden anchor)
  const r = anchor.getBoundingClientRect(), vh = innerHeight || 800;
  const below = vh - r.bottom, above = r.top;
  const bottomSide = below >= 120 || below >= above;
  const room = Math.max(120, bottomSide ? below : above);
  el.style.maxHeight = `${room}px`;
  el.style.left = `${Math.max(4, Math.min(r.left, (innerWidth || 1200) - el.offsetWidth - 4))}px`;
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
document.addEventListener("click", (e) => {
  if (activePopover && !e.target.closest(".chat-menu") && !e.target.closest("[data-chat-menu]")
      && !e.target.closest("[data-msg-edit]")) closePopover();
});
window.addEventListener("resize", closePopover);

// PORT (fork, item prompt-inspector): the card measures THIS chat's own outgoing body - the same
// apiMessages() the composer would send - against what the server counted. Every figure is a difference
// between two real renders of the template through the real tokenizer, so it is what the engine sees; the
// page's ~4-chars/token estimate is fine for a gauge and should never be quoted back as a cost. Nothing
// runs: no engine turn, no tool.
async function runInspector() {
  if (pendingAttachments(messages)) await hydrateAttachments(messages);   // measure what would really be sent
  const body = {model: health.model, messages: apiMessages(), stream: false,
                reasoning_effort: thinkingForFamily(settings.thinking),
                strata_mcp: settings.mcp !== false && mcpInfo.tools > 0};
  // measured with the switch in force, so the figure is the prompt the composer would actually send
  if (body.strata_mcp && settings.mcpthink) body.strata_mcp_thinking = settings.mcpthink === "keep";
  const btn = $("insp-run");
  btn.disabled = true;
  facts($("insp-sum"), [[tr("insp.prompt", "The prompt"), tr("insp.measuring", "measuring")]]);
  try {
    const r = await fetch("inspect", {method: "POST", headers: headers(true), body: JSON.stringify(body)});
    const o = await r.json();
    if (!r.ok) throw new Error((o.error || {}).message || `HTTP ${r.status}`);
    renderInspect(o);
  } catch (e) {
    facts($("insp-sum"), []);
    toast("error", tr("insp.failed", "Could not measure"), String((e && e.message) || e), 6000);
  } finally {
    btn.disabled = false;
  }
}
function renderInspect(o) {
  facts($("insp-sum"), [
    [tr("insp.prompt", "The prompt"), `${fmt(o.prompt_tokens)} tokens`],
    [tr("insp.toolsBlock", "Tools block"), o.tools_block ? `${fmt(o.tools_block)} tokens · ${o.tools.length} tools`
                                                          : tr("insp.none", "none")],
    [tr("sys.title", "System prompt"), o.system_prompt ? `${fmt(o.system_prompt)} tokens` : tr("insp.none", "none")],
    [tr("insp.conversation", "The conversation"), `${fmt(o.messages)} tokens`],
  ]);
  $("insp-tools").hidden = !o.tools.length;
  facts($("insp-toollist"), o.tools.map((t) => [t.name, `${fmt(t.tokens)}`]));
  const n = $("insp-note");
  n.hidden = !o.note;
  if (o.note) n.textContent = o.note;
}
$("insp-run").onclick = runInspector;

// The system prompt of the chat on screen: visible text above the first message, not a fold - the whole point
// is that you scroll up and read what the conversation was told. It appears once the chat has a message: on a
// blank chat there is nothing it belongs to yet. No caption beside it - the label says what it is.
function sysRowHtml() {
  const t = String((chat && chat.sys) || "");
  if (!t.trim() || !messages.length) return "";
  return `<div class="sysrow"><div class="sysrow__head"><span class="sysrow__label">${esc(tr("sys.title", "System prompt"))}</span>` +
         `<button class="st-btn st-btn--secondary" data-sys-edit type="button">${esc(tr("sys.edit", "Edit"))}</button></div>` +
         `<div class="sysrow__text">${esc(t)}</div></div>`;
}
// Editing it re-reads: the system turn is the first thing in the prompt, so the conversation reads its history
// once with the new words. The number is said, not hidden, and it is the same figure the MCP note uses.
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
  // four-line box makes editing one a game of scrolling
  ta.rows = Math.min(24, Math.max(10, (chat.sys || "").split("\n").length + 2));
  const grow = () => {
    if (!ta.scrollHeight) return;                      // no layout to measure (a hidden box, the test stub)
    ta.style.height = "auto";
    ta.style.height = `${Math.max(220, ta.scrollHeight)}px`;
  };
  ta.addEventListener("input", grow);
  grow();
  ta.setAttribute("aria-label", tr("sys.aria", "System prompt for this chat"));
  const n = chatPromptTokens();
  const acts = document.createElement("div");
  acts.className = "sysrow__acts";
  const save = document.createElement("button");
  save.className = "st-btn st-btn--primary"; save.type = "button"; save.textContent = tr("save", "Save");
  const cancel = document.createElement("button");
  cancel.className = "st-btn st-btn--secondary"; cancel.type = "button"; cancel.textContent = tr("cancel", "Cancel");
  const cost = document.createElement("span");
  cost.className = "muted small";
  cost.textContent = n ? tr("sys.cost", "This re-reads {n} tokens in this conversation.", {n: fmt(n)}) : "";
  acts.append(save, cancel, cost);
  body.replaceWith(ta);
  head.replaceWith(acts);
  ta.focus();
  save.onclick = () => {
    const v = ta.value;
    if (String(v).trim() === String(chat.sys || "").trim()) { renderChat(); return; }   // nothing changed, nothing to pay
    chat.sys = v;
    saveChat(chat);
    renderChat();
    toast("success", tr("sys.set", "System prompt set"), String(v).trim() && n
      ? tr("sys.setBody", "The next message reads {n} tokens again.", {n: fmt(n)}) : "");
  };
  cancel.onclick = () => renderChat();
}

// The context fill of a FINISHED turn (todo #context-percent): the stream's usage chunk (prompt + completion)
// over the engine's window, with a hover breakdown naming the cached prefix - "54% full" is far more
// actionable when you can see that 40 points of it was a reused prefix. Null until a turn has usage, or when
// the engine has not reported a window size (health.max_context is 0 before /health answers).
function ctxInfo(m) {
  const u = m.usage, max = health.max_context || 0;
  if (!u || !max) return null;
  const prompt = u.prompt_tokens || 0, out = u.completion_tokens || 0;
  const cached = (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0;
  const used = prompt + out, pct = used / max * 100, cachedPct = prompt ? cached / prompt * 100 : 0;
  // thinking and tool tokens are not in the OpenAI usage chunk, so they are estimates (~4 chars/token);
  // prompt / output / cached are exact.
  const think = Math.round((m.reasoning || "").length / 4);
  const toolRes = Math.round((m.tools || []).reduce((acc, t) =>
    acc + (t.result || "").length + JSON.stringify(t.arguments || {}).length, 0) / 4);
  const tip = `Context: ${fmt(used)} of ${fmt(max)} tokens (${fmt(pct, 1)}%)` +
              `\nPrompt read: ${fmt(prompt)} tokens` +
              (cached && prompt ? `, ${fmt(cached)} (${fmt(cachedPct, 1)}%) reused from the cache` : "") +
              `\nGenerated: ${fmt(out)} tokens (thinking + answer)` +
              (think ? `\nThinking: ~${fmt(think)} tokens (estimate)` : "") +
              (toolRes ? `\nTool calls: ~${fmt(toolRes)} tokens of arguments + results (estimate)` : "");
  return {pct: fmt(pct, 1), tip};
}
// A live estimate of a streaming turn's meta: tokens / rate / context refresh about once a second as the
// answer arrives. These ARE estimates (characters over 4); the exact figures come from the usage chunk when
// the turn ends (ctxInfo), and replace them.
function liveMeta(m) {
  if (!(m.reasoning || "").length && !(m.text || "").length && !(m.tools || []).length) return "";
  // cumulative output for the WHOLE turn: the poll's `generated` counts the current round only and resets when
  // a new round starts after a tool call, so noteLive accumulates it onto m._gen.
  const chars = (m.text || "").length + (m.reasoning || "").length;
  const n = (m._gen != null) ? m._gen : Math.round(chars / 4);   // `count: n` by number, not by the formatted text
  const secs = m._firstTok ? (Date.now() - m._firstTok) / 1000 : 0;   // generation time, not the prompt read
  const rate = secs > 0.5 ? ` · ${fmt(n / secs, 1)} tok/s` : "";
  const ran = (m.tools || []).length;             // count a call as soon as it starts, not when it finishes
  const calls = ran ? ` · ${ran} tool call${ran > 1 ? "s" : ""}` : "";
  let ctx = " (" + tr("chat.ctxUnknown", "– context") + ")";
  if (health.max_context) {
    const used = ((lastLive && lastLive.prompt_tokens) || 0) + n;
    const pct = Math.round(used / health.max_context * 100);
    if (pct > 0) ctx = ` (~${pct}% context)`;
  }
  return `${tr("chat.tokens", {one: "{n} token", other: "{n} tokens"}, {n: fmt(n), count: n})}${rate}${calls}${ctx}`;
}
// `generated` counts the current round only and drops when a new round starts, so add its growth and reset the
// round baseline when it falls. Without this the streaming count went "back to 0" at every tool round.
function noteLive() {
  if (!busy || !lastLive || lastLive.generated == null) return;
  const m = busy.msg, g = lastLive.generated;
  if (m._roundGen == null) { m._roundGen = g; m._gen = g; }
  else if (g >= m._roundGen) { m._gen += g - m._roundGen; m._roundGen = g; }   // same round, more output
  else { m._gen += g; m._roundGen = g; }                                       // new round: generated reset
}
function updateAssistant(el, m, streaming) {
  const bubble = el.querySelector(".st-bubble");
  // the row is marked while its turn streams, so a rebuild cannot hide the reader's selection or the live
  // figures; and (once the fork's inline editing is back) its Edit button is hidden by CSS while streaming.
  if (streaming) el.classList.add("streaming"); else el.classList.remove("streaming");
  // PORT (fork, todo #error-not-replace-chat): the reason a turn failed is a block under the bubble, not a
  // replacement for it. Upstream overwrote the bubble with the error, which threw away the thinking, the tool
  // calls and the half-written answer - the very things you want when something went wrong - and left nothing
  // to retry from. The row keeps them; the reason is shown alongside.
  syncError(el, m);
  const hasOutput = !!m.text || !!(m.tools && m.tools.length) || !!m.reasoning;
  if (!hasOutput && streaming && !m.error) {
    // PORT (fork, todo #no-placeholder): nothing pretends to be output. Upstream showed a muted "Writing"
    // label and a bare caret before the first token arrived, so the page looked like it was producing
    // something when it was not - and on a model that thinks for a while, that read as a stalled answer.
    // The bubble stays empty until there is real text; the thinking block above it is the honest signal.
    writeBubble(bubble, "");
  } else {
    // There used to be a guard here that skipped the rebuild while the reader had text selected in the
    // bubble, so a selection would not be destroyed by the frame (the fork's copy-while-streaming).  The
    // owner took it out on 2026-12-10, and the reason is worth keeping: it read as a frozen answer.  Selecting
    // a tool block mid-turn stopped the row updating until they let go - three separate bug reports, all of
    // them this guard.  A lost selection is a small annoyance; a page that stops updating is a broken tool.
    // "Never defer a write" is the rule now; the only deferral left is a row that has gone missing entirely,
    // and that one rebuilds the chat rather than dropping frames.
    // PORT (fork, item code-block-scroll): upstream replaces the whole bubble's HTML every frame, which throws
    // away every code block's scroll position - the owner's report from 2026-11-22. A wide block could not be
    // read across while it streamed (the browser clamps a scroll offset that no longer fits, so scrollLeft fell
    // to 0 each frame), and the vertical position was dragged to the bottom by the follow rule below it.
    // Capture before the write, restore after: vertical follows only if the reader was already at that box's
    // end, horizontal is always preserved - nobody wants the line ending dragged past them. Tool argument
    // boxes stream too, so they get the same treatment as code blocks - and so does each round's thinking
    // body (#thinking-follow), which now lives in the bubble and would otherwise jump on every token.
    // (the scroll capture below only matters when the bubble is actually rewritten - reusing the settled
    // blocks leaves their scroll positions exactly where the reader left them, which is the point)
    // ONE selector, used on both sides: capturing three kinds of box and restoring only .st-code pre would
    // (a) never restore a tool box or a thinking body at all, and (b) hand a code block the offset of whichever
    // box happened to come first. That is what this used to say it did and did not do; found by driving it from
    // serve/test_chat_sidebar.js case 30.
    // Keyed by the box's STRUCTURAL position - which top-level block it is in, and which box within that block
    // - not by a flat index over the whole bubble.  The flat pass used two index-matched arrays, and the number
    // of boxes is not stable: opening a tool block adds two <pre>s (arguments and result), closing it removes
    // them, so every box AFTER the one you clicked shifted by two and received some other box's offset.
    // Clicking a call mid-way down a long answer wrote the chat to a place nowhere near the block - the
    // "clicking a bubble scrolls the page somewhere strange" report (owner, 2026-12-15).  The top-level block
    // list does not change when a block opens or closes (its markup is one <details> either way), so the block
    // part of the key is stable, and the only boxes with no prior entry are the newly-created ones inside the
    // block that was just opened - which correctly keep their own position.
    const was = scrollBoxSnapshot(bubble);
    // read the geometry and apply the reader's pins first, then build the markup: the pins have to be in it
    const next = answerHtml(m);
    if (growOpenFence(bubble, next)) {
      bubble._html = next;                          // an open fence is appended to, never rebuilt
      bubble._blocks = topBlocks(next);
    } else if (growThinkingBody(bubble, next)) {
      bubble._html = next;                          // a live thought grows in its own body, same reason
      bubble._blocks = topBlocks(next);
    } else {
      paintBubble(bubble, next);                    // identical: no write at all; grown: only the tail
      if (settings.math) StrataMath.hydrate(bubble);
    }
    // The capture/restore pass runs whichever way the write went.  Reusing the settled blocks leaves their
    // scroll exactly where the reader left it, so for those the pass is a no-op - but a REPLACED tail block is
    // a new element whose scroll starts at zero, and a reader who was at the bottom of it has to be taken back
    // there.  (Found by case 30, which is exactly that follow rule.)
    const now = [...bubble.querySelectorAll(SCROLL_BOXES)];
    const nowKeys = scrollBoxKeys(bubble, now);
    // A tool block's arguments/result box: it appeared because the reader OPENED the block, so it starts at the
    // top by choice.  Never force it to the bottom - the result can be 20,000 characters and its first screen
    // is the arguments the reader wanted.  Matched on ancestors: the <pre> inside .st-code carries no class.
    const isToolBox = (b) => !!(b.closest && b.closest(".tool-call"));
    for (let i = 0; i < now.length; i++) {
      const box = now[i];
      const prev = was.get(nowKeys[i]);
      // "The reader owns this box" has to outlive the element.  markReaderScroll sets the flag on the node that
      // was under the pointer, but a live block is rebuilt whenever the diff cannot grow it in place - a tool
      // event lands, the markdown re-flows, the block count changes - and when the element goes the flag goes
      // with it, so the follow rule comes back and drags the reader to the bottom on the next token.  That is
      // the owner's "impossible to scroll thinking bubbles while it's thinking": the pin was real for about one
      // frame.  The snapshot carries it across the rebuild under the box's structural key, and it is written
      // back onto the new node so every later frame sees it too.
      if (prev && prev.touched) box._readerTouched = true;
      // The reader's own click on this block's header outlives the element, same as the touch flag above: the
      // bubble is rewritten under them and the new box would otherwise be at the mercy of the follow rule.
      if (prev && prev.held) box._clickHeld = true;
      // No early continue on ownership.  It used to be unconditional here, which switched a box's follow off
      // for the whole turn after a single wheel inside it - the other half of "I can't scroll, and it doesn't
      // autoscroll to the bottom either".  The precedence is taken below, where the reader's own end is known.
      if (!prev) {
        // A box that appeared in THIS write has no snapshot, and it is born at scrollTop 0 however tall its
        // content is.  Tool boxes are excluded: they appear because the reader OPENED one, and they want the
        // top of a possibly 20,000-character result, not the bottom.
        if (streaming && !isToolBox(box) && !box._clickHeld) {
          scrollTrace(`box "${box.className}" (new)`, box.scrollTop, box.scrollHeight, "born at 0: follow its own text");
          box.scrollTop = box.scrollHeight;
        } else {
          scrollTrace(`box "${box.className}" (new, not moved)`, box.scrollTop, box.scrollTop,
                      streaming ? "tool box: starts at the top by design" : "not streaming");
        }
        // Record intent here too, or the first reader scroll on a freshly built box is ignored (the drag
        // listener has nothing to compare against and returns early).
        box._pageTop = box.scrollTop;
        continue;
      }
      // An OUTPUT box being streamed into follows its own text until the reader takes it over.  The old rule
      // asked the geometry "were you already at your end?" (prev.follow), which is unanswerable at birth: when
      // the block is first built the <details> may be closed, so the body has scrollHeight 0, the snapshot
      // records follow=false / top=0, and every later frame writes 0 back.  Measured in Chrome:
      //   scroll: box "...thinking thinking--md" (new)  0 -> 0   (born at 0: follow its own text)
      // that is scrollHeight 0 at that moment, while the same box measures 1482 later in the same turn - so the
      // box never followed and the newest thought stayed out of sight.  This branch already carries an honest
      // signal for ownership (_readerTouched, set by wheel/pointer/key/touch and carried across rebuilds in the
      // snapshot above), so use it instead of inferring from position.  The fold rule had the same inference
      // bug and was fixed the same way.
      // Ownership is not permanent.  `if (_readerTouched) continue` used to win over everything, so the first
      // wheel inside a thinking body switched its follow off for the rest of the turn - the other half of the
      // owner's "I can't scroll, and it doesn't autoscroll to the bottom either".  The chat's own follow has
      // always been re-armable by coming back to the bottom (followAfterScroll, FOLLOW_SLACK); a box gets the
      // same rule: at its end it follows, away from its end the reader keeps it, and their own offset is
      // restored across a rebuild rather than being left at 0.
      // Ownership is not permanent, and geometry cannot decide it.  Two rules, in this order:
      //   - the reader has taken this box over (a real wheel/drag inside it) and is NOT at its end: hold
      //     exactly where they are;
      //   - otherwise a streaming output box follows its own text.
      // The old code asked only the geometry ("were you at your end at capture time?"), which cannot work for a
      // box born at scrollTop 0 with scrollHeight 0 (the <details> is not laid out yet at the first write):
      // captured away from its end, it never follows again - the owner's "it doesn't autoscroll to the bottom
      // either".  Measured in Chrome: `box "…thinking thinking--md" (new)  0 -> 0` where the same box measures
      // 1482 later in the turn.  The `!prev` branch above cannot rescue it, because the NEXT frame reads the
      // stale geometry.  The drag listener clears ownership when the reader scrolls back to the end, which is
      // what re-arms the follow - the same release rule the chat itself has always had.
      const atOwnEnd = prev.follow;
      if (box._clickHeld) {
        // The reader pressed this block's header a moment ago.  Nothing about this frame is the page's business:
        // not the follow (a closed box measures scrollHeight 0, which the geometry tier reads as "at its end",
        // and the thought was dragged to its bottom before they had read a word of it), and not the restore of
        // some other box.  Their offset, exactly as they left it.
        scrollTrace(`box "${box.className}"`, box.scrollTop, prev.top, "the reader just opened or closed this block");
        box.scrollTop = prev.top;
      } else if (box._readerTouched && !atOwnEnd) {
        scrollTrace(`box "${box.className}"`, box.scrollTop, prev.top, "reader holds this box");
        box.scrollTop = prev.top;
      } else if (streaming && !isToolBox(box)) {
        scrollTrace(`box "${box.className}"`, box.scrollTop, box.scrollHeight,
                    atOwnEnd ? "at its own end: follow" : "streaming output box: follow");
        box.scrollTop = box.scrollHeight;
      } else {
        scrollTrace(`box "${box.className}"`, box.scrollTop, prev.top, "restore across the rebuild");
        box.scrollTop = prev.top;
      }
      box.scrollLeft = prev.left;                         // horizontal is always carried over
      // Remember where WE put it, so the scroll listener can tell the reader's doing from ours.  A scrollbar
      // drag inside a thinking body fires no wheel, no key and no touch - the one input that leaves no other
      // trace, and exactly what a reader reaches for when the follow is fighting them.  This is why
      // "impossible to scroll thinking bubbles" survived every wheel-based fix: the ownership flag was only
      // ever set by inputs a drag does not produce.
      box._pageTop = box.scrollTop;
      box._pageLeft = box.scrollLeft;
    }
  }
  // The bubble is only worth showing when there is something in it. Upstream's thinking lives in its own
  // <details> outside the bubble, so an empty bubble is just a box around nothing - and the meta row stays
  // visible during a turn so the live figures have somewhere to go (PORT from the fork, #no-placeholder).
  bubble.hidden = !hasOutput;
  el.querySelector(".st-msg__meta").hidden = false;
  // live meta while streaming (throttled to about a second: the estimate walks the history), the exact
  // figures when it ends
  if (streaming) {
    if (!m._metaAt || Date.now() - m._metaAt > 1000) {
      m._metaAt = Date.now();
      el.querySelector(".meta-text").textContent = liveMeta(m);
    }
  } else {
    // the model's turn gets a time too - it had none, so only your own posts were dated. Short on the row,
    // full date and relative age on hover.
    const metaEl = el.querySelector(".meta-text");
    metaEl.textContent = [timeStr(m.time), m.meta || "", m.stopped ? tr("chat.stopped", "Stopped") : ""]
      .filter(Boolean).join(" · ");
    metaEl.title = timeTitle(m.time);
  }
  // the "(NN% context)" span: only once the turn has usage and the window is known, so it is absent while a
  // turn streams and on a stopped turn that never got a usage chunk. updateAssistant runs on reload too, so a
  // saved m.usage brings it back.
  const ctxEl = el.querySelector(".ctx-pct"), ci = ctxInfo(m);
  if (ci) { ctxEl.hidden = false; ctxEl.textContent = `(${ci.pct}% context)`; ctxEl.title = ci.tip; }
  else { ctxEl.hidden = true; ctxEl.textContent = ""; ctxEl.title = ""; }
  el.querySelector("[data-msg-copy]").hidden = streaming || !m.text;
  const finish = el.querySelector("[data-msg-finish]");
  if (finish) finish.hidden = streaming || !canFinishFromThinking(m);
  return true;                              // it always paints now; the caller only retries a missing row
}
// A message waiting behind its chat's turn, drawn in the chat where the reader would expect it - with Cancel
// (the text goes back to the box) and, for a post that came back from the record, Send.
function queuedEl(q) {
  const bits = [];
  if ((q.images || []).length) bits.push(`${q.images.length} picture${q.images.length > 1 ? "s" : ""}`);
  if ((q.files || []).length) bits.push(`${q.files.length} file${q.files.length > 1 ? "s" : ""}`);
  const row = node("div", "st-msg st-msg--user queued");
  row.dataset.qid = q.id;
  row.innerHTML = `<div class="st-bubble">${esc(q.text || "")}</div>` +
    (bits.length ? `<div class="muted small">${bits.join(" · ")}</div>` : "") +
    `<div class="queued__bar"><span class="muted small">${esc(tr("queue.label", "queued"))}</span>` +
    `<button class="st-btn st-btn--secondary" data-q-send type="button"${q.held ? "" : " hidden"}>${esc(tr("composer.send", "Send"))}</button>` +
    `<button class="st-btn st-btn--secondary" data-q-cancel type="button">${esc(tr("cancel", "Cancel"))}</button></div>`;
  return row;
}
// Cancel gives the text back to the box instead of eating it; Send is the click that fires a held post.
function queuedClick(e) {
  const row = e.target.closest(".queued");
  if (!row) return false;
  const go = e.target.closest("[data-q-send]"), cancel = e.target.closest("[data-q-cancel]");
  if (!go && !cancel) return false;                 // only the two buttons: never swallow a click inside the row
  const q = ((chat && chat.queue) || []).find((x) => x.id === row.dataset.qid);   // a stale row belongs to nothing
  if (!q) return true;
  if (cancel) {
    queueDrop(chat, q.id);
    $("input").value = q.text;
    autosize();
    saveDraft();
    renderChat();
  } else {
    queueDrop(chat, q.id);
    renderChat();
    send({text: q.text, images: q.images, files: q.files});   // the click is the ask
  }
  return true;
}
function renderChat(fromRepaint) {
  const box = $("chat");                            // `box`, not `chat`: the queue below belongs to the chat object
  // The reader's place in the conversation, kept across a rebuild that is only the page catching up.
  const s = $("chat-scroll"), readerTop = s.scrollTop;
  box.querySelectorAll(".st-msg").forEach((e) => e.remove());
  box.querySelectorAll(".sysrow").forEach((e) => e.remove());
  $("chat-empty").hidden = messages.length > 0;
  const sys = sysRowHtml();
  if (sys) box.insertAdjacentHTML("beforeend", sys);   // before the messages below, which is what puts it first
  messages.forEach((m, i) => box.appendChild(msgRow(m, i)));
  for (const q of ((chat && chat.queue) || [])) box.appendChild(queuedEl(q));   // waiting behind the turn, in order
  renderSidebar();
  renderParent();
  renderUndoBar();
  // Two different reasons to rebuild, and they want opposite things.  A rebuild because the CONVERSATION
  // changed: go to the bottom, that is what a new post means, and re-arming the follow is right.  A rebuild
  // because a frame could not find its row and the page is only catching up (flushDeferredPaints): the reader
  // is reading, not waiting, so their offset goes back and stickToBottom is left exactly as they left it.
  // scrollDown(true) also re-arms the follow - which is how a long first turn ended up feeling unscrollable,
  // every retry pinning the view to the bottom while the inner boxes still scrolled on their own.
  if (fromRepaint) s.scrollTop = Math.min(readerTop, Math.max(0, s.scrollHeight - s.clientHeight));
  else scrollDown(true);
}
// Follow the answer while the reader has not left (#4014). Asking "am I within 120 px of the bottom?" on every frame pulled
// the view back after every wheel notch (a notch is about 100 px), so scrolling up during a long answer only worked by
// dragging the scrollbar. Now the reader's own input lets go (wheel up, a finger or a key moving up, the scrollbar), and a
// scroll back to the bottom follows again.
let stickToBottom = true, lastReaderInput = 0;
// The reader had the last say for two seconds.  Everything else in this file decides *whether* the page
// should follow its own output; this decides *when it is not allowed to try*.  Any input that moves the page -
// a wheel, a drag of the scrollbar, a touch, PageUp/Home - stamps the clock, and while it is recent nothing
// forces a scroll anywhere: not the chat, not a code block, not a thinking body.  The follow rules were each
// individually reasonable and still produced a page that fought you, because a forced scroll could land one
// frame after the one you made.  (Owner, 2026-12-15: "the bounce is still an issue... if it detects a user
// scroll event, any forced scrolling should be disabled for like two seconds.")
let lastUserScrollAt = 0;
const USER_SCROLL_HOLD_MS = 2000;
const userScrolling = () => Date.now() - lastUserScrollAt < USER_SCROLL_HOLD_MS;
// SCROLL DEBUGGING.  The scroll rules have now been "fixed" several times while the owner kept seeing the
// bounce, because every fix was reasoned about from the source and none was watched in a browser.  So the page
// narrates its own scroll decisions, the same way strata.debugfold narrates the fold decisions: every time it
// moves a scroller it says which box, from where to where, and which rule allowed it.
//   localStorage.setItem("strata.debugscroll","true")   (then reload)
// If a fix does not change what this prints, the fix is not on the path being taken - which is the only way to
// stop guessing.  serve/browser/scroll_probe.mjs reads the same log from Chrome.
// Read the value the way strata.debugfold does: store.get JSON-parses, so "true" comes back as the BOOLEAN
// true.  Comparing it to the string "true" made this gate never fire, and a probe run then reported "nothing
// printed" as if no rule had moved the box - a wrong conclusion drawn from a broken switch.
const scrollDebugEnabled = () => store.get("debugscroll", false) === true || /[?&]debugscroll/.test(location.search);
const scrollTrace = (what, from, to, why) => {
  if (!scrollDebugEnabled()) return;
  console.log(`scroll: ${what}  ${from} -> ${to}   (${why})`);
};
// PORT (fork): "is this scroller at the end?" for an element of your choosing - the thinking block and each
// code block follow their own text only when the reader was already at the end of that block, not the chat.
const nearEnd = (s, px) => s.scrollHeight - s.scrollTop - s.clientHeight < px;
// The boxes inside an answer whose scroll survives a rebuild: a code block, a tool call's arguments and result,
// and each round's thinking body. One list, used for the capture and for the restore - the two are matched by
// index, so the pair has to be the same query or the offsets land on the wrong boxes.
const SCROLL_BOXES = ".st-code pre, .tool-call__pre, .st-collapse__body.thinking";
function nearBottom() { return nearEnd($("chat-scroll"), 120); }
const FOLLOW_SLACK = 24, FAR_AWAY = 400, INPUT_WINDOW_MS = 400;
function followAfterScroll(distance, wasFollowing, msSinceInput) {
  if (distance <= FOLLOW_SLACK) return true;
  if (msSinceInput <= INPUT_WINDOW_MS || distance > FAR_AWAY) return false;
  return wasFollowing;
}
function scrollDown(force) {
  const s = $("chat-scroll");
  // The reader gets the last say over scrolls the page forces on its own behalf (renderChat ending in
  // scrollDown(true), a turn's paint, the end-of-turn paint): those can land a frame after the reader moved
  // the view and read as the page fighting them.  A follow stickToBottom already authorised is different - the
  // reader is at the bottom and the answer is growing under them, which is what they asked for (cases 50 and
  // 89 pin that, and blocking it leaves a streaming answer permanently below the fold).
  //
  // The re-arm has to be INSIDE the veto, not before it.  Setting stickToBottom = true and then returning
  // leaves the follow armed, so the very next frame - which calls scrollDown() with no force - jumps to the
  // bottom anyway.  That is the bounce the owner reported twice: the hold stopped one scroll and nothing else.
  if (force && userScrolling()) return;
  if (force) stickToBottom = true;
  // The chat's own follow.  The only veto here is on the FORCED calls (see the check above): a follow that
  // stickToBottom already authorised is the reader sitting at the bottom while the answer grows under them,
  // which is what they asked for by being there - cases 50 and 89 pin it, and a blanket veto leaves a streaming
  // answer permanently below the fold (measured: 1790 !== 2200 when content grew under a reader at the bottom).
  if (!stickToBottom) { scrollTrace("#chat-scroll (not moved)", s.scrollTop, s.scrollTop, "stickToBottom=false"); return; }
  if (s.scrollTop !== s.scrollHeight) scrollTrace("#chat-scroll", s.scrollTop, s.scrollHeight,
      force ? "forced follow" : "follow (reader at the bottom)");
  s.scrollTop = s.scrollHeight;
  // Record exactly where we put it, so the scroll listener below can tell our own movement from the reader's.
  // Without this, a SCROLLBAR DRAG looks like nothing at all: dragging fires no wheel, no key and no touch, and
  // followAfterScroll only releases the follow when a scroll arrives within INPUT_WINDOW_MS of some other input
  // - so every pause in a drag let the page snap the view back to the bottom.  That is the "crazy bounce" the
  // owner reported three times while every wheel-based fix tested green.
  s._pageTop = s.scrollTop;
}
(function watchReader() {
  const s = $("chat-scroll");
  // markReaderScroll stamps the same clock, but its listeners are on #chat - and dragging THIS container's
  // scrollbar never passes through #chat. Both sides have to stamp it or the hold misses the one input the
  // reader uses most when the page is fighting them.
  const touch = () => { lastReaderInput = Date.now(); lastUserScrollAt = Date.now(); };
  s.addEventListener("wheel", (e) => { touch(); if (e.deltaY < 0 && s.scrollTop > 0) stickToBottom = false; }, {passive: true});
  s.addEventListener("touchmove", touch, {passive: true});
  s.addEventListener("pointerdown", touch, {passive: true});
  // (the wheel listener above already covers wheels over inner boxes - scroll events do not bubble, wheel
  // events do. I added a second one thinking it was missing; it was not, and case 89 already drives it.)
  s.addEventListener("keydown", (e) => {
    touch();
    if (["PageUp", "ArrowUp", "Home"].includes(e.key) && e.target === s && s.scrollTop > 0) stickToBottom = false;
  });
  s.addEventListener("scroll", () => {
    // A SCROLLBAR DRAG fires no wheel, no key and no touch - it is the one reader input that leaves no other
    // trace, and dragging is precisely what a reader reaches for when the wheel is fighting them.  So the drag
    // is detected by COMPARING AGAINST INTENT: the page records where it put the view (s._pageTop, set in
    // scrollDown); if the offset now on screen is not that, somebody else moved it, and that somebody is the
    // reader.  A comparison rather than a consumed flag, the way the thinking block's open state already tells
    // our own rendering from a click - browsers queue scroll events the way they queue toggle events, so a
    // one-shot flag mis-reads the second of two.
    if (s._pageTop !== undefined && s.scrollTop !== s._pageTop) {
      touch();                                     // the reader moved the view: stamp both clocks
      if (s.scrollTop < s._pageTop) stickToBottom = false;   // upward: let go of the follow
      scrollTrace("#chat-scroll (reader drag)", s._pageTop, s.scrollTop, "offset the page did not write");
      s._pageTop = s.scrollTop;
      // deliberately NOT an early return: the rule underneath still has to run, because a drag back DOWN to the
      // bottom is the reader asking for the follow again (distance <= FOLLOW_SLACK re-arms it).  Returning here
      // released the follow on the way down too, and the final paint then left the answer below the fold
      // (case 50, measured 14308 !== 14908).
    }
    stickToBottom = followAfterScroll(s.scrollHeight - s.scrollTop - s.clientHeight, stickToBottom, Date.now() - lastReaderInput);
  }, {passive: true});
})();

$("chat").addEventListener("click", (e) => {
  const cc = e.target.closest("[data-code-copy]");
  if (cc) { copyText(cc.closest(".st-code").querySelector("pre").textContent, cc); return; }
  // an svg/html block: flip between its code and its sandboxed preview. Closing the preview also turns scripts off.
  const pv = e.target.closest("[data-preview-toggle]");
  if (pv) {
    const box = pv.closest(".st-code");
    const on = box.dataset.preview === "true";
    if (on) delete box.dataset.preview; else box.dataset.preview = "true";
    pv.setAttribute("aria-pressed", String(!on));
    pv.setAttribute("aria-label", on ? pv.dataset.previewLabel : tr("preview.showCode", "Show the code"));
    const fr = box.querySelector("iframe");
    if (on) fillPreview(fr, false, true);
    else if (!fr.dataset.opened) fillPreview(fr, false);
    return;
  }
  const rs = e.target.closest("[data-preview-scripts]");
  if (rs) {
    const fr = rs.closest(".st-code").querySelector("iframe");
    const run = fr.dataset.scripts !== "1";
    if (run && !confirm(tr("preview.confirm", "Run this code with scripts?\n\nIt runs in your browser, cut off from this chat and from the network, but it can still freeze the tab, and it is code the model wrote.\n\nOnly this block, and only until you close the preview."))) return;
    fillPreview(fr, run);
    return;
  }
  const ti = e.target.closest("[data-tool-img]");   // a picture a tool returned: the same viewer as an attachment
  if (ti) { openViewer({kind: "image", name: ti.getAttribute("data-tool-name") || tr("att.unnamed", "attachment"),
                        url: ti.getAttribute("src")}); return; }
  if (e.target.closest("[data-sys-edit]")) { editSysRow(); return; }   // the chat's own system prompt
  if (queuedClick(e)) return;
  const me = e.target.closest("[data-msg-edit]");
  if (me) {
    const row = me.closest(".st-msg"), m = messages[+row.dataset.i];
    if (!m) return;
    if ((m.tools || []).length && m.role === "assistant") openEditModeMenu(m, row, me);
    else openEditBox(row, m, "full");
    return;
  }
  const md = e.target.closest("[data-msg-delete]");
  if (md) {
    const row = md.closest(".st-msg"), i = +row.dataset.i;
    if (messages[i]) openDeletePostModal(messages[i], i);
    return;
  }
  const mb = e.target.closest("[data-md-toggle]");
  if (mb) {
    const row = mb.closest(".st-msg"), m = messages[+row.dataset.i];
    if (!m) return;
    m.md = !msgMd(m);                                  // this message now has a choice of its own
    mb.setAttribute("aria-checked", String(m.md));
    mb.title = tr("post.mdTitle", "Render this message as markdown ({state})", {state: m.md ? "on" : "off"});
    if (m.role === "user") {
      const b = row.querySelector(".st-bubble");
      if (m.md) b.innerHTML = markdown(m.text || ""); else b.textContent = m.text;
    } else updateAssistant(row, m, !!busy && busy.msg === m);
    if (!busy) saveChat();                             // the choice belongs to the conversation, not the visit
    return;
  }
  const mc = e.target.closest("[data-msg-copy]");
  if (mc) {
    const i = +mc.closest(".st-msg").dataset.i, m = messages[i];
    if (m.role === "user") {
      // the clipboard gets what the MODEL saw - the text plus the contents of the attached files (fileBlock is
      // what put them in the prompt), so a copy and a paste of that post carries the attachment. A picture
      // cannot ride in plain text, and the toast says so rather than letting the paste come back short.
      copyText(userText(m), mc);
      const nimg = (m.images || []).length;
      toast("success", nimg
        ? tr("post.copiedMinePics", "Copied your message; its {p} cannot go in text",
             {p: nimg > 1 ? tr("post.picsWord", "{n} pictures", {n: nimg}) : tr("post.picWord", "picture")})
        : tr("post.copiedMine", "Copied your message"), "", 1800);
    } else {
      // the fork's three levels on one button (retired at the merge, restored 2026-12-10): plain = the answer,
      // Shift = with the thinking, Ctrl/Cmd+Shift = with the tool calls as well.  Same builder as the saved
      // file, so what you paste elsewhere and what you keep on disk are the same turn.
      const level = (e.ctrlKey || e.metaKey) && e.shiftKey ? 2 : (e.shiftKey ? 1 : 0);
      copyText(level ? turnMarkdown(m, level) : (m.text || ""), mc);
    }
    return;
  }
  const mf = e.target.closest("[data-msg-finish]");
  if (mf) { const m = messages[+mf.closest(".st-msg").dataset.i]; if (m) finishFromThinking(m); return; }
  // A thinking block is the reader's click too, exactly like a call.  It used to be read from the `toggle`
  // event instead, and that event is not the reader's signal: a browser fires toggle when the PAGE inserts a
  // <details open>, which is what every repaint of a live thinking block does.  So the page kept recording its
  // own rendering as a choice, the choice outranked the policy, and with "Fold when done" thinking blocks never
  // closed (the owner, 2026-12-10).  Tool blocks were click-driven and folded correctly - the difference was
  // the signal, not the policy.
  const tsum = e.target.closest(".think > summary");
  if (tsum) {
    e.preventDefault();
    const el = tsum.closest(".st-msg"), m = messages[+el.dataset.i];
    if (!m) return;
    const det = tsum.closest("details") || tsum.parentElement;
    if (!det) return;                                  // a summary that is not inside a think block: not ours
    const i = +det.dataset.think;
    const r = thinkRuns(m).find((x) => x.i === i);
    const streaming = !!(busy && busy.msg === m);
    (m._thinkOpen = m._thinkOpen || {})[i] = !thinkWant(m, r, streaming);
    foldTrace(`CLICK on thinking ${i}`, `-> open=${m._thinkOpen[i]}  (was streaming=${streaming} show=${settings.show})`);
    holdClickBoxes(det);
    const settleThink = holdClickedHeader(el, `.st-collapse.think[data-think="${i}"] > summary`);
    updateAssistant(el, m, streaming);
    settleThink();
    foldDebug("thinking run " + i, m._thinkOpen[i], (m._thinkTouched || {})[i], r && thinkLiveRun(m, r, streaming),
              settings.show, (m._thinkOpen[i] !== undefined ? m._thinkOpen[i]
                : (m._thinkTouched || {})[i] ? true
                : settings.show === "always" ? true : settings.show === "live" ? thinkLiveRun(m, r, streaming) : false));
    return;
  }
  // a tool block: its open state lives in the message (the answer is rebuilt while it streams), so the click sets it
  const sum = e.target.closest(".tool-call > summary");
  if (sum) {
    e.preventDefault();
    const el = sum.closest(".st-msg"), m = messages[+el.dataset.i], t = m && m.tools && m.tools[+sum.parentElement.dataset.tool];
    if (!t) return;
    // PORT (fork, #keep-tool-calls-open): the click flips what the policy would have shown, not what is stored.
    // With "Show thinking: always" a block is open before anyone touched it, and `!t.open` on an unset flag
    // would answer that first click by leaving it open - the click would look dead.
    const k = +sum.parentElement.dataset.tool;
    t.open = !toolOpen(t, m, k, !!(busy && busy.msg === m));
    foldTrace(`CLICK on call ${k}`, `-> open=${t.open}`);
    const detT = sum.closest("details") || sum.parentElement;
    holdClickBoxes(detT);
    const settleCall = holdClickedHeader(el, `.st-collapse.tool-call[data-tool="${k}"] > summary`);
    updateAssistant(el, m, !!busy && busy.msg === m);
    settleCall();
    foldDebug("call " + (t.tool || t.name), t.open, t._touched, toolLive(t), settings.show, t.open);
  }
});
// One flag per scroll box: has the READER touched this yet?  It is set by input a page cannot generate for
// itself - a wheel, a pointer, a key, a touch - and consulted whenever the page is about to move a box on the
// reader's behalf.  The page used to infer "was this scroll ours?" from scroll events and position arithmetic,
// and that inference failed in both directions: it dragged the reader back to the bottom while they were
// scrolling up, and it read their scroll as the page's own, so the "I am reading this" pin never registered
// (the owner, 2026-12-10: "frantic bounce when scrolling up from the bottom while it is typing" - and then the
// obvious fix, which is this).
function markReaderScroll(e) {
  // The clock that disables every forced scroll for a moment.  Stamped only by input the page cannot generate
  // for itself (wheel, pointer, key, touch) - never by a `scroll` event, because the page's own follow rule
  // fires one and that would be the page granting itself a stay of execution.
  lastUserScrollAt = Date.now();
  if (!e.target || !e.target.closest) return;
  // Match the BLOCK, not the inner scroll box.  A wheel over a header, an icon, the padding around a body, or
  // the summary line is still the reader interacting with that block - and requiring the inner selector is why
  // a lot of clicking and scrolling registered nothing at all (2026-12-10).
  // the row and the block both come from the event target - not from walking up out of the <details>, which
  // is a longer path through the tree than it needs to be
  const row = e.target.closest(".st-msg");
  const det = e.target.closest("details");
  if (row && det && (det.hasAttribute("data-think") || det.hasAttribute("data-tool"))) {
    const m = messages[+row.dataset.i];
    if (m) markBlockTouched(m, det);
    else foldTrace(`input ${e.type} on a block`, `row ${row.dataset.i} has no message - nothing marked`);
  } else if (row) {
    foldTrace(`input ${e.type} in a message row`, "no thinking/call <details> under the pointer");
  }
  const box = e.target.closest(SCROLL_BOXES);
  if (!box) { foldTrace(`input ${e.type}`, "not inside a scroll box - auto-scroll still allowed"); return; }
  box._readerTouched = true;             // this box is the reader's: no auto-scroll, no restore
  delete box._clickHeld;                 // and their hand is now ON the box, which outranks the header click
  foldTrace(`input ${e.type} on a scroll box`, "-> _readerTouched=true: the page will not move this box again");
}
for (const ev of ["wheel", "pointerdown", "keydown", "touchstart"]) {
  $("chat").addEventListener(ev, markReaderScroll, {passive: true, capture: true});
}
// Inside an answer box, a SCROLLBAR DRAG leaves no wheel, no key and no touch - the only trace is a scroll
// event carrying an offset the page did not write.  Comparing against intent (box._pageTop, recorded in the
// restore pass) is what makes a drag visible; it is the same reasoning that replaced the one-shot _auto flag
// for the thinking block's open state, where queued events made a flag misread the page's own change as a
// click.  Without this, "I can't scroll thinking bubbles" is unfixable by any wheel-based rule, because the
// ownership flag was only ever set by inputs a drag does not produce.
$("chat").addEventListener("scroll", (e) => {
  const box = e.target;
  if (!box || !box.classList || !box.closest || !box.closest(SCROLL_BOXES)) return;
  if (box._pageTop === undefined || box.scrollTop === box._pageTop) return;   // ours, or nothing to compare
  // Coming back to the end of the box is the reader asking for the follow again - the same release the chat
  // itself has always had (followAfterScroll / FOLLOW_SLACK).  Without it, one accidental wheel inside a
  // thought leaves it frozen where it was for the rest of the turn.
  if (nearEnd(box, 48)) box._readerTouched = false;
  else box._readerTouched = true;
  delete box._clickHeld;          // a scroll inside the box is the reader taking it over, from any input
  lastUserScrollAt = Date.now();
  scrollTrace(`box "${box.className}" (reader scroll)`, box._pageTop, box.scrollTop,
              box._readerTouched ? "away from the end: the reader holds it" : "back at the end: follow resumes");
  box._pageTop = box.scrollTop;
  foldTrace("scroll inside a box that the page did not move",
            box._readerTouched ? "-> the box is the reader's" : "-> back at its end, following again");
}, {passive: true, capture: true});
// No `toggle` listener, and that is deliberate.  The reader's open/close of a thinking block is stored on the
// message (m._thinkOpen by round) because the element is thrown away on the next frame - but it is recorded
// from the CLICK on the summary, like a call.  The toggle event fires for the page's own rendering: inserting
// a <details open> queues a toggle, so a repaint of a live block used to be stored as if the reader had asked
// for it, and no thinking block ever folded again under "Fold when done" (2026-12-10).

// A message read back from a record carries a name and a pointer, not the bytes (cleanMessages, upstream's
// #5998 rule; the bytes live in strata-att, todo #store-full-attachments).  Anything about to be SENT has to
// follow that pointer, or the model quietly loses a picture it was shown a moment ago - and nothing looks
// wrong, because the chat still draws the preview.  This was the bug the owner found on 2026-12-10: the
// storage shape is right, the send path just never read it.
// Hydrated onto the in-memory message, once, before the request is built, so apiMessages() can stay
// synchronous; attStore.get keeps the bytes warm for the visit, so a later send costs nothing.  A pointer
// with nothing behind it (refused at attach time, aged out by the cap, imported from another browser) is left
// as it is: the words still go, no broken part, no thrown turn.
const pendingAttachments = (list) => (list || []).some((m) =>
  (m.images || []).some((i) => i.att != null && i.url == null) ||
  (m.files || []).some((f) => f.att != null && f.text == null));

// The await is only worth paying when something is actually missing: an unconditional one defers the start
// of every turn by a tick, which the poll-on-send case (serve/test_chat_sidebar.js) is exactly about.
async function hydrateAttachments(list = messages) {
  const need = [];
  for (const m of list) {
    for (const im of (m.images || [])) if (im.att != null && im.url == null)
      need.push(attStore.get(im.att).then((d) => { if (d != null) im.url = d; }));
    for (const f of (m.files || [])) if (f.att != null && f.text == null)
      need.push(attStore.get(f.att).then((d) => { if (d != null) f.text = d; }));
  }
  if (need.length) await Promise.all(need);
}

function apiMessages() {
  const out = [];
  // The chat's own system prompt, frozen when it started. The template merges a leading system message into
  // the first system turn, after the tools block (serve/chat_template.jinja), so the tools block and the
  // pinned prefix keep matching and only that chat pays if it changes.
  if (chat && String(chat.sys || "").trim()) out.push({role: "system", content: chat.sys});
  for (const m of messages) {
    if (m.role === "user") {
      const imgs = (m.images || []).filter((i) => i.url);
      const text = userText(m);
      out.push({role: "user", content: imgs.length ? [{type: "text", text},
        ...imgs.map((i) => ({type: "image_url", image_url: {url: i.url}}))] : text});
    } else if (!(busy && busy.msg === m)) {            // the answer being asked for now is not history yet
      out.push(...assistantMessages(m));
    }
  }
  return out;
}
// An answer that used MCP tools goes back as the model wrote it: per round the text before the calls, the calls and
// their results (as the model read them), then the rest - so the next question can build on what the tools found.
//
// PORT (fork, todo #2100): with the server's mcp_keep_round_thinking on, each round's THINKING goes back too, and
// it must match what serve/server.py put in the prompt for that round. The engine decoded that thinking as tokens
// of its own: a replay that leaves it out makes the chat template render an EMPTY thinking block for the turn, the
// exact-prefix reuse breaks at that turn's boundary, and every later request re-reads from the last checkpoint
// before it - for a chat's first answer, the whole conversation. t.rat is the reasoning length when the call
// started, which is where the round's thinking ends; the run after the LAST call is the thinking that led to the
// answer, and the engine decoded that too. Off, the prompt stays exactly as small as it was.
// What is in force is the drawer's switch, and "As the server" is what sends no switch at all: the run config's
// mcp_keep_round_thinking then decides, exactly as it did before this control existed.  The two rebuilds - the
// loop in serve/server.py and assistantMessages() here - have to agree on the answer, or the round's tokens go
// back in a different shape from the ones the engine holds and the chat re-reads from the first tool round.
const keepThinking = () => settings.mcpthink === "keep" ? true
                        : settings.mcpthink === "drop" ? false
                        : mcpInfo.keep_round_thinking === true;
function assistantMessages(m, keep = keepThinking()) {
  const ran = (m.tools || []).filter((t) => t.round != null && t.result != null && t.state !== "skipped");
  // #1392: a turn with no answer text (only reasoning, a stop before the first content token, or an error) still goes
  // back as an assistant turn, so the history keeps alternating and a reasoning model sees that it already answered.
  // The server leaves such a turn out of the prompt itself (serve/frontend.py, #843); reasoning_content rides along.
  if (!ran.length) {
    const msg = {role: "assistant", content: m.text || ""};
    if (keep && m.reasoning) msg.reasoning_content = m.reasoning.trim();
    else if (!m.text && m.reasoning) msg.reasoning_content = m.reasoning;   // #1392: either way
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
    if (keep) {
      const rat = Math.min(Math.max(rpos, calls[0].rat || 0), reas.length);
      const think = reas.slice(rpos, rat).trim();
      if (think) msg.reasoning_content = think;
      rpos = rat;
    }
    out.push(msg);
    for (const t of calls) {
      // PORT of the branch's own wire shape (trap 11): the picture's bytes live in the conversation, so they go
      // back the way they came - a data: URL, the same shape a user's own picture arrives in. Upstream sent a
      // `strata-tool-media:<file>` reference and resolved it against a server-side cache; that cache is gone, so
      // a reference would be a picture the model never sees and the chat would silently lose what it looked at.
      const pictures = t.vision ? (t.images || []).filter((im) => TOOL_IMAGE.test(im.url || "")) : [];
      const content = pictures.length ? [{type: "text", text: t.result}, ...pictures.map((im) =>
        ({type: "image_url", image_url: {url: im.url}}))] : t.result;
      out.push({role: "tool", tool_call_id: t.id, content});
    }
    pos = at;
  }
  const rest = m.text.slice(pos).trim(), tail = keep ? reas.slice(rpos).trim() : "";
  if (rest || tail) {
    const msg = {role: "assistant", content: rest};
    if (tail) msg.reasoning_content = tail;
    out.push(msg);
  }
  return out;
}

function busyHint() {
  const mode = settings.whileBusy;
  // Upstream's own two hints, unchanged.  "wait" returns "": a sentence telling the reader the button is grey
  // because a setting says so is Captain Obvious, and the owner asked for it removed along with the greying
  // (Send is no longer disabled mid-turn at all - see setBusy).
  return mode === "queue" ? tr("composer.hintQueue", "Enter sends when the answer is done")
       : mode === "interject" ? tr("composer.hintInterject", "Enter stops the answer here and sends now") : "";
}
// While an answer is written, Send stays live and the message parks on its chat's record (the fork's
// gap 11, restored by the owner: "all that should happen is that the send button DOES NOT gray out").
// The mode only decides what the parked post does next: "queue" waits for the answer, "interject" cuts the
// answer first, and "wait" now parks too rather than disabling the button - it fires as the turn ends, which
// is exactly what the word means.
const parksWhileBusy = () => true;
// PORT (fork, todo #leave-warning): an answer the model is still writing is thrown away when the tab closes -
// the server keeps nothing of a turn that never finished, so the wait is lost with no trace. While a turn is
// running the browser is asked to confirm first. The listener exists only while one does: a permanent one is
// what makes a browser refuse to keep the page in its back/forward cache.
function warnOnLeave(e) {
  e.preventDefault();
}
function setBusy(on) {
  $("stop-btn").hidden = !(on || queueWaiting(chat));   // a chat holding only queued posts still has something to stop
  renderSidebar();          // PORT (fork): the list shows which conversations are answering, so it follows
                           //                       turn start and end, not only the poll
  // Send is NEVER disabled while an answer is being written (PORT of the fork's gap 11, which the merge had
  // declined in favour of upstream's wait/queue/interject choice - the owner has now ruled: the button stays
  // live, and pressing it queues. "REMEMBER we cannot lose any features.")
  // Only an open edit box blocks it, because that is unsaved work.  What the mode does now is decide WHAT a
  // queued post does on its way out: "queue" waits for the answer to finish, "interject" cuts the answer first,
  // and "wait" - which used to grey the button out - simply queues like the fork, since a disabled button with
  // no explanation is the thing the owner objected to.
  $("send-btn").disabled = !!panel;
  $("input").disabled = !!panel;
  $("composer-hint").textContent = panel ? tr("composer.finishOpen", "Save or cancel what is open above to continue")
                                         : on ? busyHint() : tr("composer.newline", "Shift+Enter: new line");
  if (settings.chatEdit) syncActions();                 // the buttons follow the state: none under the answer being written
  $("s-list").disabled = $("s-edit").disabled = !!busy || !!panel;      // they change the messages on the screen
  renderUndoBar();
  renderPending();
  // the warning covers every turn, not only the one on screen: with a turn per chat (#switch-while-running)
  // leaving the page loses all of them
  if (turns.length) window.addEventListener("beforeunload", warnOnLeave);
  else window.removeEventListener("beforeunload", warnOnLeave);
}

// A message sent while an answer is being written (#4004). "queue": it waits and goes when the answer is done. "interject": the
// answer stops where it is (what is written stays, marked interrupted) and the message goes at once; if a tool is running, the
// tool finishes first. Off by default: with "wait" the page does nothing, as before.
// PORT (fork, todo #queue-other-chats): what waits is no longer one page-level slot but the chat's own queue,
// kept on the record - several deep, and still there after a reload.
function park(p, own) {
  if (!parksWhileBusy()) return;
  // PORT (fork, todo #queue-other-chats): the waiting message lives on the chat record instead of in one
  // page-level slot, so several can wait, they survive a reload, and a chat you switch away from keeps its
  // own. The drawer's choice still decides WHETHER a second message parks at all ("wait" leaves Send off).
  if (own) { attachments = []; renderAttachments(); $("input").value = ""; autosize(); }
  queuePush(chat, p, settings.whileBusy);
  if (settings.whileBusy === "interject") requestCut();
  setBusy(!!busy);
}
function requestCut() {
  if (!busy || busy.cut) return;
  if ((busy.msg.tools || []).some((t) => t.state === "running")) { busy.cutAfterTool = true; return; }   // let the tool finish
  busy.cut = true;
  busy.controller.abort();
}
// the queue is drawn in the chat itself (queuedEl in renderChat), not in a bar above the box: several
// posts can wait, and each belongs to the conversation it will be sent into.
function renderPending() {}// the waiting message goes back into the message box (a chat switch or a new chat must not lose it)
// Nothing to release: a waiting post lives on its own chat's record now, so switching conversations
// keeps it where it belongs instead of dumping it into the box you just moved to.
function releasePending() {}// after an answer: an interrupted one sends an interjection, a finished one sends a queued message
// After an answer: the next queued post of THAT chat goes - a queue-mode post advances however the turn ended,
// because a server that died should not wedge the posts lined up behind it (the next one fails visibly
// instead of sitting there), while an interjection only makes sense if the turn was actually cut. Only if the
// chat has no turn running now, and a post that came back from the record (held) waits for a click.
function settlePending(turn, cut, finished) {
  if (!turn || !turn.chat) return;
  const q = turn.chat.queue || [];
  const i = q.findIndex((x) => !x.held && (x.mode !== "interject" || cut));
  if (i < 0) return;
  const [item] = q.splice(i, 1);
  chatStore.put(H.cleanChat(turn.chat));
  if (turn.chatId === chatId) renderChat();
  if (!turnIn(turn.chatId)) send(item);
}
// the message box (or a parked message, `payload`) becomes a user turn and a reply is asked for
async function send(payload) {
  // PORT (fork, HANDOFF item C3): the boot race.  The page is interactive as soon as renderEmptyChat() has
  // drawn, but chatId is still "" and chat is still null until start() has read the store.  A Send in that
  // window bound its turn to "" - rowOf() refuses a turn whose chat is not the one on screen, so the answer
  // never painted a row, and the question went into the `messages` array that openChats() was about to
  // replace, so the question itself was lost.  The turn waits for the boot it belongs to instead; the reader's
  // box is read after that, not before.  `booted` keeps the gate to that window only: once the page has
  // started, send() keeps the synchronous prefix it had (pollNow at 0 ms, case 63's poll pin).
  if (!booted) await bootReady;
  // PORT (fork, todo #edit-posts): resending from an EDITED post. The post is changed in place, everything
  // after it (the old answer and all later turns) is dropped, and a fresh turn is asked for - so the edited
  // post is the last user turn the model sees. A queued/parked payload has no `role`, which is how the two
  // are told apart.
  if (payload && payload.role) {
    if (turnIn(chatId)) return;
    const idx = messages.indexOf(payload);
    if (idx < 0) return;                             // it is no longer in this conversation
    messages.length = idx + 1;                       // drop the old answer and everything after it
    saveChat();
    return generateReply();
  }
  const own = !payload;
  const p = payload || {text: $("input").value.trim(), images: attachments.filter((a) => a.kind !== "file"),
                        files: attachments.filter((a) => a.kind === "file")};
  if (!p.text && !p.images.length && !p.files.length) return;
  if (panel) return;                                  // something is open above (an edit): finish it first
  if (busy) { park(p, own); return; }
  clearUndo();
  // PORT (fork, #tool-open-not-persisted): open/closed is display state for the turn being read, not a
  // property of the conversation. Cleared when a turn starts, so a block opened three chats ago does not
  // come back already expanded.
  for (const m of messages) for (const t of m.tools || []) delete t.open;
  const key = draftKey();                            // the chat's own id; read before the push so the draft is cleared on the chat this post came from
  messages.push({role: "user", text: p.text, images: p.images, files: p.files, time: Date.now()});
  if (own) {
    attachments = [];
    renderAttachments();
    $("input").value = "";
    store.set(key, "");                              // the text is in the conversation now; the draft is spent
    autosize();
  }
  // PORT (fork, item crash-recovers-last-turn): the question is on disk before the answer starts. Upstream
  // wrote the record when the turn ended, so a server that went away mid-answer took the question with it -
  // the reload came back to a chat with no record of ever asking.
  saveChat();
  return generateReply();
}
// #5508: Stop stays a plain stop. When it left thinking but no answer, the reply offers "Answer from this thinking": one new request,
// with thinking off, that hands the model what it worked out and asks for the answer only (history.js finishTurn).
const canFinishFromThinking = (m) => StrataHistory.canFinishFromThinking(messages, m, !!busy);
// The thinking the model already wrote has to come back in a form the prompt keeps.  Two things were making
// the continuation re-read the whole conversation, and the owner was right that a request which re-reads
// 500k tokens is worthless:
//   1. it sent reasoning_effort "none", and chat_template.jinja folds the effort into the SYSTEM message
//      ("Reasoning effort is set to xhigh..."), so the head of the prompt changed;
//   2. an assistant turn with no content is dropped by upstream's #843 filter in serve/frontend.py, so the
//      reasoning the engine had just generated was not in the new prompt at all.
// Prefix reuse is all-or-nothing (engine/src/q4lite/q4_serve.hpp: the new prompt must contain the whole
// resident state as a prefix, otherwise start = 0 and E.reset()), so either one re-reads everything.
// Measured against the real template (four candidate shapes): only an assistant turn carrying the reasoning
// in BOTH fields survives #843 and reproduces the resident bytes.  #843 itself is upstream's contract, with
// 11 tests pinning it - not ours to change.
const finishMessages = (m) => {
  const thought = m.reasoning || "";
  const asst = assistantMessages(m)[0];
  // A non-empty content is what keeps the turn from being dropped.  It is deliberately a single character
  // rather than the thinking again: everything after the resident prefix is read fresh, so duplicating a
  // 20,000-token thought to satisfy the filter would cost more than it saves.  The reasoning itself rides in
  // reasoning_content, which is where the template renders it and what makes the bytes match the resident ones.
  if (asst && thought && !String(asst.content || "").trim()) asst.content = "\u2026";
  return [...apiMessages(), asst, StrataHistory.finishTurn(thought)];
};
function finishFromThinking(m) {
  if (!canFinishFromThinking(m)) return;
  clearUndo();
  return generateReply({into: m});
}
// an answer for the messages as they are: the last one is a user turn (opts.into: the stopped reply to finish, see finishFromThinking)
// PORT (fork, item stream-goes-silent): how long a stream may say NOTHING at all before the turn is given up
// on. The server keeps a waiting request and a held-back tool argument alive with a keep-alive every
// KEEPALIVE_S (serve/server.py), so silence this long is a dead connection rather than a slow one.
// 60 s was shorter than this box's slowest HEALTHY silence, measured 2026-12-24 out of /api/requests and the
// engine log: 80.5 s to a first token, one request reading 11,565 new tokens in 42.7 s, a conversation park of
// 397,330 tokens taking 25.2 s, and an engine that has to be started taking 106-128 s before the stream begins
// at all. Two requests that day were disconnected before their first token, at 74.9 s and 17.5 s: the reader
// gave up mid-re-read, and the re-read it had already paid for went with it. 300 s is the same order as the
// server's own ENGINE_SILENCE_S (300), which is the honest ceiling - past it the server has ended the engine
// anyway. What raising it costs: a connection that really is dead holds the turn - and that chat's queue behind
// it - for up to 300 s instead of 60 before the row admits it; Stop still cuts it short at any point.
const TURN_QUIET_S = 300;

async function generateReply(opts = {}) {
  // the record holds pointers; the model needs the bytes (see hydrateAttachments)
  if (pendingAttachments(messages)) await hydrateAttachments(messages);
  const finishing = !!opts.into;
  const m = opts.into || {role: "assistant", text: "", reasoning: "", time: Date.now()};
  if (finishing) { delete m.stopped; delete m.meta; m.fromThinking = true; }
  else messages.push(m);
  renderChat();
  saveChat(chat, false);       // PORT (fork, item crash-recovers-last-turn): the answer's row exists in the
                               //                       record from the moment the turn starts, so a tab that
                               //                       dies mid-turn leaves the question AND the turn it was
                               //                       answering, and another tab can see both.
  const controller = new AbortController();
  // the turn carries the chat it belongs to; the row is looked up every frame rather than captured once,
  // because switching chats (or any renderChat) destroys the element this was painting into
  const turn = {controller, msg: m, cut: false, cutAfterTool: false, chatId, chat};
  m.turnStart = Date.now();
  turns.push(turn);
  busy = turn;
  setBusy(true);
  paintLive();
  pollNow();      // PORT (fork, todo #poll-on-enter): idle polling is 15 s, so the pill used to be able to read
                  // "Idle" for a quarter of a minute into a turn. The turn asks for its own poll. It goes
                  // through schedulePoll, so it cannot fork a second chain.
  // declared OUTSIDE the try: the row's bookkeeping after the catch reads them (the meta line, the last frame)
  let firstAt = null, thinkStart = null, usage = null, frame = 0;
  // Everything from here to the fetch is inside the same try as the fetch.  It used to start at the fetch, and
  // that gap is what bricked a chat: building the request (apiMessages over a record the page cannot read, the
  // tool list read back from GET /mcp, a store write on the way out) can throw, and a throw that lands after
  // turns.push but before the try left the turn in `turns` forever.  The owner, 2026-12-16, on the conversation
  // the context window had just refused: "I click Edit, then Submit, and nothing happens. The spinner shows up,
  // but the engine stays idle and the server logs nothing."  With the turn never retired, that chat's busy flag
  // never cleared, so every later Send parked in its queue unread and Edit->Submit returned in silence at
  // send()'s own `if (turnIn(chatId)) return;`.  The fork fixed this shape for a failed REQUEST
  // (legacy-fork ab592450b, "stops holding its queue hostage"); this is the preparation half of the same rule.
  let quiet = null;
  const armQuiet = () => { if (quiet) clearTimeout(quiet); quiet = setTimeout(fireQuiet, TURN_QUIET_S * 1000); };
  function fireQuiet() {
    // re-arm through armQuiet, which clears the id that just fired - otherwise a fired timer is still counted
    // as pending, and a turn that has been quiet through two tools looks like it has two timers watching it
    if ((m.tools || []).some((t) => t.state === "running" || t.state === "writing")) { armQuiet(); return; }
    // A silent STREAM is not a silent SERVER. While the server is reading this chat's pictures, waiting for the
    // engine's turn, prefilling, or running a tool, the turn's own socket carries nothing at all - measured here:
    // ten pictures at 7.5 s each, the first engine token at 285.8 s, and this watchdog ending the turn at 301.3 s.
    // The poll keeps the server's own state current, and three failed polls already end every turn with a reason
    // of their own, so a stale report cannot mask a dead server. Give up only when the server says it is idle.
    if (ACTIVE_STATES.includes((lastLive && lastLive.state) || "")) { armQuiet(); return; }
    quiet = null;
    turn.lost = m.lost = `the server said nothing for ${TURN_QUIET_S} s`;
    controller.abort();
  }
  const clearQuiet = () => { if (quiet) { clearTimeout(quiet); quiet = null; } };
  try {

  // The finishing request keeps the conversation's OWN thinking setting.  It used to send reasoning_effort
  // "none", and that re-read the whole conversation - the owner, 2026-12-16: "there's a button that says
  // 'Answer from this thinking' but when I press it, it re-reads. That's worthless!"  The reason is in the
  // chat template (serve/chat_template.jinja): reasoning_effort selects a `reasoning_instructions` sentence
  // that is folded into the SYSTEM message (xhigh/medium/low get different text, and off gets none).  The
  // system message is the first thing in the prompt, so changing the effort changes the head of the prompt,
  // and prefix reuse is append-only (engine/src/q4lite/q4_serve.hpp: common >= fed) - the common prefix
  // collapses to ~0 and every token is read again.  On a 500k-token chat that is four minutes to ask for the
  // answer alone.
  // Suppressing further thinking is the appended user turn's job - finishTurn already ends with "Do not
  // reason again." - not the effort flag's.
  const body = {model: health.model, messages: finishing ? finishMessages(m) : apiMessages(), stream: true,
                reasoning_effort: thinkingForFamily(settings.thinking)};
  if (!(settings.temperature > 0)) {
    body.temperature = 0;
  } else if (!samplingUntouched(settings)) {
    Object.assign(body, {temperature: +settings.temperature, top_p: +settings.top_p, top_k: +settings.top_k});
  }
  if (settings.seed) body.seed = +settings.seed;
  if (settings.max) body.max_tokens = +settings.max;
  if (finishing) {                                     // low and fixed: the answer is read off what was worked out (#5508)
    body.temperature = 0.2;
    delete body.top_p; delete body.top_k;
  }
  if (projectionLoaded()) body.experimental_speed_projection = !!settings.esp;
  if (settings.mcp !== false && mcpInfo.tools > 0) {
    body.strata_mcp = true;
    body.strata_mcp_args = true;                     // the arguments as they are written, not "(being written)"
    // the drawer's switch wins over the run config; "" sends no field at all, so the server's own default stands.
    // serve/server.py's mcp_keep_thinking() reads it, and assistantMessages() uses keepThinking() for the replay,
    // so both rebuilds of this turn agree on whether the round's thinking is in the prompt.
    if (settings.mcpthink) body.strata_mcp_thinking = settings.mcpthink === "keep";
  }   // this server may run MCP tools for it
  // the conversation has now sent with the current tool list, so it has paid any re-read the last switch
  // cost - the note under the switches goes quiet on its own rather than needing a clear button
  mcpPaid.set(chatId, mcpSignature());

  // PORT (fork, item stream-goes-silent): a connection that stops answering never resolves reader.read(), and
  // the chat waits behind a turn that cannot end - Stop cannot help, because the abort only fires when the read
  // comes back. A healthy stream is never silent: the server sends a keep-alive while a request waits its turn
  // and while a tool argument is held back, and tokens in between. So TURN_QUIET_S with no byte at all means
  // the connection is dead, and the turn has to be given up on with a reason the reader can act on. The one
  // normal silence is a tool the server is running: that re-arms the timer instead of ending the turn.
  // PORT (fork, item crash-recovers-last-turn): the record is written at the milestones, not only when the
  // answer ends, so a server that goes away mid-turn leaves a chat that can be resumed instead of one that
  // never asked. One write per milestone (the first token, each tool result), not one per chunk.
  const milestone = (force) => { if (force || !m._milestone) { m._milestone = true; saveChat(turn.chat, false); } };
  // Every frame has to account for the ones that were skipped: a deferral with no retry is how a finished
  // answer ends up with a stale row (see flushDeferredTurns)
  const paint = () => {
    frame = 0;
    const el = rowOf(m, turn.chat);
    if (!el) { deferPaint(m, turn.chat); return; }
    if (updateAssistant(el, m, true)) clearDeferredPaint(m); else deferPaint(m, turn.chat);
    scrollDown();
  };
    // Arm the watchdog BEFORE the request leaves, not only once the response starts. A connection that
    // never produces a response has no bytes to re-arm on, and the server can see the client go while the
    // page still waits (`http_status: null, outcome: disconnected`): with the timer armed after the
    // headers, that turn lived in `turns` forever, `busy` for that chat never cleared, and every later
    // Send parked on the record unread - a chat bricked by a socket, with the engine idle.
    armQuiet();
    const r = await fetch("v1/chat/completions", {method: "POST", headers: headers(true), body: JSON.stringify(body),
                                                   signal: controller.signal});
    if (!r.ok) {
      let msg = `HTTP ${r.status}`;
      try { msg = (await r.json()).error.message || msg; } catch (e) { /* not json */ }
      if (r.status === 401) msg = tr("toast.keyNeeded", "This server needs an API key: add it under About > Settings.") + " " + keyFrom();
      throw new Error(msg);
    }
    const reader = r.body.getReader(), dec = new TextDecoder();
    let buf = "";
    armQuiet();
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      armQuiet();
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
        if (j.error) throw new Error(j.error.message || tr("toast.engineError", "the engine reported an error"));
        if (j.usage) usage = j.usage;
        if (j.strata_mcp) {
          onTool(m, j.strata_mcp);
          if (j.strata_mcp.event === "result") milestone(true);   // a call that ran is on disk: re-asking cannot undo it
          // an interjection waited for a running tool: it has its result now, so the answer can stop
          // the TURN's flags, not the page's: with a turn per chat (#switch-while-running) `busy` follows
          // whichever chat is on screen, so a second chat's stream read the first one's interjection - and after
          // that turn ended, `busy` was null and this line threw inside the stream loop.
          if (turn.cutAfterTool && !turn.cut && !(m.tools || []).some((t) => t.state === "running")) { turn.cut = true; controller.abort(); }
        }
        const d = (j.choices && j.choices[0] && j.choices[0].delta) || {};
        const lastTool = m.tools && m.tools.length ? m.tools[m.tools.length - 1] : null;   // a new round after a tool
        if (d.reasoning_content) {
          // PORT (fork, item crash-recovers-last-turn): the first token is a milestone worth writing down: from
          // here the record carries what the model has actually said, not just the question.
          if (!firstAt) firstAt = performance.now();
          if (!m._firstTok) m._firstTok = Date.now();   // the tok/s clock starts at the first token, not at send
          if (!thinkStart) thinkStart = performance.now();
          if (m._thinkAt == null) m._thinkAt = performance.now();   // #think-per-round: this run began here
          if (lastTool && m.reasoning && lastTool.rat === m.reasoning.length) m.reasoning += "\n\n";
          // PORT (fork, todo #think-per-round): a thinking run starts here, so remember how much answer text
          // already existed when it did - that is what tells a later paint the thought is over as soon as the
          // model writes again (thinkRuns' tstart). roundCuts(m).length is the index of the run this chunk
          // begins: 0 with no calls yet, one past the last call's round after one. (The run that begins AFTER a
          // call is stamped in onTool(), as the call arrives; this is the run before the first.) Display only:
          // m.rts holds numbers, never text, so the replay and the engine's prefix are untouched - case 46 of
          // serve/test_chat_sidebar.js keeps that promise. Without the stamp "Show thinking: live" has nothing
          // to fold a plain answer on, and the thought stays open across the whole of it.
          if (!m.reasoning || (lastTool && lastTool.rat === m.reasoning.length))
            (m.rts = m.rts || [])[roundCuts(m).length] = (m.text || "").length;
          m.reasoning += d.reasoning_content;
          milestone();          // once, at the first text: the record now has what the model actually said
        }
        if (d.content) {
          if (!firstAt) firstAt = performance.now();
          if (!m._firstTok) m._firstTok = Date.now();
          if (thinkStart && m.thinkSecs == null) m.thinkSecs = (performance.now() - thinkStart) / 1000;
          if (lastTool && m.text && lastTool.at === m.text.length) m.text += "\n\n";
          m.text += d.content;
          milestone();
        }
        if (!frame) frame = requestAnimationFrame(paint);
      }
    }
  } catch (e) {
    clearQuiet();
    if (e.name === "AbortError") {
      // a silence we gave up on, or a server that stopped answering, is not a Stop the reader pressed - and the
      // chat should say which happened (turn.lost is set by loseTurns, m.lost by the quiet timer)
      const why = turn.lost || m.lost;
      if (why) m.error = why; else m.stopped = true;
    }
    else { m.error = e.message || String(e); toast("error", tr("toast.requestFailed", "The request failed"), m.error, 6000); }
  }
  // From here on is bookkeeping for the row.  It runs inside a try whose finally ALWAYS retires the turn: the
  // meta line, the tool states and the debug dump can each throw on an odd record, and a throw anywhere in here
  // used to leave the turn in `turns` - the chat's spinner forever, and every later Send parked behind it.
  let cut;
  try {
  cut = turn.cut;               // this turn's own flag, for the same reason: `busy` may belong to another
  //                                     chat by now, or be null because this one already ended
  if (cut) m.interrupted = true;
  if (thinkStart && m.thinkSecs == null) m.thinkSecs = (performance.now() - thinkStart) / 1000;
  if (usage) m.usage = usage;         // kept on the message (and so in the record) so the fill survives a reload
  const n = usage ? usage.completion_tokens : null;
  const ended = cut ? tr("chat.interruptedLower", "interrupted") : tr("chat.stoppedLower", "stopped");
  if (n && firstAt) {
    const secs = (performance.now() - firstAt) / 1000;
    m.meta = tr("chat.tokens", {one: "{n} token", other: "{n} tokens"}, {n: fmt(n), count: n}) + (secs > 0.25 ? ` · ${fmt(n / secs, 1)} tok/s` : "") + (m.stopped ? ` · ${ended}` : "") +
             (projectionLoaded() ? (settings.esp ? ` · ${tr("chat.projectionOn", "projection on")}` : ` · ${tr("chat.projectionOff", "projection off")}`) : "");
  } else if (m.stopped) {
    // PORT (fork, todo #edit-posts): a stopped turn never gets a usage chunk, which collapsed the meta row to
    // just "Stopped" - the tokens you had watched arriving disappeared the moment you pressed Stop. Keep the
    // held live figures instead, and put them on the message as usage so the context fill survives too.
    const n = (lastLive && lastLive.generated) || 0, prompt = (lastLive && lastLive.prompt_tokens) || 0;
    const secs = m.turnStart ? (Date.now() - m.turnStart) / 1000 : 0;
    m.meta = `${cut ? tr("chat.interrupted", "Interrupted") : tr("chat.stopped", "Stopped")}`
           + ` · ${tr("chat.tokens", {one: "{n} token", other: "{n} tokens"}, {n: fmt(n), count: n})}`
           + (secs > 0.25 ? ` · ${fmt(n / secs, 1)} tok/s` : "");
    if (prompt) m.usage = {prompt_tokens: prompt, completion_tokens: n,
                           prompt_tokens_details: {cached_tokens: (lastLive.reused || 0)}};
  }
  for (const t of m.tools || []) if (t.state === "writing" || t.state === "running") { t.state = "skipped"; t.ms = null; }
  const ran = (m.tools || []).filter((t) => t.state === "done" || t.state === "error").length;
  if (ran) m.meta = `${m.meta ? `${m.meta} · ` : ""}${tr("chat.toolCalls", {one: "{n} tool call", other: "{n} tool calls"}, {n: ran})}`;
  if (m.limit) m.meta = `${m.meta || ""} · ${tr("chat.toolLimit", "stopped at the limit of {n} tool rounds (mcp.max_rounds)", {n: m.limit})}`;
  if (m.fromThinking) m.meta = `${m.meta ? `${m.meta} · ` : ""}${tr("chat.fromStoppedThinking", "answer from the stopped thinking")}`;
  } finally {
    // the turn is over: retire it, and let `busy` follow whichever chat is on screen now (it may not be this
    // one).  In the FINALLY, so it happens even when the bookkeeping above threw: a turn left in `turns` keeps
    // its chat spinning forever, parks every later Send in its queue, and makes Edit->Submit return in silence.
    turns.splice(turns.indexOf(turn), 1);
    rebindBusy();
    setBusy(!!busy);
  }
  paintLive();
  if (frame) cancelAnimationFrame(frame);
  if (store.get("debugfold", false) === true) {
    for (const r of thinkRuns(m)) {
      foldTrace(`END OF TURN - thinking ${r.i}`,
                `open=${thinkWant(m, r, !!(busy && busy.msg === m))}  ` +
                `click=${m._thinkOpen && m._thinkOpen[r.i]} live=${thinkLiveRun(m, r, !!(busy && busy.msg === m))} ` +
                `busy=${!!(busy && busy.msg === m)} show=${settings.show} blocks=${thinkRuns(m).length}`);
    }
  }
  const fin = rowOf(m, turn.chat);
  // the turn's last chance at a frame: if this one is deferred it MUST be re-armed, because nothing else is
  // ever going to schedule it
  if (fin) { if (!updateAssistant(fin, m, false)) deferPaint(m, turn.chat); } else deferPaint(m, turn.chat);
  // PORT (fork, todo #chat-state-marker): a reply that landed in a conversation you are NOT looking at is
  // worth a mark, and it rides on the record so a reload still knows. Set before setBusy(), which is what
  // redraws the list.
  if (turn.chat && turn.chatId !== chatId) turn.chat.unread = true;
  saveChat(turn.chat, false);                  // the chat the TURN belongs to, not whichever is on screen;
  //                                     the turn does not move it in the list - sending did that
  // PORT (fork): the cost note under the MCP switches is a promise about THIS conversation's next message, and
  // the turn just ended IS that message. Repaint the card so the note goes quiet when it is paid, rather than
  // going on warning at whoever switches until the next poll happens to redraw it.
  if (turn.chatId === chatId) renderMcp();
  scrollDown();
  settlePending(turn, cut, !m.stopped && !m.error);
}

$("composer").onsubmit = (e) => { e.preventDefault(); send(); };
// PORT (fork, todo #queue-other-chats): Stop belongs to the chat you are looking at - it aborts that chat's
// turn AND holds the posts waiting behind it, so a conversation you stopped does not fire a queued message
// the moment the abort lands. Another chat's turn and queue are untouched.
$("stop-btn").onclick = () => {
  if (busy) busy.controller.abort();
  let held = 0;
  for (const q of ((chat && chat.queue) || [])) if (!q.held) { q.held = true; held++; }
  if (held) { chatStore.put(H.cleanChat(chat)); renderChat(); renderSidebar(); }
};
const composerIme = StrataIme.watch($("input"));    // the Enter that commits an IME conversion does not send (#5071; Safari)
$("input").addEventListener("keydown", (e) => {
  if (composerIme(e)) return;
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
});
function autosize() { const t = $("input"); t.style.height = "auto"; t.style.height = `${Math.min(t.scrollHeight, innerHeight * 0.4)}px`; }
// PORT (fork, todo #per-chat-drafts): the composer keeps what you typed - per conversation across a switch,
// and across a reload.  Every draft is keyed by its own chat's id, a blank chat included: the list can hold
// more than one blank chat now (chats-ui.js, startChat, 2026-12-24), and the old shared "blank" key made the
// text typed in one appear inside the other.  That key is still read ONCE, so a draft written before this
// change lands in the blank chat the page opens on rather than vanishing; then it is retired.
const draftKeyOf = (id) => "draft." + id;
const draftKey = () => draftKeyOf(chatId);
const LEGACY_BLANK_DRAFT = "draft.blank";
function saveDraft() {
  const v = $("input").value;
  store.set(draftKey(), v);
  // A blank chat earns its record the moment it holds text, and only then: its id is stable from that point,
  // which is what makes the draft above findable after a reload.  (The shared "blank" key this replaces was
  // the old way to survive the reload, and it made two blank chats share one composer - case 171.)
  // One write per chat, not one per keystroke; `moved=false` because a list kept in send order must not jump
  // when someone starts typing and stops.
  if (v && listOn && !messages.length && !chat._drafted) { chat._drafted = true; saveChat(chat, false); }
}
function loadDraft() {
  let t = store.get(draftKey(), "");
  if (!t && !messages.length && String(store.get(LEGACY_BLANK_DRAFT, "")).trim()) {
    t = store.get(LEGACY_BLANK_DRAFT, "");
    store.set(LEGACY_BLANK_DRAFT, "");              // claimed by the chat that read it; the next blank starts empty
  }
  if ($("input").value !== t) { $("input").value = t; autosize(); }
}
$("input").addEventListener("input", () => { autosize(); saveDraft(); });

// Upstream's single-chat mode only: with the saved-chats list on this button is hidden (chats-ui.js:290) and
// the list's own New chat owns the job, so this path is the one left when the list is off.
$("new-btn").onclick = () => {
  if (busy) { stillWriting(); return; }
  if (panel) { closePanel(); }
  clearUndo();
  releasePending();
  if (!messages.length) return;
  const backup = messages;
  messages = [];
  saveChat();
  renderChat();
  toast("info", tr("chat.newToast", "New chat"), tr("chat.clearedToast", "The last one was cleared."), 6000, {label: tr("undo", "Undo"), run: () => {
    if (busy || messages.length) return;                         // a new question since: the cleared chat is not put back over it
    messages = backup; saveChat(); renderChat();
  }});
};
// the three ways into the picker: export (Markdown or JSONL, zipped or not), import, and delete
$("chats-export").onclick = () => openChatPicker({
  verb: tr("picker.export", "Export"), list: chats,
  toggles: [{id: "jsonl", label: tr("picker.asJsonl", "JSONL (OpenAI messages, with the Strata sidecar)"), def: true},
            // zipped by default (the owner, 2026-12-10): one file per conversation is what a folder of chats
            // looks like on disk, and unpacking one .jsonl by hand to read it is work nobody wants.
            {id: "zip", label: tr("picker.asZip", "Zip (one file per conversation)"), def: true}],
  onRun: (sel, tog) => {
    if (!sel.length) { toast("info", tr("export.nothing", "Nothing to save yet")); return; }
    if (tog.get("jsonl")) exportChatsJsonl(sel, tog.get("zip"));
    else for (const c of sel) exportChatMd(c);
  },
});
$("chats-import").onclick = () => $("chats-import-file").click();
$("chats-import-file").addEventListener("change", (e) => { importChats(e.target.files); e.target.value = ""; });
$("chats-delete").onclick = () => openChatPicker({
  verb: tr("picker.delete", "Delete"), danger: true, list: chats,
  onRun: (sel) => {
    if (!sel.length) return;
    if (!confirm(tr("picker.deleteConfirm", "Delete {n} conversation(s)? This cannot be undone.", {n: sel.length}))) return;
    for (const c of sel) {
      const i = chats.indexOf(c);
      if (i >= 0) chats.splice(i, 1);
      chatStore.remove(c.id);
    }
    if (sel.some((c) => c.id === chatId)) { const next = chats[0] || newChat(); chats.push(next); showChat(next); }
    renderSidebar();
  },
});

$("export-btn").onclick = () => {
  if (!messages.length) { toast("info", tr("export.nothing", "Nothing to save yet")); return; }
  // one builder for the file: the row menu's Export and this button cannot drift into two different formats
  downloadBlob(new Blob([chatMarkdown({messages})], {type: "text/markdown"}),
    `strata-chat-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.md`);
};

// pictures and text files: the attach button, dropping them on the chat, or pasting a picture (issue #30)
const TEXT_EXT = /\.(txt|md|markdown|rst|tex|py|pyi|ipynb|js|mjs|cjs|ts|tsx|jsx|vue|svelte|json|jsonl|csv|tsv|log|ya?ml|toml|ini|cfg|conf|env|xml|html?|css|scss|less|c|cc|cpp|cxx|h|hh|hpp|cu|cuh|rs|go|java|kt|kts|swift|rb|php|pl|lua|r|jl|scala|sql|sh|bash|zsh|fish|ps1|psm1|bat|cmd|diff|patch|gradle|cmake|mk|dockerfile|gitignore|proto|graphql)$/i;
const MAX_TEXT_FILE = 512 * 1024;
function isTextFile(f) {
  return f.type.startsWith("text/") || /json|xml|javascript|yaml|toml|x-sh|x-python/.test(f.type) ||
         TEXT_EXT.test(f.name) || /(^|[\\/])(makefile|dockerfile|readme|license)$/i.test(f.name);
}
// a small preview kept next to the name: the full data URL would fill the browser's store, the thumbnail does not. The rule is in
// history.js (StrataHistory.makeThumb, #5998 review): it never rejects and nothing waits for it, so a picture the browser cannot draw keeps its original.
const thumbDeps = {makeImage: () => new Image(), makeCanvas: () => document.createElement("canvas")};

// The one gate for attachments (case 130's paste path goes through it too).  The composer's list by default;
// the edit box passes its own list and container, so "attach another file" works inside an edit as well.
function addFiles(files, list = attachments, box = null) {
  const paint = () => renderAttachments(list, box || $("attachments"));
  for (const f of files) {
    if (f.type.startsWith("image/")) {
      if (!health.images) { toast("warn", tr("file.picturesOff", "Pictures are off"), tr("file.picturesOffText", "This model can't read pictures. You can still attach text files.")); continue; }
      if (f.size > 20e6) { toast("warn", tr("file.pictureBig", "Picture too large"), tr("file.pictureBigText", "{name} is over 20 MB.", {name: f.name})); continue; }
      const r = new FileReader();
      r.onload = () => {
        const url = r.result;
        // the original goes in at once; the preview is added to the same entry when it is ready (a message sent before that keeps none)
        const entry = {kind: "image", name: f.name || tr("file.pasted", "pasted image"), url};
        // PORT (fork, todo #store-full-attachments): the bytes go to the attachment database once, and the
        // message keeps only the pointer - so the record stays small and the original is still there to look
        // at. keep() is synchronous (the key) and its write is not, which is why the viewer resolves rather
        // than assumes.
        entry.att = attStore.keep(url, {name: entry.name, mime: (url.match(/^data:([^;]+)/) || [])[1] || f.type});
        list.push(entry);
        paint();
        StrataHistory.makeThumb(url, thumbDeps).then((thumb) => { if (thumb) entry.thumb = thumb; });
      };
      r.readAsDataURL(f);
      continue;
    }
    if (!isTextFile(f)) { toast("warn", tr("file.notText", "Not a text file"), health.images ? tr("file.notTextPictures", "{name}: attach text files (code, notes, logs, data) or pictures.", {name: f.name})
                                                              : tr("file.notTextOnly", "{name}: attach text files (code, notes, logs, data).", {name: f.name})); continue; }
    if (f.size > MAX_TEXT_FILE) { toast("warn", tr("file.big", "File too large"), tr("file.bigText", "{name} is over 512 KB.", {name: f.name})); continue; }
    const r = new FileReader();
    r.onload = () => {
      const text = String(r.result);
      if (text.includes("\u0000")) { toast("warn", tr("file.notText", "Not a text file"), tr("file.binaryText", "{name} looks like a binary file.", {name: f.name})); return; }
      const entry = {kind: "file", name: f.name, text};
      entry.att = attStore.keep(text, {name: f.name, mime: "text/plain"});      // todo #store-full-attachments
      list.push(entry);
      paint();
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
// The composer's list by default; the edit box (todo #edit-posts, case 63) passes its own list and container
// so a post's attachments can be removed or added without touching what is waiting to be sent.
// Put a text attachment's contents into the box instead: the paste rule sends a wall of text to a file, and
// the reader may disagree.  Files only - a picture chip has no text to move.  `ta` is the box it lands in, so
// an edit box converts into the post being edited rather than into the composer.
function attachAsText(a, list, box, ta) {
  const at = list.indexOf(a);
  if (at < 0 || typeof a.text !== "string") return;
  ta.value = (ta.value.trim() ? ta.value.replace(/\s+$/, "") + "\n\n" : "") + a.text;
  list.splice(at, 1);
  renderAttachments(list, box, ta);
  autosize();
  if (ta === $("input")) $("input").focus();
}
function renderAttachments(list = attachments, box = $("attachments"), ta = $("input")) {
  box.hidden = !list.length;
  box.innerHTML = "";
  list.forEach((a, i) => {
    const c = document.createElement("span");
    c.className = "chip";
    c.innerHTML = icon(a.kind === "file" ? "attach" : "image", "st-icon st-icon--sm");
    c.append(a.name);
    c.title = tr("att.view", "View"); c.style.cursor = "pointer";
    // the chip body opens the viewer - what is about to be sent should be readable before it is.  The Remove
    // button lives inside the chip, so a click that reaches here from that button is not a click on the chip.
    c.onclick = (e) => { if (e && e.target && e.target.closest && e.target.closest("button")) return; openViewer(a); };
    if (a.kind === "file" && typeof a.text === "string") {
      const asText = document.createElement("button");
      asText.type = "button"; asText.className = "st-btn st-btn--icon";
      asText.setAttribute("aria-label", tr("file.asText", "Use as text"));
      asText.title = tr("file.asTextTitle", "Move this into the message as plain text");
      asText.innerHTML = icon("edit");
      asText.onclick = () => attachAsText(a, list, box, ta);
      c.appendChild(asText);
    }
    const x = document.createElement("button");
    x.type = "button"; x.className = "st-btn st-btn--icon"; x.setAttribute("aria-label", tr("file.remove", "Remove"));
    x.innerHTML = icon("trash");
    x.onclick = () => { list.splice(i, 1); renderAttachments(list, box, ta); };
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
// A large paste goes in as an attachment, not into the box.  The owner, 2026-12-10: pasting more than a few
// hundred words freezes the page on both stacks.  I could not reproduce that headlessly, so this is the
// mitigation they asked for rather than the diagnosis - and it is the right shape anyway: a wall of text in a
// textarea that autosizes on every input is a layout cost, and the model reads an attached file as a fenced
// block either way.  Small pastes keep behaving like typing.
function pasteAttachLimit() {
  const n = Number(settings.pasteAttach);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : DEFAULTS.pasteAttach;   // 0 means never attach
}
function attachPastedText(text) {
  const entry = {kind: "file", name: "pasted-text.txt", text};
  entry.att = attStore.keep(text, {name: entry.name, mime: "text/plain"});
  attachments.push(entry);
  renderAttachments(); autosize();
  toast("info", tr("file.pastedBig", "Pasted text attached"),
        tr("file.pastedBigText", "{n} characters went in as a file instead of into the box. Send it with your question, or remove it above.",
           {n: text.length}), 6000);
}
$("input").addEventListener("paste", (e) => {
  // PORT (fork, item paste-a-file): anything the clipboard carries as a FILE is an attachment. Upstream took
  // image/* only, and only while health.images happened to be true - so a text file copied from the file
  // manager did nothing at all, and a picture did nothing in a tab whose health had gone stale. addFiles() is
  // the one gate: it knows what this model can take, and says so out loud when it cannot.
  const cd = e.clipboardData || {};
  const files = [...(cd.files || [])];
  if (files.length) { e.preventDefault(); addFiles(files); return; }
  const text = typeof cd.getData === "function" ? cd.getData("text/plain") : "";
  const limit = pasteAttachLimit();
  if (limit > 0 && text.length > limit) { e.preventDefault(); attachPastedText(text); }
});

// ------------------------------------------------------------------ the chat settings drawer
function openDrawer(open) {
  $("drawer").dataset.open = String(open);
  $("drawer").setAttribute("aria-hidden", String(!open));
  $("scrim").hidden = !open;
  if (open) { loadDrawer(); loadShared(); loadMcp(); }
}
const checked = (id) => $(id).getAttribute("aria-checked") === "true";
const segValue = (id) => { const b = [...$(id).children].find((x) => x.getAttribute("aria-checked") === "true"); return b ? b.dataset.v : null; };
function loadDrawer(s = settings) {
  syncThinkingUI();
  const curThink = thinkingForFamily(s.thinking);
  for (const b of $("s-thinking").children) b.setAttribute("aria-checked", String(b.dataset.v === curThink));
  $("s-temp").value = s.temperature; $("s-topp").value = s.top_p; $("s-topk").value = s.top_k;
  $("s-max").value = s.max; $("s-seed").value = s.seed;
  $("s-math").setAttribute("aria-checked", String(!!s.math));
  $("s-mdtheirs").setAttribute("aria-checked", String(s.mdtheirs !== false));
  $("s-mdmine").setAttribute("aria-checked", String(!!s.mdmine));
  for (const b of $("s-show").children) b.setAttribute("aria-checked", String(b.dataset.v === s.show));
  $("o-show").textContent = {folded: tr("drawer.showFolded", "Folded"), live: tr("drawer.showLive", "Fold when done"),
                              always: tr("drawer.showAlways", "Always")}[s.show] || "";
  $("s-esp").setAttribute("aria-checked", String(s.esp !== false));
  $("esp-row").hidden = !projectionLoaded();
  $("s-mcp").setAttribute("aria-checked", String(s.mcp !== false));
  // "" (as the server) is one of the three buttons, so an absent/undefined setting reads as it
  for (const b of $("s-mcpthink").children) b.setAttribute("aria-checked", String(b.dataset.v === (s.mcpthink || "")));
  $("s-share").setAttribute("aria-checked", String(sharedOn));
  $("s-list").setAttribute("aria-checked", String(!!s.chatList));
  $("s-edit").setAttribute("aria-checked", String(!!s.chatEdit));
  // a browser that saved settings before this switch existed gets the default rather than 0 (which would
  // silently disable the behaviour)
  $("s-paste").value = Number.isFinite(+s.pasteAttach) && s.pasteAttach !== "" && s.pasteAttach != null
    ? Math.max(0, Math.round(+s.pasteAttach)) : DEFAULTS.pasteAttach;
  for (const b of $("s-busy").children) b.setAttribute("aria-checked", String(b.dataset.v === (s.whileBusy || "wait")));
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
  $("o-temp").textContent = t === 0 ? tr("drawer.greedy", "0 · greedy") : t.toFixed(2);
  $("o-topp").textContent = (+$("s-topp").value).toFixed(2);
  $("o-topk").textContent = $("s-topk").value;
  const sel = segValue("s-thinking");
  $("o-thinking").textContent = sel ? {none: tr("drawer.thinkNone", "answers right away"), low: tr("drawer.thinkLow", "short"),
    medium: tr("drawer.thinkMedium", "medium"), high: tr("drawer.thinkHigh", "thorough (default)"),
    max: tr("drawer.thinkMax", "maximum")}[sel] : "";
  const busyMode = segValue("s-busy");
  $("o-busy").textContent = {wait: tr("drawer.busyWaitNote", "Send is off until the answer is done, as before."),
    queue: tr("drawer.busyQueueNote", "Your message waits and goes as soon as the answer is done."),
    interject: tr("drawer.busyInterjectNote", "The answer stops where it is (what is written stays) and your message goes at once. A tool that is running finishes first.")}[busyMode] || "";
  // "As the server" is a choice whose answer the control cannot show, so the answer goes here: what this server's
  // run config has.  It is the figure the owner needs when a chat stops fitting in the window.
  const kt = segValue("s-mcpthink") || "";
  $("o-mcpthink").textContent = kt ? ""
    : mcpInfo.keep_round_thinking === true ? tr("drawer.mcpThinkAtServer", "the server's own setting: kept")
    : tr("drawer.mcpThinkOffServer", "the server's own setting: dropped");
  for (const id of ["s-topp", "s-topk"]) $(id).disabled = t === 0;
}
for (const b of $("s-thinking").children) b.onclick = () => { for (const x of $("s-thinking").children) x.setAttribute("aria-checked", String(x === b)); outputs(); };
for (const b of $("s-show").children) b.onclick = () => { for (const x of $("s-show").children) x.setAttribute("aria-checked", String(x === b)); outputs(); };
for (const b of $("s-busy").children) b.onclick = () => { for (const x of $("s-busy").children) x.setAttribute("aria-checked", String(x === b)); outputs(); };
// the round-thinking switch: three choices, and the answer for "As the server" is printed by outputs()
for (const b of $("s-mcpthink").children) b.onclick = () => { for (const x of $("s-mcpthink").children) x.setAttribute("aria-checked", String(x === b)); outputs(); };
for (const id of ["s-temp", "s-topp", "s-topk"]) $(id).oninput = outputs;
// the list of switches that flip on click.  Both markdown switches were missing from it - clicking them did
// nothing at all, because nothing was wired (the owner, 2026-12-10).  Anything added to the drawer has to be
// in this list or in the segmented-control lines above.
for (const id of ["s-math", "s-mdtheirs", "s-mdmine", "s-show", "s-esp", "s-mcp", "s-share", "s-list", "s-edit"]) {
  $(id).onclick = () => $(id).setAttribute("aria-checked", String($(id).getAttribute("aria-checked") !== "true"));
}
$("s-reset").onclick = () => loadDrawer(DEFAULTS);
// PORT (fork, todo #drawer-discard-warn): only Apply writes, so the X, the scrim and Escape used to throw
// away moved switches in silence. One reader for what the panel currently holds, shared by Apply and the
// dirty check, so the two cannot drift apart.
function drawerSettings() {
  const locked = !!busy || !!panel;
  return {thinking: segValue("s-thinking") || "high", temperature: +$("s-temp").value, top_p: +$("s-topp").value,
          top_k: +$("s-topk").value, max: $("s-max").value.trim(), seed: $("s-seed").value.trim(),
          math: checked("s-math"), show: segValue("s-show") || "live", esp: checked("s-esp"), mcp: checked("s-mcp"),
          mdtheirs: checked("s-mdtheirs"), mdmine: checked("s-mdmine"),
          chatList: locked ? !!settings.chatList : checked("s-list"),
          chatEdit: locked ? !!settings.chatEdit : checked("s-edit"),
          whileBusy: segValue("s-busy") || "wait",
          mcpthink: segValue("s-mcpthink") || "",
          pasteAttach: Math.max(0, Math.round(Number($("s-paste").value)) || 0)};
}
// Only keys the drawer actually manages are compared: a key in DEFAULTS that this panel has no control for
// would never differ, and a key the drawer does not manage must not reach here (LESSONS.md).
function drawerDirty() {
  const d = drawerSettings();
  if (Object.keys(DEFAULTS).some((k) => k in d && String(d[k]) !== String(settings[k]))) return true;
  return (checked("s-share")) !== sharedOn;      // it decides what Apply sends the server; until Apply it is worth nothing
}
function closeDrawer() {
  if (drawerDirty() && !confirm(tr("drawer.discard", "Discard the changes in this panel?\n\nThey take effect only when you press Apply, so closing now leaves them unsaved."))) return;
  openDrawer(false);
}
$("s-apply").onclick = async () => {
  const prev = settings;
  // the list and the edit controls change the messages on the screen: not while an answer is written or something is open
  // Merge, not replace.  drawerSettings() returns only the keys the drawer manages, so assigning it wholesale
  // dropped every other setting - which the drawer's dirty check already knows about ("a key in DEFAULTS that
  // this panel has no control for would never differ") but the write did not.  The conversation width is a
  // Settings-page control, so applying ANY drawer change silently reset it to the default (case 156).
  settings = {...settings, ...drawerSettings()};
  store.set("sampling", settings);
  StrataMath.reset();                                  // math on or off: every answer is drawn again
  if (settings.chatList !== !!prev.chatList) await setChatList(settings.chatList, true);
  if (settings.chatEdit !== !!prev.chatEdit) { clearUndo(); syncActions(); }
  // (upstream used to dump a parked message back into the box when the mode went to "wait"; a waiting post
  // now lives on its chat's record, where it stays until it fires or the reader cancels it) back to the box
  setBusy(!!busy);
  for (const el of $("chat").querySelectorAll(".st-msg--assistant")) {
    const m = messages[+el.dataset.i];
    updateAssistant(el, m, !!busy && busy.msg === m);  // the element send() holds stays the same while an answer streams
  }
  // a user bubble is built once rather than re-painted per frame, so changing how MY messages are formatted
  // needs a full redraw - and only when a redraw is allowed to happen with nothing in flight
  if ((settings.mdmine !== prev.mdmine || settings.mdtheirs !== prev.mdtheirs) && !busy && !panel) renderChat();
  const share = checked("s-share");
  openDrawer(false);
  if (share || sharedOn) {
    try {
      await saveShared(share, settings);
      toast("success", tr("drawer.saved", "Chat settings saved"), share ? tr("drawer.savedShared", "Other apps (omp, API clients) use these settings from their next request.")
                                                                         : tr("drawer.savedOwn", "Other apps use their own settings again."));
    } catch (e) {
      toast("error", tr("drawer.savedHere", "Saved here, but not for other apps"), e.message, 6000);
    }
    return;
  }
  toast("success", tr("drawer.saved", "Chat settings saved"), settings.temperature === 0 ? tr("drawer.savedGreedy", "Greedy: the same question gives the same answer.") : "");
};
$("sampling-btn").onclick = () => openDrawer(true);
// PORT (fork, #drawer-discard-warn): every way out of the panel except Apply asks first. Apply closes
// directly above, because by then the changes are not unsaved.
$("drawer-close").onclick = () => closeDrawer();
$("scrim").onclick = () => closeDrawer();
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && $("drawer").dataset.open === "true") closeDrawer(); });

// ------------------------------------------------------------------ language (serve/web/i18n.js)
// The user's own choice, kept in this browser: English until they pick another. /?lang=de shows one for this visit only.
const urlLang = new URLSearchParams(location.search).get("lang");
$("lang").innerHTML = StrataI18n.LANGUAGES.map(([code, name]) => `<option value="${esc(code)}">${esc(name)}</option>`).join("");
function showLanguage() {
  $("lang").value = StrataI18n.lang;
  renderEmptyChat();
  setSidebar(sidebarOpen, false);
  outputs();
  renderChat();
  setBusy(!!busy);
  if (lastMetrics) render(lastMetrics);
}
$("lang").onchange = async () => {
  store.set("lang", $("lang").value);
  await StrataI18n.setLanguage($("lang").value);
  showLanguage();
};

// ------------------------------------------------------------------ start
async function start() {
  await StrataI18n.setLanguage(urlLang || store.get("lang", "en"));
  $("lang").value = StrataI18n.lang;
  renderEmptyChat();
  initChats();
  // PORT (fork, todo #system-prompt): a chat's system prompt is resolved ONCE, when the chat is created, from
  // the model name and window size this server reports - so /health has to be read before the first chat
  // exists, or every new chat freezes "unknown" into the words it will be read with for its whole life.
  await loadHealth();
  if (settings.chatList) await setChatList(true, false);       // the saved-chats list is read before the first draw
  setBusy(false);
  renderChat();
  // /?q=... fills the question in and focuses the box; it is never sent from the address (#4221): any page can link here,
  // and a send would go out with the API key and the MCP tools saved in this browser. The person presses Send.
  const startQuestion = new URLSearchParams(location.search).get("q");
  if (startQuestion) {
    history.replaceState(null, "", location.pathname + location.hash);
    $("input").value = startQuestion;
    autosize();
  }
  loadMcp();
  renderSysCard();
  showTab(location.hash.slice(1) || "chat");
  if (startQuestion && tab === "chat") $("input").focus();
  poll();
  requestAnimationFrame(fitHeader);
}
// The boot promise, kept: a Send that lands before the store read has answered waits for it rather than
// starting a turn that belongs to no chat yet (send(), harness case 151).  The catch is deliberate - if the
// boot itself fails, the gate must open and let the page try to answer, not lock every Send forever.
let booted = false;
const bootReady = start().catch(() => {}).then(() => { booted = true; });

// PORT (fork, item offline-web-assets): the worker that keeps the page's own scripts and icons after the
// server goes away. Relative to the page, and served at the root (serve/server.py), so its scope is "/" and it
// can actually control this document; a worker under /web/ could not. Only in a secure context - a LAN address
// over http is not one - and a failure is silent, because a page that cannot register a worker is still a page.
if (window.isSecureContext && "serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js", {scope: "./"}).catch(() => {});
}

// PORT (fork, item page-errors-reach-the-reader): a page that fails quietly is undebuggable. The owner's report
// said a chat went blank and nothing on the path threw a name anyone could read - so an uncaught error now
// reaches the reader, once, instead of only the console. Once, because a broken handler can throw on every
// frame and a wall of identical toasts is worse than the silence it replaces.
let lastPageError = null;
window.addEventListener("error", (e) => {
  const what = `${e.message || "an error on the page"} (${e.filename || "?"}:${e.lineno || "?"})`;
  if (what === lastPageError) return;
  lastPageError = what;
  toast("error", tr("page.failed", "Something on the page failed"), what, 8000);
});

// ------------------------------------------------------------------ images (POST /v1/images/generations)
$("img-form").onsubmit = async (ev) => {
  ev.preventDefault();
  const prompt = $("img-prompt").value.trim();
  if (!prompt) return;
  const body = {prompt, size: $("img-size").value, response_format: "b64_json"};
  if ($("img-seed").value !== "") body.seed = Number($("img-seed").value);
  imageBusy = true;
  $("img-go").disabled = true;
  paintLive();
  const t0 = performance.now();
  $("img-hint").textContent = "Generating\u2026 (a minute or more on a small GPU)";
  try {
    const r = await fetch("v1/images/generations", {method: "POST", headers: headers(true), body: JSON.stringify(body)});
    const j = await r.json();
    if (!r.ok) throw new Error((j.error && j.error.message) || r.statusText);
    for (const d of j.data) {
      const fig = document.createElement("figure");
      const img = document.createElement("img");
      img.src = "data:image/png;base64," + d.b64_json;
      img.alt = prompt;
      const cap = document.createElement("figcaption");
      cap.textContent = `${j.size}, seed ${d.seed}, ${((performance.now() - t0) / 1000).toFixed(0)} s: ${prompt}`;
      fig.append(img, cap);
      $("img-results").prepend(fig);
    }
    $("img-hint").textContent = "Done. Right-click an image to save it.";
  } catch (e) {
    $("img-hint").textContent = "";
    toast("error", "No image", String(e.message || e), 8000);
  } finally {
    imageBusy = false;
    $("img-go").disabled = false;
    paintLive();
  }
};
