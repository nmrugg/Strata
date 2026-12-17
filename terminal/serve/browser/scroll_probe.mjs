// scroll_probe.mjs — a REAL-BROWSER probe of the scroll and composer behaviours the node harness cannot see.
//
// Why this exists: the chat "bounce", thinking bodies that cannot be scrolled, and the send button greying
// out instead of queueing were each "fixed" against the node harness, and each still reproduced in the
// owner's browser.  The stub DOM in serve/test_chat_sidebar.js lays nothing out, does not fire real
// wheel/scroll events, and does not detach an element when innerHTML is re-assigned - so it cannot observe
// any of the three.  This drives the page's own app.js in Chrome against a stub server (no engine, no GPU)
// and measures what a reader would actually feel.
//
//   node terminal/serve/browser/scroll_probe.mjs
//
// Needs playwright-core and a Chrome/Chromium.  STRATA_CHROME=/path/to/chrome to point at another build.
// Every measurement is gated on a precondition that is CHECKED and printed: a reading taken while no turn
// is running, or on a chat too short to scroll, says nothing at all (the first version of this file did
// exactly that and reported clean numbers for three bugs).

import { chromium } from "playwright-core";
import http from "http";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..", "web");
const PORT = Number(process.env.STRATA_PROBE_PORT || 8131);
const CHROME = process.env.STRATA_CHROME ||
  ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find((p) => fs.existsSync(p));

const frame = (o) => "data: " + JSON.stringify(o) + "\n\n";

// ------------------------------------------------------------------ stub server
let script = [];
let frameGapMs = 40;
let holdOpen = false;                 // keep the response open after the scripted frames run out
const api = {};
const sent = { requests: 0 };
const json = (res, o) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };

const srv = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/_drive") {
    let b = "";
    req.on("data", (c) => { b += c; });
    req.on("end", () => {
      try {
        const d = JSON.parse(b || "{}");
        if (d.script !== undefined) script = d.script;
        if (d.gapMs !== undefined) frameGapMs = d.gapMs;
        if (d.holdOpen !== undefined) holdOpen = d.holdOpen;
        if (d.api) Object.assign(api, d.api);
      } catch (e) { /* an empty drive is fine */ }
      json(res, {});
    });
    return;
  }
  if (u.pathname === "/health")
    return json(res, Object.assign({ status: "ok", model: "probe", family: null, images: false,
      max_context: 200000, api_key: false, image_generation: false, loaded: true, loading: false }, api.health || {}));
  if (u.pathname === "/metrics")
    return json(res, Object.assign({ live: { state: "generating", prompt_tokens: 4000, generated: 60,
      prompt_read: 4000, prompt_cached: 0, queued: 0 } }, api.metrics || {}));
  if (u.pathname === "/mcp")
    return json(res, { servers: [], tools: 0, aliases: [], configured: {}, entries: {},
                       configured_aliases: {}, keep_round_thinking: false });
  if (u.pathname === "/settings") return json(res, { shared: false });
  if (u.pathname === "/v1/chat/completions") {
    sent.requests++;
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    const frames = script.slice(); script = [];
    let i = 0;
    const tick = () => {
      if (i < frames.length) { res.write(frames[i++]); setTimeout(tick, frameGapMs); return; }
      if (holdOpen) return;                       // the stream stays open: the turn is provably running
      res.write("data: [DONE]\n\n"); res.end();
    };
    tick();
    return;
  }
  if (u.pathname === "/") {
    let html = fs.readFileSync(path.join(WEB, "index.html"), "utf8");
    const svg = fs.readFileSync(path.join(WEB, "sprite.svg"), "utf8").replace(/<\?xml[^>]*\?>/, "");
    html = html.replace("</head>", svg.replace(/<svg/, '<svg style="display:none"') + "</head>");
    res.writeHead(200, { "Content-Type": "text/html" });
    return res.end(html);
  }
  const rel = u.pathname.replace(/^\/web\//, "");
  const f = path.join(WEB, rel);
  if (!f.startsWith(WEB + path.sep) || !fs.existsSync(f)) {
    missing.add(u.pathname);
    res.writeHead(404); return res.end("no " + u.pathname);
  }
  res.writeHead(200, { "Content-Type": f.endsWith(".css") ? "text/css"
    : f.endsWith(".js") ? "text/javascript" : "image/svg+xml" });
  res.end(fs.readFileSync(f));
});
const missing = new Set();

const drive = (body) => new Promise((res) => {
  const r = http.request({ host: "127.0.0.1", port: PORT, path: "/_drive", method: "POST",
    headers: { "Content-Type": "application/json" } }, (x) => { x.resume(); x.on("end", res); });
  r.on("error", res);
  r.end(JSON.stringify(body));
});

const say = (n) => Array.from({ length: n }, (_, i) => `answer sentence ${i}, long enough to wrap onto more than one line of the bubble`).join(" ");
const think = (n, tag = "line") => Array.from({ length: n }, (_, i) => `${tag} ${i} of the thought, long enough to wrap onto a second line`).join("\n");

let failures = 0;
const need = (label, cond, detail) => {
  console.log(`  ${cond ? "OK  " : "GATE-FAIL"} ${label}${detail ? ": " + detail : ""}`);
  if (!cond) failures++;
  return cond;
};

srv.listen(PORT, "127.0.0.1", async () => {
  if (!CHROME) { console.log("no Chrome found; set STRATA_CHROME=/path"); srv.close(); process.exit(1); }
  let browser;
  try { browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox", "--disable-dev-shm-usage"] }); }
  catch (e) { console.log("chrome launch failed:", e.message); srv.close(); process.exit(1); }
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  // Wide enough to look like the owner's browser, and the thinking is streamed in enough chunks that the body
  // is genuinely taller than its 420px max-height - at four lines of thinking the box is not scrollable and
  // every gate about scrolling it measures a box that cannot scroll.
  const errs = [];
  const traces = [];
  page.on("pageerror", (e) => errs.push("pageerror: " + e.message));
  page.on("console", (m) => {
    const t = m.text();
    if (t.startsWith("scroll:")) traces.push(t);
    if (m.type() === "error") errs.push("console: " + t);
  });
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1500);
  // turn on the page's own scroll tracing: it prints every forced scroll with the rule that allowed it, which
  // is the only way to tell "the fix is wrong" from "the fix is not on the path being taken"
  await page.evaluate(() => { try { localStorage.setItem("strata.debugscroll", "true"); } catch (e) {} });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1200);
  const live = await page.evaluate(() => typeof updateAssistant === "function" && typeof send === "function");
  console.log("page loaded, app.js live:", live);
  // the page must have loaded its scripts at all; a 404 on app.js would make every later gate vacuous
  const loaded = await page.evaluate(() => ({ app: typeof updateAssistant === "function",
    scrollTrace: typeof scrollTrace === "function" }));
  need("the page's own scripts loaded", loaded.app && loaded.scrollTrace, JSON.stringify(loaded));
  await page.evaluate(() => { settings.chatList = true; });
  if (!live) { await browser.close(); srv.close(); process.exit(1); }

  // instrument the restore pass: how many boxes does it see, and what does it decide for each?
  await page.evaluate(() => {
    window.__trace = [];
    const orig = updateAssistant;
    window.updateAssistant = function (el, m, streaming) {
      const before = [...(el.querySelector(".st-bubble") || { querySelectorAll: () => [] })
        .querySelectorAll(SCROLL_BOXES)].map((b) => ({ cls: b.className, top: b.scrollTop, page: b._pageTop, touched: !!b._readerTouched }));
      const r = orig.apply(this, arguments);
      const after = [...(el.querySelector(".st-bubble") || { querySelectorAll: () => [] })
        .querySelectorAll(SCROLL_BOXES)].map((b) => ({ cls: b.className, top: b.scrollTop, page: b._pageTop, touched: !!b._readerTouched }));
      window.__trace.push({ streaming, before, after });
      return r;
    };
  });

  // start a turn and prove it is running: every later measurement depends on it
  const startTurn = async (frames, gapMs = 40) => {
    await drive({ script: frames, holdOpen: true, gapMs });
    await page.evaluate(() => { document.getElementById("input").value = "probe question"; send(); });
    await page.waitForTimeout(gapMs * 3 + 120);
    return page.evaluate(() => ({ busy: !!busy, msgs: messages.length }));
  };

  const BODY = "#chat .st-collapse.think .st-collapse__body.thinking";

  // ============================ 1: the thinking body mid-stream ============================
  console.log("\n=== 1: thinking body — element identity, follow, and the reader's wheel ===");
  // STREAM the thinking, the way a real turn does it.  The first version sent ONE frame and then [DONE], so
  // there was a single paint in which the <details> had no layout yet (scrollHeight 0) and no later paint to
  // follow into - the probe then reported "the box does not follow" about its own fixture, not about the page.
  // Few, LARGE frames: 40 tiny ones at 20ms apart take 800ms to arrive, so a measurement taken at 350ms saw a
  // nearly empty box (scrollHeight 88) and concluded the box "does not follow" when the fixture had simply not
  // streamed yet.
  const thinkFrames = Array.from({ length: 8 }, (_, i) =>
    frame({ choices: [{ delta: { reasoning_content: `paragraph ${i}. ` + "of the thought, long enough to wrap onto several lines inside a narrow bubble. " } }] }));
  let st = await startTurn(thinkFrames, 20);
  await page.waitForTimeout(500);
  if (need("a turn is running", st.busy, JSON.stringify(st))) {
    const box = await page.evaluate((s) => {
      const b = document.querySelector(s);
      if (!b) return { found: false, thinkBlocks: document.querySelectorAll(".st-collapse.think").length,
                       openBlocks: document.querySelectorAll(".st-collapse.think[open]").length,
                       show: settings.show };
      const cs = getComputedStyle(b);
      return { found: true, clientHeight: b.clientHeight, scrollHeight: b.scrollHeight, scrollTop: b.scrollTop,
               overflowY: cs.overflowY, maxHeight: cs.maxHeight,
               // did the page's restore pass run, and did something already claim the box as the reader's?
               pageTop: b._pageTop, touchedBeforeAnyWheel: b._readerTouched === true, streaming: !!busy };
    }, BODY);
    need("the thinking body exists", box.found, JSON.stringify(box));
    // The box the owner is complaining about is the one they OPENED while the model writes, and the probe read
    // the FIRST thinking block in the bubble - on a chat with earlier turns that is a finished block from an
    // older message, which nothing should ever move.  Measure the live one: the last in document order.
    // where is the thinking body, really?  The scroll-box pass searches inside .st-bubble; if thinking is not
    // a descendant of it, that pass has never once seen a thinking box - which would explain both "can't
    // scroll" and "doesn't autoscroll" regardless of everything else fixed here.
    const where = await page.evaluate((s) => {
      const b = document.querySelector(s);
      if (!b) return { found: false };
      const bub = b.closest(".st-bubble");
      const row = b.closest(".st-msg");
      return { found: true, insideBubble: !!bub, parentTag: b.parentElement && b.parentElement.className,
               rowBubble: !!row && !!row.querySelector(".st-bubble"),
               inBubbleQuery: !!(bub && bub.querySelectorAll(".st-collapse__body.thinking").length) };
    }, BODY);
    console.log("  thinking body location:", JSON.stringify(where));
    need("the thinking body is inside .st-bubble (where the scroll-box pass looks)",
         where.insideBubble && where.inBubbleQuery, JSON.stringify(where));
    if (box.found) {
      const scrollable = box.scrollHeight > box.clientHeight + 4;
      need("and is genuinely scrollable", scrollable, `client=${box.clientHeight} scroll=${box.scrollHeight}`);
      const tr = await page.evaluate(() => (window.__trace || []).slice(-3));
      console.log("  last updateAssistant calls:", JSON.stringify(tr));
      const max = box.scrollHeight - box.clientHeight;
      const atEnd = box.scrollTop >= max - 2;
      console.log("  untouched follow: scrollTop=" + box.scrollTop + " of max=" + max +
                  " -> " + (atEnd ? "follows its own end" : "NOT following its own end"));
      // what did the page's own scroll tracing say about this box?
      console.log("  page scroll trace (thinking boxes):");
      traces.filter((t) => /thinking/.test(t)).slice(0, 6).forEach((t) => console.log("    " + t));
      if (!traces.some((t) => /thinking/.test(t))) console.log("    (nothing - the box was never moved by any rule)");
      need("an untouched thinking box follows its own end", atEnd, `scrollTop=${box.scrollTop} max=${max}`);
      // identity across frames: a replaced scroller detaches the reader's drag
      const ident = await page.evaluate(async (s) => {
        const mark = document.querySelector(s);
        mark.__probe = "keep";
        mark.scrollTop = 0;
        const top0 = mark.scrollTop;
        await new Promise((r) => setTimeout(r, 300));         // more frames land in this window
        const now = document.querySelector(s);
        return { sameNode: now === mark, survivedMarker: now.__probe === "keep",
                 top0, scrollTopNow: now.scrollTop, scrollHeightNow: now.scrollHeight };
      }, BODY);
      need("the scroller element survives the frames", ident.survivedMarker, JSON.stringify(ident));
      console.log(`  after setting scrollTop=0 and letting frames land: scrollTop=${ident.scrollTopNow} (0 = the page respected it, >0 = dragged)`);
      // a real wheel over the body, from the bottom
      const bx = await page.locator(BODY).boundingBox();
      await page.evaluate((s) => { const b = document.querySelector(s); b.scrollTop = b.scrollHeight; }, BODY);
      await page.mouse.move(bx.x + bx.width / 2, bx.y + bx.height / 2);
      await page.mouse.wheel(0, -400);
      await page.waitForTimeout(200);
      const w = await page.evaluate((s) => { const b = document.querySelector(s);
        return { scrollTop: b.scrollTop, touched: !!b._readerTouched }; }, BODY);
      console.log("  after a real wheel -400 inside the box:", JSON.stringify(w));
      need("the wheel marked the box as the reader's", w.touched, JSON.stringify(w));
      // THE SCROLL-CHAIN QUESTION.  A wheel over an inner scroller also propagates to the outer one in Chrome
      // when the inner has room left, which means one notch can move the chat and the box at once.  Measured
      // here rather than assumed, because every previous fix argued about this from the code.
      const chain = await page.evaluate((s) => {
        const b = document.querySelector(s), c = document.getElementById("chat-scroll");
        b.scrollTop = 0; c.scrollTop = Math.max(0, c.scrollHeight - c.clientHeight);
        return { box: b.scrollTop, boxMax: b.scrollHeight - b.clientHeight, chat: c.scrollTop,
                 chatMax: c.scrollHeight - c.clientHeight };
      }, BODY);
      const bx2 = await page.locator(BODY).boundingBox();
      await page.mouse.move(bx2.x + bx2.width / 2, bx2.y + bx2.height / 2);
      await page.mouse.wheel(0, -400);
      await page.waitForTimeout(200);
      const after = await page.evaluate((s) => {
        const b = document.querySelector(s), c = document.getElementById("chat-scroll");
        return { box: b.scrollTop, chat: c.scrollTop };
      }, BODY);
      console.log("  wheel over the INNER box: box " + chain.box + "->" + after.box +
                  ", chat " + chain.chat + "->" + after.chat);
      console.log("  => scroll chaining to the outer container:", after.chat !== chain.chat ? "YES" : "no");
    }
  }

  // ============================ 2: the chat — wheel up must stick ============================
  console.log("\n=== 2: chat bounce — wheel up during a long stream ===");
  // The page has to be TALL enough for a scroll to mean anything.  The first version streamed 120 small
  // frames but measured 174 ms into the turn, so the conversation was 175px taller than the viewport and the
  // wheel moved nothing - every bounce gate then passed vacuously while the owner was seeing a wild bounce on a
  // chat thousands of pixels long.  Seed the chat with real bulk first, and measure after it has landed.
  // Enough content that a wheel and a drag both have somewhere to go.  An earlier version measured a total
  // scrollable range of 175-290px, which made every bounce gate vacuous: the wheel moved nothing and the
  // "jump over N px" threshold was larger than the page.  The gates now check the range themselves.
  const bulk = say(1400);
  const many = [frame({ choices: [{ delta: { content: bulk + " " } }] })]
    .concat(Array.from({ length: 60 }, () => frame({ choices: [{ delta: { content: say(20) + " " } }] })));
  st = await startTurn(many, 10);
  await page.waitForTimeout(1400);                     // let the bulk land before measuring anything
  if (need("a turn is running", st.busy, JSON.stringify(st))) {
    const pre = await page.evaluate(() => { const s = document.getElementById("chat-scroll");
      return { sh: s.scrollHeight, ch: s.clientHeight, top: s.scrollTop, stick: typeof stickToBottom !== "undefined" ? stickToBottom : "n/a",
               msgs: document.querySelectorAll("#chat .st-msg").length }; });
    need("the chat is scrollable", pre.sh > pre.ch + 40, JSON.stringify(pre));
    // A gate that cannot fire is worse than no gate.  This measured a bounce as "a jump over 200px" while the
    // entire scrollable range was 175px, so the probe cheerfully reported ZERO bounces for a page the owner
    // says bounces badly.  The threshold has to be a fraction of the range, and the range has to be big enough
    // for the question to mean anything at all.
    const RANGE = pre.sh - pre.ch;
    const THRESHOLD = Math.max(8, Math.round(RANGE * 0.2));
    need("the range is wide enough for a bounce to be detectable", RANGE > 5 * THRESHOLD,
         `range=${RANGE}px, threshold=${THRESHOLD}px`);
    need("and the view starts at the bottom", pre.top >= pre.sh - pre.ch - 4, `top=${pre.top} max=${RANGE}`);
    if (pre.sh > pre.ch + 40) {
      const cbox = await page.locator("#chat-scroll").boundingBox();
      await page.mouse.move(cbox.x + cbox.width / 2, cbox.y + cbox.height / 2);
      await page.mouse.wheel(0, -800);
      const after = await page.evaluate(() => { const s = document.getElementById("chat-scroll");
        return { top: s.scrollTop, stick: typeof stickToBottom !== "undefined" ? stickToBottom : "n/a" }; });
      console.log("  right after wheel -800:", JSON.stringify(after), ` range=${RANGE}px`);
      need("the wheel actually moved the view", after.top < pre.top - 4, `top ${pre.top} -> ${after.top}`);
      need("the wheel released the follow (stickToBottom=false)", after.stick === false,
           `stick=${after.stick} — if true the release guard did not fire`);
      const samples = [];
      for (let i = 0; i < 16; i++) { await page.waitForTimeout(90);
        samples.push(await page.evaluate(() => document.getElementById("chat-scroll").scrollTop)); }
      const jumps = samples.filter((v, i) => i > 0 && v - samples[i - 1] > THRESHOLD).length;
      console.log(`  samples (bounce threshold ${THRESHOLD}px):`, samples.join(","));
      console.log(`  BOUNCE JUMPS: ${jumps}`);
      need("no bounce: the view is never dragged down by more than 20% of its range", jumps === 0, `${jumps} jumps`);
      // A SCROLLBAR DRAG: no wheel, no key, no touch - only a scroll event with an offset the page did not
      // write.  This is the input every previous fix missed, because the harness and the probe both drove
      // wheels, and wheels were already handled.
      // A SCROLLBAR DRAG, taken from a page that was FOLLOWING - the first version dragged only after a wheel
      // had already released the follow, so the gate passed without testing anything.
      // Put the page back into the FOLLOWING state first (the reader returning to the bottom), so the drag is
      // tested from stick=true.  The first version dragged after a wheel had already released the follow, so
      // the gate passed without testing anything at all.
      await page.evaluate(async () => {
        const s = document.getElementById("chat-scroll");
        s.scrollTop = s.scrollHeight;
        s.dispatchEvent(new Event("scroll"));
        await new Promise((r) => setTimeout(r, 30));
      });
      const beforeDrag = await page.evaluate(() => ({ top: document.getElementById("chat-scroll").scrollTop,
        stick: typeof stickToBottom !== "undefined" ? stickToBottom : "n/a" }));
      need("the page was following before the drag (stick=true)", beforeDrag.stick === true, JSON.stringify(beforeDrag));
      const dragLike = await page.evaluate(async () => {
        const s = document.getElementById("chat-scroll");
        const b = { top: s.scrollTop, stick: typeof stickToBottom !== "undefined" ? stickToBottom : "n/a" };
        s.scrollTop = Math.max(0, s.scrollTop - 400);              // what a drag does to the element
        s.dispatchEvent(new Event("scroll"));                     // and the only event a drag fires
        await new Promise((r) => setTimeout(r, 30));
        return { b, a: { top: s.scrollTop, stick: typeof stickToBottom !== "undefined" ? stickToBottom : "n/a" } };
      });
      console.log("  drag-like scroll (no wheel):", JSON.stringify(dragLike));
      need("a scrollbar drag releases the follow", dragLike.a.stick === false, JSON.stringify(dragLike));
      // and the page must not snap it back for the next couple of seconds
      const snapBack = [];
      for (let i = 0; i < 8; i++) { await page.waitForTimeout(100);
        snapBack.push(await page.evaluate(() => document.getElementById("chat-scroll").scrollTop)); }
      const pulled = snapBack.filter((v, i) => i > 0 && v - snapBack[i - 1] > Math.max(8, RANGE * 0.2)).length;
      console.log(`  after the drag: ${snapBack.join(",")}  pulled back: ${pulled}`);
      need("no snap-back after a drag", pulled === 0, `${pulled} snaps`);
      // and the page's own narration of every forced scroll.  This is what tells a wrong fix apart from an
      // unreachable one: if a change does not alter these lines, the code being changed is not the code running.
      const chatMoves = traces.filter((t) => t.includes("#chat-scroll"));
      console.log("  page scroll trace (#chat-scroll), first 10:");
      chatMoves.slice(0, 10).forEach((t) => console.log("    " + t));
      if (!chatMoves.length) console.log("    (nothing moved the chat: a reported bounce is not coming from this code)");
    }
  }

  // ============================ 3: the composer mid-turn ============================
  console.log("\n=== 3: send button mid-turn, in each whileBusy mode ===");
  for (const mode of ["wait", "queue"]) {
    st = await startTurn(Array.from({ length: 40 }, () => frame({ choices: [{ delta: { content: say(4) + " " } }] })), 30);
    await page.evaluate((m) => { settings.whileBusy = m; setBusy(!!busy); }, mode);
    const b = await page.evaluate((m) => {
      const el = document.getElementById("send-btn"); const cs = getComputedStyle(el);
      return { mode: m, busy: !!busy, disabled: el.disabled, opacity: cs.opacity, cursor: cs.cursor,
               label: el.getAttribute("aria-label"), hint: document.getElementById("composer-hint").textContent };
    }, mode);
    console.log(`  ${mode}:`, JSON.stringify(b));
    if (mode === "wait") {
      need("'wait' disables Send", b.disabled === true, JSON.stringify(b));
      need("'wait' explains why in the hint", /send|wait|queue/i.test(b.hint || ""), JSON.stringify(b.hint));
    } else {
      need("'queue' leaves Send usable", b.disabled === false, JSON.stringify(b));
    }
    // and pressing Send while busy must land in the queue in queue mode
    if (mode === "queue") {
      await page.evaluate(() => { document.getElementById("input").value = "queued post"; send(); });
      await page.waitForTimeout(150);
      const q = await page.evaluate(() => ({ queued: (chat.queue || []).length,
        box: document.getElementById("input").value, waiting: queueWaiting(chat) }));
      console.log("  pressed Send mid-turn:", JSON.stringify(q));
      need("the post was queued", q.queued === 1, JSON.stringify(q));
      need("the box was cleared", q.box === "", JSON.stringify(q.box));
    }
  }

  // ============================ 4: a click that opens or closes a block ============================
  // The owner, 2026-12-16: "when I click on a bubble to open or close it the page scrolls to a seemingly random
  // location. It should not do that. I don't think there is any need to scroll at all."  The node harness cannot
  // see this: its stub lays nothing out, so a <details> that opens changes no height and fires no real scroll.
  // What is measured here is the only thing a reader feels: did the page or the box move, and which rule said so.
  console.log("\n=== 4: clicking a block open/closed — nothing may move ===");
  // stop whatever earlier sections left running: a stream the stub is still holding open keeps `busy` true,
  // and every later send then queues behind it instead of answering - which is how this section once measured
  // one block on a chat it thought had three.
  await page.evaluate(() => document.getElementById("stop-btn").click());
  await page.waitForTimeout(600);
  const cleared = await page.evaluate(() => ({busy: !!busy, turns: turns.length}));
  need("the page is idle before the click measurements", cleared.busy === false && cleared.turns === 0, JSON.stringify(cleared));
  // Several COMPLETED turns, each with a long thought and a long answer, so the document is thousands of pixels
  // tall.  That matters: on a short chat closing a block leaves nothing to scroll at all, and the browser's clamp
  // (not the page) moves the view - which is not the bug and must not be measured as if it were.
  for (let n = 0; n < 3; n++) {
    const fullTurn = [
      ...Array.from({ length: 6 }, (_, i) => frame({choices: [{delta: {reasoning_content: `thought ${i}: ` + think(8) + "\n"}}]})),
      ...Array.from({ length: 4 }, () => frame({choices: [{delta: {content: say(8) + " "}}]})),
    ];
    await drive({script: fullTurn, holdOpen: false, gapMs: 20});
    await page.evaluate(() => { document.getElementById("input").value = "probe click"; send(); });
    await page.waitForTimeout(900);
  }
  const turnDone = await page.evaluate(() => ({busy: !!busy, msgs: messages.length,
    think: document.querySelectorAll(".st-msg .st-collapse.think").length,
    tool: document.querySelectorAll(".st-msg .st-collapse.tool-call").length}));
  console.log("  the finished turns:", JSON.stringify(turnDone));
  need("turns finished (nothing busy)", turnDone.busy === false, JSON.stringify(turnDone));
  need("there are thinking blocks to click", turnDone.think > 0, JSON.stringify(turnDone));

  const clickCase = async (label, sel, which) => {
    // where the reader is: mid-page, not at the bottom, so a jump would be obvious
    // put the block in the viewport FIRST.  locator().click() scrolls into view by itself, and on a long chat
    // that auto-scroll is a 1,250 px move of the page's own - the first version of this measurement read it as
    // the bug and reported a jump that no reader ever saw.
    await page.locator(sel).nth(which).locator("summary").first().scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);
    const before = await page.evaluate(({s, n}) => {
      const sc = document.getElementById("chat-scroll");
      const det = document.querySelectorAll(s)[n], sum = det && det.querySelector("summary");
      const body = det && det.querySelector(".st-collapse__body, .tool-call__pre");
      return {page: sc.scrollTop, range: sc.scrollHeight - sc.clientHeight, stick: stickToBottom,
              open: !!(det && det.open), boxTop: body ? body.scrollTop : null,
              boxMax: body ? body.scrollHeight - body.clientHeight : null, has: !!sum};
    }, {s: sel, n: which});
    if (!need(`${label}: there is a summary to click`, before.has, JSON.stringify(before))) return;
    need(`${label}: the page is tall enough that a jump would be visible`, before.range > 800, JSON.stringify(before));
    const mark = traces.length;
    await page.locator(sel).nth(which).locator("summary").first().click();
    await page.waitForTimeout(150);
    const after = await page.evaluate(({s, n}) => {
      const sc = document.getElementById("chat-scroll");
      const det = document.querySelectorAll(s)[n], body = det && det.querySelector(".st-collapse__body, .tool-call__pre");
      return {page: sc.scrollTop, stick: stickToBottom, open: !!(det && det.open),
              boxTop: body ? body.scrollTop : null, range: sc.scrollHeight - sc.clientHeight};
    }, {s: sel, n: which});
    const moved = after.page - before.page;
    console.log(`  ${label}: page ${before.page} -> ${after.page} (${moved >= 0 ? "+" : ""}${moved} px), ` +
                `document ${before.range} -> ${after.range} px of scroll, open ${before.open} -> ${after.open}, ` +
                `stick ${before.stick} -> ${after.stick}, box ${before.boxTop} -> ${after.boxTop} (box max ${before.boxMax})`);
    const fresh = traces.slice(mark);
    console.log(`  scroll trace since the click (${fresh.length} lines):`);
    fresh.slice(0, 8).forEach((t) => console.log("    " + t));
    // the reader still had room to be where they were: over half the document is left above and below them, so a
    // clamp cannot explain the movement
    need(`${label}: the page moved by at most a few px`, Math.abs(moved) <= 4, `${moved} px`);
    need(`${label}: the block's own box did not move`, before.boxTop === after.boxTop,
         `${before.boxTop} -> ${after.boxTop}`);
  };
  // the SECOND block, so there is real content above it as well as below: a header hold has something to hold
  await clickCase("finished thought, block 2 of 3", "#chat .st-collapse.think", 1);
  await clickCase("same block closed again", "#chat .st-collapse.think", 1);

  // the case the owner is actually in: the model is still writing, they open its thought to read the beginning
  // of it, and the follow rule has been dragging that box to its END every frame (measured before the fix:
  // box 0 -> 172, "(at its own end: follow)", because a box that was closed a moment ago has scrollHeight 0 and
  // the geometry test answers "yes, you were already at the end").
  const liveFrames = Array.from({ length: 30 }, (_, i) =>
    frame({choices: [{delta: {reasoning_content: `live thought ${i}: ` + think(4) + "\n"}}]}));
  st = await startTurn(liveFrames, 60);
  await page.waitForTimeout(500);
  const liveN = await page.evaluate(() => document.querySelectorAll("#chat .st-collapse.think").length - 1);
  if (need("a turn is running for the live click", st.busy === true, JSON.stringify(st))) {
    const lsel = "#chat .st-collapse.think";
    await page.locator(lsel).nth(liveN).locator("summary").first().scrollIntoViewIfNeeded();
    await page.waitForTimeout(120);
    const l0 = await page.evaluate(({s, n}) => {
      const sc = document.getElementById("chat-scroll");
      const det = document.querySelectorAll(s)[n], b = det && det.querySelector(".st-collapse__body.thinking");
      return {page: sc.scrollTop, open: !!(det && det.open), boxTop: b ? b.scrollTop : null,
              boxMax: b ? b.scrollHeight - b.clientHeight : null, touched: b ? !!b._readerTouched : null};
    }, {s: lsel, n: liveN});
    const lmark = traces.length;
    await page.locator(lsel).nth(liveN).locator("summary").first().click();
    await page.waitForTimeout(400);                                // several frames of the live turn land
    const l1 = await page.evaluate(({s, n}) => {
      const sc = document.getElementById("chat-scroll");
      const det = document.querySelectorAll(s)[n], b = det && det.querySelector(".st-collapse__body.thinking");
      return {page: sc.scrollTop, open: !!(det && det.open), boxTop: b ? b.scrollTop : null,
              boxMax: b ? b.scrollHeight - b.clientHeight : null};
    }, {s: lsel, n: liveN});
    console.log(`  LIVE click: page ${l0.page} -> ${l1.page} (${l1.page - l0.page >= 0 ? "+" : ""}${l1.page - l0.page} px), ` +
                `open ${l0.open} -> ${l1.open}, box ${l0.boxTop} -> ${l1.boxTop} (box max now ${l1.boxMax})`);
    traces.slice(lmark).slice(0, 6).forEach((t) => console.log("    " + t));
    need("a click on a LIVE block does not drag its own box to its end", l0.boxTop === l1.boxTop,
         `box ${l0.boxTop} -> ${l1.boxTop}`);
    need("a click on a live block does not move the page", Math.abs(l1.page - l0.page) <= 4, `${l1.page - l0.page} px`);
    await page.evaluate(() => document.getElementById("stop-btn").click());
    await page.waitForTimeout(300);
  }

  console.log("\n404s served:", missing.size ? [...missing] : "none");
  console.log("page errors:", errs.length ? errs.slice(0, 8) : "none");
  console.log(`\nGATE FAILURES: ${failures}`);
  await browser.close();
  srv.close();
  process.exit(failures ? 1 : 0);
});
