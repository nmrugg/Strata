// What the chat list does, run against the real app.js with a stub DOM and a stub IndexedDB.
// Run with: node serve/test_chat_sidebar.js   (the Python test runs it too and skips when node is missing)
//
// The stub is faithful only where the code under test depends on it: the result of a read is on the request and
// not on the store; a write the browser refuses fires abort on the transaction; a blocked open never resolves;
// a database already at version 1 does not run onupgradeneeded; a node put in place or appended is a child of the
// node it went into; and a class selector matches whole class tokens, so a click on a field inside a row reaches
// the row through the list's handler, as it does on the page. Requests answer on a later tick, so the code
// cannot be right by answering too early.
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

// A rejected promise nobody catches is a bug this harness would otherwise say nothing about: the page keeps
// working and the failure never surfaces.  Reported the moment it happens, with a non-zero exit - a collector
// that only prints at the end hides the failure when the run never reaches the end (measured: a silent exit 0).
process.on("unhandledRejection", (r) => {
  console.error("UNHANDLED REJECTION: " + ((r && r.stack) || r));
  process.exitCode = 1;
});

// ---------------------------------------------------------------- the stub DOM
function makeEl() {
  const el = {
    dataset: {}, attrs: {}, children: [], value: "", hidden: false, className: "", textContent: "",
    classList: {add() {}, remove() {}, toggle() {}},
    // a real CSSStyleDeclaration has setProperty(); the page sets the sidebar width as a custom property, and
    // a test has to be able to read back what it set
    style: {setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; }},
    scrollHeight: 0, scrollTop: 0, scrollLeft: 0, scrollWidth: 0, clientHeight: 0,
    addEventListener(t, f) { (this._l = this._l || {})[t] = f; },   // one handler per type: tests call it directly
    appendChild(c) { this.children.push(c); c._parent = this; return c; },
    append(...a) { for (const x of a) { if (typeof x === "string") this.children.push({nodeType: 3, textContent: x, _parent: this}); else { this.children.push(x); x._parent = this; } } },
    get lastElementChild() { return this.children.length ? this.children[this.children.length - 1] : null; },
    get nextElementSibling() {
      const p = this._parent; if (!p) return null;
      const i = p.children.indexOf(this); return i >= 0 && i + 1 < p.children.length ? p.children[i + 1] : null;
    },
    get firstChild() { return this.children.length ? this.children[0] : null; },
    // the page inserts exactly one element per markdown block, so one call makes one child: faithful where the
    // code under test depends on element identity and on what sits next to what
    insertAdjacentHTML(where, html) {
      const n = makeEl(); n._html = html;
      const tag = /^<([a-z][\w-]*)/i.exec(html);              // a real parse gives the element its tag, and the
      if (tag) n.tagName = tag[1].toUpperCase();              // page's listeners test on it (tagName !== DETAILS)
      // the page inserts exactly one element per markdown block, so one call makes one child: faithful where
      // the code under test depends on element identity and on what sits next to what.  The root element's own
      // classes are registered so querySelector finds the node the page just made instead of inventing a
      // second one - which is what lets a test assert that a thinking block or a tool block survived a repaint
      const root = /class="([^"]*)"/.exec(html);
      if (root) { n.className = root[1].trim(); n._parentMade = root[1].split(/\s+/); }
      // a bare boolean attribute in the inserted markup is part of the element the page made: without this a
      // shell that starts hidden looks visible to the tests, and "the container vanished" tests green
      const openTag = /^<[a-z][\w-]*([^>]*)>/i.exec(html);
      if (openTag && /[\s](hidden)(?=[\s>]|$)/.test(openTag[1])) n.hidden = true;
      // data-* on the element the page just made lands in dataset, camel-cased as a real DOM does.  Without it a
      // handler that reads card.dataset.x works in the page and is invisible to a test, which is exactly how the
      // missing data-mcp-server got through: the case had to set the value by hand (LESSONS.md, "the stub does
      // not parse data-* out of inserted HTML").
      if (openTag) for (const d of openTag[1].matchAll(/\sdata-([\w-]+)="([^"]*)"/g))
        n.dataset[d[1].replace(/-(\w)/g, (_, c) => c.toUpperCase())] = d[2];
      if (where === "beforeend") { this._ins = (this._ins || 0) + 1; this.children.push(n); n._parent = this; }
      else if (where === "afterend") {
        const p = this._parent; if (!p) throw new Error("insertAdjacentHTML afterend with no parent");
        p._ins = (p._ins || 0) + 1;
        p.children.splice(p.children.indexOf(this) + 1, 0, n); n._parent = p;
      } else throw new Error("insertAdjacentHTML: this page never uses " + where);
      (n._parent._made = n._parent._made || {});
      for (const c of (n._parentMade || [])) if (!(c in n._parent._made)) n._parent._made[c] = n;
      return n;
    },
    querySelectorAll(sel) { return this.children.filter((c) => c.className.includes(sel.slice(1))); },
    // the page reads a node it built with innerHTML; the stub hands back a place to write into.  The LAST token
    // is what the page's selectors target (".st-collapse think" asks for the think element, not the collapse),
    // and the same selector asked for twice must give the same node or identity cannot be tested at all
    querySelector(sel) {
      const attr = /^\[([\w-]+)\]$/.exec(sel);
      const key = attr ? attr[1] : sel.trim().split(/\s+/).pop().replace(/^\./, "");
      const made = this._made = this._made || {};
      if (made[key]) return made[key];
      const found = this.children.find((c) => c.className.split(/\s+/).includes(key) || key in c.attrs);
      if (found) { made[key] = found; return found; }
      const n = makeEl(); n.className = key; n._parent = this; this.children.push(n); made[key] = n;
      return n;
    },
    setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; },
    removeAttribute(k) { delete this.attrs[k]; },     // the wrench clears its dot attribute
    focus() {}, blur() {}, select() {},
    remove() { if (this._parent) this._parent.children = this._parent.children.filter((c) => c !== this); },
    replaceWith(next) { const p = this._parent; if (p) { p.children = p.children.map((c) => (c === this ? next : c)); next._parent = p; } },
    // a browser matches a class selector on whole class tokens: "chat-item__input" is not ".chat-item", so a
    // click on the rename field walks up to its row, the way it does on the page
    closest(sel) {
      const cls = /^\.([\w-]+)$/.exec(sel), attr = /^\[([\w-]+)\]$/.exec(sel);
      let n = this;
      while (n) {
        if (cls) { if (n.className.split(/\s+/).includes(cls[1])) return n; }
        else if (attr) { if (attr[1] in n.dataset || attr[1] in n.attrs) return n; }
        n = n._parent;
      }
      return null;
    },
  };
  // a real <details> fires a toggle event when its open state changes, including when script changes it, and
  // that is how the page's own _auto flag is consumed before the reader's next click
  Object.defineProperty(el, "open", {get: () => !!el._open, set: (v) => {
    if (!!v === !!el._open) return;
    el._open = !!v;
    for (let p = el._parent; p; p = p._parent) if (p._l && p._l.toggle) p._l.toggle({target: el});
  }});
  Object.defineProperty(el, "innerHTML", {get: () => el._html || "",
    set: (v) => { el._sets = (el._sets || 0) + 1; el._html = v; el.children = []; el._made = {}; }});   // _sets counts whole-subtree replaces
  // a real classList has contains(), and the page's toggle listener uses it to tell a thinking block from a tool
  // block; without it every toggle the test fires would throw.  add() and remove() move className for real, so a
  // test can see a class the page put there (the caret case) instead of passing on a stub that ignored it
  el.classList.contains = (c) => el.className.split(/\s+/).includes(c);
  el.classList.add = (c) => { const set = new Set((el.className || "").split(/\s+/).filter(Boolean)); set.add(c);
                              el.className = [...set].join(" "); };
  el.classList.remove = (c) => { el.className = (el.className || "").split(/\s+/).filter((x) => x && x !== c).join(" "); };
  // a real classList.toggle(c) flips and returns the new state, and toggle(c, force) SETS it and returns it.
  // The stub's was an empty function, so a page that keeps its state in classes - the live HTML block's
  // Code / Split / Full (item html-block-preview) - would have read as broken, or passed by accident.
  el.classList.toggle = (c, force) => {
    const has = (el.className || "").split(/\s+/).includes(c);
    const want = force === undefined ? !has : !!force;
    if (want !== has) el.className = want ? [...(el.className || "").split(/\s+/).filter(Boolean), c].join(" ")
                                          : (el.className || "").split(/\s+/).filter((x) => x && x !== c).join(" ");
    return want;
  };
  return el;
}

// ---------------------------------------------------------------- the stub IndexedDB
// Two tabs over one database: the channel registry is module-level so separate run() calls in this process
// can talk, and delivery is a microtask - a real BroadcastChannel never calls the sender back synchronously,
// and never calls itself at all.
const channels = {};
class TestBroadcastChannel {
  constructor(name) { this.name = name; this.onmessage = null; (channels[name] = channels[name] || []).push(this); }
  postMessage(msg) {
    for (const c of channels[this.name]) if (c !== this) queueMicrotask(() => c.onmessage && c.onmessage({data: msg}));
  }
}
const closeChannels = () => Object.keys(channels).forEach((k) => delete channels[k]);

function makeIdb(hooks, seed) {
  const data = Object.assign({}, seed);          // the records, keyed by id
  const stores = {};                             // the store is only there if the upgrade handler made it
  const calls = {upgradeneeded: 0, createObjectStore: 0};
  let current = null;                            // the transaction a request belongs to
  const store = {
    transaction: null,
    put(value) {
      const req = {result: null, error: null, transaction: current, onsuccess: null, onerror: null};
      queueMicrotask(() => {
        if (hooks.quota) { req.error = {name: "QuotaExceededError"}; req.onerror && req.onerror(); return; }
        if (hooks.abort) return;                       // the transaction aborts, the request says nothing
        // as on the read side: a real put structured-clones, so the record does not alias the page's object
        data[value.id] = JSON.parse(JSON.stringify(value)); req.result = value; req.onsuccess && req.onsuccess();
      });
      return req;
    },
    get(key) {
      const req = {result: null, error: null, transaction: current, onsuccess: null, onerror: null};
      queueMicrotask(() => {
        // a read returns a fresh copy, never the stored object - same structured-clone rule as getAll
        req.result = key in data ? JSON.parse(JSON.stringify(data[key])) : undefined;
        req.onsuccess && req.onsuccess();
      });
      return req;
    },
    delete(key) {
      const req = {result: null, error: null, transaction: current, onsuccess: null, onerror: null};
      queueMicrotask(() => {
        if (hooks.quota) { req.error = {name: "QuotaExceededError"}; req.onerror && req.onerror(); return; }
        if (hooks.abort) return;                       // the transaction aborts, the request says nothing
        delete data[key]; req.result = true; req.onsuccess && req.onsuccess();
      });
      return req;
    },
    getAll() {
      const req = {result: null, error: null, transaction: current, onsuccess: null, onerror: null};
      queueMicrotask(() => {
        if (hooks.abort) return;                       // the transaction aborts, the request says nothing
        // a real IndexedDB read structured-clones: the record and the object the page gets back are separate.
        // Handing out the live objects made case 5 pass for the wrong reason - writing chats[0].title wrote the
        // record by aliasing - so an app that stops mutating the object it read looked like a regression.
        req.result = Object.values(data).map((v) => JSON.parse(JSON.stringify(v)));
        req.onsuccess && req.onsuccess();
      });
      return req;
    },
  };
  const transaction = () => {
    // a browser whose connection has been closed (another tab deleted the database, the page was evicted) throws
    // from transaction() itself rather than reporting through the request - the shape that let one failed save
    // escape startTurn and leave its turn in `turns` forever (todo #error-not-replace-chat)
    if (hooks.deadDb) throw new Error("The database connection is closed");
    const t = {error: null, oncomplete: null, onerror: null, onabort: null, objectStore: () => store};
    current = t;
    store.transaction = t;
    queueMicrotask(() => {
      if (hooks.quota || hooks.abort) { t.error = {name: hooks.quota ? "QuotaExceededError" : hooks.abort}; t.onabort && t.onabort(); }
      else if (t.oncomplete) t.oncomplete();
    });
    return t;
  };
  // a version change is what creates the store, so a database already at version 1 may not have it
  const db = {objectStoreNames: {contains: (n) => n in stores}, createObjectStore: (n) => { calls.createObjectStore++; stores[n] = store; },
             transaction};
  return {open: () => {
    if (hooks.throws) throw new Error("private mode");
    const r = {result: db, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null};
    queueMicrotask(() => {
      if (hooks.blocked) { r.onblocked && r.onblocked(); return; }
      if (hooks.newDatabase !== false) { calls.upgradeneeded++; r.onupgradeneeded && r.onupgradeneeded(); }
      r.result = db; r.onsuccess && r.onsuccess();
    });
    return r;
  }, records: data, calls};
}

// ---------------------------------------------------------------- run app.js as the page would
// Page functions the tests drive that the loaded scripts do not define yet. On the upstream-frontend
// branch these are the fork features still to be re-added; the harness reports them and exits non-zero,
// so a green-looking run can never mean "the page is complete" while they are missing.
const missingPageFunctions = new Set();

function run(hooks, stored, seed, shared) {
  // The harness drives the saved-chats list, which upstream gates behind a switch that defaults OFF. Rather
  // than bend the product default to suit the tests, the harness asks for the mode it is testing. Any case
  // that passes its own "strata.sampling" keeps exactly what it passed.
  stored = Object.assign({"strata.sampling": JSON.stringify({chatList: true})}, stored || {});
  const byId = {};
  const document = {getElementById: (id) => (byId[id] = byId[id] || makeEl()),
                    createElement: () => makeEl(), createTextNode: (t) => ({nodeType: 3, textContent: t}),
                    documentElement: {dataset: {}},
                    body: makeEl(),                                   // the row menu is appended to <body> (todo #chat-row-menu)
                    hidden: false,                                    // pollDelay reads it; a test flips it
                    _l: {}, addEventListener(t, f) { (this._l[t] = this._l[t] || []).push(f); },   // recorded so a test can fire the document click/keydown
                    removeEventListener(t, f) { this._l[t] = (this._l[t] || []).filter((g) => g !== f); },   // the sidebar drag takes its move/up listeners off again
                    querySelectorAll: () => [],
                    // upstream's fitHeader() reaches for elements from the document rather than by id. The
                    // harness has no real tree, so an id selector resolves to the stub element the page
                    // already made and anything else returns null - which is what a browser would answer,
                    // rather than inventing a node a test could never have set up.
                    querySelector: (sel) => (typeof sel === "string" && sel.startsWith("#") ? (byId[sel.slice(1)] || null) : null)};
  const idb = shared || makeIdb(hooks, seed);      // pass one idb twice for two tabs over one database
  // window listeners are recorded so a test can ask "is anything holding the page open right now, and what
  // does it do to the event" - the page's own leave warning is added and removed with the busy flag
  const win = {_l: {}, addEventListener(t, f) { (this._l[t] = this._l[t] || []).push(f); },
               removeEventListener(t, f) { this._l[t] = (this._l[t] || []).filter((g) => g !== f); },
               // the worker is registered only in a secure context, so a test has to be able to say which
               // kind of page this is (a LAN address over http is not one)
               isSecureContext: hooks.secure !== false,
               open: (u) => { opened.push(u); return {}; }};
  const confirms = [], confirmAnswer = {yes: true}, copied = [], raf = [], timers = [], fetches = [], opened = [];
  const registers = [];                                 // navigator.serviceWorker.register calls
  const answer = async () => ({ok: true, json: async () => ({}), text: async () => ""});
  // requestAnimationFrame is queued, not swallowed: a stream that never paints cannot be tested at all, and
  // flush() gives a test the same "one paint per frame" interleaving the browser gives the page.
  // setTimeout is recorded rather than discarded, so a test can arm a timer and fire the one it cares about
  // (the hover intent window) without running every other pending timeout in the page.
  const env = {                                        // guard and the discard guard - record and answer both
    document, localStorage: {getItem: (k) => (k in stored ? stored[k] : null), setItem: (k, v) => { stored[k] = v; }},
    indexedDB: idb, location: {hash: "", pathname: "/", origin: "http://127.0.0.1"},
    history: {replaceState() {}}, matchMedia: () => ({matches: false, addEventListener() {}}),
    fetch: (...a) => { fetches.push(a[0]); return ((hooks.fetch || answer)(...a)); },
    confirm: (m) => { confirms.push(m); return confirmAnswer.yes; },
    setTimeout: (f, ms) => { timers.push({f, ms}); return timers.length; },
    clearTimeout: (id) => { if (id) timers[id - 1] = {f: null, ms: 0}; },
    requestAnimationFrame: (f) => { raf.push(f); return raf.length; }, cancelAnimationFrame: () => {},
    // the worker registration is recorded, and can fail the way a server older than the worker fails: a 404
    // makes register() reject, and the page must carry on regardless.  A browser without one has NO key -
    // setting it to undefined would make `"serviceWorker" in navigator` true and test a browser that does not
    // exist, which is what it did here before it was fixed
    navigator: Object.assign({clipboard: {writeText: async (t) => { copied.push(t); }}},   // clipboard writes
                             hooks.noWorker ? {} : {serviceWorker: {register: (p, o) => { registers.push([p, o]);
                               return hooks.workerFails ? Promise.reject(new Error("404"))
                                                        : Promise.resolve({scope: "./"}); }}}),
    URL: {createObjectURL: () => "blob:stub", revokeObjectURL: () => {}},   // the image open-in-tab path builds a blob: URL
    // FileReader, so the attach paths can be driven at all: readAs* fills `result` from the file the stub was
    // given and fires onload on a later tick, which is the order the page depends on.
    FileReader: class {
      readAsText(f) { this.result = f.text || ""; queueMicrotask(() => this.onload && this.onload()); }
      readAsDataURL(f) { this.result = f.url || "data:image/png;base64,stub"; queueMicrotask(() => this.onload && this.onload()); }
    },
    BroadcastChannel: TestBroadcastChannel,        // the other tabs (todo #multi-tab-sync)
    // serve/web/experts.js is a real dependency of app.js now (#5723, the Experts tab): showTab() and
    // loadHealth() both reach for it.  The stub keeps experts.js's four-method surface and answers "off",
    // which is the state a model that saves no expert profile is in - the tab stays hidden, exactly as the
    // page's own guard expects.  A test that wants the tab can override hooks.expertsOn.
    StrataExperts: {
      init() {}, start() {}, stop() {},
      probe: () => Promise.resolve(!!hooks.expertsOn),
    },
    innerWidth: hooks.innerWidth || 1200, innerHeight: 800, window: win, queueMicrotask,
  };
  const names = Object.keys(env);
  // The page is no longer one file: index.html loads i18n, preview, math, math-adapter, history, chatstore,
  // ime, experts and chats-ui before app.js, and app.js calls straight into them. Evaluating app.js on its
  // own died at the first module symbol (StrataIme is not defined), so the harness concatenates the same
  // scripts in the same order into one scope. They share no top-level name (checked), so they coexist, and
  // the API block below still reaches every function regardless of which file it came from.
  const SCRIPT_ORDER = ["i18n.js", "preview.js", "math.js", "math-adapter.js", "history.js", "chatstore.js",
                        "ime.js", "experts.js", "chats-ui.js", "app.js"];
  let source = SCRIPT_ORDER.map((f) => fs.readFileSync(path.join(__dirname, "web", f), "utf8")).join("\n") +
    "\nglobalThis.__api = {get chats() { return chats; }, get chat() { return chat; }, " +
    "get messages() { return messages; }, get db() { return db; }, get attachments() { return attachments; }, chatTitle: (c) => StrataHistory.chatTitle(c, untitled()), groupName, startChat, openChat, markdown, markdownBlocks, inline, highlight, esc, codeBlock, HL, HL_LANG, HL_MAX, hlSplit, hlRun, hlToks, tokHtml, codeSrc, placePopover, " +
    "deleteChat, renameChat, cloneChat, exportChatMd, " +
    // upstream's saveChat() writes whichever chat is OPEN; the fork's took the chat to write. The test below
    // renames a chat that is NOT the open one, which upstream handles inside renameChat - so the adapter uses
    // the same store write renameChat does, keeping the test's intent (a rename reaches the record for that
    // chat) without driving the full inline-edit path through a stub DOM.
    "saveChat: (c) => chatStore.put(H.cleanChat(c || chat)), " +
    "writeChat, renderSidebar, setBusy, send, queuePush, poll, noteLive, deleteAttachmentsOnly, addFiles, msgEl, msgRow, updateAssistant, renderBubble, toolHtml, toolBodyHtml, renderChat, retryTurn, emptyTurn, turnFailed, syncError, " +
    "bubbleParts, toolSync, toolOpen, onTool, render, apiMessages, assistantMessages, turnMarkdown, safeFileName, safeToolMedia, toolImageBlob, " +
    "pollUrl, pollDelay, renderPill, renderLite, hoverTab, prefetchFull, " +
    "get TURN_QUIET_S() { return TURN_QUIET_S; }, " +
    "loadHealth, healthPill, get health() { return health; }, " +
    "runInspector, renderInspect, renderSysCard, openMcpPicker, closePopover, writeChat, tombstoned, " +
    "getLastHoverFetch: () => lastHoverFetch, setLastHoverFetch: (t) => { lastHoverFetch = t; }, " +
    "setTab: (t) => { tab = t; }, setHidden: (v) => { document.hidden = v; }, " +
    "get busy() { return busy; }, get chatId() { return chatId; }, get turns() { return turns; }, " +
    "turnIn, rebindBusy, setBusy, " +
    "get sidebarW() { return sidebarW; }, setSidebarW, storedSidebarW, setSidebar, " +
    "get SIDEBAR_W_DEFAULT() { return SIDEBAR_W_DEFAULT; }, get SIDEBAR_MIN() { return SIDEBAR_MIN; }, " +
    "get SIDEBAR_MAX() { return SIDEBAR_MAX; }, " +
    "get settings() { return settings; }, setSettings: (s) => { settings = {...DEFAULTS, ...s}; }, get DEFAULTS() { return DEFAULTS; }, " +
    "openDrawer, closeDrawer, loadDrawer, drawerSettings, drawerDirty, get sharedOn() { return sharedOn; }, " +
    "loadMcp, renderMcp, mcpServers, get mcpInfo() { return mcpInfo; }, " +
    "aliasPairs, aliasText, renderMcpAliases, mcpAliasSave, " +
    "setQuery: (v) => { sidebarQuery = v; renderSidebar(); }, el: document.getElementById, get chatMenu() { return activePopover; }, get viewerEl() { return viewerEl; }, get modalEl() { return msgModal; }, get lastLive() { return lastLive; }, get settingsModal() { return settingsModal; }, openChatPicker, parseChatsJsonl, chatToJsonl, parseLlamaJsonl, parseImport, unzipEntries, zipTexts, row: (cls) => document.getElementById(\"sidebar-list\").children.find((c) => c.className.includes(cls))};";
  // The API block below names the page functions the tests drive. On this branch several of them are fork
  // features that have not been re-added yet, and ONE undefined identifier in an object literal kills the
  // whole block - which is why the harness died at `chatTitle` and reported nothing at all.
  // So: find every name the block references that the loaded scripts do not declare, and declare it as a
  // bare `var` before the block. A test that then calls it fails loudly ("X is not a function") rather than
  // silently passing, and the count is printed and turned into a non-zero exit below - so the harness can
  // run the tests whose features exist without ever pretending the others do.
  const apiStart = source.indexOf("globalThis.__api = {");
  const apiBody = source.slice(apiStart);
  const declared = new Set();
  for (const m of source.slice(0, apiStart).matchAll(/^function\s+([A-Za-z_][A-Za-z_0-9]*)/gm)) declared.add(m[1]);
  // `let a = [], b = null, c = ""` declares three names; taking only the token after the keyword misses b and
  // c, and hoisting a var for one of them is then a SyntaxError
  for (const m of source.slice(0, apiStart).matchAll(/^(?:const|let|var)\s+(.+)$/gm))
    for (const d of m[1].matchAll(/(?:^|(?:const|let|var)\s|,\s)([A-Za-z_][A-Za-z_0-9]*)\s*(?==|,|$)/g)) declared.add(d[1]);
  const referenced = [];
  // lookahead, not a consumed delimiter: shorthand entries share their comma, so matching ", name," would
  // eat the separator and skip every other name in the list
  for (const m of apiBody.matchAll(/[{,]\s*([A-Za-z_][A-Za-z_0-9]*)\s*(?=[,(:])/g)) referenced.push(m[1]);
  // `get name() { ... }` accessors: the name is preceded by `get`, not by a comma, so the pass above misses them
  for (const m of apiBody.matchAll(/\bget\s+([A-Za-z_][A-Za-z_0-9]*)\s*\(\)/g)) referenced.push(m[1]);
  const notYet = [...new Set(referenced)].filter((n) => !declared.has(n) && !(n in env));
  notYet.forEach((n) => missingPageFunctions.add(n));
  // BEFORE the API block: hoisting a var after the literal that reads it would do nothing
  source = source.slice(0, apiStart) + notYet.map((n) => `var ${n};`).join("\n") + "\n" + source.slice(apiStart);

  // A real global object, not parameters. The page's modules are IIFEs that do `root.StrataHistory = api`
  // on globalThis; passing document/window/fetch as parameters to new Function() shadowed the global, so a
  // module's own `document` reached the Node global instead of the stub. A vm context makes the stubs the
  // globals the scripts actually see, and lets the modules publish to globalThis as they do in a browser.
  // A fresh vm context has the JS built-ins but none of the platform ones a browser supplies, so the ones
  // the page reaches for are handed over from Node - otherwise the first URLSearchParams in i18n.js stops
  // the whole page from loading. Anything the stubs already provide (fetch, setTimeout, performance) is not
  // overwritten.
  const PLATFORM = ["URL", "URLSearchParams", "Blob", "File", "atob", "btoa", "TextEncoder", "TextDecoder",
                    "AbortController", "AbortSignal", "crypto", "structuredClone", "DOMParser"];
  const platform = {};
  for (const k of PLATFORM) if (typeof globalThis[k] !== "undefined") platform[k] = globalThis[k];
  const ctx = vm.createContext(Object.assign({console}, platform, env));
  vm.runInContext(source, ctx, {filename: "strata-page.js"});
  const api = {s: ctx.__api, stored, records: idb.records, calls: idb.calls, win, confirms, confirmAnswer, copied,
               fetches, timers, registers, body: document.body, opened, fireDoc: (t, ev) => (document._l[t] || []).forEach((f) => f(ev)), flush: () => { while (raf.length) raf.shift()(); }};
  return api;
}

// One turn of the event loop, not a sleep.  This was setTimeout(r, 30) and the harness had 228 of them: 6.8 s
// of waiting to do 0.3 s of work (measured 2026-11-19: 7.97 s wall, 0.30 s CPU, 3%).  What the code needs is
// the microtask/promise boundary - the stub IndexedDB answers on queueMicrotask and the stub fetch answers on
// a promise - and setImmediate comes after both, so a request still cannot look like it answered too early.
const wait = () => new Promise((r) => setImmediate(r));
const rows = (s) => s.el("sidebar-list").children.filter((c) => c.className.split(" ").includes("chat-item")).length;
const groups = (s) => s.el("sidebar-list").children.filter((c) => c.className.split(" ").includes("sidebar-group")).map((c) => c.textContent);
// a row's parts are nodes of their own now (the list reuses them so a mark's spin survives), so the title and
// the gutter mark are read from the row's children rather than out of an innerHTML string
const titleCls = (s, id) => {
  const row = s.el("sidebar-list").children.find((r) => (r.dataset || {}).id === id);
  const b = row && (row.children || []).find((c) => (c.className || "").split(/\s+/).includes("chat-item__title"));
  return b ? b.className : "";
};
const markCls = (s, id) => {
  const row = s.el("sidebar-list").children.find((r) => (r.dataset || {}).id === id);
  const m = row && (row.children || []).find((c) => (c.className || "").split(/\s+/).includes("chat-item__state"));
  return m ? m.className : "";
};
const markNode = (s, id) => {
  const row = s.el("sidebar-list").children.find((r) => (r.dataset || {}).id === id);
  return (row && (row.children || []).find((c) => (c.className || "").split(/\s+/).includes("chat-item__state"))) || null;
};
// the warning is a promise to the user, so its kind and its title are part of what is checked here
const warns = (s) => s.el("toasts").children.filter((t) => t.className.split(" ").includes("st-toast--warn"));
const warnTitle = (s) => warns(s).map((t) => t.querySelector(".st-toast__title").textContent).join(" | ");
const warnText = (s) => warns(s).map((t) => t.querySelector(".t-text").textContent).join(" | ");
const firstText = (c) => (c.messages[0] || {}).text || "(empty)";
const msg = (text) => ({role: "user", text, time: Date.now()});
// the quarter label the sidebar uses for a chat past 30 days (todo #sidebar-quarter-groups).  Cases 14 and 51
// just need an old chat to land in SOME quarter bucket, so they compute the expected heading with this; case 52
// pins the formula itself against literal strings, so a wrong formula cannot hide behind a matching helper.
const qlabel = (t) => { const d = new Date(t); return `${d.getFullYear()} Q${Math.floor(d.getMonth() / 3) + 1}`; };

(async () => {
  const done = [];

  // 1. the store is opened on load, and a fresh0 browser holds one empty chat (todo #drop-single-chat: this case
  //     used to be "the switch is off" - one chat in localStorage, and New chat cleared it with an Undo)
  const fresh0 = run({}, {});
  await wait();
  assert.notStrictEqual(fresh0.s.db, null, "the store is opened, whatever was stored before");
  assert.strictEqual(fresh0.s.chats.length, 1, "nothing stored: the page made one empty chat to work in");
  assert.strictEqual(fresh0.s.messages.length, 0, "and it is empty");
  fresh0.s.messages.push(msg("the first conversation"));
  fresh0.s.saveChat();
  await wait();                                             // the stub store answers on a later tick
  assert.strictEqual(Object.keys(fresh0.records).length, 1, "the conversation is a record, not a localStorage blob");
  assert.ok(!("strata.chat" in fresh0.stored), "nothing writes the old single-chat key any more");
  done.push("start-up: the store is opened, a fresh0 browser gets one empty chat, and the first save is a record");

  // 2. a page load with four records: the list is what the read returned
  const seed = {};
  for (let i = 0; i < 4; i++) seed["c" + i] = {id: "c" + i, title: "chat " + i, time: Date.now() - i * 3600000, messages: [msg("chat " + i)]};
  const four = run({}, {"strata.history": "true", "strata.chatId": JSON.stringify("c1")}, seed);
  await wait();
  assert.strictEqual(four.s.chats.length, 4, "all four records are read");
  assert.strictEqual(rows(four.s), 4, "the list shows them");
  assert.strictEqual(four.s.chatTitle(four.s.chat), "chat 1", "the open one is the one stored as open");
  done.push("read: 4 records in the store, 4 rows in the list");

  // 3. his steps on #1787, with no switch to flip: a conversation, New chat, reload - the new chat stays empty
  const b = run({}, {});
  await wait();
  b.s.messages.push(msg("the first conversation"));
  b.s.saveChat();
  await wait();
  assert.strictEqual(b.s.chats.length, 1, "the chat on the screen is the first record");
  b.s.startChat();
  await wait();
  assert.strictEqual(b.s.chat.messages.length, 0, "the new chat is empty");
  const again = run({}, JSON.parse(JSON.stringify(b.stored)),
                    b.s.chats.reduce((o, c) => (o[c.id] = JSON.parse(JSON.stringify(c)), o), {}));
  await wait();
  assert.strictEqual(again.s.chats.length, 2, "both chats are in the list after the reload");
  assert.strictEqual(again.s.chat.messages.length, 0, "the new chat is still empty after the reload");
  assert.strictEqual(firstText(again.s.chats[0]), "the first conversation", "the migrated record kept the conversation");
  done.push("new chat: stays empty after a reload, the previous one is kept");

  // 4. a browser that only had the single chat gets it as the first record
  const mig = run({}, {"strata.history": "true", "strata.chat": JSON.stringify([msg("old chat")])});
  await wait();
  assert.strictEqual(mig.s.chats.length, 1, "the single chat became the first record");
  assert.strictEqual(firstText(mig.s.chats[0]), "old chat");
  done.push("migration: strata.chat becomes the first record");

  // 5. rename and delete go to the record
  const id = again.s.chats[0].id;
  again.s.chats[0].title = "renamed";
  again.s.saveChat(again.s.chats[0]);            // the renamed chat, not whichever one is open
  await wait();
  assert.strictEqual(again.records[id].title, "renamed", "the name is in the record");
  again.s.deleteChat(again.s.chats[0]);
  await wait();
  assert.ok(!(id in again.records), "the record is gone");
  done.push("rename and delete: the record changes");

  // 6. private mode: the list lives in memory, but a delete still has to show
  const mem = run({throws: true}, {"strata.history": "true"});
  await wait();
  assert.strictEqual(mem.s.db, null, "the store is not available");
  assert.strictEqual(warns(mem.s).length, 1, "one warning");
  assert.ok(warnTitle(mem.s).includes("Chat list not saved"), "the warning is about the list");
  assert.ok(warnText(mem.s).includes("memory"), "the user is told the list lives in memory");
  mem.s.chats.push({id: "x1", title: "a", time: Date.now(), messages: [msg("hi")]});
  mem.s.chats.push({id: "x2", title: "b", time: Date.now(), messages: [msg("yo")]});
  mem.s.renderSidebar();
  assert.strictEqual(rows(mem.s), 3, "the three chats show");
  mem.s.deleteChat(mem.s.chats[1]);
  await wait();
  assert.strictEqual(rows(mem.s), 2, "the row goes away, so the list re-rendered");
  const memRow = mem.s.el("sidebar-list").children.find((c) => c.className.split(" ").includes("chat-item"));
  mem.s.renameChat(memRow, mem.s.chats[0]);
  const memField = memRow.children.find((c) => c.className.split(" ").includes("chat-item__input"));
  memField.value = "renamed in memory";
  memField._l["keydown"]({key: "Enter", preventDefault() {}});
  await wait();
  // the row is updated in place now (its nodes are reused so a mark's spin survives), so the new name is read
  // from the title button rather than from a rebuilt innerHTML string
  const titleOf = (row) => {
    const b = (row.children || []).find((c) => (c.className || "").split(/\s+/).includes("chat-item__title"));
    return b ? String(b.textContent || "") : "";
  };
  assert.ok(mem.s.el("sidebar-list").children.some((c) => titleOf(c) === "renamed in memory"),
            "the rename shows in memory-only mode too");
  done.push("memory only: a rename and a delete still update the list");

  // 7. a fresh database: the store exists because app.js made it in the upgrade handler
  const fresh = run({}, {"strata.history": "true"});
  await wait();
  assert.strictEqual(fresh.calls.upgradeneeded, 1, "a fresh database runs onupgradeneeded");
  assert.strictEqual(fresh.calls.createObjectStore, 1, "the upgrade handler created the chats store");
  assert.ok(fresh.s.db, "the store is there");
  done.push("fresh database: the upgrade handler creates the chats store");

  // 8. a database already at version 1 does not run onupgradeneeded, so the store may not be there
  const wrong = run({newDatabase: false}, {"strata.history": "true"});
  await wait();
  assert.strictEqual(wrong.s.db, null, "a missing store is the memory-only path, not a throw");
  assert.strictEqual(wrong.calls.createObjectStore, 0, "nothing was created, and nothing was read from it");
  done.push("missing store: memory only, no unhandled rejection");

  // 9. a blocked open never resolves on its own
  const blocked = run({blocked: true}, {"strata.history": "true"});
  await wait();
  assert.strictEqual(blocked.s.db, null, "the blocked open resolves to the memory-only path");
  assert.ok(warnText(blocked.s).includes("memory"), "the user is told the list lives in memory");
  done.push("blocked open: it resolves to memory only instead of hanging");

  // 10. a write the browser refuses warns on the event that actually fires
  const full = run({quota: true}, {"strata.history": "true"});
  await wait();
  full.s.messages.push(msg("a three megabyte answer"));
  full.s.saveChat();
  await wait();
  assert.ok(warnText(full.s).includes("cannot keep more"), "the quota warning is shown on abort");
  full.s.saveChat();
  await wait();
  assert.strictEqual(warns(full.s).length, 1, "it warns once, not on every write");
  done.push("quota: the warning fires on the abort event");

  // 12. pictures are stored as names only
  const pic = run({}, {"strata.history": "true"});
  await wait();
  pic.s.chats[0].messages.push({role: "user", text: "the photo", time: Date.now(),
                                images: [{name: "photo.png", url: "data:image/png;base64,AAA"}]});
  pic.s.saveChat();
  await wait();
  assert.deepStrictEqual(pic.records[pic.s.chat.id].messages[0].images, [{name: "photo.png", url: "data:image/png;base64,AAA"}],
                         "the IndexedDB record keeps the image data URL, so a reload can still show it");
  done.push("pictures: bytes kept in the IndexedDB record (stripped only for the localStorage single-chat)");

  // 13. the search covers the title and the message text
  const search = run({}, {"strata.history": "true"}, {
    a: {id: "a", title: "the garden", time: Date.now(), messages: [msg("watering the tomatoes")]},
    b: {id: "b", title: "a chat about code", time: Date.now(), messages: [msg("nothing here")]},
    c: {id: "c", title: "tomatoes again", time: Date.now(), messages: [msg("a different question")]}});
  await wait();
  assert.strictEqual(rows(search.s), 3, "all three chats show");
  search.s.setQuery("tomatoes");
  assert.strictEqual(rows(search.s), 2, "two match: one by title, one by its message text");
  search.s.setQuery("code");
  assert.strictEqual(rows(search.s), 1, "one by title only");
  search.s.setQuery("nothing here");
  assert.strictEqual(rows(search.s), 1, "one by its message text");
  done.push("search: titles and message text");

  // 14. the day groups.  Built from local calendar midnights, not from `Date.now() - N * 86400000`: the groups
  // are calendar days now (todo #sidebar-yesterday), and an arithmetic offset lands on a different calendar day
  // depending on the wall-clock time the test runs at, so a fixed hour (noon) on a fixed day is what is stable.
  const now14 = new Date();
  const at14 = (d) => new Date(now14.getFullYear(), now14.getMonth(), now14.getDate() + d, 12, 0).getTime();
  const grouped = run({}, {"strata.history": "true"}, {
    today: {id: "today", title: "today", time: at14(0), messages: [msg("a")]},
    yesterday: {id: "yesterday", title: "yesterday", time: at14(-1), messages: [msg("b")]},
    week: {id: "week", title: "week", time: at14(-5), messages: [msg("c")]},
    older: {id: "older", title: "older", time: at14(-40), messages: [msg("d")]}});
  await wait();
  assert.deepStrictEqual(groups(grouped.s), ["Today", "Yesterday", "Previous 7 days", qlabel(at14(-40))],
                         "the day groups - past 30 days it is a quarter bucket, not 'Older'");

  // the group names come out newest first, and a chat inside seven days is in the same group
  grouped.s.chats[0].time = at14(-2);
  grouped.s.renderSidebar();
  assert.deepStrictEqual(groups(grouped.s), ["Yesterday", "Previous 7 days", qlabel(at14(-40))], "the group follows the chat");
  done.push("day groups: Today, Yesterday, Previous 7 days, then a quarter past 30 days");

  // 15. rename through the field: Enter keeps the name, Escape gives it up
  const row = search.s.el("sidebar-list").children.find((c) => c.className.split(" ").includes("chat-item"));
  const target = search.s.chats.find((c) => c.id === "b");
  search.s.renameChat(row, target);
  const field = row.children.find((c) => c.className.split(" ").includes("chat-item__input"));
  assert.ok(field, "the row turned into a field");
  field.value = "renamed by the field";
  field._l["keydown"]({key: "Enter", preventDefault() {}});
  await wait();
  assert.strictEqual(search.records["b"].title, "renamed by the field", "Enter keeps the name");
  search.s.renameChat(search.s.el("sidebar-list").children.find((c) => c.className.split(" ").includes("chat-item")), target);
  const field2 = search.s.el("sidebar-list").children.find((c) => c.className.split(" ").includes("chat-item")).children.find((c) => c.className.split(" ").includes("chat-item__input"));
  field2.value = "given up";
  field2._l["keydown"]({key: "Escape", preventDefault() {}});
  await wait();
  assert.strictEqual(search.records["b"].title, "renamed by the field", "Escape gives the name up");
  done.push("rename: Enter keeps, Escape gives up");

  // 16. delete with Undo: the record comes back, and pressing Undo twice does not put it in twice
  const undo = run({}, {"strata.history": "true"}, {a: {id: "a", title: "the one", time: Date.now(), messages: [msg("hi")]}});
  await wait();
  undo.s.deleteChat(undo.s.chats[0]);
  await wait();
  assert.strictEqual(undo.s.chats.length, 1, "the open chat was replaced by a new one");
  assert.ok(!(("a") in undo.records), "the record is gone");
  const button = undo.s.el("toasts").children[0].children.find((c) => c.className.split(" ").includes("st-btn"));
  assert.ok(button, "the toast offers Undo");
  button.onclick();
  await wait();
  assert.strictEqual(undo.records["a"].title, "the one", "the record is back");
  assert.strictEqual(undo.s.chats.length, 2, "the chat you were in is put back next to the new one");
  button.onclick();
  await wait();
  assert.strictEqual(undo.s.chats.length, 2, "the second Undo does not put it in twice");
  done.push("delete with Undo: the record comes back, twice does not double");

  // 17. a read transaction that aborts still answers, so the page does not hang
  const aborted = run({abort: "DataError"}, {"strata.history": "true"},
                      {a: {id: "a", title: "the one", time: Date.now(), messages: [msg("hi")]}});
  await wait();
  assert.strictEqual(rows(aborted.s), 1, "the read answered empty instead of never resolving");
  assert.ok(!aborted.s.chats.some((c) => c.id === "a"), "so the record is not in the list");
  assert.ok(aborted.s.chat, "and the page still rendered a chat");
  done.push("read that aborts: it answers empty instead of never resolving");

  // 18. a transaction that aborts for another reason does not say the storage is full
  const bad = run({abort: "DataError"}, {"strata.history": "true"});
  await wait();
  bad.s.messages.push(msg("a chat that cannot be stored"));
  bad.s.saveChat();
  await wait();
  assert.ok(warnText(bad.s).includes("could not be saved"), "the message fits the error");
  assert.ok(!warnText(bad.s).includes("cannot keep more"), "and not the quota message");
  done.push("abort for another reason: the message is not the quota one");

  // 19. a chat that is not in the list is not the last one
  const stray = run({}, {"strata.history": "true"}, {
    a: {id: "a", title: "first", time: Date.now(), messages: [msg("one")]},
    b: {id: "b", title: "second", time: Date.now(), messages: [msg("two")]}});
  await wait();
  stray.s.deleteChat({id: "z", title: "not in the list", time: Date.now(), messages: [msg("x")]});
  await wait();
  assert.strictEqual(stray.s.chats.length, 2, "nothing was removed");
  assert.ok("a" in stray.records && "b" in stray.records, "both records are still there");
  done.push("delete: a chat the list does not hold removes nothing");

  // 20. nmrugg's report on #1787: a mouse click inside the rename field. The field lives inside the row, so the
  // click reaches the list's handler; opening the chat there re-renders the list, and the field is taken away
  // mid-click - the rename ends before the caret is placed.
  const click = run({}, {"strata.history": "true"}, {
    a: {id: "a", title: "the one", time: Date.now(), messages: [msg("hi")]}});
  await wait();
  const clickRow = click.s.el("sidebar-list").children.find((c) => c.className.split(" ").includes("chat-item"));
  click.s.renameChat(clickRow, click.s.chats[0]);
  const clickField = clickRow.children.find((c) => c.className.split(" ").includes("chat-item__input"));
  assert.ok(clickField, "the row turned into a field");
  clickField.value = "half-typed name";
  click.s.el("sidebar-list")._l["click"]({target: clickField});      // a click on the field's own text
  await wait();
  assert.ok(click.s.el("sidebar-list").children.includes(clickRow), "the list was not rebuilt: the field is still there");
  assert.strictEqual(click.records["a"].title, "the one", "the click does not commit a half-typed name");
  clickField._l["keydown"]({key: "Enter", preventDefault() {}});
  await wait();
  assert.strictEqual(click.records["a"].title, "half-typed name", "and the rename still finishes after the click");
  done.push("rename: a click inside the field leaves the rename open");

  // 21. closing the browser while a request is running asks first.  Driven through send() with a stream that
  // stops after one chunk, so it is the real path: a request puts the listener on, finishing takes it off, and
  // an idle page has none at all (a permanent one is what makes a browser refuse to keep the page in its
  // back/forward cache).
  let release;
  const leave = run({fetch: async () => ({ok: true, json: async () => ({}), body: {getReader: () => ({
    n: 0,
    read() {
      if (!this.n++) return Promise.resolve({done: false, value: new TextEncoder()
        .encode("data: " + JSON.stringify({choices: [{delta: {content: "hi"}}]}) + "\n\n")});
      return new Promise((res) => { release = () => res({done: true}); });
    }})}})}, {});
  await wait();
  const holds = () => (leave.win._l.beforeunload || []);
  const closeTheTab = () => { const e = {preventDefault() { e.canceled = true; }};
                              holds().forEach((f) => f(e)); return e; };
  assert.strictEqual(holds().length, 0, "an idle page does not hold the tab shut");
  assert.ok(!closeTheTab().canceled, "so closing it is not questioned");
  leave.s.el("input").value = "a question";
  const settled = leave.s.send();
  await wait();
  assert.ok(release, "the fake stream is waiting on its second read");
  assert.ok(leave.s.busy, "the request is in flight");
  assert.strictEqual(holds().length, 1, "while it runs the page holds the tab");
  assert.ok(closeTheTab().canceled, "closing now asks first");
  release();
  await settled;
  assert.strictEqual(leave.s.busy, null, "the request finished");
  assert.strictEqual(leave.s.messages[1].text, "hi", "and the answer is on the screen");
  assert.strictEqual(holds().length, 0, "when it ends the hold is gone");
  leave.s.setBusy(false);
  assert.strictEqual(holds().length, 0, "ending twice does not throw and does not double-remove");
  done.push("leave warning: on while a request runs, off when it ends, none on an idle page");

  // 22. "Show thinking" (todo #keep-thinking-open, now one three-way control with the calls): "folded" | "live" | "always".
  // The setting drives the details' open attribute - for a finished answer, for one still streaming, and for a
  // chat re-rendered later (renderChat builds each message with msgEl) - and a block the user opened or closed
  // themselves is still left alone.
  const th = run({}, {});
  await wait();
  const thinkMsg = (m) => th.s.msgEl(m, 0);      // msgEl renders an assistant message exactly as renderChat does
  const detOf = (el, n = 0) => el.querySelector(".st-bubble")._blocks[n].el;   // thinking is a part of the bubble now
  assert.strictEqual(th.s.settings.show, "live", "the default is the middle one, fold when done");
  let done1 = thinkMsg({role: "assistant", text: "the answer", reasoning: "why it answered", time: Date.now()});
  assert.notStrictEqual(detOf(done1).open, true, "live: the thinking of a finished answer stays closed");
  th.s.setSettings({show: "always"});
  done1 = thinkMsg({role: "assistant", text: "the answer", reasoning: "why it answered", time: Date.now()});
  assert.strictEqual(detOf(done1).open, true, "always: it is open, answer already written");
  assert.ok((detOf(done1).querySelector(".thinking")._html || "").includes("why it answered"), "and its text is filled in (as markdown)");
  const live = {role: "assistant", text: "", reasoning: "still going", time: Date.now()};
  const liveEl = th.s.msgEl(live, 0);
  th.s.updateAssistant(liveEl, live, true);
  assert.strictEqual(detOf(liveEl).open, true, "always: open while it streams too");
  detOf(liveEl).dataset.touched = "1";                     // the user clicked the block itself
  detOf(liveEl).open = false;
  th.s.updateAssistant(liveEl, live, true);
  assert.strictEqual(detOf(liveEl).open, false, "the page does not fight a click the user made");
  // "live" opens the run that is streaming and folds it when the answer starts - the old default, named
  const showLive = run({}, {});
  await wait();
  const showMsg = {role: "assistant", text: "", reasoning: "still going", time: Date.now()};
  const showEl = showLive.s.msgEl(showMsg, 0);
  showLive.s.updateAssistant(showEl, showMsg, true);
  assert.strictEqual(detOf(showEl).open, true, "live: open while it streams");
  showLive.s.updateAssistant(showEl, {...showMsg, text: "the answer"}, false);
  assert.strictEqual(detOf(showEl).open, false, "and closed when the answer starts");
  // "folded" opens nothing, even mid-stream
  const showFold = run({}, {});
  await wait();
  showFold.s.setSettings({show: "folded"});
  const foldEl = showFold.s.msgEl({...showMsg, text: ""}, 0);
  showFold.s.updateAssistant(foldEl, {...showMsg, text: ""}, true);
  assert.strictEqual(detOf(foldEl).open, false, "folded: closed while it streams");
  assert.strictEqual(detOf(foldEl).querySelector(".think-preview").textContent, "still going",
                     "but its one-line preview is still there, so the reader knows what is behind the click");
  done.push("thinking: Show thinking folded/live/always drives the open attribute; live is the default; a user click wins");

  // 23. the same control for the calls (todo #keep-tool-calls-open, folded into Show thinking): a tool block nobody has clicked
  // follows it; once one is clicked, that choice wins for the rest of the turn.  The body (arguments, the
  // result as the model read it) is only built while the block is open, so "not open" is checked by its
  // absence, not by the preview line.
  const toolHtmlOf = (m) => too.s.toolHtml(m.tools[0], 0);
  const isOpen = (m) => toolHtmlOf(m).includes('data-tool="0" data-state="done" open');
  const bodyShown = (m) => toolHtmlOf(m).includes("<pre class=\"tool-call__pre tool-call__pre-result\">the result</pre>");
  const toolMsg = () => ({role: "assistant", text: "beforeafter", time: Date.now(),
                          tools: [{id: "t1", name: "x", state: "done", at: 6, result: "the result", round: 0}]});
  const too = run({}, {});
  await wait();
  assert.strictEqual(too.s.settings.show, "live", "the default is the middle one");
  let tm = toolMsg();
  assert.ok(!isOpen(tm), "live: a call that is already done is closed");
  assert.ok(!bodyShown(tm), "and its body is not built");
  too.s.setSettings({show: "always"});
  tm = toolMsg();
  assert.ok(isOpen(tm), "always: nobody has clicked it, so it is open");
  assert.ok(bodyShown(tm), "and the result the model read is shown");
  too.s.setSettings({show: "folded"});
  tm = toolMsg();
  assert.ok(!isOpen(tm), "folded: closed even though it is finished and readable");
  tm.tools[0].open = !too.s.toolOpen(tm.tools[0]);          // what a click records now (see 24)
  assert.ok(isOpen(tm), "a click opens it, control aside");
  tm.tools[0].open = !too.s.toolOpen(tm.tools[0]);
  assert.ok(!isOpen(tm), "and the next click closes it again");
  const tooLive = run({}, {});
  await wait();
  const tmLive = toolMsg();
  tmLive.tools[0].open = !tooLive.s.toolOpen(tmLive.tools[0]);
  assert.ok(isOpen(tmLive), "live: a click still opens a settled call");
  done.push("tool calls: Show thinking folded/live/always decides an untouched block; after a click the click decides");

  // 24. opening and closing a tool block while the engine writes (todo #tool-click-open).  The answer's bubble is rewritten
  // every frame, so a click handler that prevented the browser's own opening and asked for a rebuild lost the
  // click whenever the node was replaced between mousedown and mouseup.  Now the browser opens the block and the
  // page only remembers the state and fills in the body the block was built without.
  const tg = run({}, {});
  await wait();
  const tmsg = {role: "assistant", text: "beforeafter", time: Date.now(),
                tools: [{id: "t1", name: "x", state: "done", at: 6, result: "the result", round: 0}]};
  tg.s.messages.push(tmsg);
  const tmsgEl = tg.s.msgEl(tmsg, 0);
  // the stub does not parse innerHTML, so the test builds the block the page would have made for it
  const block = makeEl();
  block.tagName = "DETAILS"; block.className = "st-collapse tool-call"; block.dataset.tool = "0"; block.open = false;
  tmsgEl.appendChild(block);
  assert.ok(!tg.s.toolHtml(tmsg.tools[0], 0).includes("tool-call__pre-result"), "built closed, body empty");
  block.open = true;                                    // the browser did this, from the click, before any handler ran
  tg.s.el("chat")._l["toggle"]({target: block});
  assert.strictEqual(tmsg.tools[0].open, true, "the page remembered the choice on the tool");
  assert.ok(block.querySelector(".st-collapse__body")._html.includes("the result"), "and filled in the body");
  assert.ok(tg.s.toolHtml(tmsg.tools[0], 0).includes("<pre class=\"tool-call__pre tool-call__pre-result\">the result</pre>"),
            "a later paint would render it open, with its body");
  block.open = false;
  tg.s.el("chat")._l["toggle"]({target: block});
  assert.strictEqual(tmsg.tools[0].open, false, "closing it is remembered too");
  assert.ok(!tg.s.toolHtml(tmsg.tools[0], 0).includes("tool-call__pre-result"), "and a later paint keeps it closed");
  // the click listener itself must no longer touch tool blocks: it would prevent the opening again
  tg.s.el("chat")._l["click"]({target: block});
  assert.strictEqual(tmsg.tools[0].open, false, "a click through it changes nothing");
  // a thinking block still works the same way through the same listener
  const thblock = makeEl();
  thblock.tagName = "DETAILS"; thblock.className = "st-collapse think"; thblock.open = true;
  tmsgEl.appendChild(thblock);
  tg.s.el("chat")._l["toggle"]({target: thblock});
  assert.strictEqual(thblock.dataset.touched, "1", "the thinking block is marked as the user's own");
  done.push("tool calls: the browser opens them, the page remembers - a click is not lost to a rebuild");

  // 25. the answer is updated in place (todo #update-in-place).  What is asserted is element identity and the count of whole-
  // subtree assignments, because that is what the flicker is: each tool block carries two <use> references into
  // web/sprite.svg, and re-making them 60 times a second is what shows on screen.
  const rp = run({}, {});
  await wait();
  const rm = {role: "assistant", text: "para one\n\npara two", reasoning: "", time: Date.now(), tools: []};
  const rel = rp.s.msgEl(rm, 0);
  const bubble = rel.querySelector(".st-bubble");
  assert.strictEqual(bubble._sets, undefined, "the bubble was never innerHTML-assigned, only filled with parts");
  const first = bubble.children[0], last0 = bubble.children[1];
  assert.strictEqual(bubble.children.length, 2, "the first paint made one element per block");
  // growing the answer: one element replaced per frame, never the whole bubble
  const ins0 = bubble._ins || 0;
  for (let i = 0; i < 10; i++) { rm.text += " more"; rp.s.updateAssistant(rel, rm, true); }
  assert.strictEqual(bubble._sets, undefined, "growing the answer never re-assigns the bubble's innerHTML");
  assert.strictEqual(bubble._ins, ins0 + 10, "and it inserts exactly one element per frame: the block that grew");
  assert.strictEqual(bubble.children[0], first, "the settled block is the same element, not a copy of it");
  assert.notStrictEqual(bubble.children[1], last0, "the growing block was replaced");
  // thinking frames with the answer unchanged: nothing in the bubble is touched.  The thinking block has to
  // exist first - with todo #think-per-round a new run is itself a part, so the frame that creates one does add an element
  rm.reasoning = "primed";
  rp.s.updateAssistant(rel, rm, true);
  const before = bubble.children.slice(), insA = bubble._ins;
  for (let i = 0; i < 10; i++) { rm.reasoning += " hmm"; rp.s.updateAssistant(rel, rm, true); }
  assert.deepStrictEqual(bubble.children, before, "a thinking frame touches no element of the answer");
  assert.strictEqual(bubble._ins, insA, "and inserts nothing");
  assert.strictEqual(bubble._sets, undefined, "and assigns no innerHTML");
  // a tool call arrives: it is a top-level part, and the settled text keeps its element - nothing moves
  const textEl = bubble.children.find((c) => (c._html || "").includes("<p>"));   // the settled paragraph, as it is now
  rm.tools.push({id: "c1", name: "easyCMP__fs_read", server: "easyCMP", tool: "fs_read", state: "writing",
                 at: rm.text.length, rat: 0});
  rp.s.updateAssistant(rel, rm, true);
  const det = bubble.children.find((c) => (c.className || "").includes("tool-call"));
  assert.ok(det, "the call is a part of the bubble, at the same level as the text");
  assert.ok(bubble.children.includes(textEl), "and the settled text kept its element: nothing moved");
  const nameSpan = det.querySelector(".tool-call__name");
  const insB = bubble._ins;
  const n0 = bubble.children.length;
  for (let i = 0; i < 10; i++) { rm.reasoning += " hmm"; rp.s.updateAssistant(rel, rm, true); }
  assert.strictEqual(bubble.children.length, n0, "thinking frames add nothing to the bubble");
  assert.strictEqual(bubble._ins, insB, "and insert nothing anywhere");
  assert.strictEqual(bubble.children.find((c) => (c.className || "").includes("tool-call")), det,
                     "the tool block is still the same element");
  assert.strictEqual(det.querySelector(".tool-call__name"), nameSpan, "and so is the span inside its summary");
  Object.assign(rm.tools[0], {state: "running", arguments: {path: "a.txt"}, round: 1, open: true});
  rp.s.updateAssistant(rel, rm, true);
  assert.strictEqual(det.querySelector(".st-badge").textContent, "Running", "the badge follows the state");
  assert.strictEqual(det.querySelector(".tool-call__name"), nameSpan, "with the elements untouched");
  const box = det.querySelector(".st-collapse__body");
  // the block was open from the frame it was made (the default is "live" and this call is being written), so
  // its body was built then and the arguments arrive by text afterwards - which is the point of the parts
  // machinery.  box._html is the first build; the live text is what the reader actually sees.
  const preArgs = box.querySelector(".tool-call__pre-args");
  assert.strictEqual(preArgs.textContent, JSON.stringify({path: "a.txt"}, null, 2),
                     "the open block shows the arguments, written as text into the element it was built with");
  assert.ok(!(box._html || "").includes("tool-call__pre-result"), "and there was no result to show yet");
  Object.assign(rm.tools[0], {state: "done", result: "the file", chars: 8, ok: true, ms: 412});
  rp.s.updateAssistant(rel, rm, true);
  assert.strictEqual(box.querySelector(".tool-call__pre-result").textContent, "the file",
                     "the result the model read is written as text, not re-parsed");
  const boxSets = box._sets, boxIns = box._ins || 0;
  rp.s.updateAssistant(rel, rm, true);
  assert.strictEqual(box._sets, boxSets, "the body was built once, not re-parsed on every paint");
  assert.strictEqual(box._ins || 0, boxIns, "and nothing new was inserted into it");
  assert.strictEqual(bubble._sets, undefined, "still no whole-bubble assignment in the whole stream");
  done.push("flash: the answer is updated in place - settled blocks and tool icons keep their identity");

  // 26. my own messages as markdown (todo #md-per-author and #6).  Off is the page from before: the exact characters typed,
  // nothing parsed.  On uses the answers' renderer, which escapes first - so what matters here is that nothing
  // typed can turn into markup, and that the prompt still carries the raw text either way.
  const u = run({}, {});
  await wait();
  assert.strictEqual(u.s.settings.mdmine, true, "on is the default now (the human asked for it)");
  const md = "**bold** and `code`\n\n- one\n- two\n\n```\nplain <code>\n```";
  const raw = "a <img src=x onerror=alert(1)> tag and [a link](javascript:alert(1))";
  const bubbleOf = (el) => el.children.find((c) => c.className === "st-bubble");
  let ub = bubbleOf(u.s.msgEl({role: "user", text: md, time: Date.now()}, 0));
  assert.ok(ub._html.includes("<strong>bold</strong>"), "on by default: bold became markup");
  u.s.setSettings({mdmine: false});
  ub = bubbleOf(u.s.msgEl({role: "user", text: md, time: Date.now()}, 0));
  assert.strictEqual(ub.textContent, md, "off: the bubble holds exactly what was typed");
  assert.ok(!("_html" in ub), "off: nothing was parsed as html");
  u.s.setSettings({mdmine: true});
  ub = bubbleOf(u.s.msgEl({role: "user", text: md, time: Date.now()}, 0));
  assert.ok(ub._html.includes("<strong>bold</strong>"), "on: bold became markup");
  assert.ok(ub._html.includes('<code class="inline">code</code>'), "on: inline code");
  assert.ok(ub._html.includes("<ul><li>one</li><li>two</li></ul>"), "on: a list");
  assert.ok(ub._html.includes("<pre><code>plain &lt;code&gt;</code></pre>"), "on: a fence, its own < escaped");
  ub = bubbleOf(u.s.msgEl({role: "user", text: raw, time: Date.now()}, 0));
  assert.ok(ub._html.includes("&lt;img src=x onerror=alert(1)&gt;"), "a tag you typed stays text");
  assert.ok(!ub._html.includes("<img"), "and no img element appears");
  assert.ok(!ub._html.includes("<a href=\"javascript:"), "and a javascript: target never becomes a link");
  u.s.messages.length = 0;
  u.s.messages.push({role: "user", text: raw, time: Date.now()});
  assert.strictEqual(u.s.apiMessages()[0].content, raw, "the prompt still carries exactly what was typed");
  done.push("my messages: markdown renders them when the switch is on, and nothing typed becomes markup");

  // 27. the defaults per author, and the "md" button in a message's own meta row (todo #md-per-author and #6 as the human
  // asked for them): the drawer sets the default for each side, the button overrides that one message, and the
  // choice is kept on the message so it survives a reload.
  const dd = run({}, {});
  await wait();
  assert.strictEqual(dd.s.settings.mdmine, true, "mine: on by default now (the human asked)");
  assert.strictEqual(dd.s.settings.mdtheirs, true, "the model's: on by default, as the page always drew them");
  const mdText = "**bold** line\nplain second line";
  const um = {role: "user", text: "**bold**", time: Date.now()};
  const am = {role: "assistant", text: mdText, reasoning: "", time: Date.now()};
  dd.s.messages.length = 0;
  dd.s.messages.push(um, am);
  const uel = dd.s.msgEl(um, 0), ael = dd.s.msgEl(am, 1);
  const ab = ael.querySelector(".st-bubble");
  assert.ok((ab.children[0]._html || "").includes("<strong>bold</strong>"), "the answer is markdown by default");
  // my message, through its own button.  Mine is on by default now, so the button's first click turns it OFF
  // and the second turns it back on - both directions are the point of the per-message override.
  const ubtn = makeEl();
  ubtn.attrs["data-md-toggle"] = ""; ubtn.attrs["aria-checked"] = "true";
  uel.appendChild(ubtn);
  dd.s.el("chat")._l["click"]({target: ubtn});
  assert.strictEqual(um.md, false, "the message now has a choice of its own: off");
  assert.strictEqual(ubtn.attrs["aria-checked"], "false", "and the switch shows that choice");
  assert.strictEqual(uel.querySelector(".st-bubble").textContent, "**bold**", "off: exactly what was typed");
  dd.s.el("chat")._l["click"]({target: ubtn});
  assert.strictEqual(um.md, true, "click again and it is on");
  assert.ok(uel.querySelector(".st-bubble")._html.includes("<strong>bold</strong>"), "my message became markdown");
  // the answer, through its own button: plain text, one element, the model's line break kept
  const abtn = makeEl();
  abtn.attrs["data-md-toggle"] = ""; abtn.attrs["aria-checked"] = "true";
  ael.appendChild(abtn);
  dd.s.el("chat")._l["click"]({target: abtn});
  assert.strictEqual(am.md, false, "the answer's own choice is off");
  assert.strictEqual(ab.children.length, 1, "one element for the whole text part");
  assert.ok(ab.children[0]._html.includes("md-plain"), "the plain element");
  assert.strictEqual(ab.children[0].textContent, mdText, "the characters it wrote, newline and all");
  assert.strictEqual(ab.children[0].children.length, 0, "and nothing inside it");
  // the default off for the model's messages, with no per-message choice
  const pp = run({}, {});
  await wait();
  pp.s.setSettings({mdtheirs: false});
  const pm = {role: "assistant", text: mdText, reasoning: "", time: Date.now()};
  const pb = pp.s.msgEl(pm, 0).querySelector(".st-bubble");
  assert.strictEqual(pb.children.length, 1, "off: one element for the whole answer");
  assert.strictEqual(pb.children[0].textContent, mdText, "raw, exactly as it wrote it");
  // and a plain answer still updates in place while it streams: one element, textContent only
  const pm2 = {role: "assistant", text: "one line", reasoning: "", time: Date.now()};
  const pel2 = pp.s.msgEl(pm2, 0);
  const pb2 = pel2.querySelector(".st-bubble");
  const pel0 = pb2.children[0], pins0 = pb2._ins || 0, psets0 = pb2._sets;
  for (let i = 0; i < 8; i++) { pm2.text += " more"; pp.s.updateAssistant(pel2, pm2, true); }
  assert.strictEqual(pb2.children[0], pel0, "the plain element is the same one through 8 updates");
  assert.strictEqual(pb2._ins || 0, pins0, "no element inserted");
  assert.strictEqual(pb2._sets, psets0, "no innerHTML assigned");
  assert.strictEqual(pel0.textContent, pm2.text, "its text is the whole answer so far");
  done.push("md: defaults per author, and a per-message switch that keeps its choice with the chat");

  // 28. nothing that only pretends to be output (todo #no-placeholder): no "Writing", no caret, and no answer bubble at
  // all until the model has produced something real.  The thinking block is what shows while it thinks.
  const cz = run({}, {});
  await wait();
  const cmsg = {role: "assistant", text: "", reasoning: "thinking first", time: Date.now()};
  const cels = cz.s.msgEl(cmsg, 0);
  cz.s.updateAssistant(cels, cmsg, true);          // the streaming paint, the way send()'s frame loop does it
  const cbul = cels.querySelector(".st-bubble");
  assert.ok(cbul.className.includes("thinking-only"), "thinking-only: the element exists (the thinking lives in it now)");
  assert.strictEqual(cbul.hidden, false, "...but it is not hidden, it has no chrome instead (app.css)");
  assert.strictEqual(cels.querySelector(".st-msg__meta").hidden, false, "the meta row stays visible while thinking, to show live stats (todo #edit-posts)");
  assert.strictEqual(cbul._sets, undefined, "nothing was ever written into the bubble: no placeholder");
  assert.ok(!cbul.className.includes("cursor"), "and no caret class on it");
  assert.strictEqual(detOf(cels).hidden, false, "the thinking block is what is visible");
  cmsg.text = "the answer begins";
  cz.s.updateAssistant(cels, cmsg, true);
  assert.strictEqual(cbul.hidden, false, "the bubble is a real box once there is text");
  assert.ok(!cbul.className.includes("thinking-only"), "and its chrome is back");
  assert.strictEqual(cels.querySelector(".st-msg__meta").hidden, false, "and the meta row with it");
  assert.ok(cbul.children.some((c) => (c._html || "").includes("the answer begins")), "drawn once, as a part");
  assert.strictEqual(cbul._sets, undefined, "and still no whole-bubble assignment anywhere in the turn");
  // a tool call is real output too: the bubble shows for it, before any text arrives
  const tcall = {role: "assistant", text: "", reasoning: "", time: Date.now(),
                 tools: [{id: "c1", name: "x", state: "writing", at: 0, rat: 0}]};
  assert.strictEqual(cz.s.msgEl(tcall, 0).querySelector(".st-bubble").hidden, false, "a call being written is output");
  // a finished turn that delivered nothing keeps its meta row, so it is still visible as a turn
  const eom = {role: "assistant", text: "", reasoning: "", time: Date.now(), stopped: true};
  const eoel = cz.s.msgEl(eom, 0);
  assert.strictEqual(eoel.querySelector(".st-bubble").hidden, true, "no empty box for it");
  assert.strictEqual(eoel.querySelector(".st-msg__meta").hidden, false, "but the row stays");
  assert.strictEqual(eoel.querySelector(".meta-text").textContent, "Stopped", "and says what happened");
  // an error is not output: the bubble stays closed and the reason sits in its own block under it (the owner,
  // 2026-11-28 - the error used to replace the message and everything in it)
  const em = {role: "assistant", text: "", error: "the request failed", time: Date.now()};
  const emel = cz.s.msgEl(em, 0);
  assert.strictEqual(emel.querySelector(".st-bubble").hidden, true, "no empty box for it");
  const ebox = emel.querySelector(".msg-error");
  assert.strictEqual(ebox.hidden, false, "the reason is shown");
  assert.strictEqual(ebox.querySelector(".msg-error__text").textContent, "the request failed", "in its own element");
  // the stub does not parse markup inside an inserted element, so the button is checked in the row's own markup
  assert.ok(/data-msg-retry[^>]*>Try again</.test(emel._html || ""), "with the way out beside it");
  assert.strictEqual(emel.querySelector(".st-msg__meta").hidden, false, "and the row stays");
  done.push("no fake output: no Writing, no caret, no bubble until text or a tool call; an error is its own block, not output");

  // 29. the settings drawer warns before it throws away changes (todo #drawer-discard-warn).  Only Apply writes, so closing on
  // the X, the scrim or Escape used to discard whatever the switches had been moved to, silently.
  const dr = run({}, {});
  await wait();
  dr.s.openDrawer(true);
  await wait();                                   // let the panel finish reading the server's share state
  assert.strictEqual(dr.s.drawerDirty(), false, "opening the panel changes nothing");
  dr.s.el("drawer-close").onclick();              // the X, not the function: what the page actually wires up
  assert.strictEqual(dr.confirms.length, 0, "closing with nothing changed asks nothing");
  assert.strictEqual(dr.s.el("drawer").dataset.open, "false", "and it closes");
  dr.s.openDrawer(true);
  await wait();
  dr.s.el("s-temp").value = 0.9;
  assert.strictEqual(dr.s.drawerDirty(), true, "a moved slider is an unapplied change");
  dr.confirmAnswer.yes = false;
  dr.s.el("scrim").onclick();                     // and the scrim, the third way out is the Escape key
  assert.strictEqual(dr.confirms.length, 1, "closing asks first");
  assert.strictEqual(dr.s.el("drawer").dataset.open, "true", "a refused discard leaves the panel open");
  assert.strictEqual(dr.s.settings.temperature, 0.6, "and the setting in force is untouched");
  dr.confirmAnswer.yes = true;
  dr.s.el("scrim").onclick();
  assert.strictEqual(dr.confirms.length, 2, "it asked again");
  assert.strictEqual(dr.s.el("drawer").dataset.open, "false", "agreeing closes it");
  assert.strictEqual(dr.s.settings.temperature, 0.6, "discarded, exactly as the warning said");
  dr.s.openDrawer(true);
  await wait();
  dr.s.el("s-temp").value = 0.9;
  await dr.s.el("s-apply").onclick();
  assert.strictEqual(dr.confirms.length, 2, "Apply asks nothing");
  assert.strictEqual(dr.s.el("drawer").dataset.open, "false", "and Apply closes");
  assert.strictEqual(dr.s.settings.temperature, 0.9, "and Apply is what writes the setting");
  const d2 = run({}, {});
  await wait();
  d2.s.openDrawer(true);
  await wait();
  d2.s.el("s-mdmine").setAttribute("aria-checked", "false");   // mine is on by default now, so "moved" means off
  assert.strictEqual(d2.s.drawerDirty(), true, "a switch moved counts as unapplied too");
  const d3 = run({}, {});
  await wait();
  d3.s.openDrawer(true);
  await wait();
  d3.confirmAnswer.yes = false;                   // the tool-round-thinking switch asks its own question first
  d3.s.el("s-mcpthink").onclick();
  assert.strictEqual(d3.s.el("s-mcpthink").getAttribute("aria-checked"), "false", "a refused flip left it off");
  assert.strictEqual(d3.s.drawerDirty(), false, "so it is not an unapplied change");
  assert.strictEqual(d3.confirms.length, 1, "one question only: the switch's own, not a discard prompt");
  const d4 = run({}, {});
  await wait();
  d4.s.openDrawer(true);
  await wait();
  d4.s.el("s-share").setAttribute("aria-checked", "true");
  assert.strictEqual(d4.s.drawerDirty(), true, "the share switch counts: until Apply it is worth nothing");
  done.push("drawer: closing with unapplied changes asks; Apply asks nothing; a refused flip is not a change");

  // 30. the thinking block follows its own text only if you were already at the bottom of it.  The stub does not
  // grow scrollHeight when text is set, so what is checked is the decision (follow or leave alone) and where it
  // scrolls to, measured from the geometry before the update - which is exactly the order the page uses.
  const sc = run({}, {});
  await wait();
  const smsg = {role: "assistant", text: "", reasoning: "one", time: Date.now()};
  const sels = sc.s.msgEl(smsg, 0);
  const sbody = detOf(sels).querySelector(".thinking");
  sbody.clientHeight = 420;
  sbody.scrollHeight = 420; sbody.scrollTop = 0;
  smsg.reasoning = "line of thinking\n".repeat(40);
  sc.s.updateAssistant(sels, smsg, true);
  assert.strictEqual(sbody.scrollTop, 420, "at the bottom: it follows the new thinking");
  sbody.scrollHeight = 1200; sbody.scrollTop = 100;      // the reader scrolled up to re-read
  smsg.reasoning += "more thinking\n".repeat(40);
  sc.s.updateAssistant(sels, smsg, true);
  assert.strictEqual(sbody.scrollTop, 100, "scrolled up: not yanked to the bottom");
  sbody.scrollTop = 1200 - 420 - 30;                    // 30px off the bottom: still "at" it
  sc.s.updateAssistant(sels, smsg, true);
  assert.strictEqual(sbody.scrollTop, 1200, "just off the bottom: it still follows");
  // and a finished message is never dragged: a history block opened with "Show thinking: Always" shows where you
  // left it, not the end of the reasoning
  const o = run({}, {});
  await wait();
  o.s.setSettings({show: "always"});
  const om = {role: "assistant", text: "the answer", reasoning: "what it thought", time: Date.now()};
  const oel = o.s.msgEl(om, 0);
  const ob = detOf(oel).querySelector(".thinking");
  ob.clientHeight = 20; ob.scrollHeight = 900; ob.scrollTop = 500;
  o.s.updateAssistant(oel, om, false);
  assert.ok((ob._html || "").includes("what it thought"), "a finished block is filled in (as markdown)");
  assert.strictEqual(ob.scrollTop, 500, "and is not dragged to the bottom");
  done.push("thinking: auto-scroll follows only when you were already at the bottom of it");

  // 31. the composer keeps its text per conversation and across a reload: type in one chat, switch away, come
  // back, and it is still there.  Sending spends it.
  const g = run({}, {"strata.history": "true", "strata.chatId": JSON.stringify("a")},
                {a: {id: "a", title: "chat a", time: Date.now(), messages: [msg("first")]},
                 b: {id: "b", title: "chat b", time: Date.now(), messages: [msg("second")]}});
  await wait();
  assert.strictEqual(g.s.chatId, "a", "chat a is open");
  g.s.el("input").value = "half a question about a";
  g.s.el("input")._l["input"]();                       // the page's own input handler saves as you type
  assert.strictEqual(JSON.parse(g.stored["strata.draft.a"]), "half a question about a", "kept under this chat");
  g.s.openChat("b");
  await wait();
  assert.strictEqual(g.s.el("input").value, "", "switching to b empties the box: b has no draft");
  g.s.el("input").value = "something for b";
  g.s.el("input")._l["input"]();
  g.s.openChat("a");
  await wait();
  assert.strictEqual(g.s.el("input").value, "half a question about a", "back to a and the text is there");
  const g2 = run({}, JSON.parse(JSON.stringify(g.stored)), JSON.parse(JSON.stringify(g.records)));
  await wait();
  assert.strictEqual(g2.s.el("input").value, "half a question about a", "and a reload finds it again");
  g2.s.el("input").value = "asking now";
  g2.s.el("input")._l["input"]();
  await g2.s.send();
  assert.strictEqual(JSON.parse(g2.stored["strata.draft.a"]), "", "sending spends the draft");
  assert.strictEqual(g2.s.el("input").value, "", "and the box is empty");
  // a blank chat is never written to the store and its id is invented per load, so its draft is the one "blank"
  const bl = run({}, {"strata.history": "true"}, {});
  await wait();
  bl.s.el("input").value = "a fresh question";
  bl.s.el("input")._l["input"]();
  assert.strictEqual(JSON.parse(bl.stored["strata.draft.blank"]), "a fresh question", "the blank chat's draft");
  const bl2 = run({}, JSON.parse(JSON.stringify(bl.stored)), {});
  await wait();
  assert.notStrictEqual(bl2.s.chatId, bl.s.chatId, "the blank chat has a different id on the new load");
  assert.strictEqual(bl2.s.el("input").value, "a fresh question", "and the draft is still found");
  // and New chat reuses the blank chat that is already there instead of adding a second
  const n = run({}, {"strata.history": "true", "strata.chatId": JSON.stringify("full")},
                {full: {id: "full", title: "full", time: Date.now(), messages: [msg("used")]},
                 blank: {id: "blank", title: "", time: Date.now(), messages: []}});
  await wait();
  assert.strictEqual(n.s.chatId, "full", "a used chat is open");
  n.s.startChat();
  await wait();
  assert.strictEqual(n.s.chatId, "blank", "New chat reused the blank chat already in the list");
  assert.strictEqual(n.s.chats.length, 2, "and did not add a third row to it");
  done.push("drafts: the box keeps its text per chat and across a reload, and New chat reuses a blank chat");

  // 32. a conversation that still holds unsent text is marked in the list.  The stub does not parse the row's
  // innerHTML, so what is checked is the markup the page generates for the row.
  const mk = run({}, {"strata.history": "true", "strata.chatId": JSON.stringify("a")},
                 {a: {id: "a", title: "chat a", time: Date.now(), messages: [msg("first")]},
                  b: {id: "b", title: "chat b", time: Date.now(), messages: [msg("second")]}});
  await wait();
  const titleNode = (id) => {
    const r = mk.s.el("sidebar-list").children.find((x) => x.dataset.id === id);
    return (r.children || []).find((c) => (c.className || "").split(/\s+/).includes("chat-item__title")) || {};
  };
  const rowHtml = (id) => mk.s.el("sidebar-list").children.find((r) => r.dataset.id === id)._html || "";
  assert.ok(!(titleNode("a").className || "").includes("draft"), "nothing marked yet");
  mk.s.el("input").value = "typing in a";
  mk.s.el("input")._l["input"]();
  mk.s.openChat("b");
  await wait();
  assert.ok((titleNode("a").className || "").includes("draft"), "chat a is marked: it has unsent text");
  assert.ok(!(titleNode("b").className || "").includes("draft"), "chat b is not");
  assert.ok(String(titleNode("a").getAttribute("title") || "").includes("(has draft)"), "and the tooltip says why");
  mk.s.openChat("a");
  await wait();
  assert.strictEqual(mk.s.el("input").value, "typing in a", "and opening it gives the text back");
  mk.s.el("input").value = "";
  mk.s.el("input")._l["input"]();
  mk.s.openChat("b");
  await wait();
  assert.ok(!(titleNode("a").className || "").includes("draft"), "an emptied draft clears the marker");
  done.push("chat list: a conversation with unsent text is marked with an asterisk");

  // 33. the final layout, after two tries at nesting: everything top level, in the order it happened.
  const gr = run({}, {});
  await wait();
  const gm = {role: "assistant", text: "I'll read the file first.Now let me run it.here is the answer",
              reasoning: "first thought", time: Date.now(),
              tools: [{id: "c1", name: "easyCMP__fs_read", state: "done", at: 25, rat: 13, ms: 400,
                       result: "r1", round: 1}]};
  const gel = gr.s.msgEl(gm, 0);
  gr.s.el("chat").appendChild(gel);                            // the toggle listener sits on #chat
  gr.s.messages.length = 0; gr.s.messages.push(gm);            // the listener looks the message up by index
  const gb = gel.querySelector(".st-bubble");
  gr.s.updateAssistant(gel, gm, true);
  gm.reasoning += "\n\nsecond thought";
  gm.tools.push({id: "c2", name: "easyCMP__run_cmd", state: "done", at: 43, rat: 29, ms: 900,
                 result: "r2", round: 2});
  gr.s.updateAssistant(gel, gm, false);
  assert.deepStrictEqual(gb._parts.map((p) => p.kind),
                         ["think", "text", "tool", "think", "text", "tool", "text"],
                         "think, what it said, its call, think, what it said, its call, answer - nothing folded");
  assert.strictEqual(gb._parts.filter((p) => p.kind === "group").length, 0, "no containers any more");
  assert.strictEqual(gb._blocks.length, 2, "two thinking blocks, one per round");
  assert.strictEqual(gb.children.filter((c) => (c.className || "").includes("tool-call")).length, 2,
                     "both calls at the top level, readable without a click");
  // "Show thinking: live" (the default) keeps a finished turn's thinking closed, so neither body is built -
  // what each block shows is its one-line preview.  Opening one fills it, which is the next two assertions.
  assert.strictEqual(gb._blocks[0].el.open, false, "live: a finished turn's thinking is closed");
  assert.strictEqual(gb._blocks[0].el.querySelector(".think-preview").textContent, "first thought",
                     "the run that streamed is still readable on the collapsed line");
  assert.strictEqual(gb._blocks[1].el.querySelector(".thinking").textContent, "", "the run that never streamed is empty");
  gb._blocks[0].el.open = true;                                // a real details fires the toggle event itself
  assert.ok((gb._blocks[0].el.querySelector(".thinking")._html || "").includes("first thought"),
                     "opening the first fills it with its own slice (as markdown)");
  gb._blocks[1].el.open = true;
  assert.ok((gb._blocks[1].el.querySelector(".thinking")._html || "").includes("second thought"),
                     "and it fills with only that run's slice, not the whole reasoning");
  // a run's seconds are stamped only when the NEXT run starts, so the title has to catch up on a later paint
  gm.tools[0].tsec = 4.2;
  gr.s.updateAssistant(gel, gm, false);
  assert.strictEqual(gb._blocks[0].el.querySelector(".think-title").textContent, "Thought for 4.2 s",
                     "the title catches up when the seconds arrive, instead of staying 'Thoughts'");
  assert.strictEqual(gb._blocks[1].el.querySelector(".think-title").textContent, "Thoughts",
                     "a run with no measured end yet says just that");
  // the tripwire: the layout is display only.  What goes back to the server must be byte for byte what it was,
  // or the engine's prompt prefix breaks at the first tool round and the chat re-reads everything after it
  // (serve/server.py:4470-4481, #2100)
  assert.strictEqual(JSON.stringify(gr.s.assistantMessages(gm, true)), JSON.stringify([
    {role: "assistant", content: "I'll read the file first.", tool_calls: [{id: "c1", type: "function",
        function: {name: "easyCMP__fs_read", arguments: "{}"}}], reasoning_content: "first thought"},
    {role: "tool", tool_call_id: "c1", content: "r1"},
    {role: "assistant", content: "Now let me run it.", tool_calls: [{id: "c2", type: "function",
        function: {name: "easyCMP__run_cmd", arguments: "{}"}}], reasoning_content: "second thought"},
    {role: "tool", tool_call_id: "c2", content: "r2"},
    {role: "assistant", content: "here is the answer"}]), "the replay is unchanged by the layout");
  assert.strictEqual(gm.reasoning, "first thought\n\nsecond thought", "and nothing rewrote the reasoning string");
  done.push("layout: think, text, call, think, text, call, answer - all top level, nothing folded");

  // 33b. the thinking that follows the LAST tool call is the one the model wrote before its answer, and the engine
  // decoded it: if the replay drops it, the template renders an EMPTY <think> for that turn (chat_template.jinja),
  // the token prefix breaks at the turn boundary, and every later request re-reads from the last checkpoint before
  // it - which for the first answer of a chat is the system prompt, and the whole conversation goes back to prefill.
  // "Keep tool round's thinking" only ever re-sent thinking that PRECEDES a call; this is the run after the last one.
  const tl = run({}, {});
  await wait();
  const th1 = "the thought that led to the call", th2 = "the thought before the answer";
  const tlm = {role: "assistant", text: "beforeafter", time: Date.now(),
               reasoning: th1 + "\n\n" + th2,
               tools: [{id: "c1", name: "x", state: "done", at: 6, rat: th1.length, result: "r", round: 0}]};
  assert.strictEqual(JSON.stringify(tl.s.assistantMessages(tlm, true)), JSON.stringify([
    {role: "assistant", content: "before", tool_calls: [{id: "c1", type: "function",
        function: {name: "x", arguments: "{}"}}], reasoning_content: th1},
    {role: "tool", tool_call_id: "c1", content: "r"},
    {role: "assistant", content: "after", reasoning_content: th2}]),
    "the answer's own thinking goes back too, or the prefix breaks at the last turn boundary");
  // the same for a turn with no tool calls at all: the model thought, then answered, and the engine holds both
  const nt = {role: "assistant", text: "an answer", reasoning: "a long thought about it", time: Date.now()};
  assert.strictEqual(JSON.stringify(tl.s.assistantMessages(nt, true)),
                     JSON.stringify([{role: "assistant", content: "an answer",
                                      reasoning_content: "a long thought about it"}]),
                     "a plain thinking turn keeps its thinking in the replay");
  // and the switch off still sends none of it - the default path is the smaller prompt, unchanged
  assert.strictEqual(JSON.stringify(tl.s.assistantMessages(nt, false)),
                     JSON.stringify([{role: "assistant", content: "an answer"}]),
                     "switch off: the thinking stays out, exactly as before");
  done.push("replay: the thinking after the last call, and a no-tool turn's thinking, go back to the server");

  // 34. a live thinking block grows with the reasoning.  The bug: the part kept the slice it was created with,
  // so a new thought bubble showed only its first chunk.
  const lv = run({}, {});
  await wait();
  const lm = {role: "assistant", text: "", reasoning: "one", time: Date.now()};
  const lel = lv.s.msgEl(lm, 0);
  lv.s.el("chat").appendChild(lel);
  const lbul = lel.querySelector(".st-bubble");
  lv.s.updateAssistant(lel, lm, true);
  for (const w of [" two", " three", " four"]) { lm.reasoning += w; lv.s.updateAssistant(lel, lm, true); }
  const ldet = lbul._blocks[0].el;
  assert.strictEqual(ldet.open, true, "the live block is open while it streams");
  assert.strictEqual(ldet.querySelector(".thinking").textContent, "one two three four", "and it keeps up");
  assert.strictEqual(ldet.querySelector(".think-preview").textContent, "one two three four", "and so does its preview");
  // the collapsed one-line summary, the way a tool block previews its result
  const fm = {role: "assistant", text: "the answer", reasoning: "line one\nline two\n" + "x".repeat(300),
              time: Date.now()};
  const fbul = lv.s.msgEl(fm, 0).querySelector(".st-bubble");
  const fprev = fbul._blocks[0].el.querySelector(".think-preview").textContent;
  assert.strictEqual(fprev, ("line one line two " + "x".repeat(300)).slice(0, 200),
                     "one line, whitespace collapsed, capped at 200 for the browser to ellipsize");
  assert.ok(!fprev.includes("\n"), "and never more than one line");
  done.push("thinking: a live block grows with the reasoning, and a collapsed one previews a single line");

  // 35. the saved Markdown follows the screen.  The old export wrote three piles - all thinking, then every
  // call, then the text - so a saved multi-round turn lost which thought led to which call.
  const ex = run({}, {});
  await wait();
  const xmm = {role: "assistant", text: "I'll read it.Now let me run it.done",
              reasoning: "first thought\n\nsecond thought", time: Date.now(),
              tools: [{id: "c1", name: "easyCMP__fs_read", server: "easyCMP", tool: "fs_read", state: "done",
                       at: 13, rat: 13, ms: 400, ok: true, result: "the file", round: 1},
                      {id: "c2", name: "easyCMP__run_cmd", server: "easyCMP", tool: "run_cmd", state: "done",
                       at: 31, rat: 29, ms: 900, ok: true, result: "the output", round: 2}]};
  const xmd = ex.s.turnMarkdown(xmm);
  const xat = (s) => xmd.indexOf(s);
  assert.ok(xat("Thoughts") >= 0 && xat("Thoughts") < xat("I'll read it."), "the first thought comes first");
  assert.ok(xat("I'll read it.") < xat("Tool easyCMP / fs_read"), "then what it said, then the call it made");
  assert.ok(xat("Tool easyCMP / fs_read") < xat("second thought"),
            "the second thought sits after that call, not in a pile at the top");
  assert.ok(xat("second thought") < xat("Now let me run it."), "and before the next round's text");
  assert.ok(xat("Now let me run it.") < xat("Tool easyCMP / run_cmd"), "then the second call");
  assert.ok(xat("Tool easyCMP / run_cmd") < xmd.lastIndexOf("done"), "and the answer last");
  assert.strictEqual((xmd.match(/<summary>Thoughts<\/summary>/g) || []).length, 2, "one block per thinking run");
  assert.ok(xmd.includes("<summary>Thoughts</summary>\n\nfirst thought\n\n</details>"), "each holds only its own run");
  assert.ok(xmd.includes("Tool easyCMP / fs_read · 0.4 s"), "a call shows how long it took, like the screen does");
  assert.ok(!xmd.includes("<summary>Thinking</summary>"), "no single merged thinking block any more");
  assert.ok(xmd.includes("```json\n{}\n```"), "the arguments are still there");
  // an unfinished call stays out of the record, as it always was, and an error is part of the turn
  const half = {role: "assistant", text: "did what it could", reasoning: "", time: Date.now(),
                tools: [{id: "c9", name: "x", state: "writing", at: 0, rat: 0}], error: "the request failed"};
  const hmd = ex.s.turnMarkdown(half, 2);
  assert.ok(!hmd.includes("Tool x"), "a call that never finished is not written up");
  assert.ok(hmd.includes("> the request failed"), "and the error is in the turn");
  done.push("export: the saved Markdown walks the same parts as the screen - think, text, call, think, text, call, answer");

  // 36. the copy button in three sizes, and a saved file named for the conversation rather than for the day
  const cp = run({}, {});
  await wait();
  const cm = {role: "assistant", text: "the answer", reasoning: "a thought", time: Date.now(),
              tools: [{id: "c1", name: "easyCMP__fs_read", server: "easyCMP", tool: "fs_read", state: "done",
                       at: 10, rat: 9, ms: 400, ok: true, result: "what it read", round: 1}]};
  // the clipboard takes the same shape the saved file has: thinking as a <details> block, then the text,
  // then (at the top level only) the call exactly as toolMarkdown writes it
  const think1 = "<details><summary>Thoughts</summary>\n\na thought\n\n</details>\n\nthe answer\n\n";
  const tool1 = "<details><summary>Tool easyCMP / fs_read \u00b7 0.4 s</summary>\n\n```json\n{}\n```\n\n```\nwhat it read\n```\n\n</details>\n\n";
  assert.strictEqual(cp.s.turnMarkdown(cm, 1), think1, "Shift: the thinking as a details block, then the text");
  assert.strictEqual(cp.s.turnMarkdown(cm, 2), think1 + tool1, "Ctrl+Shift: byte for byte what the export writes");
  assert.strictEqual(cp.s.turnMarkdown(cm), cp.s.turnMarkdown(cm, 2), "and the export's default level is everything");

  const cel = cp.s.msgEl(cm, 0);
  cp.s.el("chat").appendChild(cel);
  cp.s.messages.length = 0; cp.s.messages.push(cm);
  const cbtn = cel.querySelector("[data-msg-copy]");
  cbtn.attrs["data-msg-copy"] = "";
  cp.s.el("chat")._l["click"]({target: cbtn});
  cp.s.el("chat")._l["click"]({target: cbtn, shiftKey: true});
  cp.s.el("chat")._l["click"]({target: cbtn, shiftKey: true, ctrlKey: true});
  assert.deepStrictEqual(cp.copied, ["the answer", think1, think1 + tool1],
                         "the modifiers pick the size, and a plain click is unchanged");
  await wait();                                       // copyText awaits the clipboard, so the toasts are a tick later
  assert.strictEqual(cp.s.el("toasts").children.length, 3, "and each copy said something");
  assert.ok(cp.s.el("toasts").children.some((t) => (t.querySelector(".st-toast__title").textContent || "").includes("tool calls included")),
            "the biggest one says how much went onto the clipboard");
  // the file name: the conversation's own name first, and hostile characters gone
  assert.strictEqual(cp.s.safeFileName("You are working on Strata"), "You are working on Strata");
  assert.strictEqual(cp.s.safeFileName('what / next: a "quoted" name?'), "what next a quoted name");
  assert.strictEqual(cp.s.safeFileName("trailing dots and spaces...  "), "trailing dots and spaces");
  assert.strictEqual(cp.s.safeFileName("a\nnewline\tand    runs"), "a newline and runs");
  assert.strictEqual(cp.s.safeFileName("x".repeat(120)).length, 48, "capped so the path stays sane");
  assert.strictEqual(cp.s.safeFileName("You are working on Strata at /programs/Strata (branch fork)"),
                     "You are working on Strata at programs Strata", "cut at a word boundary, not mid-word");
  assert.strictEqual(cp.s.safeFileName("You are working on Strata at `/programs/Strata` (branch `fork`, remote Niko1221/Strata)."),
                     "You are working on Strata at programs Strata", "this chat's own title, backticks and slashes gone");
  assert.strictEqual(cp.s.safeFileName("///"), "strata-chat", "a name with nothing left falls back");
  assert.strictEqual(cp.s.safeFileName(""), "strata-chat", "and an empty one does too");
  done.push("copy: plain, Shift (+thinking), Ctrl+Shift (everything); export named for the conversation");

  // 37. switching conversations while one is answering (todo #switch-while-running).  The turn writes into its own message object
  // and paint() looks the row up each frame, so leaving and coming back neither loses the answer nor paints a
  // detached node - and the finished turn is saved into ITS chat, not whichever one happens to be open.
  const ctl = {step: null, flush: null}, sse = [];
  const readFrame = () => new Promise((res) => {
    ctl.step = () => {
      if (ctl.flush) ctl.flush();                  // paint first, as one animation frame would
      res(sse.length ? {done: false, value: new TextEncoder().encode(sse.shift())} : {done: true});
    };
  });
  const sw = run({fetch: async () => ({ok: true, body: {getReader: () => ({read: readFrame})}})},
    {"strata.history": "true", "strata.chatId": JSON.stringify("A")},
    {A: {id: "A", title: "chat A", time: Date.now(), messages: [msg("ask A")]},
     B: {id: "B", title: "chat B", time: Date.now(), messages: [msg("ask B")]}});
  await wait();
  ctl.flush = sw.flush;
  assert.strictEqual(sw.s.chatId, "A", "chat A is open");
  const frame = (o) => "data: " + JSON.stringify(o) + "\n\n";
  sse.push(frame({choices: [{delta: {reasoning_content: "thinking about it"}}]}), frame({choices: [{delta: {content: "first half"}}]}));
  sw.s.el("input").value = "go";
  const running = sw.s.send();                       // not awaited: the stream is still open
  await wait();
  ctl.step(); await wait();                          // the thinking frame
  ctl.step(); await wait();                          // the first content frame
  sw.s.openChat("B"); await wait();                  // switch away mid-answer
  const chatA = sw.s.chats.find((c) => c.id === "A");
  const turnOf = (c) => c.messages[c.messages.length - 1];        // ask A, my "go", then the assistant turn
  sse.push(frame({choices: [{delta: {content: " and the rest"}}]}));
  ctl.step(); await wait();
  assert.strictEqual(turnOf(chatA).text, "first half and the rest", "the turn kept writing into its own chat");
  assert.strictEqual(sw.s.chatId, "B", "and B is what is on screen");
  assert.strictEqual(sw.s.el("chat").children.filter((e) => e.className.includes("st-msg")).length, 1,
                     "B shows B's one message, not A's three");
  sw.s.openChat("A"); await wait();                  // back: renderChat rebuilt every row
  sse.push(frame({choices: [{delta: {content: " done"}}]}));
  ctl.step(); await wait(); ctl.step(); await wait();  // the last frame, then the end (which paints first)
  await running;
  const htmlOf = (e) => [e._html || "", ...(e.children || []).map(htmlOf)].join("|");
  assert.strictEqual(turnOf(chatA).text, "first half and the rest done", "the turn finished in chat A");
  assert.ok(htmlOf(sw.s.el("chat")).includes("first half and the rest done"),
            "paint found the rebuilt row and drew into it, not a detached node");
  assert.strictEqual(sw.records["A"].messages[2].text, "first half and the rest done",
                     "and it was saved into chat A's record");
  assert.strictEqual(sw.records["B"].messages.length, 1, "chat B's record was never written to");
  done.push("switching chats mid-answer: the turn keeps its conversation and paints the rebuilt row");

  // 39. the row says what is happening in it: a spinner while a turn answers there, and a dot when a reply
  // lands in a conversation you are not looking at.  One slot, one marker, priority run > new > draft.
  const ctl39 = {step: null, flush: null}, q39 = [];
  const read39 = () => new Promise((res) => {
    ctl39.step = () => {
      if (ctl39.flush) ctl39.flush();
      res(q39.length ? {done: false, value: new TextEncoder().encode(q39.shift())} : {done: true});
    };
  });
  const mk39 = run({fetch: async () => ({ok: true, body: {getReader: () => ({read: read39})}})},
    {"strata.history": "true", "strata.chatId": JSON.stringify("A")},
    {A: {id: "A", title: "chat A", time: Date.now(), messages: [msg("ask A")]},
     B: {id: "B", title: "chat B", time: Date.now(), messages: [msg("ask B")]}});
  await wait();
  ctl39.flush = mk39.flush;
  const stateOf = (id) => {
    // the mark is a child node of its own now (todo #sidebar-spinner-states: a node that is remade restarts its
    // spin), so it is read from the row's children rather than out of the row's innerHTML string
    const row = mk39.s.el("sidebar-list").children.find((r) => r.dataset.id === id);
    const mark = (row.children || []).find((c) => (c.className || "").split(/\s+/).includes("chat-item__state"));
    return mark ? (mark.className || "").replace(/^chat-item__state\s*/, "").trim() : "";
  };
  assert.strictEqual(stateOf("A"), "", "nothing running, nothing unread: no gutter marker");
  assert.ok(!mk39.s.el("sidebar-list").children.find((r) => r.dataset.id === "A").children
              .some((c) => (c.className || "").split(/\s+/).includes("chat-item__state")),
            "and no mark node at all when there is nothing to show");
  const f39 = (o) => "data: " + JSON.stringify(o) + "\n\n";
  q39.push(f39({choices: [{delta: {content: "half"}}]}), f39({choices: [{delta: {content: " the rest"}}]}));
  mk39.s.el("input").value = "go";
  const run39 = mk39.s.send();
  await wait();
  assert.strictEqual(stateOf("A"), "", "no spinner on the conversation you are already looking at");
  assert.strictEqual(stateOf("B"), "", "and none on the other one either");
  mk39.s.openChat("B"); await wait();
  // the class carries the engine's phase now (todo #sidebar-spinner-states, pinned in case 108); with nothing
  // but an idle engine under a running turn it is the plain green answer
  assert.strictEqual(stateOf("A"), "run gen", "leaving it makes the spinner appear in A's gutter");
  assert.strictEqual(stateOf("B"), "", "the conversation now on screen stays unmarked");
  ctl39.step(); await wait();                          // "half" lands while B is on screen
  ctl39.step(); await wait();                          // "the rest"
  ctl39.step(); await wait();                          // the stream ends here
  await run39;
  assert.strictEqual(stateOf("A"), "new", "A gets the unread dot, not the spinner");
  assert.strictEqual(stateOf("B"), "", "the conversation you were reading is not marked");
  assert.strictEqual(mk39.s.chats.find((c) => c.id === "A").unread, true, "and it is on the chat record");
  assert.strictEqual(mk39.records["A"].unread, true, "and saved with it, so a reload still knows");
  mk39.s.openChat("A"); await wait();
  assert.strictEqual(stateOf("A"), "", "opening it clears the mark");
  assert.strictEqual(mk39.s.chats.find((c) => c.id === "A").unread, false, "on the object too");
  done.push("chat list: a spinner for the conversation that is answering, a dot for one with a reply you have not read");

  // 40. a call being written shows the JSON arriving, instead of a static "(being written)" (todo #tool-args-stream).  The
  // server sends the pieces only because the page asked (strata_mcp_args); here they are fed in as events.
  const aw = run({}, {});
  await wait();
  // no setting needed: the default ("live") opens a call that is still being written, and the body is only
  // built while the block is open
  const wm = {role: "assistant", text: "", reasoning: "", time: Date.now(), tools: []};
  const wel = aw.s.msgEl(wm, 0);
  aw.s.onTool(wm, {event: "start", id: "c1", name: "easyCMP__fs_write"});
  aw.s.updateAssistant(wel, wm, true);
  const det40 = wel.querySelector(".st-bubble")._parts.find((p) => p.kind === "tool").el;
  const box40 = det40.querySelector(".st-collapse__body");   // the page reaches the pres through this, and the
  const pre40 = box40.querySelector(".tool-call__pre-args");  // stub only matches direct children
  assert.ok(box40._html.includes("(being written)"), "the body is built saying so, until JSON starts arriving");
  aw.s.onTool(wm, {event: "args", id: "c1", text: '{"path": "/tmp/x"'});
  aw.s.updateAssistant(wel, wm, true);
  assert.strictEqual(pre40.textContent, '{"path": "/tmp/x"', "the JSON as it arrives, unbalanced and all");
  assert.ok(det40.querySelector(".tool-call__preview").textContent.includes('/tmp/x'),
            "and the collapsed summary shows it too, so you can watch without opening the block");
  aw.s.onTool(wm, {event: "args", id: "c1", text: ', "text": "hi"}'});
  aw.s.updateAssistant(wel, wm, true);
  assert.strictEqual(pre40.textContent, '{"path": "/tmp/x", "text": "hi"}', "pieces accumulate");
  aw.s.onTool(wm, {event: "call", id: "c1", name: "easyCMP__fs_write", server: "easyCMP", tool: "fs_write",
                   arguments: {path: "/tmp/x", text: "hi"}, round: 1});
  aw.s.updateAssistant(wel, wm, true);
  assert.strictEqual(pre40.textContent, JSON.stringify({path: "/tmp/x", text: "hi"}, null, 2),
                     "the finished call replaces the raw pieces, pretty-printed");
  assert.strictEqual(wm.tools[0].argsText, undefined, "and the streamed text is dropped, not kept beside it");
  assert.strictEqual(wm.tools[0].state, "running", "the block moves on to running");
  done.push("tool calls: the JSON the model is typing streams into the block instead of \"(being written)\"");

  // 41. a running MCP tool is its own state (todo #waiting-state): measured 2026-10-23, /metrics answered live.state=idle
  // in 3 of 3 samples while a tool ran, because between engine rounds there is no live request record at all.
  const pl = run({}, {});
  await wait();
  const pillState = {state: "running-tool", tool: "easyCMP__run_cmd", queued: 0, elapsed_s: 3.2, busy: true};
  pl.s.render({live: pillState, hardware: {}, hardware_static: {}, engine: {}, history: {}, requests: [], totals: {}});
  assert.strictEqual(pl.s.el("pill-text").textContent, "Waiting · easyCMP__run_cmd", "the pill names the tool");
  // grey, the Idle colour (the owner, 2026-11-22): the engine is producing nothing, which is the same fact the
  // idle badge and the chat-list mark already show in grey.  It was blue once, to match a prompt read, and that
  // left one state with two colours across three components.
  assert.strictEqual(pl.s.el("pill").dataset.state, "idle", "so it colours like idle, which is what it is");
  done.push("pill: a running MCP tool reads Waiting · <tool>, in the idle colour - one colour per state");

  // 41b. "Reading prompt" is the read of the NEW tokens, not of the whole prompt.  The engine's PP line is an
  // absolute position (it counts the reused prefix), so the reused part has to come out again - the server sends
  // it as live.prompt_cached, the same figure prompt_progress calls `cache`.  A 169,061-token chat that reads
  // 1,931 new ones used to paint "167,130 / 169,061 tokens · 99%", which reads exactly like a full re-read.
  const rg = run({}, {});
  await wait();
  const cards = {hardware: {}, hardware_static: {}, engine: {}, history: {}, requests: [], totals: {}};
  rg.s.renderPill({live: {state: "reading", prompt_read: 168000, prompt_total: 169061, prompt_cached: 167130}});
  assert.strictEqual(rg.s.el("pill-text").textContent, "Reading prompt · 45%",
                     "the pill's percent is of the tokens still to read, not of the whole prompt");
  rg.s.renderPill({live: {state: "reading", prompt_read: 167130, prompt_total: 169061}});
  assert.strictEqual(rg.s.el("pill-text").textContent, "Reading prompt · 99%",
                     "an older server sends no prompt_cached: the pill is byte-identical to what it was");
  rg.s.setTab("monitor");
  rg.s.render({live: {state: "reading", prompt_read: 168000, prompt_total: 169061, prompt_cached: 167130}, ...cards});
  assert.strictEqual(rg.s.el("state-detail").textContent, "870 / 1,931 new tokens · 45% (167,130 reused)",
                     "the Monitor's card names what is being read and what was already in place");
  rg.s.render({live: {state: "reading", prompt_read: 167130, prompt_total: 169061}, ...cards});
  assert.strictEqual(rg.s.el("state-detail").textContent, "167,130 / 169,061 tokens · 99%",
                     "and with no prompt_cached the card is byte-identical to what it was");
  rg.s.setTab("chat");
  done.push("reading progress: the reused prefix comes out of the pill and of the Monitor's state card");

  // 42. the polling itself (todo #metrics-lite): the Chat tab asks for the lite answer, and the cadence follows what is
  // actually happening and whether the window is even being looked at.
  const po = run({}, {});
  await wait();
  assert.strictEqual(po.s.pollUrl(), "metrics?lite=1", "the Chat tab asks for the pill and nothing else");
  po.s.setTab("monitor");
  assert.strictEqual(po.s.pollUrl(), "metrics", "the Monitor needs the full answer");
  po.s.setTab("about");
  assert.strictEqual(po.s.pollUrl(), "metrics?lite=1&hw=1",
                     "About draws engine facts and the two hardware blocks, and nothing else");
  po.s.setTab("chat");
  const idle = {live: {state: "idle"}};
  assert.strictEqual(po.s.pollDelay(idle), 15000, "idle and visible: 15 s, not 1 s");
  assert.strictEqual(po.s.pollDelay({live: {state: "running-tool", tool: "x"}}), 1000,
                     "a tool running: back to 1 s, because the pill is the point");
  assert.strictEqual(po.s.pollDelay({live: {state: "generating", tok_s: 12}}), 1000, "generating: 1 s");
  assert.strictEqual(po.s.pollDelay(null), 15000, "no answer yet: the slow path");
  po.s.setHidden(true);
  assert.strictEqual(po.s.pollDelay({live: {state: "generating", tok_s: 12}}), 60000,
                     "a hidden window: nothing here is being seen, so a minute");
  po.s.setHidden(false);
  po.s.setTab("monitor");
  assert.strictEqual(po.s.pollDelay(idle), 1000, "the Monitor keeps its own cadence even when idle");
  po.s.setTab("about");
  assert.strictEqual(po.s.pollDelay(idle), 15000, "About backs off too: its facts change rarely");
  po.s.setTab("chat");
  // a lite+hw answer has no sparklines or request table, but it does carry About's cards - renderLite paints
  // those, which is the half that would otherwise go missing
  const abt = run({}, {});
  await wait();
  abt.s.renderLite({lite: true, live: {state: "idle"}, engine: {model: "qwen", max_context: 1048576, cvec: "project:4-44"},
                    hardware: {ram_total: 34359738368, ram_used: 10737418240}, hardware_static: {gpu_name: "RTX 3060"}});
  const factsOf = (id) => (abt.s.el(id)._html || "");
  assert.ok(factsOf("facts-hw").includes("RTX 3060"), "the hardware card is painted from a lite+hw answer");
  assert.ok(factsOf("facts-api").includes("/v1"), "and the API card too");
  assert.ok(factsOf("facts-engine").includes("1,048,576"), "the engine card gets engine.max_context");
  // the pill colour for a running tool: blue, like the Monitor's badge and state card, not the generating green
  const pc = run({}, {});
  await wait();
  pc.s.renderPill({live: {state: "running-tool", tool: "easyCMP__run_cmd"}});
  assert.strictEqual(pc.s.el("pill").dataset.state, "idle",
                     "a tool wait colours like idle: the engine is producing nothing, and grey already says that");
  assert.strictEqual(pc.s.el("pill-text").textContent, "Waiting · easyCMP__run_cmd", "with the tool named");
  // a lite answer carries no cards, so the lite path paints the pill on its own
  const pl2 = run({}, {});
  await wait();
  pl2.s.renderPill({live: {state: "running-tool", tool: "easyCMP__run_cmd"}});
  assert.strictEqual(pl2.s.el("pill-text").textContent, "Waiting · easyCMP__run_cmd", "renderPill needs no cards");
  pl2.s.renderPill({live: {state: "idle"}});
  assert.strictEqual(pl2.s.el("pill-text").textContent, "Idle", "and it follows the state");
  done.push("polling: ?lite=1 off the Monitor, 15 s when idle, a minute when the window is hidden");

  // 44. hovering the Monitor tab prefetches its answer, guarded by a 1 s throttle so a mouse crossing the
  // tab bar cannot stack requests. It is a throttle, not a debounce: the first hover fires at once.
  const hv = run({}, {});
  await wait();
  hv.fetches.length = 0;
  hv.s.hoverTab("monitor");
  await wait();
  assert.deepStrictEqual(hv.fetches, ["metrics"], "the first hover fetches at once - no waiting to be useful");
  hv.s.hoverTab("monitor");
  hv.s.hoverTab("monitor");
  await wait();
  assert.strictEqual(hv.fetches.length, 1, "hovering again inside the throttle window costs nothing");
  hv.s.setLastHoverFetch(0);                       // pretend the last hover fetch is old
  hv.s.hoverTab("monitor");
  await wait();
  assert.strictEqual(hv.fetches.length, 2, "once the window passes, a hover fetches once more");
  const hv3 = run({}, {});
  await wait();
  hv3.s.setTab("monitor");
  hv3.fetches.length = 0;
  hv3.s.hoverTab("monitor");
  await wait();
  assert.deepStrictEqual(hv3.fetches, [], "already on the Monitor: its own 1 s poll covers it");
  const hv2 = run({}, {});
  await wait();
  hv2.s.setTab("chat");
  hv2.fetches.length = 0;
  hv2.s.hoverTab("about");
  await wait();
  assert.deepStrictEqual(hv2.fetches, [], "hovering About sends nothing: it already polls lite+hw");
  assert.strictEqual(hv2.s.pollUrl(), "metrics?lite=1", "and the Chat tab still asks its own tier");
  assert.strictEqual(hv2.s.pollDelay({live: {state: "idle"}}), 15000, "Chat backs off; Monitor keeps 1 s");
  hv2.s.setTab("monitor");
  assert.strictEqual(hv2.s.pollDelay({live: {state: "idle"}}), 1000, "the Monitor's own cadence is unchanged");
  done.push("hover: the Monitor prefetches at once, throttled to one fetch per second");

  // 45. "Show thinking: Fold when done" - one control, both kinds of block.  The want: the thinking and a tool
  // call are open while they are happening, then close themselves once they are done.  Driven through the real
  // paint path, one frame at a time, because the collapse only exists if a later paint re-decides the open
  // attribute.  (The plain-answer half of this, where a fold needs the m.rts stamp send() writes, is cases 46
  // and 47; here the fold comes from `cut`, a call landing at the end of the run.)
  const af = run({}, {});
  await wait();
  assert.strictEqual(af.s.settings.show, "live", "the middle option is the default");
  const am45 = {role: "assistant", text: "", reasoning: "", time: Date.now(), tools: []};
  const ael45 = af.s.msgEl(am45, 0);
  af.s.el("chat").appendChild(ael45);           // the toggle listener is on #chat, so the block must be under it
  af.s.messages.length = 0; af.s.messages.push(am45);
  af.s.updateAssistant(ael45, am45, true);
  am45.reasoning = "let me read that";
  af.s.updateAssistant(ael45, am45, true);
  const ab45 = ael45.querySelector(".st-bubble");
  const think45 = ab45._blocks[0].el;
  assert.strictEqual(think45.open, true, "the thought is open while it is being thought");
  af.s.onTool(am45, {event: "start", id: "c1", name: "easyCMP__fs_read"});
  af.s.updateAssistant(ael45, am45, true);
  const call45 = ab45._parts.find((p) => p.kind === "tool").el;
  // the stub does not read data-* out of inserted HTML (case 24 builds its block by hand for the same reason),
  // so give this one the attribute the real DOM would have parsed.  Then fire the toggle the page's own
  // d.open = true produced - twice, because a browser queues the event and two paints can leave two in
  // flight.  A consumed flag eats the first and reads the second as a click; a comparison eats both.
  call45.dataset.tool = "0";
  af.s.el("chat")._l["toggle"]({target: call45});
  af.s.el("chat")._l["toggle"]({target: call45});
  assert.strictEqual(am45.tools[0].open, undefined,
                     "two of the page's own toggles are still not a click (this is what pinned the block open)");
  assert.strictEqual(call45.open, true, "the call is open while the model writes it");
  assert.strictEqual(think45.open, false, "and the thought that led to it folds: the model has already acted on it");
  const box45 = call45.querySelector(".st-collapse__body");
  const pre45 = box45.querySelector(".tool-call__pre-args");   // the body was built when the block opened
  assert.ok(box45._html.includes("(being written)"), "built while writing, so the reader saw it being written");
  af.s.onTool(am45, {event: "call", id: "c1", name: "easyCMP__fs_read", server: "easyCMP", tool: "fs_read",
                     arguments: {path: "a.txt"}, round: 1});
  af.s.updateAssistant(ael45, am45, true);
  assert.strictEqual(call45.open, true, "still open while it runs");
  assert.strictEqual(pre45.textContent, JSON.stringify({path: "a.txt"}, null, 2),
                     "its arguments were written into the open block, so the reader saw them");
  af.s.onTool(am45, {event: "result", id: "c1", text: "the file", ok: true, ms: 412});
  am45.text = "here is the answer";
  af.s.updateAssistant(ael45, am45, true);
  assert.strictEqual(call45.open, false, "the call folds once the result is in");
  assert.ok(!box45._hasResult,
            "it folded in the frame the result landed, so the result body was never built - the summary line previews it");
  call45.open = true;                                  // the reader clicks it back open
  af.s.el("chat")._l["toggle"]({target: call45});      // the stub fires it through the parent; be explicit
  assert.strictEqual(am45.tools[0].open, true, "that click is the reader's, not the page's");
  assert.strictEqual(box45.querySelector(".tool-call__pre-result").textContent, "the file",
                     "and opening it fills in the result, as it always did");
  af.s.updateAssistant(ael45, am45, false);
  assert.strictEqual(ab45._blocks[0].el.open, false, "the thought stays folded when the turn ends");
  assert.strictEqual(call45.open, true, "and the reader's own open block is left open");
  // a click still wins, in both directions, and is not overwritten by the fold
  const af2 = run({}, {});
  await wait();
  af2.s.setSettings({show: "live"});
  const bm45 = {role: "assistant", text: "", reasoning: "", time: Date.now(), tools: []};
  const bel45 = af2.s.msgEl(bm45, 0);
  af2.s.el("chat").appendChild(bel45);
  af2.s.messages.length = 0; af2.s.messages.push(bm45);
  af2.s.onTool(bm45, {event: "start", id: "c1", name: "easyCMP__fs_read"});
  af2.s.updateAssistant(bel45, bm45, true);
  const bd45 = bel45.querySelector(".st-bubble")._parts.find((p) => p.kind === "tool").el;
  bd45.dataset.tool = "0";                             // as above: the stub does not parse data-* out of HTML
  bd45.open = false;                                   // the reader closed it while it ran
  af2.s.el("chat")._l["toggle"]({target: bd45});       // a real details fires it; the stub does too
  assert.strictEqual(bm45.tools[0].open, false, "the page took the reader's choice");
  af2.s.onTool(bm45, {event: "call", id: "c1", name: "easyCMP__fs_read", arguments: {}, round: 1});
  af2.s.updateAssistant(bel45, bm45, true);
  assert.strictEqual(bd45.open, false, "and the fold did not reopen it under them");
  af2.s.onTool(bm45, {event: "result", id: "c1", text: "r", ok: true, ms: 10});
  af2.s.updateAssistant(bel45, bm45, true);
  assert.strictEqual(bd45.open, false, "still theirs when it settles");
  // the plain answer case: with no tool calls there is no cut, so the thought folds on the first answer text.
  // send() stamps m.rts[0] = 0 when the first reasoning token arrives; the harness feeds it the same way.
  const pf = run({}, {});
  await wait();
  pf.s.setSettings({show: "live"});
  const pm45 = {role: "assistant", text: "", reasoning: "", time: Date.now(), rts: [0]};
  const pel45 = pf.s.msgEl(pm45, 0);
  pf.s.el("chat").appendChild(pel45);
  pf.s.messages.length = 0; pf.s.messages.push(pm45);
  pf.s.updateAssistant(pel45, pm45, true);
  pm45.reasoning = "a long thought about nothing much";
  pf.s.updateAssistant(pel45, pm45, true);
  const pb45 = pel45.querySelector(".st-bubble");
  assert.strictEqual(pb45._blocks[0].el.open, true, "open while it is only thinking");
  pm45.text = "the answer starts";
  pf.s.updateAssistant(pel45, pm45, true);
  assert.strictEqual(pb45._blocks[0].el.open, false, "and folded the moment the answer starts");
  pm45.reasoning += " then thinks again";
  pf.s.updateAssistant(pel45, pm45, true);
  assert.strictEqual(pb45._blocks[0].el.open, false, "a thought after the answer stays folded (its stamp is 0)");
  // no stamp at all (a chat from before this existed, or a stream that never stamped one): the fold does not
  // guess, and the old rule still holds - the live run stays open while the turn streams
  const ns = run({}, {});
  await wait();
  ns.s.setSettings({show: "live"});
  const nm45 = {role: "assistant", text: "already writing", reasoning: "still thinking", time: Date.now()};
  const nel45 = ns.s.msgEl(nm45, 0);
  ns.s.el("chat").appendChild(nel45);
  ns.s.messages.length = 0; ns.s.messages.push(nm45);
  ns.s.updateAssistant(nel45, nm45, true);
  const nb45 = nel45.querySelector(".st-bubble");
  assert.strictEqual(nb45._blocks[0].el.open, true, "no stamp, no fold by the text rule: it follows 'Show thinking'");
  // the tripwire again: m.rts is numbers only, and the replay must be byte for byte what it was
  const trip = {role: "assistant", text: "beforeafter", reasoning: "thought", time: Date.now(), rts: [0],
                tools: [{id: "c1", name: "x", state: "done", at: 6, rat: 7, result: "r", round: 0}]};
  assert.strictEqual(JSON.stringify(ns.s.assistantMessages(trip, true)), JSON.stringify([
    {role: "assistant", content: "before", tool_calls: [{id: "c1", type: "function",
        function: {name: "x", arguments: "{}"}}], reasoning_content: "thought"},
    {role: "tool", tool_call_id: "c1", content: "r"},
    {role: "assistant", content: "after"}]), "m.rts changes nothing about what goes back to the server");
  // the same for a thinking block the reader opened by hand
  const cm45 = {role: "assistant", text: "", reasoning: "a thought", time: Date.now()};
  const cel45 = af2.s.msgEl(cm45, 0);
  af2.s.el("chat").appendChild(cel45);
  af2.s.messages.length = 0; af2.s.messages.push(cm45);
  af2.s.updateAssistant(cel45, cm45, true);
  const cd45 = cel45.querySelector(".st-bubble")._blocks[0].el;
  assert.strictEqual(cd45.open, true, "open while it streams");
  cd45.open = false;
  af2.s.el("chat")._l["toggle"]({target: cd45});
  assert.strictEqual(cd45.dataset.touched, "1", "marked as the reader's own");
  cm45.reasoning += " and more";
  af2.s.updateAssistant(cel45, cm45, true);
  assert.strictEqual(cd45.open, false, "the page does not fight that click, the control aside");
  // all three options, on the same finished message, both kinds of block
  const af3 = run({}, {});
  await wait();
  const dm45 = {role: "assistant", text: "answer", reasoning: "thought", time: Date.now(),
                tools: [{id: "c1", name: "x", state: "done", at: 6, result: "r", round: 0}]};
  const db45 = af3.s.msgEl(dm45, 0).querySelector(".st-bubble");
  assert.strictEqual(db45._blocks[0].el.open, false, "live: a finished thought stays closed");
  assert.ok(!db45._parts.find((p) => p.kind === "tool").el._html.includes('data-state="done" open'), "live: the call is closed");
  af3.s.setSettings({show: "always"});
  const eb45 = af3.s.msgEl(dm45, 0).querySelector(".st-bubble");
  assert.strictEqual(eb45._blocks[0].el.open, true, "always: the thought is open");
  assert.ok(eb45._parts.find((p) => p.kind === "tool").el._html.includes('data-state="done" open'),
            "always: and so is the call, with its body");
  af3.s.setSettings({show: "folded"});
  const fb45 = af3.s.msgEl(dm45, 0).querySelector(".st-bubble");
  assert.strictEqual(fb45._blocks[0].el.open, false, "folded: the thought is closed");
  assert.ok(!fb45._parts.find((p) => p.kind === "tool").el._html.includes('data-state="done" open'),
            "folded: and the call is closed even though it is finished and readable");
  done.push("fold: thinking and tool calls open while they happen and close when they settle; a click still wins");

  // 46. the fold driven through send(), not by hand.  Case 45 feeds the page message objects; this one streams,
  // so it also covers what send() does on the way: the m.rts stamp that tells a later paint where a thinking
  // run began in the answer text.  Without that line the plain answer case never folds, and a test that sets
  // rts itself cannot see it missing (LESSONS.md: a test that calls the function instead of driving the wired
  // control passes on code that is not wired at all).  Same frame queue as case 37: one step per frame.
  const ctl46 = {step: null, flush: null}, q46 = [];
  const read46 = () => new Promise((res) => {
    ctl46.step = () => {
      if (ctl46.flush) ctl46.flush();               // paint first, as one animation frame would
      res(q46.length ? {done: false, value: new TextEncoder().encode(q46.shift())} : {done: true});
    };
  });
  const sd = run({fetch: async () => ({ok: true, body: {getReader: () => ({read: read46})}})}, {});
  await wait();
  ctl46.flush = sd.flush;
  sd.s.setSettings({show: "live"});
  // the row is found by its class and index rather than by position: send() also wrote the user's message, and
  // the stub's msgEl returns a fresh object each time, so a captured child would not be the row being painted
  const rowOf46 = () => sd.s.el("chat").children.find((c) => c.className.includes("st-msg--assistant"));
  q46.push(frame({choices: [{delta: {reasoning_content: "a thought"}}]}),
         frame({choices: [{delta: {content: "the answer"}}]}));
  sd.s.el("input").value = "a question";
  const settled46 = sd.s.send();                     // not awaited: the stream is still open
  await wait();                                      // the fetch resolves and the first read is armed
  ctl46.step(); await wait(); sd.flush();            // the thinking chunk, then the frame it scheduled
  const am46 = sd.s.messages[1];
  assert.deepStrictEqual(am46.rts, [0], "send() stamped where the first thinking run began: no answer text yet");
  assert.strictEqual(am46.text, "", "and only thinking has arrived so far");
  const ab46 = rowOf46().querySelector(".st-bubble");
  assert.strictEqual(ab46._blocks.length, 1, "the thinking block is a part of the bubble");
  assert.strictEqual(ab46._blocks[0].el.open, true, "so the thought is open on screen");
  ctl46.step(); await wait(); sd.flush();            // the first content frame
  assert.strictEqual(rowOf46().querySelector(".st-bubble")._blocks[0].el.open, false,
                     "the answer arrives and the thought folds, mid-stream");
  ctl46.step(); await wait(); sd.flush();            // end of stream
  await settled46;
  assert.strictEqual(rowOf46().querySelector(".st-bubble")._blocks[0].el.open, false,
                     "and stays folded when the turn ends");
  assert.strictEqual(am46.reasoning, "a thought", "the reasoning itself is untouched");
  assert.strictEqual(sd.s.apiMessages()[1].content, "the answer", "and the prompt carries the answer as usual");
  done.push("fold: driven through send() - the stamp lands, and the thought folds when the answer starts");

  // 47. the second stamp: a thought that begins AFTER a tool round is stamped with the answer text that already
  // existed, so it folds when the model writes again and not before.  Without the index (a plain [0]) the second
  // thought would fold the instant it opened, because text.length is already past 0.
  const q47 = [];
  const ctl47 = {step: null};
  const read47 = () => new Promise((res) => { ctl47.step = () => {
    if (ctl47.flush) ctl47.flush();
    res(q47.length ? {done: false, value: new TextEncoder().encode(q47.shift())} : {done: true});
  }; });
  const s2 = run({fetch: async () => ({ok: true, body: {getReader: () => ({read: read47})}})}, {});
  await wait();
  ctl47.flush = s2.flush;
  s2.s.setSettings({show: "live"});
  const row47 = () => s2.s.el("chat").children.find((c) => c.className.includes("st-msg--assistant"));
  q47.push(frame({choices: [{delta: {reasoning_content: "first thought"}}]}),
         frame({choices: [{delta: {content: "I will read it"}}]}),
         frame({strata_mcp: {event: "start", id: "c1", name: "x"}}),
         frame({strata_mcp: {event: "call", id: "c1", name: "x", server: "easyCMP", tool: "x",
                             arguments: {}, round: 0}}),
         frame({strata_mcp: {event: "result", id: "c1", text: "r", ok: true, ms: 5}}),
         frame({choices: [{delta: {reasoning_content: "second thought"}}]}),
         frame({choices: [{delta: {content: " the answer"}}]}));
  s2.s.el("input").value = "go";
  const settled47 = s2.s.send();
  await wait();
  for (let i = 0; i < 6; i++) { ctl47.step(); await wait(); s2.flush(); }   // through the second thought
  const am47 = s2.s.messages[1];
  assert.deepStrictEqual(am47.rts, [0, "I will read it".length],
                         "run 0 stamped at 0, run 1 at the text that existed when it began");
  const rb47 = row47().querySelector(".st-bubble");
  assert.strictEqual(rb47._blocks[1].el.open, true, "the second thought is open: nothing has been written since it began");
  assert.strictEqual(rb47._blocks[0].el.open, false, "and the first is folded: a call cut it");
  ctl47.step(); await wait(); s2.flush();           // the answer resumes
  const rb47b = row47().querySelector(".st-bubble");
  assert.strictEqual(rb47b._blocks[1].el.open, false, "the second thought folds once the text grows past its stamp");
  assert.strictEqual(am47.reasoning, "first thought\n\nsecond thought", "the reasoning is exactly as before");
  ctl47.step(); await wait();                       // one step past the last frame: the stream ends
  await settled47;
  done.push("fold: a thought after a tool round folds on the next text, not the moment it opens");

  // 48. a click on a tool block holds for the turn and no further.  It used to be kept on the tool record and
  // written into the chat, so one tap pinned a call open through every reload after it - and no switch could
  // reclaim it, because toolOpen short-circuits when t.open is set.  Now send() drops it when the turn ends and
  // cleanMessages keeps it out of the record.  This is what makes the thinking and the calls behave the same
  // way: a thinking block's "the reader touched this" always lived on the DOM element and so never survived.
  const q48 = [];
  const ctl48 = {step: null};
  const read48 = () => new Promise((res) => { ctl48.step = () => {
    if (ctl48.flush) ctl48.flush();
    res(q48.length ? {done: false, value: new TextEncoder().encode(q48.shift())} : {done: true});
  }; });
  const s48 = run({fetch: async () => ({ok: true, body: {getReader: () => ({read: read48})}})},
                   {"strata.history": "true"}, {});
  await wait();
  ctl48.flush = s48.flush;
  s48.s.setSettings({show: "folded"});                  // nothing opens by itself: only the reader's click does
  const row48 = () => s48.s.el("chat").children.find((c) => c.className.includes("st-msg--assistant"));
  q48.push(frame({choices:[{delta:{content:"I will read it"}}]}),
         frame({strata_mcp:{event:"start",id:"c1",name:"x"}}),
         frame({strata_mcp:{event:"call",id:"c1",name:"x",arguments:{a:1},round:0}}),
         frame({strata_mcp:{event:"result",id:"c1",text:"the file",ok:true,ms:5}}));
  s48.s.el("input").value = "go";
  const settled48 = s48.s.send();
  await wait();
  for (let i = 0; i < 4; i++) { ctl48.step(); await wait(); s48.flush(); }   // the call finishes
  let b48 = row48().querySelector(".st-bubble");
  let t48 = b48._parts.find((p) => p.kind === "tool").el;
  t48.dataset.tool = "0";
  assert.strictEqual(t48.open, false, "folded: the finished call is closed");
  t48.open = true; s48.s.el("chat")._l["toggle"]({target: t48});            // the reader opens it
  assert.strictEqual(s48.s.messages[1].tools[0].open, true, "the click is recorded for now");
  ctl48.step(); await wait();                                              // end of stream: the turn finishes
  await settled48;
  b48 = row48().querySelector(".st-bubble");
  t48 = b48._parts.find((p) => p.kind === "tool").el;
  assert.strictEqual(s48.s.messages[1].tools[0].open, undefined, "send() dropped the click with the turn");
  assert.strictEqual(t48.open, false, "and the final paint closed the block again, per the control");
  await wait();
  const rec48 = Object.values(s48.records)[0];
  assert.strictEqual(rec48.messages[1].tools[0].open, undefined, "and nothing about it reached the chat record");
  // a chat saved by an older page can still carry open: true; a reload must ignore it, not obey it forever
  const s49 = run({}, {"strata.history":"true","strata.chatId":JSON.stringify("A")},
    {A:{id:"A",title:"a",time:Date.now(),messages:[
      {role:"user",text:"go",time:Date.now()},
      {role:"assistant",text:"the answer",reasoning:"a thought",time:Date.now(),rts:[0],
       tools:[{id:"c1",name:"x",state:"done",at:0,rat:9,result:"the file",round:0,open:true}]}]}});
  await wait();
  s49.s.setSettings({show:"folded"});
  const old49 = s49.s.el("chat").children.find((c)=>c.className.includes("st-msg--assistant"))
                             .querySelector(".st-bubble");
  assert.strictEqual(old49._parts.find((p)=>p.kind==="tool").el.open, false,
                     "a stored open:true from the old page no longer pins the block");
  assert.strictEqual(old49._blocks[0].el.open, false, "and the thinking agrees with it");
  // and the write path strips it on its own, with no turn running: a block opened by hand on a FINISHED message
  // has no send() to drop the choice, so cleanMessages is the only thing standing between it and the record.
  s49.s.saveChat(s49.s.chat); await wait();
  assert.strictEqual(s49.records["A"].messages[1].tools[0].open, undefined,
                     "saving a chat an older page wrote cleans the stored open out of it");
  const clicked49 = old49._parts.find((p)=>p.kind==="tool").el;
  clicked49.dataset.tool = "0";
  clicked49.open = true; s49.s.el("chat")._l["toggle"]({target: clicked49});
  assert.strictEqual(s49.s.chat.messages[1].tools[0].open, true, "the click is recorded in memory, for this view");
  s49.s.saveChat(s49.s.chat); await wait();
  assert.strictEqual(s49.records["A"].messages[1].tools[0].open, undefined,
                     "but it is not written out: the record stays free of display state");
  done.push("fold: a click on a call holds for the turn only - it is not saved, and cannot pin the block open");

  // 49. the four old switches become one control.  A browser that has "sampling" stored from the old page has
  // show/openthink/opentools/autofold as booleans; migrateShow maps them once on load, so the drawer shows the
  // right position and the page behaves as it did, rather than the saved true/false deciding how a three-way
  // control looks.  A new object (show already a word) passes through untouched.
  const stored = (sampling) => run({}, {"strata.sampling": JSON.stringify(sampling)});
  const old_default = {thinking: "high", temperature: 0.6, top_p: 0.95, top_k: 20, max: "", seed: "",
                       show: true, openthink: false, opentools: false, mdmine: false, mdtheirs: true,
                       esp: true, mcp: true, mcpthink: false};        // the page before the fold switch existed
  const m1 = stored(old_default); await wait();
  assert.strictEqual(m1.s.settings.show, "live", "the old default (thinking open while it streams) is 'live'");
  assert.strictEqual("openthink" in m1.s.settings, false, "and the old keys are gone, not left behind");
  const m2 = stored({...old_default, autofold: true}); await wait();
  assert.strictEqual(m2.s.settings.show, "live", "the fold switch from earlier today maps to 'live'");
  const m3 = stored({...old_default, opentools: true}); await wait();
  assert.strictEqual(m3.s.settings.show, "always", "'keep tool calls open' maps to 'always'");
  const m4 = stored({...old_default, openthink: true}); await wait();
  assert.strictEqual(m4.s.settings.show, "always", "'keep thinking open' maps to 'always' too - the same answer");
  const m4b = stored({...old_default, opentools: true, autofold: true}); await wait();
  assert.strictEqual(m4b.s.settings.show, "live",
                     "both on: the fold wins over keep-open, the precedence that already applied to them");
  const m5 = stored({...old_default, show: false}); await wait();
  assert.strictEqual(m5.s.settings.show, "folded", "'Show thinking' off maps to 'folded'");
  const m6 = stored({...old_default, show: "always"}); await wait();
  assert.strictEqual(m6.s.settings.show, "always", "a new-style object passes straight through");
  // and the mapped value is what the page acts on, not just what the setting says
  const m7 = stored({...old_default, autofold: true}); await wait();
  const mm7 = {role: "assistant", text: "answer", reasoning: "thought", time: Date.now(), rts: [0],
               tools: [{id: "c1", name: "x", state: "done", at: 6, result: "r", round: 0}]};
  const mb7 = m7.s.msgEl(mm7, 0).querySelector(".st-bubble");
  assert.strictEqual(mb7._blocks[0].el.open, false, "the migrated setting still folds a finished thought");
  assert.ok(!mb7._parts.find((p) => p.kind === "tool").el._html.includes('data-state="done" open'),
            "and a finished call, exactly as the old autofold switch did");
  // the drawer shows it: three options, and Apply writes the word back.  The options are not clicked here:
  // the stub has no parse-time children, so app.js's "for (const b of children) b.onclick = ..." loop finds
  // nothing to attach to (the same limit s-thinking has always had).  Setting aria-checked is what case 29 does
  // for a switch, and it drives the same read path - drawerSettings, drawerDirty and Apply.
  const m8 = stored({...old_default, opentools: true}); await wait();
  const seg = m8.s.el("s-show");
  // build the three options the browser would have parsed, then let the page read them itself
  seg.children = ["folded", "live", "always"].map((v) => { const e = makeEl(); e.dataset.v = v; e._parent = seg; return e; });
  m8.s.loadDrawer(m8.s.settings);                   // the same call openDrawer makes
  assert.deepStrictEqual(seg.children.map((b) => b.attrs["aria-checked"]), ["false", "false", "true"],
                         "the page itself shows the migrated answer, and there are three options not four switches");
  assert.strictEqual(m8.s.drawerDirty(), false, "opening the panel with a migrated object changes nothing");
  for (const b of seg.children) b.setAttribute("aria-checked", String(b.dataset.v === "live"));
  assert.strictEqual(m8.s.drawerDirty(), true, "moving it is an unapplied change like any other");
  assert.strictEqual(m8.s.drawerSettings().show, "live", "and drawerSettings reads the control, not the old keys");
  await m8.s.el("s-apply").onclick();
  assert.strictEqual(JSON.parse(m8.stored["strata.sampling"]).show, "live", "Apply writes the word");
  assert.strictEqual("autofold" in JSON.parse(m8.stored["strata.sampling"]), false, "and writes no old key");
  const m9 = run({}, {}); await wait();
  assert.strictEqual(m9.s.settings.show, "live", "a browser with nothing stored gets the default");
  done.push("settings: the four old switches map to folded/live/always once on load, and the drawer shows it");

  // 50. auto-scroll keeps following when a big block lands (todo #auto-scroll-big-block).  The bug: send()'s paint()
  // measured nearBottom() AFTER updateAssistant had grown the DOM, so a chunk that adds thousands of pixels in one
  // frame left the reader past the 120 px slack, the follow switched itself off, and it never came back.  The fix
  // measures the follow decision BEFORE the update - the order the thinking body already uses (nearEnd before
  // assigning textContent, app.js).  The stub does not lay out, so the page's growth is modelled by counting the
  // answer bubble's drawn blocks: each block stands for a tall one (a tool call, a table, a code fence) and is
  // weighted far above the slack, so one landing in a single frame is exactly the case that broke.  Driven through
  // send(), one frame at a time, like case 46.
  const ctl50 = {step: null, flush: null}, q50 = [];
  const read50 = () => new Promise((res) => {
    ctl50.step = () => {
      if (ctl50.flush) ctl50.flush();               // paint the previous chunk, as one animation frame would
      res(q50.length ? {done: false, value: new TextEncoder().encode(q50.shift())} : {done: true});
    };
  });
  const as = run({fetch: async () => ({ok: true, body: {getReader: () => ({read: read50})}})}, {});
  await wait();
  ctl50.flush = as.flush;
  const scroll = as.s.el("chat-scroll");
  scroll.clientHeight = 600;
  const rowOf50 = () => as.s.el("chat").children.find((c) => (c.className || "").includes("st-msg--assistant"));
  const blocksOf50 = () => { const r = rowOf50(); const b = r && r.querySelector(".st-bubble"); return b ? b.children.length : 0; };
  // 600 px of chrome plus 5000 px per drawn block: one block appearing in one frame is a jump of 5000 px,
  // far more than the 120 px the follow allows, which is the situation the bug is about.
  Object.defineProperty(scroll, "scrollHeight", {configurable: true, get: () => 600 + 5000 * blocksOf50(), set: () => {}});
  const f50 = (o) => "data: " + JSON.stringify(o) + "\n\n";
  q50.push(f50({choices: [{delta: {content: "the first paragraph"}}]}));
  as.s.el("input").value = "go";
  const running50 = as.s.send();
  await wait();                                     // renderChat has run; the assistant bubble is still empty
  scroll.scrollTop = scroll.scrollHeight - scroll.clientHeight;   // put the reader exactly at the bottom
  const bottom0 = scroll.scrollHeight;
  ctl50.step(); await wait(); as.flush();           // the first content frame: one block lands
  assert.strictEqual(blocksOf50(), 1, "one answer block drawn");
  assert.ok(scroll.scrollHeight > bottom0 + 120, "the block added far more than the 120 px slack in one frame");
  assert.strictEqual(scroll.scrollTop, scroll.scrollHeight,
                     "a 5000 px block lands while at the bottom: the chat follows to the new bottom (this is the fix)");
  // keep following: a second big block (a code fence) lands while still at the bottom - the follow must not have
  // switched itself off, which is what the old code did after the first one
  q50.push(f50({choices: [{delta: {content: "\n\n```\nmany lines\n```"}}]}));
  ctl50.step(); await wait(); as.flush();
  assert.strictEqual(blocksOf50(), 2, "a second block, a code fence, lands");
  assert.strictEqual(scroll.scrollTop, scroll.scrollHeight, "the follow is still on after the first big block");
  // but a reader who scrolled up is not yanked back down: a big block lands above them and the follow is off
  scroll.scrollTop = scroll.scrollHeight - scroll.clientHeight - 400;   // 400 px above the bottom
  const upAt = scroll.scrollTop;
  q50.push(f50({choices: [{delta: {content: "\n\nand more text below"}}]}));
  ctl50.step(); await wait(); as.flush();
  assert.strictEqual(blocksOf50(), 3, "a third block lands while the reader is scrolled up");
  assert.strictEqual(scroll.scrollTop, upAt, "scrolled up: not dragged to the bottom by a new block");
  // the final paint follows only because the reader came back to the bottom
  scroll.scrollTop = scroll.scrollHeight - scroll.clientHeight;
  ctl50.step(); await wait();                        // one step past the last frame: the stream ends, then the fin paint
  await running50;
  assert.strictEqual(scroll.scrollTop, scroll.scrollHeight, "the final paint follows when the reader is at the bottom");
  done.push("auto-scroll: keeps following when a big block lands in one frame; a reader who scrolled up is left alone");

  // 51. the sidebar groups by calendar day, not by a 24-hour count (todo #sidebar-yesterday).  This is the
  // report: a chat from 23:59 yesterday read at any time today was "Today" under the old arithmetic, and nothing
  // was ever "Yesterday" until it was 24-48 hours old.  The timestamps are built from local midnights so the
  // assertion holds whatever wall-clock time the test runs at: 23:59 yesterday is always one calendar day back,
  // and the old `Math.floor((Date.now() - t) / 86400000)` put it in "Today" for the whole of today (the gap is
  // under 24 hours), so this assertion fails on the old code and passes on the new one at every hour.
  const cal = run({}, {"strata.history": "true"}, {});
  await wait();
  const nowC = new Date();
  const atC = (d, h, min) => new Date(nowC.getFullYear(), nowC.getMonth(), nowC.getDate() + d, h, min, 0, 0).getTime();
  cal.s.chats.push(
    {id: "ylate", title: "late yesterday", time: atC(-1, 23, 59), messages: [msg("ylate")]},
    {id: "tearly", title: "early today", time: atC(0, 0, 30), messages: [msg("tearly")]},
    {id: "three", title: "three days ago", time: atC(-3, 12, 0), messages: [msg("three")]},
    {id: "old60", title: "sixty days ago", time: atC(-60, 12, 0), messages: [msg("old")]});
  cal.s.renderSidebar();
  assert.deepStrictEqual(groups(cal.s), ["Today", "Yesterday", "Previous 7 days", qlabel(atC(-60, 12, 0))], "the four calendar groups");
  // which group a given row sits under: walk the list, remembering the last group heading seen
  const groupOf = (id) => {
    let g = "";
    for (const c of cal.s.el("sidebar-list").children) {
      if ((c.className || "").includes("sidebar-group")) g = c.textContent;
      else if (c.dataset.id === id) return g;
    }
    return "(no row)";
  };
  assert.strictEqual(groupOf("ylate"), "Yesterday", "23:59 yesterday reads as Yesterday, not Today, whatever time today it is read");
  assert.strictEqual(groupOf("tearly"), "Today", "00:30 today reads as Today");
  assert.strictEqual(groupOf("three"), "Previous 7 days", "three days ago is in the seven-day group");
  assert.strictEqual(groupOf("old60"), qlabel(atC(-60, 12, 0)), "sixty days ago falls into its calendar quarter, not 'Older'");
  done.push("day groups: calendar days - late yesterday is Yesterday at any hour today; the old 24-hour count said Today all day");

  // 52. past 30 days the sidebar groups by calendar quarter, not one flat "Older" (todo #sidebar-quarter-groups).
  // Fixed 2024 dates so the expected headings are literal strings - independent of when the test runs, and far
  // enough back that every chat is past the 30-day named buckets whatever today's date is.  The headings must come
  // out newest-first (Q4 -> Q1) because renderSidebar sorts newest-first and emits a heading only when the group
  // changes; that ordering is free, and this asserts it.  The quarter FORMULA is pinned by the groupName calls
  // below, so a wrong formula cannot hide behind the qlabel helper cases 14 and 51 use.
  const atQ = (y, mo, da) => new Date(y, mo, da, 12, 0).getTime();
  // seed the four chats so openHistory loads them and does not add a blank "Today" chat on top
  const qg = run({}, {"strata.history": "true"}, {
    q1: {id: "q1", title: "feb 2024", time: atQ(2024, 1, 15), messages: [msg("q1")]},
    q2: {id: "q2", title: "jun 2024", time: atQ(2024, 5, 15), messages: [msg("q2")]},
    q3: {id: "q3", title: "sep 2024", time: atQ(2024, 8, 15), messages: [msg("q3")]},
    q4: {id: "q4", title: "dec 2024", time: atQ(2024, 11, 15), messages: [msg("q4")]}});
  await wait();
  qg.s.renderSidebar();
  assert.deepStrictEqual(groups(qg.s), ["2024 Q4", "2024 Q3", "2024 Q2", "2024 Q1"],
                         "quarters, newest first - not one flat 'Older' bucket");
  assert.strictEqual(qg.s.groupName(atQ(2024, 0, 10)), "2024 Q1", "January is Q1");
  assert.strictEqual(qg.s.groupName(atQ(2024, 2, 10)), "2024 Q1", "March is still Q1");
  assert.strictEqual(qg.s.groupName(atQ(2024, 3, 10)), "2024 Q2", "April opens Q2");
  assert.strictEqual(qg.s.groupName(atQ(2024, 11, 31)), "2024 Q4", "December is Q4");
  assert.strictEqual(qg.s.groupName(undefined), "Older", "a record with no time has no quarter to name (fallback, not NaN QNaN)");
  done.push("day groups: past 30 days the buckets are calendar quarters newest-first; an invalid time falls back to Older");

  // 53. the context percent on a finished answer (todo #context-percent).  Driven through send(): the stream's
  // final usage chunk carries prompt_tokens/completion_tokens and the reused count (prompt_tokens_details.
  // cached_tokens), send() stores m.usage, and the meta row grows a "(NN% context)" span whose hover title
  // breaks it down.  health.max_context is the denominator, so the fake fetch answers /health with a window size.
  // Used = prompt + completion = 4,040 of 8,192 -> 49%; the reused 3,200 is 80% of the 4,000-token prompt.
  const ctl53 = {step: null, flush: null}, q53 = [];
  const read53 = () => new Promise((res) => {
    ctl53.step = () => {
      if (ctl53.flush) ctl53.flush();
      res(q53.length ? {done: false, value: new TextEncoder().encode(q53.shift())} : {done: true});
    };
  });
  const cpr = run({fetch: async (u) => {
    if (u === "health") return {ok: true, json: async () => ({status: "ok", model: "strata", max_context: 8192, images: false, loaded: true})};
    if (String(u).startsWith("v1/chat/completions")) return {ok: true, body: {getReader: () => ({read: read53})}};
    return {ok: true, json: async () => ({}), text: async () => ""};
  }}, {});
  await wait();                                       // loadHealth answered /health, so health.max_context is 8192
  ctl53.flush = cpr.flush;
  const f53 = (o) => "data: " + JSON.stringify(o) + "\n\n";
  q53.push(f53({choices: [{delta: {content: "the answer"}}]}),
         f53({choices: [{}], usage: {prompt_tokens: 4000, completion_tokens: 40, total_tokens: 4040,
                                      prompt_tokens_details: {cached_tokens: 3200}}}));
  cpr.s.el("input").value = "go";
  const run53 = cpr.s.send();
  await wait();
  ctl53.step(); await wait(); cpr.flush();             // the content frame
  ctl53.step(); await wait(); cpr.flush();             // the usage frame
  ctl53.step(); await wait();                          // end of stream, then the fin paint
  await run53;
  const m53 = cpr.s.messages[1];
  assert.ok(m53.usage, "send() stored the usage chunk on the message");
  assert.strictEqual(m53.usage.prompt_tokens, 4000, "prompt tokens kept for the breakdown");
  const row53 = cpr.s.el("chat").children.find((c) => (c.className || "").includes("st-msg--assistant"));
  const pct53 = row53.querySelector(".ctx-pct");
  assert.strictEqual(pct53.hidden, false, "the percent span shows once the turn has usage");
  assert.strictEqual(pct53.textContent, "(49.3% context)", "4,040 of 8,192 tokens is 49.3% (to the tenth)");
  assert.ok(String(pct53.title).includes("3,200"), "the hover title names the reused prefix");
  assert.ok(String(pct53.title).includes("80.0%"), "and how much of the prompt was reused (3,200 of 4,000)");
  // no percent while a turn streams (no usage yet), and a re-render brings it back from the stored usage
  const live53 = {role: "assistant", text: "partial", reasoning: "", time: Date.now()};
  assert.strictEqual(cpr.s.msgEl(live53, 0).querySelector(".ctx-pct").hidden, true, "no percent before the turn has usage");
  assert.strictEqual(cpr.s.msgEl(m53, 0).querySelector(".ctx-pct").textContent, "(49.3% context)",
                     "a re-render shows it again from the stored usage (the reload path)");
  done.push("context percent: (NN% context) on a finished answer; the hover title breaks it into prompt / reused / output");

  // 54. pressing Enter polls at once (todo #poll-on-enter).  Idle polling is POLL_IDLE_MS = 15 s, so before the
  // fix the pill could read "Idle" for up to 15 s into a turn - the next poll was whatever the previous idle
  // cycle had already scheduled.  send() arms the poll itself (it used to ride inside setBusy(true)); pollNow
  // goes through the ONE scheduler (schedulePoll clears the pending timer before arming), so a second turn in
  // another chat cannot fork a second chain.  The stub records setTimeout calls rather than running them, so
  // what is asserted is the scheduled delay and the count of live timers.
  let peRelease = null;
  const pe = run({fetch: async (u) => (u === "v1/chat/completions"
      ? {ok: true, body: {getReader: () => ({read: () => new Promise((res) => {
          peRelease = () => res({value: undefined, done: true}); })})}}
      : {ok: true, json: async () => ({})})},
    {},
    {pa: {id: "pa", title: "A", time: Date.now(), messages: [{id: "x1", role: "user", text: "hi", time: Date.now()}]},
     pb: {id: "pb", title: "B", time: Date.now(), messages: [{id: "x2", role: "user", text: "yo", time: Date.now()}]}});
  await wait();
  pe.timers.length = 0;                              // drop any timer the page armed at start-up
  pe.s.el("input").value = "go";
  pe.s.send();                                       // the real path, not setBusy(true)
  // the turn's own quiet-stream timer (TURN_QUIET_S) is not part of the poll chain; this case counts the chain
  const chain = () => pe.timers.filter((t) => t.f && t.ms !== pe.s.TURN_QUIET_S * 1000);
  assert.strictEqual(chain().filter((t) => t.ms === 0).length, 1,
                     "send() arms exactly one poll at 0 ms - the pill updates now, not up to 15 s away");
  pe.s.openChat("pb"); await wait();
  pe.s.el("input").value = "in another chat";
  pe.s.send();                                       // a second turn, in another chat (todo #queue-other-chats)
  assert.strictEqual(pe.s.turns.length, 2, "two chats can have a turn running at once");
  assert.strictEqual(chain().length, 1,
                     "the scheduler cancels the pending poll, it does not stack - one chain per page");
  if (peRelease) peRelease();
  await wait(); await wait();
  pe.timers.length = 0;
  pe.s.setBusy();                                    // ending a turn must not arm a fresh poll: the chain is
  assert.strictEqual(pe.timers.filter((t) => t.f).length, 0,     // already running at 1 s while a turn lives
                     "a turn ending schedules nothing new");
  done.push("poll-on-enter: Enter polls immediately; the one scheduler means it cannot fork a second chain");

  // 55. the row's three-dot menu (todo #chat-row-menu): one overflow button opens a fixed popover with Rename /
  // Duplicate / Export / Delete.  The popover is appended to <body>, not the row, because #sidebar-list scrolls and
  // would clip it - so the menu carries its own click handler (the sidebar-list handler only opens it, from the
  // overflow button, which IS inside the row).  What the harness can prove is the wiring - open, each action fires
  // the right function, outside-click and Escape close - not the pixel geometry, which is browser-only.
  const cr = run({}, {"strata.history": "true", "strata.chatId": JSON.stringify("a")},
                 {a: {id: "a", title: "chat a", time: Date.now(), messages: [msg("one"), msg("two")]},
                  b: {id: "b", title: "chat b", time: Date.now() - 1000, messages: [msg("only b")]}});
  await wait();
  const rowA = () => cr.s.el("sidebar-list").children.find((c) => c.dataset.id === "a");
  const rowB = () => cr.s.el("sidebar-list").children.find((c) => c.dataset.id === "b");
  // a fake overflow button: closest(".chat-item") resolves its row, closest("[data-chat-menu]") resolves the button
  const menuBtn = {closest: (s) => s === ".chat-item" ? rowA() : (s === "[data-chat-menu]" ? {} : null)};
  const menuBtnB = {closest: (s) => s === ".chat-item" ? rowB() : (s === "[data-chat-menu]" ? {} : null)};
  const actBtn = (act) => { const o = {closest: (s) => (s === "[data-chat-act]" ? o : null), getAttribute: () => act}; return o; };
  const outside = {closest: () => null};
  const openMenu = (btn) => cr.s.el("sidebar-list")._l["click"]({target: btn});
  const fireAct = (act) => cr.s.chatMenu._l["click"]({target: actBtn(act)});

  openMenu(menuBtn);
  const menu = cr.s.chatMenu;
  assert.ok(menu && cr.body.children.includes(menu), "the menu opens on <body>, not inside the clipped row");
  assert.deepStrictEqual(menu.children.map((x) => x.textContent), ["Rename", "Duplicate", "Export", "Delete"],
                         "Rename, Duplicate, Export, Delete");
  assert.ok(menu.children[3].className.includes("danger"), "Delete is the danger item");
  cr.fireDoc("keydown", {key: "Escape"});
  assert.strictEqual(cr.s.chatMenu, null, "Escape closes it");

  // Duplicate clones the conversation: a new chat beside the first, same content, new id, not nested
  const before55 = cr.s.chats.length;
  openMenu(menuBtn); fireAct("copy");
  assert.strictEqual(cr.s.chats.length, before55 + 1, "Duplicate added one chat beside the first");
  const clone = cr.s.chats.find((c) => c.id !== "a" && c.id !== "b");
  assert.ok(clone, "the clone has a new id");
  assert.strictEqual(clone.title, "chat a", "same title");
  assert.strictEqual(clone.messages.length, 2, "same messages");
  assert.strictEqual(clone.messages[0].text, "one", "and the same content");
  assert.notStrictEqual(clone.messages, cr.s.chats.find((c) => c.id === "a").messages, "its message array is a copy, not shared");
  assert.strictEqual(cr.s.chats.filter((c) => c.id === "a").length, 1, "the original is still there once - not nested");
  assert.strictEqual(cr.s.chatMenu, null, "the action closed the menu");

  // Rename turns the row into an inline field (done on B so A's row is untouched by the clone test)
  openMenu(menuBtnB); fireAct("rename");
  assert.ok(rowB().children.some((c) => (c.className || "").includes("chat-item__input")), "Rename opens the inline field");

  // a click outside closes it; a click on the overflow button itself does not close it out from under the row
  openMenu(menuBtn);
  cr.fireDoc("click", {target: outside});
  assert.strictEqual(cr.s.chatMenu, null, "a click outside closes it");
  openMenu(menuBtn);
  cr.fireDoc("click", {target: menuBtn});
  assert.ok(cr.s.chatMenu, "clicking the button again is not treated as an outside click");
  done.push("chat row menu: one overflow opens a body-level popover; Rename/Duplicate/Export/Delete wired; Escape and outside-click close");

  // 56. editing a post (todo #edit-posts, increment 1: edit-only Save).  An Edit button on a message opens an
  // inline box; Save rewrites the post's text and keeps every message below it.  A turn that made tool calls is
  // locked (its rounds are offsets into its own text; the modal comes in a later increment).  Cancel/Escape
  // confirm only when the text actually changed - matching how rename already behaves.
  const ep56 = run({}, {});
  await wait();
  const um56 = {id: "u1", role: "user", text: "the original question", time: Date.now()};
  const am56 = {id: "a1", role: "assistant", text: "the answer", reasoning: "", time: Date.now()};
  const tm56 = {id: "a2", role: "assistant", text: "used a tool", reasoning: "", time: Date.now(),
              tools: [{id: "t1", name: "x", state: "done", at: 10, rat: 0, result: "r", round: 0}]};
  ep56.s.messages.push(um56, am56, tm56);
  const uel56 = ep56.s.msgEl(um56, 0), tel56 = ep56.s.msgEl(tm56, 2);
  ep56.s.el("chat").appendChild(uel56); ep56.s.el("chat").appendChild(ep56.s.msgEl(am56, 1)); ep56.s.el("chat").appendChild(tel56);
  // a fake Edit-button click: closest("[data-msg-edit]") returns itself so .closest(".st-msg") still works
  const editTarget = (row) => { const o = {closest: (s) => s === "[data-msg-edit]" ? o : (s === ".st-msg" ? row : null)}; return o; };
  const clickEdit = (row) => ep56.s.el("chat")._l["click"]({target: editTarget(row)});
  const box56 = (row) => row.children.find((c) => (c.className || "").includes("msg-edit"));   // live children, not the querySelector cache (a reopened box replaces it)
  const taOf = (row) => box56(row).querySelector(".msg-edit__ta");
  const btnOf = (row, i) => box56(row).querySelector(".msg-edit__bar").children[i];   // 0 Save, 1 Submit, 2 Cancel (user); 0 Save, 1 Cancel (assistant)

  clickEdit(uel56);
  assert.ok(box56(uel56) && uel56.children.includes(box56(uel56)), "Edit opens an inline box in the post's row");
  assert.strictEqual(taOf(uel56).value, "the original question", "the box starts with the post's text");
  taOf(uel56).value = "the edited question";
  btnOf(uel56, 0).onclick();                              // Save
  assert.strictEqual(um56.text, "the edited question", "Save rewrote the post");
  assert.strictEqual(am56.text, "the answer", "the answer below it is untouched - edit only, nothing deleted");
  assert.ok(!uel56.children.some((c) => (c.className || "").includes("msg-edit")), "the box closed");

  // Cancel with changed text asks first; refusing keeps the box, accepting discards the edit
  clickEdit(uel56); taOf(uel56).value = "a discarded edit";
  ep56.confirmAnswer.yes = false;
  btnOf(uel56, 2).onclick();                              // Cancel -> refused
  assert.strictEqual(ep56.confirms.length, 1, "Cancel with changed text asks first");
  assert.strictEqual(um56.text, "the edited question", "refusing left the text as it was");
  ep56.confirmAnswer.yes = true;
  btnOf(uel56, 2).onclick();                              // Cancel -> accepted
  assert.strictEqual(ep56.confirms.length, 2, "it asked again");
  assert.strictEqual(um56.text, "the edited question", "accepting discarded the new edit");
  assert.ok(!uel56.children.some((c) => (c.className || "").includes("msg-edit")), "and the box closed");
  // Cancel with nothing changed does not ask (silent close)
  const cB56 = ep56.confirms.length;
  clickEdit(uel56); btnOf(uel56, 2).onclick();
  assert.strictEqual(ep56.confirms.length, cB56, "Cancel with nothing changed asks nothing");
  // a tool-call turn opens the edit-MODE menu (not an inline box): its rounds are offsets into its own text
  clickEdit(tel56);
  const modeMenu56 = ep56.s.chatMenu;
  assert.ok(modeMenu56, "a tool-call turn opens a mode menu instead of editing directly");
  assert.deepStrictEqual(modeMenu56.children.map((b) => b.textContent),
                         ["Edit final output only", "Edit entire (drops its tool calls)", "Cancel"], "the three mode options");
  assert.ok(!tel56.children.some((c) => (c.className || "").includes("msg-edit")), "and no inline box until a mode is chosen");
  ep56.fireDoc("keydown", {key: "Escape"});
  assert.strictEqual(ep56.s.chatMenu, null, "Escape closes the mode menu");
  done.push("edit-posts increment 1: Edit opens an inline box; Save rewrites the post and keeps everything below; Cancel confirms only if changed; a tool-call turn opens a mode menu");

  // 57. Submit on an edited user post (todo #edit-posts increment 2): the box's Submit saves the edit, deletes
  // every message after it, and resends - a fresh answer streams in.  Driven through the real Edit button and the
  // real send() with a fake stream (wire-level, per LESSONS).  An assistant post's box has no Submit.
  const ctl57 = {step: null, flush: null}, q57 = [];
  const read57 = () => new Promise((res) => {
    ctl57.step = () => { if (ctl57.flush) ctl57.flush(); res(q57.length ? {done: false, value: new TextEncoder().encode(q57.shift())} : {done: true}); };
  });
  const su = run({fetch: async (u) => {
    if (u === "health") return {ok: true, json: async () => ({status: "ok", model: "strata", max_context: 8192, images: false, loaded: true})};
    if (String(u).startsWith("v1/chat/completions")) return {ok: true, body: {getReader: () => ({read: read57})}};
    return {ok: true, json: async () => ({}), text: async () => ""};
  }}, {});
  await wait(); ctl57.flush = su.flush;
  const sub0 = {id: "s0", role: "user", text: "first question", time: Date.now()};
  const sub1 = {id: "s1", role: "assistant", text: "first answer", reasoning: "", time: Date.now()};
  const sub2 = {id: "s2", role: "user", text: "second question", time: Date.now()};
  su.s.messages.push(sub0, sub1, sub2);
  const wel57 = su.s.msgEl(sub0, 0); su.s.el("chat").appendChild(wel57);
  su.s.el("chat").appendChild(su.s.msgEl(sub1, 1)); su.s.el("chat").appendChild(su.s.msgEl(sub2, 2));
  const editTarget57 = (row) => { const o = {closest: (s) => s === "[data-msg-edit]" ? o : (s === ".st-msg" ? row : null)}; return o; };
  su.s.el("chat")._l["click"]({target: editTarget57(wel57)});            // open Edit on the first post
  const wbox57 = wel57.children.find((c) => (c.className || "").includes("msg-edit"));
  const wta57 = wbox57.querySelector(".msg-edit__ta");
  assert.strictEqual(wta57.value, "first question", "the box starts with the post's text");
  wta57.value = "edited first question";
  const bar57 = wbox57.querySelector(".msg-edit__bar");
  assert.deepStrictEqual(bar57.children.map((b) => b.textContent), ["Save", "Submit", "Cancel"], "a user post's box has Save, Submit, Cancel");
  const f57 = (o) => "data: " + JSON.stringify(o) + "\n\n";
  q57.push(f57({choices: [{delta: {content: "the new answer"}}]}));
  bar57.children[1].onclick();                                         // Submit -> resend-confirm modal
  assert.ok(su.s.modalEl, "Submit asks to confirm before resending");
  su.s.modalEl.children[0].querySelector(".msg-edit__bar").children[1].onclick();   // Send
  await wait();
  ctl57.step(); await wait(); su.flush();                              // the content frame
  ctl57.step(); await wait();                                          // end of stream
  await wait();
  assert.strictEqual(su.s.messages.length, 2, "everything after the edited post was dropped, then one fresh answer added");
  assert.strictEqual(su.s.messages[0], sub0, "the edited post is still first");
  assert.strictEqual(sub0.text, "edited first question", "its edit was saved");
  assert.strictEqual(su.s.messages[1].role, "assistant", "a new assistant turn replaced the old history");
  assert.strictEqual(su.s.messages[1].text, "the new answer", "and it streamed the model's fresh answer");
  // an assistant post (no tools) has Save and Cancel, but no Submit
  const aw57 = {id: "aw", role: "assistant", text: "an answer", reasoning: "", time: Date.now()};
  su.s.messages.push(aw57);
  const ael57 = su.s.msgEl(aw57, 2); su.s.el("chat").appendChild(ael57);
  su.s.el("chat")._l["click"]({target: editTarget57(ael57)});
  const abox57 = ael57.children.find((c) => (c.className || "").includes("msg-edit"));
  assert.deepStrictEqual(abox57.querySelector(".msg-edit__bar").children.map((b) => b.textContent), ["Save", "Cancel"], "an assistant post's box has no Submit");
  done.push("edit-posts increment 2: Submit saves the edit, deletes every message after it, and resends a fresh answer; assistant posts have no Submit");

  // 58. editing a tool-call turn (todo #edit-posts increment 3): the mode menu offers "Edit final output only"
  // (keeps the tool rounds and their at/rat offsets, edits only the text after the last call) or "Edit entire"
  // (replaces the whole text and drops the calls, turning it into a plain answer).
  const tc = run({}, {});
  await wait();
  const tm58 = {id: "tc1", role: "assistant", text: "HEADTAIL", reasoning: "", time: Date.now(),
              tools: [{id: "t1", name: "x", state: "done", at: 4, rat: 0, result: "r", round: 0}]};
  tc.s.messages.push(tm58);
  const tel58 = tc.s.msgEl(tm58, 0); tc.s.el("chat").appendChild(tel58);
  const editT58 = (row) => { const o = {closest: (s) => s === "[data-msg-edit]" ? o : (s === ".st-msg" ? row : null)}; return o; };
  const actT58 = (act) => { const o = {closest: (s) => s === "[data-chat-act]" ? o : null, getAttribute: () => act}; return o; };
  const pickMode = (act) => tc.s.chatMenu._l["click"]({target: actT58(act)});
  const box58 = () => tel58.children.find((c) => (c.className || "").includes("msg-edit"));

  tc.s.el("chat")._l["click"]({target: editT58(tel58)});          // open the mode menu
  assert.ok(tc.s.chatMenu, "a tool-call turn opens the mode menu");
  pickMode("final");
  assert.ok(box58(), "'Edit final output only' opens the box");
  assert.strictEqual(box58().querySelector(".msg-edit__ta").value, "TAIL", "the box holds only the text after the last call");
  box58().querySelector(".msg-edit__ta").value = "NEWTAIL";
  box58().querySelector(".msg-edit__bar").children[0].onclick();   // Save (assistant box: Save, Cancel)
  assert.strictEqual(tm58.text, "HEADNEWTAIL", "the tool rounds' text is kept; only the final answer changed");
  assert.strictEqual(tm58.tools.length, 1, "the tool call is kept (its at offset still points into the unchanged head)");

  tc.s.el("chat")._l["click"]({target: editT58(tel58)});          // mode menu again
  pickMode("entire");
  assert.ok(box58(), "'Edit entire' opens the box");
  assert.strictEqual(box58().querySelector(".msg-edit__ta").value, "HEADNEWTAIL", "the whole text is editable");
  box58().querySelector(".msg-edit__ta").value = "a plain replacement";
  box58().querySelector(".msg-edit__bar").children[0].onclick();   // Save
  assert.strictEqual(tm58.text, "a plain replacement", "the whole turn was replaced");
  assert.strictEqual(tm58.tools.length, 0, "'Edit entire' dropped the tool calls");
  done.push("edit-posts increment 3: a tool-call turn's mode menu - 'final' keeps the rounds and edits the tail; 'entire' replaces the text and drops the calls");

  // 59. only one edit box at a time (todo #edit-posts): clicking Edit on another post asks to discard the current
  // edit; clicking Edit again on the post already being edited does nothing; the editing row hides its own button.
  const gd = run({}, {});
  await wait();
  const gg1 = {id: "g1", role: "user", text: "one", time: Date.now()};
  const gg2 = {id: "g2", role: "user", text: "two", time: Date.now()};
  gd.s.messages.push(gg1, gg2);
  const geA = gd.s.msgEl(gg1, 0), geB = gd.s.msgEl(gg2, 1);
  gd.s.el("chat").appendChild(geA); gd.s.el("chat").appendChild(geB);
  const gEdit = (row) => { const o = {closest: (s) => s === "[data-msg-edit]" ? o : (s === ".st-msg" ? row : null)}; return o; };
  const clickEdit59 = (row) => gd.s.el("chat")._l["click"]({target: gEdit(row)});
  const hasBox = (row) => row.children.some((c) => (c.className || "").includes("msg-edit"));
  const editing = (row) => (row.className || "").split(/\s+/).includes("editing");

  clickEdit59(geA);
  assert.ok(hasBox(geA), "first Edit opens a box on post 1");
  assert.ok(editing(geA), "the editing row is marked (CSS hides its own Edit button)");
  clickEdit59(geA);                                    // same post again -> no-op, no prompt
  assert.strictEqual(gd.confirms.length, 0, "a second Edit on the same post does nothing");
  assert.strictEqual(geA.children.filter((c) => (c.className || "").includes("msg-edit")).length, 1,
                     "still exactly ONE box - the guard stops a second opening on the same post");
  gd.confirmAnswer.yes = false;
  clickEdit59(geB);                                    // different post, refuse the discard
  assert.strictEqual(gd.confirms.length, 1, "switching posts asks to discard the current edit");
  assert.ok(hasBox(geA) && !hasBox(geB), "refusing keeps post 1's box and does not open post 2");
  gd.confirmAnswer.yes = true;
  clickEdit59(geB);                                    // accept the discard
  assert.strictEqual(gd.confirms.length, 2, "it asked again");
  assert.ok(!hasBox(geA) && hasBox(geB), "accepting closed post 1 and opened post 2");
  assert.ok(!editing(geA), "post 1 is no longer marked editing");

  // 60. clicking Edit while a turn is running says so instead of opening a box (todo #edit-posts).
  let release60;
  const bz = run({fetch: async () => ({ok: true, json: async () => ({}), body: {getReader: () => ({
    n: 0,
    read() { if (!this.n++) return Promise.resolve({done: false, value: new TextEncoder()
      .encode("data: " + JSON.stringify({choices: [{delta: {content: "hi"}}]}) + "\n\n")});
      return new Promise((res) => { release60 = () => res({done: true}); }); }})}})}, {});
  await wait();
  bz.s.el("input").value = "go";
  const run60 = bz.s.send();
  await wait();                                        // a turn is now running (busy set)
  const bel60 = bz.s.el("chat").children.find((c) => (c.className || "").includes("st-msg--assistant"));
  bz.s.el("chat")._l["click"]({target: gEdit(bel60)});
  const toastTitles = bz.s.el("toasts").children.map((t) => (t.querySelector(".st-toast__title").textContent || ""));
  assert.ok(toastTitles.some((x) => x.includes("Can't edit yet")), "Edit during a live turn says to stop it first");
  assert.ok(!bel60.children.some((c) => (c.className || "").includes("msg-edit")), "and no edit box opens");
  release60(); await run60;

  // 61. after "Edit entire" drops the tool calls, the tool blocks are gone from the DOM too, not just the model -
  // the bubble is rebuilt in full so no stale block lingers until a reload (todo #edit-posts).
  const lg = run({}, {});
  await wait();
  const lgm = {id: "lg", role: "assistant", text: "HEADTAIL", reasoning: "thought", time: Date.now(),
               tools: [{id: "t1", name: "x", state: "done", at: 4, rat: 0, result: "r", round: 0}]};
  lg.s.messages.push(lgm);
  const lgEl = lg.s.msgEl(lgm, 0); lg.s.el("chat").appendChild(lgEl);
  const lgAct = (a) => { const o = {closest: (s) => s === "[data-chat-act]" ? o : null, getAttribute: () => a}; return o; };
  lg.s.el("chat")._l["click"]({target: gEdit(lgEl)});
  lg.s.chatMenu._l["click"]({target: lgAct("entire")});
  const lgBox = lgEl.children.find((c) => (c.className || "").includes("msg-edit"));
  lgBox.querySelector(".msg-edit__ta").value = "plain now";
  lgBox.querySelector(".msg-edit__bar").children[0].onclick();      // Save
  // close() rebuilds the whole row, so check the row now in the chat (not the detached original)
  const lgFresh = lg.s.el("chat").children.find((c) => +c.dataset.i === 0);
  assert.ok(lgFresh, "the edited row was rebuilt in place");
  assert.ok(!lgFresh.querySelector(".st-bubble").children.some((c) => (c.className || "").includes("tool-call")),
            "no tool block left in the rebuilt bubble after 'Edit entire'");
  done.push("edit-posts: one edit box at a time (discard prompt; same-post re-click is a no-op; button hidden), Edit during a live turn says stop it, and dropped tool blocks leave the DOM");

  // 62. editing a turn that has thinking offers a "Delete the model's thinking" toggle (option B): kept by
  // default, but checked by default for "Edit entire" (which already drops the tool calls).  A user post (no
  // thinking) gets no toggle.
  const th62 = run({}, {});
  await wait();
  const thEdit = (row) => { const o = {closest: (s) => s === "[data-msg-edit]" ? o : (s === ".st-msg" ? row : null)}; return o; };
  const clickEd = (row) => th62.s.el("chat")._l["click"]({target: thEdit(row)});
  const boxIn = (row) => row.children.find((c) => (c.className || "").includes("msg-edit"));
  const cbIn = (row) => boxIn(row).children.find((c) => (c.className || "").includes("msg-edit__think"))._cb;
  const saveIn = (row) => boxIn(row).querySelector(".msg-edit__bar").children[0];

  const am62 = {id: "am62", role: "assistant", text: "the answer", reasoning: "a long thought", time: Date.now()};
  th62.s.messages.push(am62);
  const amEl = th62.s.msgEl(am62, 0); th62.s.el("chat").appendChild(amEl);
  clickEd(amEl);
  assert.ok(boxIn(amEl).children.some((c) => (c.className || "").includes("msg-edit__think")), "a thinking post gets the toggle");
  assert.strictEqual(cbIn(amEl).checked, false, "keeping the thinking is the default");
  saveIn(amEl).onclick();
  assert.strictEqual(am62.reasoning, "a long thought", "Save kept the thinking (toggle off)");
  clickEd(amEl);
  cbIn(amEl).checked = true;
  saveIn(amEl).onclick();
  assert.strictEqual(am62.reasoning, "", "checking the toggle deleted the thinking on Save");
  // "Edit entire" on a tool-call turn defaults the toggle to delete
  const tm62 = {id: "tm62", role: "assistant", text: "HEADTAIL", reasoning: "thought", time: Date.now(),
                tools: [{id: "t", name: "x", state: "done", at: 4, rat: 0, result: "r", round: 0}]};
  th62.s.messages.push(tm62);
  const tmEl = th62.s.msgEl(tm62, 1); th62.s.el("chat").appendChild(tmEl);
  clickEd(tmEl);
  const act62 = (a) => { const o = {closest: (s) => s === "[data-chat-act]" ? o : null, getAttribute: () => a}; return o; };
  th62.s.chatMenu._l["click"]({target: act62("entire")});
  assert.strictEqual(cbIn(tmEl).checked, true, "'Edit entire' defaults the thinking toggle to delete");
  // a user post (no thinking) gets no toggle
  const um62 = {id: "um62", role: "user", text: "q", time: Date.now()};
  th62.s.messages.push(um62);
  const umEl = th62.s.msgEl(um62, 2); th62.s.el("chat").appendChild(umEl);
  clickEd(umEl);
  assert.ok(!boxIn(umEl).children.some((c) => (c.className || "").includes("msg-edit__think")), "a user post has no thinking toggle");
  done.push("edit-posts option B: editing a thinking turn offers 'Delete the model's thinking' (keep by default; delete by default for 'Edit entire'); user posts have none");

  // 63. editing a user post can remove its attachments (todo #edit-posts): the box lists the post's images and
  // files as removable chips, plus an Attach button; removing one and saving updates the post.  (Adding through
  // the file picker is browser-only - it needs FileReader - but it is the same addFiles path the composer uses.)
  const at = run({}, {});
  await wait();
  const am63 = {id: "at1", role: "user", text: "look", time: Date.now(),
                images: [{name: "pic.png", url: "data:image/png;base64,AAA"}],
                files: [{name: "note.txt", text: "hi"}]};
  at.s.messages.push(am63);
  const atEl = at.s.msgEl(am63, 0); at.s.el("chat").appendChild(atEl);
  const atEdit = (row) => { const o = {closest: (s) => s === "[data-msg-edit]" ? o : (s === ".st-msg" ? row : null)}; return o; };
  at.s.el("chat")._l["click"]({target: atEdit(atEl)});
  const atBox = atEl.children.find((c) => (c.className || "").includes("msg-edit"));
  const attachBox = atBox.children.find((c) => (c.className || "").includes("attachments"));
  assert.ok(atBox.children.some((c) => (c.className || "").includes("msg-edit__attach")), "the box has an Attach button");
  assert.strictEqual(attachBox.children.length, 2, "the box lists the post's two attachments as chips");
  assert.ok(attachBox.children[0].children.some((c) => (c.className || "").includes("chip__thumb")), "an image chip shows a thumbnail");
  attachBox.children[0].children.find((c) => (c.className || "").includes("st-btn")).onclick();   // remove the first chip
  assert.strictEqual(attachBox.children.length, 1, "removing a chip drops it");
  atBox.querySelector(".msg-edit__bar").children[0].onclick();   // Save (user box: Save, Submit, Cancel)
  assert.strictEqual(am63.images.length + am63.files.length, 1, "Save wrote back one attachment");
  assert.strictEqual(am63.files.length, 1, "the removed image is gone, the file remains");
  assert.strictEqual(am63.files[0].name, "note.txt", "the surviving attachment is note.txt");
  done.push("edit-posts: editing a user post lists its attachments as removable chips + an Attach button; removing one and saving updates the post");

  // 64. clicking an attachment opens a viewer (todo #edit-posts): a text file shows its contents, an image
  // enlarges.  Escape or clicking the backdrop closes it.
  const vw = run({}, {});
  await wait();
  const vm = {id: "vw1", role: "user", text: "q", time: Date.now(),
              images: [{name: "pic.png", url: "data:image/png;base64,aGVsbG8="}],
              files: [{name: "note.txt", text: "the file contents"}]};
  vw.s.messages.push(vm);
  const vmEl = vw.s.msgEl(vm, 0); vw.s.el("chat").appendChild(vmEl);
  const wraps = vmEl.children.filter((c) => (c.className || "").includes("msg-images"));   // files wrap then images wrap
  wraps[0].children[0].onclick();                                                          // click the file chip
  assert.ok(vw.s.viewerEl, "clicking a file chip opens the viewer");
  assert.strictEqual(vw.s.viewerEl.children[0].querySelector(".att-viewer__text").textContent, "the file contents",
                     "the viewer shows the text file's contents");
  vw.fireDoc("keydown", {key: "Escape"});
  assert.strictEqual(vw.s.viewerEl, null, "Escape closes the viewer");
  wraps[1].children[0].onclick();                                                          // click the image thumbnail -> in-page viewer
  assert.ok(vw.s.viewerEl, "clicking an image opens the in-page viewer, like a text file");
  const vimg = vw.s.viewerEl.children[0].querySelector(".att-viewer__img");
  assert.ok(vimg, "the viewer shows the enlarged image");
  assert.strictEqual(vw.opened.length, 0, "opening the viewer does not open a tab yet");
  vimg.onclick();                                                                          // click the enlarged image -> new tab
  assert.strictEqual(vw.opened.length, 1, "clicking the image in the viewer opened one tab");
  assert.ok(vw.opened[0].startsWith("blob:"), "it opens via a blob: URL (data: URLs are blocked for top-level navigation)");
  done.push("edit-posts: image thumbnail opens the in-page viewer; clicking the image in the viewer opens a new tab via a blob: URL");

  // 65. switching chats while an edit box is open prompts to discard it, so the edit is not silently lost
  // (todo #edit-posts).
  const sw65 = run({}, {"strata.history": "true", "strata.chatId": JSON.stringify("A")},
                   {A: {id: "A", title: "chat A", time: Date.now(), messages: [msg("ask A")]},
                    B: {id: "B", title: "chat B", time: Date.now() - 1000, messages: [msg("ask B")]}});
  await wait();
  const editT65 = (row) => { const o = {closest: (s) => s === "[data-msg-edit]" ? o : (s === ".st-msg" ? row : null)}; return o; };
  const userRow65 = () => sw65.s.el("chat").children.find((c) => (c.className || "").includes("st-msg--user"));
  sw65.s.el("chat")._l["click"]({target: editT65(userRow65())});     // open Edit on chat A's message
  assert.ok(userRow65().children.some((c) => (c.className || "").includes("msg-edit")), "an edit box is open");
  sw65.confirmAnswer.yes = false;
  sw65.s.openChat("B");                                             // try to switch away
  assert.strictEqual(sw65.confirms.length, 1, "switching while editing asks to discard");
  assert.strictEqual(sw65.s.chatId, "A", "refusing keeps you in chat A");
  assert.ok(userRow65().children.some((c) => (c.className || "").includes("msg-edit")), "and the edit box stays open");
  sw65.confirmAnswer.yes = true;
  sw65.s.openChat("B");                                             // switch, accepting the discard
  assert.strictEqual(sw65.s.chatId, "B", "accepting switches to chat B");
  done.push("edit-posts: switching chats while editing prompts to discard; refusing keeps the chat and the open edit box");

  // 66. a streaming message's meta updates live (estimated tokens/context) and its Edit button is hidden until
  // the turn ends (todo #edit-posts).
  const ctl66 = {step: null, flush: null}, q66 = [];
  const read66 = () => new Promise((res) => { ctl66.step = () => { if (ctl66.flush) ctl66.flush(); res(q66.length ? {done: false, value: new TextEncoder().encode(q66.shift())} : {done: true}); }; });
  const lm66 = run({fetch: async (u) => {
    if (u === "health") return {ok: true, json: async () => ({status: "ok", model: "strata", max_context: 8192, images: false, loaded: true})};
    if (String(u).startsWith("v1/chat/completions")) return {ok: true, body: {getReader: () => ({read: read66})}};
    return {ok: true, json: async () => ({}), text: async () => ""};
  }}, {});
  await wait(); ctl66.flush = lm66.flush;
  lm66.s.el("input").value = "go";
  const f66 = (o) => "data: " + JSON.stringify(o) + "\n\n";
  q66.push(f66({choices: [{delta: {content: "hello there this is a longer answer"}}]}),
         f66({choices: [{}], usage: {prompt_tokens: 100, completion_tokens: 12, total_tokens: 112, prompt_tokens_details: {cached_tokens: 50}}}));
  const run66 = lm66.s.send();
  await wait();
  const row66a = lm66.s.el("chat").children.find((c) => (c.className || "").includes("st-msg--assistant"));
  assert.strictEqual(row66a.querySelector(".meta-text").textContent, "", "no stats before thinking/output starts");
  ctl66.step(); await wait(); lm66.flush();            // the content frame paints (live meta)
  const row66 = lm66.s.el("chat").children.find((c) => (c.className || "").includes("st-msg--assistant"));
  assert.ok((row66.className || "").includes("streaming"), "the streaming row is marked (its Edit button is hidden by CSS)");
  const meta66 = row66.querySelector(".meta-text").textContent;
  assert.ok(meta66.includes("tokens") && meta66.includes("– context"),
            "tokens show once output starts; context is '-' until the poll reports the prompt: " + meta66);
  ctl66.step(); await wait(); lm66.flush();            // the usage frame
  ctl66.step(); await wait();                        // end of stream
  await run66;
  const row66b = lm66.s.el("chat").children.find((c) => (c.className || "").includes("st-msg--assistant"));
  assert.ok(!(row66b.className || "").includes("streaming"), "the streaming class is gone when the turn ends (Edit button back)");
  assert.ok((row66b.querySelector(".meta-text").textContent || "").includes("12 tokens"), "the exact final meta replaces the estimate");

  // 67. deleting a chat asks first (todo #edit-posts): refuse keeps it, accept deletes it.
  const dc = run({}, {"strata.history": "true", "strata.chatId": JSON.stringify("A")},
                 {A: {id: "A", title: "chat A", time: Date.now(), messages: [msg("a")]},
                  B: {id: "B", title: "chat B", time: Date.now() - 1000, messages: [msg("b")]}});
  await wait();
  dc.confirmAnswer.yes = false;
  dc.s.deleteChat(dc.s.chats.find((c) => c.id === "B"));
  assert.strictEqual(dc.confirms.length, 1, "delete asks first");
  assert.ok(dc.s.chats.some((c) => c.id === "B") && "B" in dc.records, "refusing keeps the chat and its record");
  dc.confirmAnswer.yes = true;
  dc.s.deleteChat(dc.s.chats.find((c) => c.id === "B"));
  assert.ok(!dc.s.chats.some((c) => c.id === "B"), "accepting deletes it");
  done.push("edit-posts: streaming meta updates live (tokens/context) with the Edit button hidden until done; deleting a chat asks first");

  // 68. deleting a post (todo #edit-posts): a modal with a "delete all below" checkbox (default on).  Delete-below
  // truncates at that message; delete-one removes just that message; Cancel does nothing.
  const delT68 = (row) => { const o = {closest: (s) => s === "[data-msg-delete]" ? o : (s === ".st-msg" ? row : null)}; return o; };
  const seed3 = () => [{id: "a", role: "user", text: "first", time: Date.now()},
                       {id: "b", role: "assistant", text: "answer", reasoning: "", time: Date.now()},
                       {id: "c", role: "user", text: "second", time: Date.now()}];
  const rowWith = (s, i) => s.el("chat").children.find((c) => +c.dataset.i === i);

  const dA = run({}, {}); await wait();
  const s3 = seed3(); dA.s.messages.push(...s3);
  dA.s.el("chat").appendChild(dA.s.msgEl(s3[0], 0)); dA.s.el("chat").appendChild(dA.s.msgEl(s3[1], 1)); dA.s.el("chat").appendChild(dA.s.msgEl(s3[2], 2));
  dA.s.el("chat")._l["click"]({target: delT68(rowWith(dA.s, 1))});                 // Delete on the assistant (index 1)
  assert.ok(dA.s.modalEl, "Delete opens a modal");
  const panelA = dA.s.modalEl.children[0];
  assert.strictEqual(panelA.children.find((c) => (c.className || "").includes("msg-del__below"))._cb.checked, true, "'delete all below' is on by default");
  panelA.querySelector(".msg-edit__bar").children[1].onclick();                    // Delete (bar: Cancel, Delete)
  assert.strictEqual(dA.s.messages.length, 1, "delete-below truncated at the message (removed it and everything after)");
  assert.strictEqual(dA.s.messages[0].id, "a", "the message before it remains");

  const dB = run({}, {}); await wait();
  const s3b = seed3(); dB.s.messages.push(...s3b);
  dB.s.el("chat").appendChild(dB.s.msgEl(s3b[0], 0)); dB.s.el("chat").appendChild(dB.s.msgEl(s3b[1], 1)); dB.s.el("chat").appendChild(dB.s.msgEl(s3b[2], 2));
  dB.s.el("chat")._l["click"]({target: delT68(rowWith(dB.s, 1))});
  const panelB = dB.s.modalEl.children[0];
  panelB.children.find((c) => (c.className || "").includes("msg-del__below"))._cb.checked = false;   // delete just this one
  panelB.querySelector(".msg-edit__bar").children[1].onclick();                    // Delete
  assert.strictEqual(dB.s.messages.length, 2, "delete-one removed only that message");
  assert.deepStrictEqual(dB.s.messages.map((m) => m.id), ["a", "c"], "the neighbours remain");

  const dC = run({}, {}); await wait();
  const s3c = seed3(); dC.s.messages.push(...s3c);
  dC.s.el("chat").appendChild(dC.s.msgEl(s3c[0], 0));
  dC.s.el("chat")._l["click"]({target: delT68(rowWith(dC.s, 0))});
  dC.s.modalEl.children[0].querySelector(".msg-edit__bar").children[0].onclick();  // Cancel
  assert.strictEqual(dC.s.messages.length, 3, "Cancel deletes nothing");
  assert.strictEqual(dC.s.modalEl, null, "and closes the modal");
  done.push("edit-posts: Delete-a-post modal - 'delete all below' (default) truncates, delete-one removes just that message, Cancel does nothing");

  // 69. the poll holds the live prompt/generated figures across the null gaps between MCP rounds, so a message's
  // context does not collapse to 0 between rounds (todo #edit-posts).
  let pollN69 = 0;
  const hold = run({fetch: async (u) => {
    if (String(u).startsWith("metrics")) { pollN69++;
      return {ok: true, json: async () => pollN69 === 1 ? {live: {state: "generating", prompt_tokens: 5000, generated: 10}}
                                                        : {live: {state: "idle", prompt_tokens: null, generated: null}}}; }
    return {ok: true, json: async () => ({}), text: async () => ""};
  }}, {});
  await wait();
  await hold.s.poll();
  assert.strictEqual(hold.s.lastLive.prompt_tokens, 5000, "the first poll records the prompt size");
  hold.timers.filter((t) => t.f).pop().f();          // the poll re-armed itself; run the (null) second poll
  await wait();
  assert.strictEqual(hold.s.lastLive.prompt_tokens, 5000, "a null round keeps the last known prompt (no collapse to 0)");
  assert.strictEqual(hold.s.lastLive.generated, 10, "and the last known generated count");

  // 70. stopping a turn keeps the token count, not just "Stopped" (todo #edit-posts).
  const st = run({fetch: async (u) => {
    if (u === "health") return {ok: true, json: async () => ({status: "ok", model: "strata", max_context: 8192, images: false, loaded: true})};
    if (String(u).startsWith("v1/chat/completions")) return {ok: true, body: {getReader: () => ({n: 0, read() {
      if (this.n === 0) { this.n++; return Promise.resolve({done: false, value: new TextEncoder().encode("data: " + JSON.stringify({choices: [{delta: {content: "partial answer"}}]}) + "\n\n")}); }
      const e = new Error("aborted"); e.name = "AbortError"; return Promise.reject(e);   // simulate a stop mid-turn
    }})}};
    return {ok: true, json: async () => ({}), text: async () => ""};
  }}, {});
  await wait();
  st.s.el("input").value = "go";
  const run70 = st.s.send();
  await run70;
  const msg70 = st.s.messages[1];
  assert.ok(msg70.stopped, "the turn is marked stopped");
  assert.ok((msg70.meta || "").includes("Stopped") && (msg70.meta || "").includes("tokens"),
            "the stopped meta keeps the token count, not just 'Stopped': " + msg70.meta);
  done.push("edit-posts: the poll holds live figures across the null gaps between rounds; stopping a turn keeps the token count");

  // 71. the live token count ACCUMULATES across MCP rounds - the poll's `generated` resets each round, so
  // noteLive must add the growth, not read the current round (this was the "back to 0 tokens" bug).
  let mN71 = 0;
  const acc = run({fetch: async (u) => {
    if (u === "health") return {ok: true, json: async () => ({status: "ok", model: "strata", max_context: 8192, images: false, loaded: true})};
    if (String(u).startsWith("metrics")) { mN71++; const gen = [10, 15, 3][mN71 - 1];
      return {ok: true, json: async () => ({live: {state: "generating", prompt_tokens: 5000, generated: gen}})}; }
    if (String(u).startsWith("v1/chat/completions")) return {ok: true, body: {getReader: () => ({n: 0, read() {
      if (!this.n++) return Promise.resolve({done: false, value: new TextEncoder().encode("data: " + JSON.stringify({choices: [{delta: {content: "x"}}]}) + "\n\n")});
      return new Promise(() => {});   // stay open: the turn is still running
    }})}};
    return {ok: true, json: async () => ({}), text: async () => ""};
  }}, {});
  await wait();
  acc.s.el("input").value = "go";
  acc.s.send();                       // start a turn (busy set); the stream stays open
  await wait();
  await acc.s.poll();                 // round 1 grew to 10
  assert.strictEqual(acc.s.busy.msg._gen, 10, "round 1: 10 tokens");
  await acc.s.poll();                 // same round grew to 15
  assert.strictEqual(acc.s.busy.msg._gen, 15, "same round grew to 15");
  await acc.s.poll();                 // NEW round: generated reset to 3 -> accumulate, not reset
  assert.strictEqual(acc.s.busy.msg._gen, 18, "a new round accumulates (15 + 3), it does not drop to 3 or 0");
  done.push("edit-posts: the live token count accumulates across MCP rounds (does not reset when a new round starts)");

  // 72. thinking renders as markdown once settled (escaped first, safe), and the thinking block's own md toggle
  // switches it back to plain text (todo #thinking-markdown).
  const thk = run({}, {});
  await wait();
  thk.s.setSettings({show: "always"});                          // open the thinking block so its body renders
  const thkMsg = {id: "tm", role: "assistant", text: "answer", reasoning: "**bold** and `code` thought", time: Date.now()};
  thk.s.messages.push(thkMsg);
  const tel72 = thk.s.msgEl(thkMsg, 0); thk.s.el("chat").appendChild(tel72);
  const thinkEl = () => tel72.querySelector(".st-bubble")._blocks[0].el;
  assert.ok((thinkEl().querySelector(".thinking")._html || "").includes("<strong>bold</strong>"), "settled thinking renders markdown");
  assert.ok((thinkEl().querySelector(".thinking")._html || "").includes('<code class="inline">code</code>'), "and inline code");
  assert.ok(!(thinkEl()._html || "").includes("data-think-md"), "no separate per-thinking-block md button");
  // the message's single md control (the meta-row button) switches thinking (and the answer) to plain
  const mdb72 = tel72.querySelector("[data-md-toggle]");
  thk.s.el("chat")._l["click"]({target: {closest: (s) => s === "[data-md-toggle]" ? mdb72 : (s === ".st-msg" ? tel72 : null)}});
  assert.strictEqual(thkMsg.md, false, "the message's md button turned markdown off");
  assert.strictEqual(thinkEl().querySelector(".thinking").textContent, "**bold** and `code` thought", "thinking falls back to plain text");
  done.push("thinking-markdown: thinking follows the message's single md control; no per-block button; the md button is hidden until content appears");

  // 73. user messages get a copy button too (todo): clicking it copies the post's own text.
  const cp73 = run({}, {});
  await wait();
  const um73 = {id: "u73", role: "user", text: "my question here", time: Date.now()};
  cp73.s.messages.push(um73);
  const uel73 = cp73.s.msgEl(um73, 0); cp73.s.el("chat").appendChild(uel73);
  const meta73 = uel73.children.find((c) => (c.className || "").includes("st-msg__meta"));
  assert.ok((meta73._html || "").includes("data-msg-copy"), "the user meta row carries a copy button");
  const copyEl73 = uel73.querySelector("[data-msg-copy]");
  assert.ok(copyEl73, "a user message has a copy button");
  assert.notStrictEqual(copyEl73.hidden, true, "and it is shown");
  cp73.s.el("chat")._l["click"]({target: {closest: (s) => s === "[data-msg-copy]" ? copyEl73 : (s === ".st-msg" ? uel73 : null)}});
  assert.ok(cp73.copied.includes("my question here"), "clicking it copies the user's text");
  done.push("copy: user messages get a copy button that copies their text");

  // 74. the chat picker: all checked by default; a filter narrows what's VISIBLE; All/None act on the visible
  // rows; the action applies to every CHECKED chat even if the current filter hides it (todo #import-export).
  const pk = run({}, {"strata.history": "true", "strata.chatId": JSON.stringify("a")},
                 {a: {id: "a", title: "apple", time: Date.now() - 3 * 86400000, messages: [msg("a")]},
                  b: {id: "b", title: "banana", time: Date.now() - 2 * 86400000, messages: [msg("b")]},
                  c: {id: "c", title: "cherry", time: Date.now() - 1 * 86400000, messages: [msg("c")]}});
  await wait();
  let ranSel = null;
  pk.s.openChatPicker({verb: "Export", list: pk.s.chats, onBack: () => {}, onRun: (sel) => { ranSel = sel.map((x) => x.id); }});
  const picker = pk.s.settingsModal;
  assert.ok(picker, "the picker opens");
  const panel74 = picker.children[0];
  const rows74 = () => panel74.querySelector(".chat-picker__list").children;
  assert.ok(panel74.children[0].children.some((c) => (c.className || "").includes("chat-picker__back")), "the picker has a back button (given onBack)");
  const ctrls74 = panel74.querySelector(".chat-picker__controls").children;   // [filter, from, to, row2(All,None)]
  assert.strictEqual(rows74().length, 3, "all three chats listed, checked by default");
  ctrls74[0].value = "an"; ctrls74[0]._l["input"]();                          // filter -> "banana" matches "an"
  assert.strictEqual(rows74().length, 1, "the filter narrows to the visible match");
  ctrls74[3].children[1].onclick();                                           // None (row2 = [All, None]) on the visible row
  ctrls74[0].value = ""; ctrls74[0]._l["input"]();                            // clear the filter
  assert.strictEqual(rows74().length, 3, "filter cleared, all visible again");
  panel74.querySelector(".msg-edit__bar").children[1].onclick();             // the action (Export)
  assert.deepStrictEqual((ranSel || []).slice().sort(), ["a", "c"], "the action covers every checked chat, including ones the filter had hidden");

  // 75. the JSONL is llama.cpp-readable (OpenAI `messages`) AND round-trips Strata's extras (thinking, tool rounds).
  const rt = run({}, {});
  await wait();
  const rtChat = {id: "rt", title: "Trip", time: 1000, messages: [
    {id: "m1", role: "user", text: "go", time: 1000},
    {id: "m2", role: "assistant", text: "done", reasoning: "thinking here", time: 1001,
     tools: [{id: "t1", name: "x", state: "done", at: 4, rat: 8, result: "r", round: 0}]}]};
  const line75 = rt.s.chatToJsonl(rtChat);
  assert.strictEqual(JSON.parse(line75).messages[0].role, "user", "OpenAI-shaped messages present for llama.cpp");
  const parsed75 = rt.s.parseChatsJsonl(line75);
  assert.strictEqual(parsed75.length, 1, "one chat parsed");
  assert.strictEqual(parsed75[0].title, "Trip", "title kept");
  assert.strictEqual(parsed75[0].messages[1].reasoning, "thinking here", "thinking round-trips");
  assert.strictEqual(parsed75[0].messages[1].tools[0].at, 4, "tool round at/rat round-trips");
  done.push("import-export: the picker defaults to all-checked, All/None act on visible rows, the action covers all checked even if filtered out; JSONL is llama.cpp-readable and round-trips Strata extras");

  // 76. "Delete only attachments" strips images/files from the chosen chats but keeps the chats (todo #import-export).
  const da = run({}, {"strata.history": "true", "strata.chatId": JSON.stringify("a")},
                 {a: {id: "a", title: "with att", time: Date.now(),
                      messages: [{id: "m", role: "user", text: "look", time: Date.now(),
                                  images: [{name: "p.png", url: "data:image/png;base64,AAA"}], files: [{name: "n.txt", text: "hi"}]}]}});
  await wait();
  const daChat = da.s.chats.find((c) => c.id === "a");
  da.confirmAnswer.yes = true;
  da.s.deleteAttachmentsOnly([daChat]);
  assert.strictEqual(daChat.messages[0].images.length, 0, "images removed");
  assert.strictEqual(daChat.messages[0].files.length, 0, "files removed");
  assert.strictEqual(daChat.messages[0].text, "look", "the chat and its text are kept");

  // 77. the global attachments toggle off blocks adding attachments (todo #import-export).
  const at77 = run({}, {});
  await wait();
  at77.s.setSettings({attachments: false});
  at77.s.addFiles([{type: "text/plain", name: "a.txt", size: 4}]);   // would try FileReader if enabled
  assert.strictEqual(at77.s.attachments.length, 0, "attachments off -> addFiles does nothing");
  done.push("import-export: delete-only-attachments strips images/files but keeps the chats; the attachments toggle gates addFiles");

  // 78. the Delete picker's "delete only attachments" toggle routes the action (keep chats vs delete them), and
  // the picker passes its toggle state to the action (todo #import-export).
  const dt = run({}, {"strata.history": "true", "strata.chatId": JSON.stringify("a")},
                 {a: {id: "a", title: "keep", time: Date.now(),
                      messages: [{id: "m", role: "user", text: "hi", time: Date.now(), images: [{name: "p.png", url: "data:image/png;base64,AAA"}]}]}});
  await wait();
  let togSeen = null;
  dt.confirmAnswer.yes = true;
  dt.s.openChatPicker({verb: "Delete", danger: true, list: dt.s.chats, toggles: [{id: "attOnly", def: false}],
    onRun: (sel, t) => { togSeen = t.get("attOnly"); if (t.get("attOnly")) dt.s.deleteAttachmentsOnly(sel); }});
  const panel78 = dt.s.settingsModal.children[0];
  const togSw = panel78.querySelector(".chat-picker__toggles").children[0].children[1];   // the switch in the toggle row
  togSw.onclick();                                                                        // turn "delete only attachments" on
  panel78.querySelector(".msg-edit__bar").children[1].onclick();                          // the Delete action
  assert.strictEqual(togSeen, true, "the picker passed the toggle state to the action");
  assert.ok(dt.s.chats.some((c) => c.id === "a"), "toggle on -> the chat is kept");
  assert.strictEqual(dt.s.chats.find((c) => c.id === "a").messages[0].images.length, 0, "toggle on -> attachments stripped");
  done.push("import-export: the Delete picker's toggle routes to delete-attachments vs delete-chats and passes its state to the action");

  // 79. the NEW llama.cpp export (per-conversation JSONL: a session header + a message tree with toolCalls /
  // toolCallId / reasoningContent) imports into a coherent chat, not a blank New Chat.
  const lj = run({}, {});
  await wait();
  const ljText = [
    JSON.stringify({type: "session", id: "c1", name: "Civil War", lastModified: 123, currNode: "a2"}),
    JSON.stringify({type: "message", message: {id: "r", role: "system", content: "", parent: null, children: ["s"]}}),
    JSON.stringify({type: "message", message: {id: "s", role: "system", content: "sys prompt", parent: "r", children: ["u"]}}),
    JSON.stringify({type: "message", message: {id: "u", role: "user", content: "Q?", parent: "s", children: ["a1"]}}),
    JSON.stringify({type: "message", message: {id: "a1", role: "assistant", content: "", reasoningContent: "let me look", parent: "u", children: ["t1"], toolCalls: [{id: "call1", type: "function", function: {name: "fs_read", arguments: "{\"path\":\"x\"}"}}]}}),
    JSON.stringify({type: "message", message: {id: "t1", role: "tool", content: "the file", toolCallId: "call1", parent: "a1", children: ["a2"]}}),
    JSON.stringify({type: "message", message: {id: "a2", role: "assistant", content: "Final answer", parent: "t1", children: []}}),
  ].join("\n");
  const ljParsed = lj.s.parseLlamaJsonl(ljText);
  assert.strictEqual(ljParsed.length, 1, "one conversation parsed");
  assert.strictEqual(ljParsed[0].title, "Civil War", "session name used as the title");
  const roles = ljParsed[0].messages.map((m) => m.role);
  assert.deepStrictEqual(roles, ["user", "assistant"], "system/root messages dropped, user then assistant");
  const a = ljParsed[0].messages[1];
  assert.strictEqual(a.reasoning, "let me look", "reasoningContent becomes thinking");
  assert.strictEqual(a.text, "Final answer", "the assistant text is kept");
  assert.strictEqual(a.tools.length, 1, "the tool call is rebuilt");
  assert.strictEqual(a.tools[0].name, "fs_read", "tool name");
  assert.strictEqual(a.tools[0].result, "the file", "the tool result is matched by toolCallId");
  assert.ok(a.tools[0].at >= 0 && a.tools[0].rat >= 0, "at/rat offsets set for correct replay");

  // 80. a zip of JSONL (the new llama.cpp export) is read back entry by entry.
  const zr = run({}, {});
  await wait();
  const enc = new TextEncoder();
  const zraw = enc.encode(ljText);
  const nm = enc.encode("a.jsonl");
  const lh = new Uint8Array(30 + nm.length); const ldv = new DataView(lh.buffer);
  ldv.setUint32(0, 0x04034b50, true); ldv.setUint16(4, 20, true); ldv.setUint16(8, 0, true);   // stored (method 0)
  ldv.setUint32(18, zraw.length, true); ldv.setUint32(22, zraw.length, true); ldv.setUint16(26, nm.length, true);
  lh.set(nm, 30);
  const cd = new Uint8Array(46 + nm.length); const cdv = new DataView(cd.buffer);
  cdv.setUint32(0, 0x02014b50, true); cdv.setUint16(4, 20, true); cdv.setUint16(6, 20, true); cdv.setUint16(10, 0, true);
  cdv.setUint32(20, zraw.length, true); cdv.setUint32(24, zraw.length, true); cdv.setUint16(28, nm.length, true);
  cdv.setUint32(42, 0, true); cd.set(nm, 46);
  const eocd = new Uint8Array(22); const edv = new DataView(eocd.buffer);
  edv.setUint32(0, 0x06054b50, true); edv.setUint16(8, 1, true); edv.setUint16(10, 1, true);
  edv.setUint32(12, zraw.length, true); edv.setUint32(16, 30 + nm.length + zraw.length, true);
  const zipBuf = new Uint8Array(lh.length + zraw.length + cd.length + eocd.length); let p = 0;
  for (const part of [lh, zraw, cd, eocd]) { zipBuf.set(part, p); p += part.length; }
  const entries = await zr.s.unzipEntries(zipBuf.buffer);
  assert.strictEqual(entries.length, 1, "one entry unzipped");
  assert.strictEqual(entries[0].name, "a.jsonl", "entry name");
  const zp = zr.s.parseLlamaJsonl(entries[0].text);
  assert.strictEqual(zp.length, 1, "the zipped JSONL parses to one chat");
  done.push("import-export: the new llama.cpp JSONL (session + message tree, tools + reasoning) and a zip of JSONL both import correctly");

  // 81. a DEFLATE-compressed zip entry (method 8, what llama.cpp produces) inflates via DecompressionStream.
  const cs81 = new CompressionStream("deflate-raw");
  const comp81 = new Uint8Array(await new Response(new Blob([zraw]).stream().pipeThrough(cs81)).arrayBuffer());
  const lh81 = new Uint8Array(30 + nm.length); const d81 = new DataView(lh81.buffer);
  d81.setUint32(0, 0x04034b50, true); d81.setUint16(4, 20, true); d81.setUint16(8, 8, true);
  d81.setUint32(18, comp81.length, true); d81.setUint32(22, zraw.length, true); d81.setUint16(26, nm.length, true);
  lh81.set(nm, 30);
  const cd81 = new Uint8Array(46 + nm.length); const c81 = new DataView(cd81.buffer);
  c81.setUint32(0, 0x02014b50, true); c81.setUint16(4, 20, true); c81.setUint16(6, 20, true); c81.setUint16(10, 8, true);
  c81.setUint32(20, comp81.length, true); c81.setUint32(24, zraw.length, true); c81.setUint16(28, nm.length, true);
  c81.setUint32(42, 0, true); cd81.set(nm, 46);
  const eo81 = new Uint8Array(22); const e81 = new DataView(eo81.buffer);
  e81.setUint32(0, 0x06054b50, true); e81.setUint16(8, 1, true); e81.setUint16(10, 1, true);
  e81.setUint32(12, comp81.length, true); e81.setUint32(16, lh81.length + comp81.length, true);
  const zb81 = new Uint8Array(lh81.length + comp81.length + cd81.length + eo81.length); let q = 0;
  for (const part of [lh81, comp81, cd81, eo81]) { zb81.set(part, q); q += part.length; }
  const ent81 = await zr.s.unzipEntries(zb81.buffer);
  assert.strictEqual(ent81.length, 1, "one compressed entry");
  assert.strictEqual(zr.s.parseLlamaJsonl(ent81[0].text).length, 1, "the compressed entry inflates and parses to one chat");
  done.push("import-export: a DEFLATE-compressed zip entry (what llama.cpp writes) inflates correctly");

  // 82. llama.cpp attachments in a message's `extra` (TEXT -> file, IMAGE -> image) import correctly.
  const ex82 = run({}, {});
  await wait();
  const exText = [
    JSON.stringify({type: "session", name: "Att", lastModified: 1, currNode: "u"}),
    JSON.stringify({type: "message", message: {id: "u", role: "user", content: "look", parent: null, children: [],
      extra: [{type: "TEXT", name: "a.txt", size: 2, content: "hi"}, {type: "IMAGE", name: "p.png", size: 3, base64Url: "data:image/png;base64,AAA"}]}}),
  ].join("\n");
  const exChat = ex82.s.parseLlamaJsonl(exText)[0];
  assert.strictEqual(exChat.messages[0].files.length, 1, "TEXT extra -> a file");
  assert.strictEqual(exChat.messages[0].files[0].text, "hi", "file content kept");
  assert.strictEqual(exChat.messages[0].images.length, 1, "IMAGE extra -> an image");
  assert.strictEqual(exChat.messages[0].images[0].url, "data:image/png;base64,AAA", "image data URL kept");

  // 83. the Zip export round-trips through the same reader used for import.
  const zc = run({}, {});
  await wait();
  const zbuf = zc.s.zipTexts([{name: "one.jsonl", text: ljText + "\n"}, {name: "two.txt", text: "hello"}]);
  const zent = await zc.s.unzipEntries(zbuf);
  assert.strictEqual(zent.length, 2, "two entries in the written zip");
  assert.strictEqual(zent[1].text, "hello", "a stored entry round-trips");
  assert.strictEqual(zc.s.parseLlamaJsonl(zent[0].text).length, 1, "the jsonl entry parses back to one chat");
  done.push("import-export: llama.cpp `extra` attachments import as files/images; the Zip export round-trips through the importer");

  // 84. the chat list's width is the reader's (todo #sidebar-resize): drag the grip on its edge and the rail
  //     follows, the width is written once on release, and it comes back on reload.  It goes on the sidebar as
  //     the --sidebar-w custom property, never as style.width - an inline width would beat the collapsed rail's
  //     own rule in app.css and the rail would stay wide.  None of it touches the drawer: the width is not a
  //     drawer control, and a key the drawer does not manage must not make drawerDirty() true (LESSONS.md).
  const rz = run({}, {});
  await wait();
  const grip = rz.s.el("sidebar-resize");
  assert.strictEqual(rz.s.sidebarW, 260, "the default width");
  assert.ok(!("--sidebar-w" in rz.s.el("sidebar").style), "a page that never resized gets no inline property at all");
  assert.strictEqual(rz.stored["strata.sidebarw"], undefined, "and no stored key");
  grip._l.pointerdown({clientX: 260, preventDefault() {}});
  rz.fireDoc("pointermove", {clientX: 320});
  assert.strictEqual(rz.s.sidebarW, 320, "the rail follows the pointer");
  assert.strictEqual(rz.s.el("sidebar").style["--sidebar-w"], "320px", "as a custom property, not style.width");
  assert.ok(!("width" in rz.s.el("sidebar").style), "style.width is never set on the sidebar");
  assert.strictEqual(rz.stored["strata.sidebarw"], undefined, "not written mid-drag");
  rz.fireDoc("pointerup", {});
  assert.strictEqual(JSON.parse(rz.stored["strata.sidebarw"]), 320, "one write, on release");
  rz.fireDoc("pointermove", {clientX: 900});
  assert.strictEqual(rz.s.sidebarW, 320, "the move listener came off with the drag");
  grip._l.keydown({key: "ArrowRight", shiftKey: true, preventDefault() {}});
  assert.strictEqual(rz.s.sidebarW, 360, "the arrows move it too, Shift for a bigger step");
  grip._l.pointerdown({clientX: 0, preventDefault() {}});
  rz.fireDoc("pointermove", {clientX: -9000});
  assert.strictEqual(rz.s.sidebarW, rz.s.SIDEBAR_MIN, "never narrower than the rail can hold");
  rz.fireDoc("pointerup", {});
  grip._l.pointerdown({clientX: 9000, preventDefault() {}});
  rz.fireDoc("pointermove", {clientX: 20000});
  assert.strictEqual(rz.s.sidebarW, Math.min(rz.s.SIDEBAR_MAX, 1200 - 320),
                     "never wider than the screen leaves (the stub window is 1200)");
  rz.fireDoc("pointerup", {});
  rz.s.openDrawer(true);          // the controls take what the page is using; dirty means "moved in the panel"
  assert.strictEqual(rz.s.drawerDirty(), false, "resizing the list is not an unapplied drawer change");
  assert.ok(!("sidebarw" in rz.s.DEFAULTS), "the width is not a sampling setting");
  const back = run({}, JSON.parse(JSON.stringify(rz.stored)));
  await wait();
  assert.strictEqual(back.s.sidebarW, Math.min(rz.s.SIDEBAR_MAX, 1200 - 320), "the width survives a reload");
  assert.strictEqual(back.s.el("sidebar").style["--sidebar-w"], back.s.sidebarW + "px", "and is applied to the rail");
  done.push("sidebar-resize: the grip drags the width, it is stored once on release, survives a reload, " +
            "clamps at both ends, and never reaches the drawer");

  // 85. a stored width is checked, not trusted: a hand-edited key, a stale value, or the same profile on a
  //     much smaller screen all have to fall back to the default rather than give a 40px list.
  for (const bad of ["40", "99999", '"wide"', "null", "NaN", "{}"]) {
    const r = run({}, {"strata.history": "true", "strata.sidebarw": bad});
    await wait();
    assert.strictEqual(r.s.storedSidebarW(), null, bad + " is not a plausible width");
    assert.strictEqual(r.s.sidebarW, r.s.SIDEBAR_W_DEFAULT, bad + " leaves the default on screen");
    assert.ok(!("--sidebar-w" in r.s.el("sidebar").style), bad + " writes no inline width");
  }
  const small = run({}, {"strata.sidebarw": "500"});      // stored on a wide screen, opened on a 1200px one
  await wait();
  assert.strictEqual(small.s.sidebarW, 500, "in range and it fits, so it is kept as stored");
  const narrow = run({innerWidth: 700}, {"strata.sidebarw": "560"});   // same profile, smaller window
  await wait();
  assert.strictEqual(narrow.s.sidebarW, 700 - 320, "a width that fits the range but not the screen is clamped to the screen, not thrown away");
  // the collapsed rail has no width to change: the grip is hidden by CSS and the handler ignores it anyway
  const col = run({}, {});
  await wait();
  col.s.setSidebar(false, false);
  col.s.el("sidebar-resize")._l.pointerdown({clientX: 260, preventDefault() {}});
  col.fireDoc("pointermove", {clientX: 600});
  assert.strictEqual(col.s.sidebarW, 260, "a collapsed rail does not move");
  done.push("sidebar-resize: a stored width that does not look real is rejected (40, 99999, text, null, NaN, " +
            "an object), and a collapsed rail ignores the grip");

  // 86. a settled tool call keeps its block open until the model moves on (todo #tool-fold-on-next-output).
  //     It used to fold the instant its result landed - the answer to the call was taken away before the reader
  //     had seen it.  Driven through send() with a fake stream, so what is tested is the wiring: the fold comes
  //     when a later call starts, when a new thinking round grows past the call's rat, or when answer text grows
  //     past its at - and at the end of the turn, when nothing more can follow, exactly as the finished chats
  //     have always rendered.
  const q86 = [];
  const ctl86 = {step: null};
  const read86 = () => new Promise((res) => { ctl86.step = () => {
    if (ctl86.flush) ctl86.flush();
    res(q86.length ? {done: false, value: new TextEncoder().encode(q86.shift())} : {done: true});
  }; });
  const s86 = run({fetch: async () => ({ok: true, body: {getReader: () => ({read: read86})}})}, {});
  await wait();
  ctl86.flush = s86.flush;
  s86.s.setSettings({show: "live"});
  const bub86 = () => s86.s.el("chat").children.find((c) => c.className.includes("st-msg--assistant"))
                                        .querySelector(".st-bubble");
  const toolPart = (b, k) => (b._parts || []).filter((p) => p.kind === "tool")[k].el;
  q86.push(frame({choices: [{delta: {reasoning_content: "a thought"}}]}),
         frame({strata_mcp: {event: "start", id: "c1", name: "x"}}),
         frame({strata_mcp: {event: "call", id: "c1", name: "x", server: "s", tool: "x", arguments: {}, round: 0}}),
         frame({strata_mcp: {event: "result", id: "c1", text: "the file", ok: true, ms: 5}}));
  s86.s.el("input").value = "go";
  const settled86 = s86.s.send();
  await wait();
  for (let i = 0; i < 4; i++) { ctl86.step(); await wait(); s86.flush(); }      // through the first result
  const m86 = s86.s.messages[1];
  assert.strictEqual(m86.tools[0].state, "done", "the call has settled");
  assert.strictEqual(toolPart(bub86(), 0).open, true, "and its block is still open: nothing has come after it");
  q86.push(frame({strata_mcp: {event: "start", id: "c2", name: "y"}}));
  ctl86.step(); await wait(); s86.flush();
  assert.strictEqual(toolPart(bub86(), 0).open, false, "a later call folds the one before it");
  q86.push(frame({strata_mcp: {event: "call", id: "c2", name: "y", server: "s", tool: "y", arguments: {}, round: 1}}),
         frame({strata_mcp: {event: "result", id: "c2", text: "r2", ok: true, ms: 5}}));
  for (let i = 0; i < 2; i++) { ctl86.step(); await wait(); s86.flush(); }
  assert.strictEqual(toolPart(bub86(), 1).open, true, "the second call stays open once it settles");
  q86.push(frame({choices: [{delta: {reasoning_content: "second thought"}}]}));
  ctl86.step(); await wait(); s86.flush();
  assert.strictEqual(toolPart(bub86(), 1).open, false, "a new thinking round folds it (reasoning past its rat)");
  q86.push(frame({choices: [{delta: {content: "the answer"}}]}),
         frame({strata_mcp: {event: "start", id: "c3", name: "z"}}),
         frame({strata_mcp: {event: "call", id: "c3", name: "z", server: "s", tool: "z", arguments: {}, round: 2}}),
         frame({strata_mcp: {event: "result", id: "c3", text: "r3", ok: true, ms: 5}}));
  for (let i = 0; i < 4; i++) { ctl86.step(); await wait(); s86.flush(); }
  assert.strictEqual(toolPart(bub86(), 2).open, true, "a call after some answer text is still open once it settles");
  q86.push(frame({choices: [{delta: {content: " and more"}}]}));
  ctl86.step(); await wait(); s86.flush();
  assert.strictEqual(toolPart(bub86(), 2).open, false, "answer text past its at folds it");
  assert.strictEqual(m86.reasoning, "a thought\n\nsecond thought", "the reasoning the replay carries is untouched");
  assert.strictEqual(m86.text, "the answer\n\n and more", "and so is the answer text, round separator and all");
  ctl86.step(); await wait();
  await settled86;
  assert.strictEqual(toolPart(bub86(), 0).open, false, "the finished turn renders as a finished turn always did");
  assert.strictEqual(toolPart(bub86(), 2).open, false, "every call folded, nothing left open by the new rule");
  done.push("tool-fold: a settled call stays open until the next output starts - a later call, a new thought, " +
            "or new answer text - and a finished turn still renders folded");

  // 87. scrolling inside a block is an interaction, like a click: the fold control leaves it alone for the rest
  //     of the turn (todo #keep-boxes-open-on-interact).  A click already did this; a scroll did not, so a thought
  //     you had scrolled into collapsed under you when the run ended, and so did a result you were reading.
  //     Driven through send() with the same stream three times: no scroll at all, the page's own follow (which
  //     moves a body to its end and must NOT count as the reader), and the reader scrolling away from the end.
  const stream87 = async (how) => {
    const q = [];
    const ctl = {step: null};
    const read = () => new Promise((res) => { ctl.step = () => {
      if (ctl.flush) ctl.flush();
      res(q.length ? {done: false, value: new TextEncoder().encode(q.shift())} : {done: true});
    }; });
    const s = run({fetch: async () => ({ok: true, body: {getReader: () => ({read})}})}, {});
    await wait();
    ctl.flush = s.flush;
    s.s.setSettings({show: "live"});
    const bub = () => s.s.el("chat").children.find((c) => c.className.includes("st-msg--assistant"))
                                          .querySelector(".st-bubble");
    const think = () => (bub()._blocks || [])[0].el;
    const toolD = () => (bub()._parts || []).find((p) => p.kind === "tool").el;
    const away = how === "reader";                     // where the body ends up after the scroll
    q.push(frame({choices: [{delta: {reasoning_content: "a long thought"}}]}),
           frame({strata_mcp: {event: "start", id: "c1", name: "x"}}),
           frame({strata_mcp: {event: "call", id: "c1", name: "x", server: "s", tool: "x", arguments: {}, round: 0}}),
           frame({strata_mcp: {event: "result", id: "c1", text: "the file", ok: true, ms: 5}}));
    s.s.el("input").value = "go";
    const settled = s.s.send();
    await wait();
    ctl.step(); await wait(); s.flush();                       // the thought lands, and is open
    assert.strictEqual(think().open, true, "the live thought is open either way");
    if (how !== "none") {
      const body = think().querySelector(".thinking");         // the same element the page fills
      body.scrollHeight = 1000; body.clientHeight = 300;
      body.scrollTop = away ? 100 : 900;      // 900 is at the end, which is where the page's own follow leaves it
      s.s.el("chat")._l.scroll({target: body});
    }
    ctl.step(); await wait(); s.flush();                       // the call starts: the run is cut, so it would fold
    assert.strictEqual(think().open, away, `${how}: a thought folds unless the reader has scrolled into it`);
    for (let i = 0; i < 2; i++) { ctl.step(); await wait(); s.flush(); }        // the call runs and answers
    toolD().dataset.tool = "0";               // the stub parses no data-* out of inserted HTML (LESSONS.md):
                                             // without this the listener finds no tool and tests nothing
    assert.strictEqual(toolD().open, true, "the settled call is open: nothing has followed it yet");
    if (how !== "none") {
      const pre = toolD().querySelector(".st-collapse__body").querySelector(".tool-call__pre-args");
      pre.scrollHeight = 2000; pre.clientHeight = 300; pre.scrollTop = away ? 400 : 1900;
      s.s.el("chat")._l.scroll({target: pre});
    }
    q.push(frame({choices: [{delta: {reasoning_content: "next thought"}}]}));
    ctl.step(); await wait(); s.flush();                       // new output: the call would fold
    assert.strictEqual(toolD().open, away, `${how}: a call folds on the next output unless the reader is inside it`);
    ctl.step(); await wait();
    await settled;
    return s;
  };
  await stream87("reader");
  done.push("keep-open: scrolling into a thought or a result marks it as read, and the fold control leaves it " +
            "alone for the rest of the turn");
  await stream87("follow");
  done.push("keep-open: the page's own follow - a body left at its end - is not read as the reader's scroll, " +
            "and both blocks still fold");
  await stream87("none");
  done.push("keep-open: with no scroll at all the thought folds on the call and the call folds on the next output");

  // 89. the follow backs off when the reader fights it (todo #autoscroll-cooldown).  The follow rule has 120 px
  //     of slack, so a 100 px scroll up during a turn was undone on the next frame, and the next, and the next -
  //     the reported "it keeps snapping back".  Driven through send() with a growing answer: the stub's
  //     scrollHeight is what the test sets, which is exactly the growth a streaming answer causes.
  const q89 = [];
  const ctl89 = {step: null};
  const read89 = () => new Promise((res) => { ctl89.step = () => {
    if (ctl89.flush) ctl89.flush();
    res(q89.length ? {done: false, value: new TextEncoder().encode(q89.shift())} : {done: true});
  }; });
  const s89 = run({fetch: async () => ({ok: true, body: {getReader: () => ({read: read89})}})}, {});
  await wait();
  ctl89.flush = s89.flush;
  const sc89 = s89.s.el("chat-scroll");
  sc89.clientHeight = 600; sc89.scrollHeight = 1000; sc89.scrollTop = 400;   // at the bottom: max is 400
  q89.push(frame({choices: [{delta: {content: "one"}}]}),
         frame({choices: [{delta: {content: " two"}}]}),
         frame({choices: [{delta: {content: " three"}}]}),
         frame({choices: [{delta: {content: " four"}}]}));
  s89.s.el("input").value = "go";
  const settled89 = s89.s.send();
  await wait();
  ctl89.step(); await wait(); s89.flush();
  assert.strictEqual(sc89.scrollTop, 1000, "the page holds the chat at its bottom while the answer streams");
  sc89.scrollHeight = 1400;
  ctl89.step(); await wait(); s89.flush();
  assert.strictEqual(sc89.scrollTop, 1400, "and follows it as it grows");
  sc89.scrollTop = 1300;                              // the reader scrolls up 100 px - inside the 120 px slack
  sc89._l.scroll({});
  sc89.scrollHeight = 1800;
  ctl89.step(); await wait(); s89.flush();
  assert.strictEqual(sc89.scrollTop, 1300, "the next frame does not drag them back to the bottom");
  sc89.scrollTop = 1700;                              // they come back down
  sc89._l.scroll({});
  sc89.scrollHeight = 2200;
  ctl89.step(); await wait(); s89.flush();
  assert.strictEqual(sc89.scrollTop, 2200, "back at the bottom, so the follow resumes");
  // and the page's own scroll is never the reader's: it reports exactly where stickBottom left the chat
  sc89.scrollTop = 2100;                              // pretend the reader nudged up 100 px again...
  sc89._l.scroll({});
  sc89.scrollTop = 2200; sc89._l.scroll({});          // ...and the page's own follow put it back
  sc89.scrollHeight = 2600;
  ctl89.step(); await wait(); s89.flush();
  assert.strictEqual(sc89.scrollTop, 2600, "a scroll at the position we set is ours, not a fight");
  ctl89.step(); await wait();
  await settled89;
  done.push("autoscroll-cooldown: a scroll up during a turn holds the follow off for a moment, and it resumes " +
            "when the reader comes back to the bottom");

  // 90. the MCP chips and switches are the control, and they live in the Settings list (todo #mcp-server-toggle,
  //     #tool-exclude, #mcp-settings-page): clicking a tool chip POSTs the change to /mcp, and a server the config
  //     has turned off still gets a card - the hub does not hold it at all, so without "configured" it would vanish
  //     from the page and could never be switched back on.  The Monitor's card of the same server carries neither
  //     the switch nor the chips: it is status, and its link is how you get to the controls.
  const posts90 = [];
  let cfg90 = {files: {disabled: false, disabled_tools: []}};
  const s90 = run({fetch: async (url, opts) => {
    if (opts && opts.method === "POST") { posts90.push(JSON.parse(opts.body)); return {ok: true, json: async () => ({changed: ["files__read_file (off)"], configured: cfg90, restart: true})}; }
    return {ok: true, json: async () => ({servers: [{name: "files", transport: "stdio", status: "ready", error: null,
              info: {}, tools: [{name: "files__read_file", tool: "read_file", enabled: true, description: "d"},
                                {name: "files__write_file", tool: "write_file", enabled: false, description: "d"}]}],
              tools: 1, configured: cfg90})};
  }}, {});
  await wait();
  await s90.s.loadMcp();
  const list90 = () => s90.s.mcpServers();
  assert.strictEqual(list90().length, 1, "one card for the one server");
  assert.strictEqual(list90()[0].tools.find((x) => x.tool === "write_file").enabled, false,
                     "a tool the config turned off is shown, as off");
  cfg90 = {files: {disabled: false, disabled_tools: ["read_file"]}, extra: {disabled: true, disabled_tools: []}};
  await s90.s.loadMcp();
  assert.strictEqual(list90().length, 2, "a server the config has off still gets a card");
  const off90 = list90().find((x) => x.name === "extra");
  assert.strictEqual(off90.off, true, "and it reads as off");
  assert.deepStrictEqual(off90.chips, [], "with no tools to show until it starts again");
  // the Monitor keeps nothing MCP-shaped: the card is gone, not merely stripped.  el() hands back a stub node, so
  // "_html is undefined" means the page never wrote a list there - an assertion about the absence, not a lookup
  // that succeeds because nothing exists to check.
  assert.strictEqual(s90.s.el("mcp-list")._html, undefined, "renderMcp wrote no Monitor list at all");
  // the click: a chip sends the change, and the page does not pretend it is live.  The names come out of the HTML
  // the page itself wrote, not out of the test: the handler reads card.dataset.mcpServer off the card, and a card
  // built by hand would pass even if the page never wrote that attribute - which is the bug this case missed.
  const wrote = s90.s.el("mcp-set-list")._html || "";
  const cardAttr = /data-mcp-server="([^"]*)"/.exec(wrote);
  const chipAttr = /data-mcp-tool="([^"]*)"[^>]*aria-pressed="false"/.exec(wrote);   // pick one that reads OFF
  assert.ok(cardAttr, "the card the page wrote carries data-mcp-server: the handler reads the name off it");
  assert.ok(chipAttr, "and each chip carries data-mcp-tool with the server's own tool name: " + wrote.slice(0, 300));
  assert.strictEqual(cardAttr[1], "files", "the card names its server");
  assert.ok(["read_file", "write_file"].includes(chipAttr[1]), `the chip names a tool, got ${chipAttr[1]}`);
  const card = {className: "mcp-server", dataset: {mcpServer: cardAttr[1]}};
  const chip = {className: "chip mcp-tool off", dataset: {mcpTool: chipAttr[1]}, attrs: {"aria-pressed": "false"},
                getAttribute(k) { return this.attrs[k]; },
                closest(sel) { return sel === ".mcp-server" ? card : sel === "[data-mcp-tool]" ? this : null; }};
  card._parent = null;
  await s90.s.el("mcp-set-list")._l.click({target: chip});
  const html90 = s90.s.el("mcp-set-list")._html || "";
  assert.deepStrictEqual(posts90[0], {mcp: [{server: cardAttr[1], tool: chipAttr[1], enabled: true}]},
                         "a chip click writes at once (Undo is the way back, case 91)");
  const sw90 = {className: "st-toggle", attrs: {"aria-checked": "true"}, getAttribute(k) { return this.attrs[k]; },
              closest(sel) { return sel === ".mcp-server" ? card : sel === "[data-mcp-toggle]" ? this : null; }};
  await s90.s.el("mcp-set-list")._l.click({target: sw90});
  assert.deepStrictEqual(posts90[1], {mcp: [{server: cardAttr[1], disabled: true}]},
                         "the card's switch posts the same change the panel sends (case 91 covers the redraw and Undo)");

  done.push("mcp-chips: the Settings list carries the chips and the switch, a server the config has off keeps a " +
            "card, and the Monitor's card of the same server carries neither");

  // 91. auto-apply with a way back (todo #mcp-chat-picker): a switch writes at once, and Undo puts everything
  //     back as it was when this view was opened.  Both views show the same thing and redraw together.
  let onU = new Set(["one", "two"]);
  // the fixture mirrors what the endpoint does: the enabled flag follows the set of tools that are on
  const asU = () => ({servers: [{name: "a", transport: "stdio", status: "ready", error: null, info: {},
      tools: ["one", "two"].map((x) => ({name: `a__${x}`, tool: x, enabled: onU.has(x), description: ""}))}],
      tools: onU.size, configured: {a: {disabled: false, disabled_tools: ["one", "two"].filter(x => !onU.has(x))}}});
  let mcpU = asU();
  const postsU = [];
  const sU = run({fetch: async (url, opts) => {
    if (String(url).split("?")[0] === "mcp") {
      if (opts && opts.method === "POST") {
        const list = JSON.parse(opts.body).mcp;
        postsU.push(list);
        // the endpoint writes whatever it is given: one tool, or a whole server at once
        for (const ch of list) {
          if (ch.tools) onU = new Set(ch.tools);
          else if (ch.tool !== undefined) { if (ch.enabled) onU.add(ch.tool); else onU.delete(ch.tool); }
        }
        mcpU = asU();
        return {ok: true, json: async () => ({changed: ["a (1 of 2 tools on)"], configured: mcpU.configured, live: ["a"], reloads: []})};
      }
      return {ok: true, json: async () => mcpU};
    }
    if (String(url).startsWith("metrics")) return {ok: true, json: async () => ({lite: true, live: {state: "idle"}})};
    return {ok: true, body: {getReader: () => ({read: async () => ({done: true})})}};
  }}, {"strata.history": "true", "strata.chatId": JSON.stringify("a")},
     {a: {id: "a", title: "Parser work", time: Date.now(), messages: [msg("first"),
       {role: "assistant", text: "done", time: Date.now(), usage: {prompt_tokens: 328811}}]}});
  await wait();
  await sU.s.loadMcp();
  const findU = (el, attr, out = []) => { ((el && el.children) || []).forEach((c) => { if (c.attrs && attr in c.attrs) out.push(c); findU(c, attr, out); }); return out; };
  const wroteU = () => sU.s.el("mcp-set-list")._html || "";
  const undoBtn = () => findU(sU.s.chatMenu, "data-mcp-undo")[0];
  // the page redraws the panel after every write, so the test has to open it the way a reader would: if it is
  // already open, the button closes it
  const openPanel = () => { if (sU.s.chatMenu) sU.s.el("mcp-btn").onclick(); sU.s.el("mcp-btn").onclick(); };
  const pick = (name) => {
    const b = findU(sU.s.chatMenu, "data-mcp-pick").find((x) => x.attrs["data-mcp-pick"] === name);
    sU.s.chatMenu._l.click({target: b});
  };
  openPanel();
  assert.strictEqual(undoBtn().disabled, true, "nothing changed since the panel opened, so Undo is greyed");
  assert.ok(/<span class="mcp-note-text muted small"><\/span>/.test(wroteU()),
            "the note is empty until you do something - no narration: " + wroteU().slice(-200));
  pick("a__two");
  await wait();
  assert.deepStrictEqual(postsU, [[{server: "a", tool: "two", enabled: false}]], "a switch writes at once");
  assert.ok(/data-mcp-tool="two"[^>]*aria-pressed="false"/.test(wroteU()),
            "the Settings card moved with it, unprompted: " + wroteU().slice(0, 320));
  assert.ok(sU.s.chatMenu, "the panel is still open after the write");
  assert.strictEqual(findU(sU.s.chatMenu, "data-mcp-pick").find((x) => x.attrs["data-mcp-pick"] === "a__two")
                     .attrs["aria-checked"], "false", "and the page rebuilt it to show the new state");
  assert.strictEqual(undoBtn().disabled, false, "Undo woke up: one server changed since this panel opened");
  assert.ok(/This re-reads 328,811 tokens in this conversation\./.test(wroteU()),
            "and the note says one measured thing: " + wroteU().slice(-240));
  // click it back: the live list equals what this view started with, so the note and Undo go quiet by themselves
  pick("a__two");
  await wait();
  assert.strictEqual(postsU.length, 2, "the second click wrote too");
  assert.strictEqual(undoBtn().disabled, true, "back where this view started, so Undo is greyed again");
  assert.ok(/<span class="mcp-note-text muted small"><\/span>/.test(wroteU()),
            "and the note went quiet on its own: " + wroteU().slice(-200));
  // and it comes back when something really is owed
  pick("a__one");
  await wait();
  assert.strictEqual(undoBtn().disabled, false, "Undo live again");
  assert.ok(/This re-reads 328,811 tokens/.test(wroteU()), "note live again: " + wroteU().slice(-200));
  sU.s.chatMenu._l.click({target: undoBtn()});
  await wait();
  assert.deepStrictEqual(postsU[3], [{server: "a", tools: ["one", "two"]}],
                         "Undo sends the whole baseline back in one request, not inverse clicks");
  assert.ok(onU.has("one") && onU.has("two"), "and both tools are on again");
  assert.strictEqual(undoBtn().disabled, true, "the window closes after it is used, in the panel that stayed open");
  assert.ok(/<span class="mcp-note-text muted small"><\/span>/.test(wroteU()), "Undo clears the cost too");

  done.push("mcp-auto-apply: switches write at once, both views show it, and Undo sends the whole baseline back " +
            "in one request");

  // 92. `_emphasis_` in the page's own markdown renderer: the human typed _Never_ and it came out literal.
  const mdT = (s) => run({}, {}).s.markdown(s);
  assert.ok(mdT("_Never_").includes("<em>Never</em>"), mdT("_Never_"));
  assert.strictEqual(mdT("strata_mcp_tools"), "<p>strata_mcp_tools</p>", "underscores inside a word are the word");
  assert.strictEqual(mdT("a_b_c"), "<p>a_b_c</p>", "and a_b_c is not emphasis");
  assert.ok(mdT("**bold** and *it*").includes("<strong>bold</strong>"), mdT("**bold** and *it*"));
  // bold containing italics.  The old content class excluded every asterisk, so the whole rule gave up and the
  // reader saw literal ** - which happened in this session's own message about markdown
  assert.strictEqual(mdT("**a *b* c**"), "<p><strong>a <em>b</em> c</strong></p>", mdT("**a *b* c**"));
  assert.strictEqual(mdT("**3. Pictures the model *types*, as opposed to ones a tool returns.**"),
                     "<p><strong>3. Pictures the model <em>types</em>, as opposed to ones a tool returns.</strong></p>",
                     mdT("**3. Pictures the model *types*, as opposed to ones a tool returns.**"));
  assert.strictEqual(mdT("***both***"), "<p><strong><em>both</em></strong></p>", mdT("***both***"));
  assert.strictEqual(mdT("a ** b"), "<p>a ** b</p>", "a stray pair is still literal");
  assert.ok(mdT("`_Never_`").includes('<code class="inline">_Never_</code>'),
            "inside a code span it stays exactly as typed: " + mdT("`_Never_`"));
  assert.ok(mdT("user_name_here and _real_").includes("<em>real</em>"), mdT("user_name_here and _real_"));
  // item markdown-cheatsheet-gaps: the pair of the underscore rule, strikethrough, and rules of any length
  assert.ok(mdT("__still__").includes("<strong>still</strong>"), mdT("__still__"));
  assert.strictEqual(mdT("strata__mcp__tools"), "<p>strata__mcp__tools</p>", "__ inside an identifier is not bold");
  assert.ok(mdT("`__x__` and ~~y~~").includes('<code class="inline">__x__</code>'), "a code span stays as typed");
  assert.ok(mdT("~~gone~~").includes("<del>gone</del>"), mdT("~~gone~~"));
  for (const rule of ["---", "-----", "_____", "***", "****", "- - -", "_ _ _"]) {
    assert.ok(mdT(rule).includes("<hr>"), "a rule written " + rule + ": " + mdT(rule));
  }
  assert.ok(!mdT("--").includes("<hr>"), "two is not a rule");
  assert.ok(!mdT("-").includes("<hr>"), "and one is not");

  done.push("markdown: _emphasis_ and __emphasis__, ~~strike~~, and a rule of three or more (the old character-" +
            "class backreference matched only exactly three)");

  // 93. a popover must never sit on the button that opened it (the human: the wrench panel covered the button, so
  //     the cursor ended up under its Undo button and a second click could not close it).  The rule is now
  //     geometric, not measured: pin the edge nearest the button.
  const sP = run({}, {});                                   // the stub window is 1200 x 800
  const rect = (top, bottom) => ({left: 24, top, bottom});
  const low = {getBoundingClientRect: () => rect(740, 768)};   // the composer button, near the bottom
  const p1 = {style: {}, offsetHeight: 500, offsetWidth: 640};
  sP.s.placePopover(p1, low);
  assert.strictEqual(p1.style.top, "", "no top for an upward panel - its far edge is what is pinned");
  assert.strictEqual(p1.style.bottom, `${800 - 740 + 6}px`, "its bottom edge sits 6 px above the button");
  assert.ok(parseFloat(p1.style.maxHeight) <= 740 - 4, "and the cap keeps it inside the room above");
  // the height of the content cannot change the answer - that is the whole point of pinning the near edge
  for (const h of [40, 500, 9000, 0]) {
    const p2 = {style: {}, offsetHeight: h, offsetWidth: 640};
    sP.s.placePopover(p2, low);
    assert.strictEqual(p2.style.bottom, p1.style.bottom, `a panel of height ${h} lands the same way`);
  }
  // and a button near the top of the window gets its panel below, pinned at the top edge
  const high = {getBoundingClientRect: () => rect(30, 58)};
  const p3 = {style: {}, offsetHeight: 400, offsetWidth: 640};
  sP.s.placePopover(p3, high);
  assert.strictEqual(p3.style.top, "64px", "below the button, pinned there");
  assert.strictEqual(p3.style.bottom, "", "and the far edge is left to the content");

  done.push("placePopover: the edge nearest the button is pinned, so no panel can cover the button that opened it");

  // 94. the Settings tab's server form (todo #mcp-server-add): Edit and Delete come from the card the page
  //     wrote; the form shows the command line before it writes anything; nothing is written until Save; the
  //     delete confirm is a modal that names the command and the cost; one write redraws both lists.
  const cfg94 = {files: {disabled: false, disabled_tools: []}};
  const posts94 = [];
  const s94 = run({fetch: async (url, opts) => {
    if (String(url).split("?")[0] === "mcp") {
      if (opts && opts.method === "POST") {
        posts94.push(JSON.parse(opts.body));
        return {ok: true, json: async () => ({changed: ["files (edited)"], configured: cfg94, live: [], reloads: []})};
      }
      return {ok: true, json: async () => ({servers: [{name: "files", transport: "stdio", status: "ready",
                error: null, info: {}, tools: [{name: "files__read", tool: "read", enabled: true, description: "d"}]}],
                tools: 1, configured: cfg94,
                entries: {files: {transport: "stdio", command: "npx", args: ["-y", "srv"], url: "", cwd: "",
                                  env: ["TOKEN"], headers: []}}})};
    }
    if (String(url).startsWith("metrics")) return {ok: true, json: async () => ({lite: true, live: {state: "idle"}})};
    return {ok: true, body: {getReader: () => ({read: async () => ({done: true})})}};
  }}, {"strata.history": "true", "strata.chatId": JSON.stringify("a")},
     {a: {id: "a", title: "Parser work", time: Date.now(), messages: [msg("first"),
       {role: "assistant", text: "done", time: Date.now(), usage: {prompt_tokens: 328811}}]}});
  await wait();
  await s94.s.loadMcp();
  const setHtml94 = () => s94.s.el("mcp-set-list")._html || "";
  assert.ok(/data-mcp-edit/.test(setHtml94()), "the Settings card carries an Edit button: " + setHtml94().slice(0, 160));
  assert.ok(/data-mcp-del/.test(setHtml94()), "and a Delete button");
  assert.strictEqual(s94.s.el("mcp-list")._html, undefined, "the Monitor has no MCP list to change anything in");
  const walk94 = (el, out = []) => { for (const c of (el.children || [])) { out.push(c); walk94(c, out); } return out; };
  const byId94 = (id) => walk94(s94.s.modalEl).find((c) => c.id === id);
  const byText94 = (t) => walk94(s94.s.modalEl).find((c) => c.textContent === t && c.onclick);
  // the click reaches the button through its card, as in the real DOM - and the attributes above are what prove
  // the page really wrote them (LESSONS.md: a hand-built card would pass on markup that never existed)
  const click94 = (attr) => {
    const card = {className: "mcp-server", dataset: {mcpServer: "files"},
                  closest: (sel) => (sel === ".mcp-server" ? card : null)};
    const btn = {className: "st-btn", attrs: {[attr]: ""}, _parent: card,
                 closest: (sel) => (sel === `[${attr}]` ? btn : sel === ".mcp-server" ? card : null)};
    s94.s.el("mcp-set-list")._l.click({target: btn});
  };
  click94("data-mcp-edit");
  const modal94 = s94.s.modalEl;
  assert.ok(modal94, "Edit opens a modal, not a bare confirm");
  assert.strictEqual(byId94("mcp-f-name").value, "files", "the form starts from what the config says");
  assert.strictEqual(byId94("mcp-f-name").disabled, true, "and the name is not editable: renaming is remove plus add");
  assert.strictEqual(byId94("mcp-f-command").value, "npx", "the command, filled in");
  assert.strictEqual(byId94("mcp-f-args").value, "-y\nsrv", "one argument per line");
  assert.strictEqual(byId94("mcp-f-env").value, "TOKEN", "the env NAME is shown, never its value");
  assert.strictEqual(posts94.length, 0, "opening the form writes nothing");
  const runs94 = walk94(modal94).find((c) => (c.className || "").includes("mcp-form__runs"));
  assert.match(runs94.textContent, /Runs on this PC with your rights: npx -y srv \(env: TOKEN\)\./,
               "it says what will run before it writes: " + runs94.textContent);
  byId94("mcp-f-command").value = "node";
  byId94("mcp-f-command")._l.input({target: byId94("mcp-f-command")});
  assert.match(runs94.textContent, /node -y srv/, "and the line follows what you type");
  byText94("Save").onclick();
  await wait();
  assert.deepStrictEqual(posts94[0], {mcp: [{server: "files",
    edit: {command: "node", url: "", cwd: "", args: ["-y", "srv"], env: {TOKEN: null}, headers: {}}}]},
    "the body it posts, and only on Save; an env name with no = keeps the saved value");
  assert.ok(/data-mcp-edit/.test(setHtml94()), "the Settings list redrew after the write");
  assert.strictEqual(s94.s.el("mcp-list")._html, undefined, "and nothing appeared in the Monitor");
  click94("data-mcp-del");
  const del94 = s94.s.modalEl;
  assert.ok(del94 && del94 !== modal94, "Delete opens its own modal");
  const quote94 = walk94(del94).find((c) => (c.className || "").includes("msg-del__quote"));
  assert.match(quote94.textContent, /npx -y srv/, "it names what is being removed by the command that runs");
  const warn94 = walk94(del94).find((c) => (c.className || "").includes("msg-del__warn"));
  assert.match(warn94.textContent, /reads its history again on its next message \(328,811 tokens\)/,
               "and says the cost once, in this conversation's own number: " + warn94.textContent);
  assert.strictEqual(posts94.length, 1, "the confirm writes nothing by itself");
  byText94("Remove").onclick();
  await wait();
  assert.deepStrictEqual(posts94[1], {mcp: [{server: "files", remove: true}]});

  done.push("mcp-server-add: the Settings form shows the command line before it writes, writes only on Save, " +
            "and its delete confirm names the command and the token cost");

  // 95. the wrench panel reaches the entry itself (todo #mcp-picker-entry-points): Add / Edit / Delete are in the
  //     panel and open the same modals the Settings list does, and a click inside that modal does not close the
  //     panel behind it.
  const posts95 = [];
  const s95 = run({fetch: async (url, opts) => {
    if (String(url).split("?")[0] === "mcp") {
      if (opts && opts.method === "POST") {
        posts95.push(JSON.parse(opts.body));
        return {ok: true, json: async () => ({changed: ["files (removed)"], configured: cfg94, live: [], reloads: ["files"]})};
      }
      return {ok: true, json: async () => ({servers: [{name: "files", transport: "stdio", status: "ready", error: null,
                info: {}, tools: [{name: "files__read", tool: "read", enabled: true, description: "d"}]}],
                tools: 1, configured: cfg94,
                entries: {files: {transport: "stdio", command: "npx", args: ["-y", "srv"], url: "", cwd: "",
                                  env: [], headers: []}}})};
    }
    if (String(url).startsWith("metrics")) return {ok: true, json: async () => ({lite: true, live: {state: "idle"}})};
    return {ok: true, body: {getReader: () => ({read: async () => ({done: true})})}};
  }}, {"strata.history": "true", "strata.chatId": JSON.stringify("a")},
     {a: {id: "a", title: "Parser work", time: Date.now(), messages: [msg("first"),
       {role: "assistant", text: "done", time: Date.now(), usage: {prompt_tokens: 4242}}]}});
  await wait();
  await s95.s.loadMcp();
  const find95 = (el, attr, out = []) => {
    ((el && el.children) || []).forEach((c) => { if (c.attrs && attr in c.attrs) out.push(c); find95(c, attr, out); });
    return out;
  };
  const walk95 = (el, out = []) => { for (const c of (el.children || [])) { out.push(c); walk95(c, out); } return out; };
  s95.s.el("mcp-btn").onclick();
  const panel95 = s95.s.chatMenu;
  assert.ok(panel95, "the wrench panel opened");
  assert.strictEqual(find95(panel95, "data-mcp-edit").length, 1, "the panel carries Edit for each server");
  assert.strictEqual(find95(panel95, "data-mcp-del").length, 1, "and Delete");
  assert.strictEqual(find95(panel95, "data-mcp-add").length, 1, "and Add server");
  assert.strictEqual(find95(panel95, "data-mcp-edit")[0].attrs["data-mcp-edit"], "files",
                     "the button names its own server, so no ancestor lookup is involved");
  s95.s.chatMenu._l.click({target: find95(panel95, "data-mcp-del")[0]});
  const del95 = s95.s.modalEl;
  assert.ok(del95, "Delete opened the same modal from the panel");
  assert.ok(walk95(del95).some((c) => (c.className || "").includes("msg-del__quote")
                                 && /npx -y srv/.test(c.textContent)), "naming the command that runs");
  // a click inside the modal is not an outside click: the panel behind it stays open, so the view the modal
  // edits is still there when the modal closes
  s95.fireDoc("click", {target: {closest: (sel) => (sel === ".att-viewer" ? {} : null)}});
  assert.strictEqual(s95.s.chatMenu, panel95, "the panel survived the click inside the modal");
  walk95(del95).find((c) => c.textContent === "Remove").onclick();
  await wait();
  assert.deepStrictEqual(posts95[0], {mcp: [{server: "files", remove: true}]}, "the same write path");
  // the panel rebuilt itself after the write, so re-read it: the old handle is a removed node
  const panel95b = s95.s.chatMenu;
  assert.ok(panel95b && panel95b !== panel95, "and the panel redrew");
  panel95b._l.click({target: find95(panel95b, "data-mcp-add")[0]});
  const form95 = s95.s.modalEl;
  assert.ok(form95 && form95 !== del95, "Add opens the same form");
  const nameEl95 = walk95(form95).find((c) => c.id === "mcp-f-name");
  assert.strictEqual(nameEl95.value, "", "empty, for a new server");
  assert.strictEqual(nameEl95.disabled, undefined, "and the name is editable when adding");
  nameEl95.value = "weather";
  walk95(form95).find((c) => c.id === "mcp-f-command").value = "node";
  walk95(form95).find((c) => c.textContent === "Add").onclick();
  await wait();
  assert.deepStrictEqual(posts95[1], {mcp: [{server: "weather", add: {command: "node", url: "", cwd: "",
    args: [], env: {}, headers: {}}}]}, "the add body, from the panel");

  done.push("mcp-picker-entry-points: the wrench panel adds and removes servers through the same modals, and a " +
            "click inside a modal does not close the panel behind it");

  // 96. the cost note is a promise about the NEXT message, so it goes quiet once this conversation has paid
  //     (the human: "I send a message, and it re-reads. Good. But then the MCP menus still say 'This re-reads'").
  let on96 = new Set(["one", "two"]);
  const as96 = () => ({servers: [{name: "a", transport: "stdio", status: "ready", error: null, info: {},
      tools: ["one", "two"].map((x) => ({name: `a__${x}`, tool: x, enabled: on96.has(x), description: ""}))}],
      tools: on96.size, configured: {a: {disabled: false, disabled_tools: ["one", "two"].filter((x) => !on96.has(x))}}});
  const posts96 = [];
  const s96 = run({fetch: async (url, opts) => {
    if (String(url).split("?")[0] === "mcp") {
      if (opts && opts.method === "POST") {
        const list = JSON.parse(opts.body).mcp;
        posts96.push(list);
        for (const ch of list) { if (ch.tool !== undefined) { if (ch.enabled) on96.add(ch.tool); else on96.delete(ch.tool); } }
        return {ok: true, json: async () => ({changed: ["a__two (off)"], configured: as96().configured, live: ["a__two"], reloads: []})};
      }
      return {ok: true, json: async () => as96()};
    }
    if (String(url).startsWith("metrics")) return {ok: true, json: async () => ({lite: true, live: {state: "idle"}})};
    return {ok: true, body: {getReader: () => ({read: async () => ({done: true, value: undefined})})}};
  }}, {"strata.history": "true", "strata.chatId": JSON.stringify("a")},
     {a: {id: "a", title: "Parser work", time: Date.now(), messages: [msg("first"),
       {role: "assistant", text: "done", time: Date.now(), usage: {prompt_tokens: 328811}}]}});
  await wait();
  await s96.s.loadMcp();
  const note96 = () => {
    const m = /<span class="mcp-note-text muted small">([^<]*)<\/span>/.exec(s96.s.el("mcp-set-list")._html || "");
    return m ? m[1] : "(no note span)";
  };
  const pick96 = (name) => {
    const b = find95(s96.s.chatMenu, "data-mcp-pick").find((x) => x.attrs["data-mcp-pick"] === name);
    s96.s.chatMenu._l.click({target: b});
  };
  s96.s.el("mcp-btn").onclick();                       // the panel opens and takes the Undo baseline
  assert.strictEqual(note96(), "", "quiet before anything moves: " + note96());
  pick96("a__two");
  await wait();
  assert.strictEqual(posts96.length, 1, "the switch wrote");
  assert.match(note96(), /This re-reads 328,811 tokens in this conversation\./, "and the cost is stated: " + note96());
  // send a message: this conversation now reads its history back, which is the whole cost
  s96.s.el("input").value = "next";
  await s96.s.send();
  await wait();
  assert.strictEqual(note96(), "", "the note goes quiet on its own once the re-read has happened: " + note96());
  // and it is not a one-way silence: a NEW change promises a new read.  (Putting the first switch back would
  // match the baseline again, and then there is genuinely nothing to warn about - which is its own rule.)
  pick96("a__one");
  await wait();
  assert.strictEqual(posts96.length, 2, "the second switch wrote too");
  assert.match(note96(), /This re-reads 328,811 tokens in this conversation\./, "so the number comes back: " + note96());

  done.push("mcp-cost-note: the re-read warning goes quiet once this conversation has paid, and returns when " +
            "something else moves");

  // 97. a picture a tool returned (item ai-image-visible): the page keeps it, shows it in the block, and sends it
  //     back as the same parts run_with_mcp put into the prompt - the token-level agreement is pinned in
  //     serve/test_mcp_round_history.py, this pins the page's half of it.
  const s97 = run({}, {});
  await wait();
  const shot = {role: "assistant", text: "", reasoning: "", tools: [], time: Date.now()};
  s97.s.onTool(shot, {event: "start", id: "c1", name: "easy__shot"});
  s97.s.onTool(shot, {event: "call", id: "c1", name: "easy__shot", server: "easy", tool: "shot", arguments: {}, round: 1});
  const MEDIA97 = "data:image/png;base64," + "A".repeat(64);
  s97.s.onTool(shot, {event: "result", id: "c1", ok: true, text: "a screenshot", chars: 12, truncated: false, ms: 5,
                      images: [{name: "shot.png", url: MEDIA97}], vision: true});
  assert.strictEqual((shot.tools[0].images || []).length, 1, "the page keeps the picture with the call");
  const body97 = s97.s.toolBodyHtml(shot.tools[0]);
  assert.ok(/class="tool-call__img" data-tool-img/.test(body97), "the block renders it: " + body97.slice(0, 200));
  assert.ok(!/Picture/.test(body97), "with no caption - the reader can see it is a picture: " + body97.slice(0, 200));
  assert.ok(/data-tool-name="easy__shot"/.test(body97), "and the viewer header names the tool, not the obvious");
  const toolMsg97 = s97.s.assistantMessages({...shot, text: "here"}, false).find((x) => x.role === "tool");
  assert.deepStrictEqual(toolMsg97.content, [{type: "text", text: "a screenshot"},
                                             {type: "image_url", image_url: {url: MEDIA97}}],
                         "replayed as the payload the record holds: the round's prompt is the same one the " +
                         "engine already read, and there is no folder on the server for it to resolve");
  assert.strictEqual(s97.s.safeToolMedia("tool-media/" + "a".repeat(64) + ".png"), false,
                     "and a reference to a file that no longer exists is not accepted");
  // the default path, untouched: a round with no picture is still a plain string
  const plain = {role: "assistant", text: "", reasoning: "", tools: [], time: Date.now()};
  s97.s.onTool(plain, {event: "call", id: "c2", name: "easy__noop", server: "easy", tool: "noop", arguments: {}, round: 1});
  s97.s.onTool(plain, {event: "result", id: "c2", ok: true, text: "7", chars: 1, truncated: false, ms: 1});
  const toolMsg98 = s97.s.assistantMessages({...plain, text: "x"}, false).find((x) => x.role === "tool");
  assert.strictEqual(toolMsg98.content, "7", "no picture, no parts: byte-identical to before");
  assert.strictEqual(s97.s.toolBodyHtml(plain.tools[0]).includes("tool-call__img"), false, "and no image markup");

  done.push("ai-image-visible: a picture a tool returned is kept, shown in its block, and replayed as the same " +
            "parts the server put in the prompt - a round without one is unchanged");

  // 99. server-before-model: the port answers before the model does, so loaded:false has three meanings and the
  // page has to pick the right one.  setTimeout is a recorder in this stub (LESSONS.md), so the 2 s retry is
  // not waited for - loadHealth() is called again by hand, which is the same call the timer would make.
  {
    let hAnswer = {status: "ok", model: "strata", max_context: 1048576, images: false,
                   loaded: false, loading: true};
    const wf = run({fetch: async (u) => (u === "health" ? {ok: true, json: async () => hAnswer}
                                                        : {ok: true, json: async () => ({})})}, {});
    await wait();
    wf.s.loadHealth(); await wait();
    assert.strictEqual(wf.s.el("pill").dataset.state, "reading",
                       "loading is the blue state: the engine is producing nothing yet, as during a prompt read");
    assert.strictEqual(wf.s.el("pill-text").textContent, "Loading the model", wf.s.el("pill-text").textContent);
    assert.ok(wf.s.el("chat-empty-sub").textContent.includes("is loading"),
              "and the empty state does not claim a model that is not up: " + wf.s.el("chat-empty-sub").textContent);
    // the metrics poll runs every second and would otherwise paint straight over this
    wf.s.renderPill({live: {state: "idle"}});
    assert.strictEqual(wf.s.el("pill-text").textContent, "Loading the model", "a poll cannot overwrite the state");
    // the same page once the model is up
    hAnswer = {status: "ok", model: "strata", max_context: 1048576, images: false, loaded: true, loading: false,
               load_seconds: 71.4};
    wf.s.loadHealth(); await wait();
    wf.s.renderPill({live: {state: "idle"}});
    assert.strictEqual(wf.s.el("pill-text").textContent, "Idle", "the pill goes back to what the poll says");
    assert.ok(wf.s.el("chat-empty-sub").textContent.includes("runs on this PC"),
              wf.s.el("chat-empty-sub").textContent);
    // the third state: it is not loading, it failed, and the reason is the useful part
    hAnswer = {status: "ok", model: "strata", max_context: 4096, images: false, loaded: false, loading: false,
               load_error: "the engine exited before it was ready"};
    wf.s.loadHealth(); await wait();
    wf.s.renderPill({live: {state: "idle"}});
    assert.strictEqual(wf.s.el("pill-text").textContent, "The model did not start",
                       wf.s.el("pill-text").textContent);
    assert.strictEqual(wf.s.el("pill").dataset.state, "queued", "amber: a state, not a fault colour for the chat");
    assert.ok(wf.s.el("chat-empty-sub").textContent.includes("exited before it was ready"),
              "the reason is on the page, not only in the console: " + wf.s.el("chat-empty-sub").textContent);
    done.push("server-before-model: the page tells loading, up and failed apart, and a poll cannot overwrite them");
  }

  // 100. unread-call-recovery: a call the model opened and never finished is now ANSWERED (the loop gives it a
  // result and the model another turn) instead of ending the turn on a "not run" block.  The page needs no new
  // code for it - it is a tool block with an error result, which onTool already records and assistantMessages
  // already replays - but "needs no new code" is a claim, so both halves are pinned, including the path that
  // must NOT change: a call the loop refused (over the cap) still stays out of the history.
  {
    const s100 = run({}, {});
    await wait();
    const cut = {role: "assistant", text: "", reasoning: "", tools: [], time: Date.now()};
    s100.s.onTool(cut, {event: "start", id: "c1", name: "easyCMP__run_cmd"});
    s100.s.onTool(cut, {event: "call", id: "c1", name: "easyCMP__run_cmd", server: "easyCMP", tool: "run_cmd",
                        arguments: {cmd: "cd /pro"}, round: 1});
    s100.s.onTool(cut, {event: "result", id: "c1", ok: false, chars: 60, truncated: false, ms: 0,
                        text: 'error: your call to easyCMP__run_cmd stopped part-way through the parameter "cmd" ' +
                              'and was not run - nothing happened.'});
    assert.strictEqual(cut.tools[0].state, "error",
                       "an answered cut reads as a tool that answered with an error, not as one that never ran");
    const msgs = s100.s.assistantMessages({...cut, text: ""}, false);
    const toolMsg = msgs.find((x) => x.role === "tool");
    assert.ok(toolMsg && toolMsg.content.includes("was not run"),
              "and it goes back to the server as the round's result: " + (toolMsg && toolMsg.content));
    const callMsg = msgs.find((x) => x.role === "assistant");
    assert.deepStrictEqual(JSON.parse(callMsg.tool_calls[0].function.arguments), {cmd: "cd /pro"},
                           "with the arguments as far as the model got them, not an empty call");
    const refused = {role: "assistant", text: "", reasoning: "", tools: [], time: Date.now()};
    s100.s.onTool(refused, {event: "start", id: "c2", name: "easyCMP__run_cmd"});
    s100.s.onTool(refused, {event: "result", id: "c2", ok: false, skipped: true, text: "not run", chars: 0,
                            truncated: false, ms: 0});
    assert.strictEqual(s100.s.assistantMessages({...refused, text: ""}, false).some((x) => x.role === "tool"),
                       false, "a call shown as not run still stays out of the history: the old path is unchanged");
    done.push("unread-call-recovery: an answered cut-off call is an error block that replays; a refused one still does not");
  }

  // 101. offline-web-assets: the page registers the worker, and both ways it can be unavailable are silent.
  // The register() promise is the part that matters - a server older than /sw.js answers 404, and a page that
  // lets that rejection escape has just traded a missing cache for a broken start.
  {
    const w1 = run({}, {});
    await wait();
    assert.deepStrictEqual(w1.registers, [["sw.js", {scope: "./"}]],
                           "the path is relative to the page, so it is /sw.js with scope / - a worker under "
                           + "/web/ could not control the page");
    assert.deepStrictEqual(run({secure: false}, {}).registers, [],
                           "a LAN address over http is not a secure context: no worker, and no message about it");
    assert.deepStrictEqual(run({noWorker: true}, {}).registers, [], "a browser without serviceWorker: nothing tried");
    const w4 = run({workerFails: true}, {});
    await wait(); await wait();
    assert.strictEqual(w4.registers.length, 1, "an older server 404s the worker");
    assert.strictEqual(w4.s.el("sidebar").hidden, false, "and the page still started");
    done.push("offline-web-assets: the worker is registered at /sw.js with scope /, and a 404 or an insecure origin costs nothing");
  }

  // 103. offline-web-assets, the two claims that were false with the server down: the empty state still said
  // "The model runs on this PC" after /health had failed, and an exported chat was headed with the built-in
  // default model name, because a page opened from the worker's cache never gets a /health to ask.
  {
    const downFetch = async (u) => { if (u === "health") throw new TypeError("Failed to fetch");
                                     return {ok: true, json: async () => ({})}; };
    const offf = run({fetch: downFetch}, {});
    await wait();
    offf.s.loadHealth(); await wait();
    assert.ok(offf.s.el("chat-empty-sub").textContent.includes("not running"),
              "the empty state says what is true when nothing answers: " + offf.s.el("chat-empty-sub").textContent);
    const onl = run({fetch: async (u) => (u === "health" ? {ok: true, json: async () => ({status: "ok",
        model: "qwen3.8-flash-next-iq3_s", max_context: 4096, images: false, loaded: true})}
        : {ok: true, json: async () => ({})})}, {});
    await wait();
    assert.strictEqual(onl.stored["strata.model"], JSON.stringify("qwen3.8-flash-next-iq3_s"),
                       "a successful /health remembers the model name");
    const remembered = run({fetch: downFetch}, {"strata.model": JSON.stringify("qwen3.8-flash-next-iq3_s")});
    await wait();
    assert.strictEqual(remembered.s.health.model, "qwen3.8-flash-next-iq3_s",
                       "and a page that boots with no /health to ask still knows the model its chats came from");
    assert.ok(remembered.s.el("chat-empty-sub").textContent.includes("not running"),
              "the boot path says it too, not only a later retry");
    done.push("offline-web-assets: the empty state tells the truth with the server down, and exports keep the real model name");
  }

  // 104. system-prompt: the brace words are filled in ONCE, when a chat starts, and the result rides to the
  // server as a leading system message (the template merges it into the first system turn, after the tools
  // block - pinned by serve/test_frontend.py).  A chat with none sends nothing extra: the default path is
  // exactly what it was, which is what "opt-in, default byte-identical" means here.
  {
    const tpl = "Today is {{date}}. Model: {{model}}. Window: {{max_context}}. Old: {{context}}. Note: {{bogus}}";
    const sp = run({fetch: async (u) => (u === "health" ? {ok: true, json: async () => ({status: "ok",
        model: "qwen3.8-flash-next-iq3_s", max_context: 1048576, images: false, loaded: true})}
        : {ok: true, json: async () => ({})})}, {"strata.sysdefault": JSON.stringify(tpl)});
    await wait();
    const c = sp.s.chat;
    assert.ok(c.sys, "a chat started with a default gets the prompt resolved");
    const today = new Date().toLocaleDateString([], {year: "numeric", month: "long", day: "numeric"});
    assert.ok(c.sys.includes(today), "the date is filled in: " + c.sys);
    assert.ok(c.sys.includes("qwen3.8-flash-next-iq3_s"), "and the model name: " + c.sys);
    assert.ok(c.sys.includes((1048576).toLocaleString()), "and the context window: " + c.sys);
    assert.ok(c.sys.includes("{{bogus}}"),
              "a name we do not know stays as written - dropping it would hide a typo inside the prompt: " + c.sys);
    sp.s.renderSysCard();                             // what showTab("settings") does; that wiring is pinned in
    // serve/test_chat_sidebar.py by the branch's own text
    const chips = (sp.s.el("sys-vars").children || []).map((b) => String(b.textContent || ""));
    assert.ok(chips.includes("{{max_context}}") === false && chips.includes("{{context}}") === false,
              "the window size is not offered as a chip: " + chips.join(" "));
    assert.ok(chips.includes("{{date}}") && chips.includes("{{gpu}}"), "the ones worth using still are");
    const seeded = run({}, {"strata.chatId": JSON.stringify("csys")},
      {csys: {id: "csys", title: "with a prompt", time: Date.now(), sys: "You are a test.",
              messages: [{id: "m1", role: "user", text: "hello", time: Date.now()}]}});
    await wait();
    const sent = seeded.s.apiMessages();
    assert.deepStrictEqual(sent[0], {role: "system", content: "You are a test."},
                           "the chat's own prompt is the first message sent: " + JSON.stringify(sent).slice(0, 140));
    assert.strictEqual(sent[1].role, "user", "then the conversation, unchanged");
    const none = run({}, {}, {cplain: {id: "cplain", title: "no prompt", time: Date.now(),
        messages: [{id: "m1", role: "user", text: "hello", time: Date.now()}]}});
    await wait();
    assert.strictEqual(none.s.chat.sys, undefined, "a chat with no system prompt carries no such field");
    assert.strictEqual(none.s.apiMessages()[0].role, "user", "and its request is exactly what it was before");
    done.push("system-prompt: brace words resolve once at chat start and ride as a leading system message; unused, nothing changes");
  }

  // 105. system-prompt, the visible half: the chat's own prompt is a row ABOVE the first message (so the page
  // looks the same as it did - you scroll up and find it), and Edit is reached through the chat's real
  // delegated click handler, not by calling the function.  querySelector in this stub invents a node it cannot
  // find (LESSONS.md), so the row is counted among the real children instead.
  {
    const s = run({}, {"strata.chatId": JSON.stringify("csys2")},
      {csys2: {id: "csys2", title: "prompted", time: Date.now(), sys: "You are a careful test.",
               messages: [{id: "m1", role: "user", text: "hello", time: Date.now(),
                           usage: {prompt_tokens: 431207}}]}});
    await wait();
    const sysrows = () => s.s.el("chat").children.filter((c) => (c.className || "").split(/\s+/).includes("sysrow"));
    const msgs = () => s.s.el("chat").children.filter((c) => (c.className || "").split(/\s+/).includes("st-msg"));
    assert.strictEqual(sysrows().length, 1, "one row for the chat that has a prompt");
    assert.ok((sysrows()[0]._html || "").includes("You are a careful test."),
              "the words are on the page, not behind a fold: " + (sysrows()[0]._html || "").slice(0, 120));
    assert.ok((sysrows()[0]._html || "").includes("data-sys-edit"), "and it carries the control that edits it");
    assert.ok(!(sysrows()[0]._html || "").includes("set when this chat started"),
              "and no caption beside a label that already says what it is (AGENTS.md, Captain Obvious)");
    // the prompt is there from the first keystroke of the chat, but the row waits for something to belong to
    const blank = run({fetch: async (u) => (u === "health" ? {ok: true, json: async () => ({model: "m1",
        max_context: 4096, loaded: true})} : {ok: true, json: async () => ({})})},
        {"strata.sysdefault": JSON.stringify("You are a test.")});
    await wait();
    assert.ok(blank.s.chat.sys, "the blank chat already carries its prompt");
    assert.strictEqual(blank.s.el("chat").children.filter((c) => (c.className || "").includes("sysrow")).length, 0,
                       "and nothing is painted for it until the chat has a message");
    assert.ok(s.s.el("chat").children.indexOf(sysrows()[0]) < s.s.el("chat").children.indexOf(msgs()[0]),
              "and it sits above the first message");
    const none = run({}, {}, {cplain2: {id: "cplain2", title: "no prompt", time: Date.now(),
        messages: [{id: "m1", role: "user", text: "hi", time: Date.now()}]}});
    await wait();
    assert.strictEqual(none.s.el("chat").children.filter((c) => (c.className || "").includes("sysrow")).length, 0,
                       "a chat with no prompt gets no row at all");
    const ev = {target: {closest: (sel) => (sel === "[data-sys-edit]" ? {} : null)}};
    const click = (s.s.el("chat")._l || {}).click;      // the stub keeps one handler per type on an element
    assert.ok(click, "the chat has a delegated click handler to reach the row with");
    click(ev);
    const row = sysrows()[0];
    const ta = (row.children || []).find((c) => (c.className || "").includes("sysrow__area"));
    assert.ok(ta, "clicking Edit opens a box");
    assert.strictEqual(ta.value, "You are a careful test.", "starting from the words this chat was built with");
    const acts = (row.children || []).find((c) => (c.className || "").includes("sysrow__acts"));
    const cost = acts ? acts.children.map((c) => String(c.textContent || "")).join(" ") : "";
    assert.ok(cost.includes((431207).toLocaleString()),
              "and it says what saving costs, in tokens, next to the buttons: " + cost);
    const save = acts.children.find((c) => c.textContent === "Save");
    ta.value = "You are a careful test, revised.";
    save.onclick();
    assert.strictEqual(s.s.chat.sys, "You are a careful test, revised.", "Save writes it to the chat");
    assert.strictEqual(sysrows().length, 1, "one row after the re-render, not two");
    assert.ok((sysrows()[0]._html || "").includes("revised"), "the page shows the new words");
    done.push("system-prompt: the row sits above the first message, and Edit opens a box that names the re-read in tokens");
  }

  // 106. prompt-inspector: the card measures THIS chat's own outgoing body and paints what the server counted
  // - the same template call and tokenizer the request path uses, so the figures are the engine's, not the
  // page's ~4 chars/token guess.
  {
    const calls = [];
    const ins = run({fetch: async (u, opt) => {
        calls.push([u, (opt || {}).method]);
        if (u === "inspect") return {ok: true, json: async () => ({model: "m1", prompt_tokens: 431207,
            tools_block: 4117, system_prompt: 26, messages: 427064, pinned: null, note: null,
            tools: [{name: "easyCMP__fs_search", tokens: 788}, {name: "easyCMP__run_cmd", tokens: 298}]})};
        return {ok: true, json: async () => ({})};
      }}, {});
    await wait();
    ins.s.runInspector(); await wait(); await wait();
    assert.ok(calls.some(([u, m]) => u === "inspect" && m === "POST"), "the card posts to /inspect");
    const sum = ins.s.el("insp-sum")._html || "";
    assert.ok(sum.includes("431,207"), "the prompt total: " + sum.slice(0, 170));
    assert.ok(sum.includes("4,117"), "the tools block: " + sum.slice(0, 170));
    const list = ins.s.el("insp-toollist")._html || "";
    assert.ok(list.includes("easyCMP__fs_search") && list.includes("788"),
              "each tool with what it costs: " + list.slice(0, 140));
    assert.strictEqual(ins.s.el("insp-tools").hidden, false, "the per-tool list shows when there are tools");
    const bad = run({fetch: async () => ({ok: false, json: async () => ({error: {message: "no"}})})}, {});
    await wait();
    bad.s.runInspector(); await wait(); await wait();
    assert.strictEqual(bad.s.el("insp-run").disabled, false, "a failed measurement re-enables the button");
    done.push("prompt-inspector: the card measures this chat's own body and paints what the server counted");
  }

  // 107. one MCP state (upstream's design, adopted).  This block used to prove the opposite: a chat pinned
  // the tools it started with, the wrench showed THAT list and got a dot when it disagreed with Settings, and
  // the pin rode on the request as strata_mcp_tools so the tools block - and the cached prompt behind it -
  // never moved (todo #prompt-inspector, todo #mcp-chat-tools).  The owner does not use per-chat tool lists,
  // so the feature is gone rather than carried.  What is still covered here is the half that survives: the
  // picker reads and writes the ONE config list, and the request carries no per-chat list.
  {
    const posts = [], wire = [];
    const enc = (s) => new TextEncoder().encode(s);
    const servers = {tools: 2, configured: {}, servers: [{name: "easy", transport: "stdio", status: "ready",
        info: {}, tools: [{name: "easy__a", tool: "a", enabled: true, description: ""},
                          {name: "easy__b", tool: "b", enabled: true, description: ""},
                          {name: "easy__c", tool: "c", enabled: false, description: ""}]}]};
    const pg = run({fetch: async (u, opt) => {
        if (u === "health") return {ok: true, json: async () => ({model: "m1", max_context: 4096, loaded: true})};
        if (u === "metrics") return {ok: true, json: async () => ({lite: true, live: {state: "idle"}})};
        if (u === "mcp" && opt && opt.method === "POST") { posts.push(JSON.parse(opt.body));
          return {ok: true, json: async () => ({changed: []})}; }
        if (u === "mcp") return {ok: true, json: async () => servers};
        if (u === "v1/chat/completions") { wire.push(JSON.parse(opt.body));
          let i = 0;
          return {ok: true, body: {getReader: () => ({read: async () => i++ === 0
            ? {value: enc('data: {"choices":[{"delta":{"content":"x"}}]}\n\n'), done: false}
            : {value: undefined, done: true}})}}; }
        return {ok: true, json: async () => ({})};
      }}, {"strata.chatId": JSON.stringify("cp")},
      {cp: {id: "cp", title: "one state", time: Date.now(),
            messages: [{id: "m1", role: "user", text: "hi", time: Date.now(),
                        usage: {prompt_tokens: 431207}}]}});
    await wait();
    assert.strictEqual((pg.s.el("mcp-btn").attrs || {})["data-differs"], undefined,
                       "no wrench dot: there is one tool list, so a chat cannot disagree with Settings");
    pg.s.el("input").value = "next question";
    await pg.s.send(); await wait();
    const sent = wire[wire.length - 1];
    assert.strictEqual(sent.strata_mcp, true, "the request still asks for the hub's tools");
    assert.strictEqual(sent.strata_mcp_tools, undefined,
                       "and sends no per-chat list - that is the retired contract, deleted not hidden");
    const panel = pg.s.openMcpPicker(pg.s.el("mcp-btn"));
    const chips = panel.children.flatMap((c) => (c.children || []).filter((x) => (x.className || "").includes("mcp-tool")));
    const onOf = (n) => chips.find((c) => c.attrs["data-mcp-pick"] === n).attrs["aria-checked"];
    assert.strictEqual(onOf("easy__a"), "true", "the panel shows the config's own list");
    assert.strictEqual(onOf("easy__b"), "true", "b is on because the config has it on, not because this chat chose it");
    assert.strictEqual(onOf("easy__c"), "false", "and a tool off in the config reads off here too");
    const chip = chips.find((c) => c.attrs["data-mcp-pick"] === "easy__c");
    panel._l.click({target: {closest: (sel) => (sel === "[data-mcp-pick]" ? chip : null)}});
    assert.deepStrictEqual(posts[posts.length - 1].mcp, [{server: "easy", tool: "c", enabled: true}],
                           "a chip writes the one config, which is what every conversation sees next");
    assert.ok(!Array.isArray(pg.s.chat.tools), "and nothing is written to a per-chat list, because there is none");
    pg.s.closePopover();
    done.push("mcp-one-state: the picker reads and writes the single config list, and no per-chat tool list rides on the request");
  }

  // 108. sidebar-spinner-states: the gutter mark carries the engine's phase, in the colours the pill and the
  // Monitor already use for those states, and a switch makes it show in the chat you are looking at too.
  {
    let liveState = "reading", release = null, reads = 0;
    const enc = (s) => new TextEncoder().encode(s);
    const sp = run({fetch: async (u) => {
        if (u.startsWith("metrics")) return {ok: true, json: async () => ({lite: true, live: {state: liveState, queued: 0, tok_s: 12}})};
        if (u === "health") return {ok: true, json: async () => ({model: "m", max_context: 4096, loaded: true})};
        if (u === "v1/chat/completions") return {ok: true, body: {getReader: () => ({read: () => new Promise((res) => {
          release = () => res(reads++ === 0 ? {value: enc('data: {"choices":[{"delta":{"content":"x"}}]}\n\n'), done: false}
                                                   : {value: undefined, done: true}); })})}};
        return {ok: true, json: async () => ({})};
      }}, {"strata.chatId": JSON.stringify("ca")},
      {ca: {id: "ca", title: "chat A", time: Date.now(),
            messages: [{id: "m1", role: "user", text: "hi", time: Date.now()}]},
       cb: {id: "cb", title: "chat B", time: Date.now(),
            messages: [{id: "m2", role: "user", text: "yo", time: Date.now()}]}});
    await wait();
    sp.s.el("input").value = "another question";
    sp.s.send();                                     // not awaited: the stream is held open below
    await wait();
    sp.s.openChat("cb");                             // look away: A's turn is now the gutter mark
    await wait();
    const rowHtml = (id) => {
      const r = sp.s.el("sidebar-list").children.find((c) => c.dataset && c.dataset.id === id);
      return (r && r._html) || "";
    };
    const phases = {reading: "run read", generating: "run gen", "running-tool": "run wait", queued: "run queue"};
    const rowOf = (id) => sp.s.el("sidebar-list").children.find((c) => c.dataset && c.dataset.id === id);
    const markOf = (row) => (row.children || []).find((c) => (c.className || "").includes("chat-item__state"));
    sp.s.poll(); await wait();          // prime: the first poll after a chat switch may rebuild, and that is fine
    let seen = rowOf("ca"), seenMark = markOf(seen);
    for (const [state, want] of Object.entries(phases)) {
      liveState = state;
      sp.s.poll(); await wait();
      const row = rowOf("ca"), mark = markOf(row);
      assert.ok((mark && mark.className || "").includes(want) || rowHtml("ca").includes(`chat-item__state ${want}`),
                `${state} -> ${want}: ${rowHtml("ca").slice(0, 150)}`);
      assert.strictEqual(row, seen,
        `${state}: a phase change recolours in place - rebuilding the row restarts the spin (owner, 2026-11-22)`);
      if (seenMark && mark) assert.strictEqual(mark, seenMark, `${state}: and the mark itself is the same node`);
      seen = row; seenMark = mark || seenMark;
    }
    const markTitle = () => { const m = markOf(rowOf("ca")); return m ? String(m.getAttribute("title") || "") : ""; };
    assert.ok(/reading the prompt|answering|waiting on a tool|waiting behind another request/.test(markTitle()),
              "the title says which phase it is, not just that something is happening: " + markTitle());
    sp.s.openChat("ca"); await wait();               // back to the chat that owns the turn
    assert.ok(!markOf(rowOf("ca")), "no mark on the chat you are already looking at, by default");
    sp.s.el("spin-toggle").onclick();                // the switch: always show it
    assert.ok((markOf(rowOf("ca")) || {}).className, "with the switch on, it shows there too");
    const shownMark = markOf(rowOf("ca"));
    sp.s.el("spin-toggle").onclick();
    assert.ok(!markOf(rowOf("ca")), "and it goes away when the switch is off again");
    assert.ok(shownMark, "the mark that appeared was a node, not part of the row's string");
    if (release) release();
    await wait(); await wait();
    done.push("sidebar-spinner-states: the mark carries the phase - reading, answering, waiting on a tool, queued - and a switch shows it in the open chat");
  }

  // 109. queue-other-chats, slice 1: a turn belongs to a chat, not to the page.  One chat refuses a second
  // message while its turn runs; another chat sends freely; the server's FIFO puts the first-sent turn at the
  // engine and the rest wait behind it, which is what the gutter marks show.
  {
    const rel = [], qbodies = [];
    let liveConv = "qa", liveState = "generating";
    const q = run({fetch: async (u, opt) => {
        if (u.startsWith("metrics")) return {ok: true, json: async () => ({lite: true,
            live: {state: liveState, queued: 1, tok_s: 9, conv: liveConv}})};
        if (u === "health") return {ok: true, json: async () => ({model: "m", max_context: 4096, loaded: true})};
        if (u === "v1/chat/completions") {
          qbodies.push(JSON.parse((opt || {}).body || "{}"));
          return {ok: true, body: {getReader: () => ({read: () => new Promise((res) => {
            rel.push(() => res({value: undefined, done: true})); })})}};
        }
        return {ok: true, json: async () => ({})};
      }}, {"strata.chatId": JSON.stringify("qa")},
      {qa: {id: "qa", title: "chat A", time: Date.now(), messages: [{id: "a1", role: "user", text: "hi", time: Date.now()}]},
       qb: {id: "qb", title: "chat B", time: Date.now(), messages: [{id: "b1", role: "user", text: "yo", time: Date.now()}]}});
    await wait();
    q.s.el("input").value = "first"; q.s.send(); await wait();
    assert.strictEqual(q.s.turns.length, 1, "A has a turn");
    assert.strictEqual(q.s.el("send-btn").disabled, false, "Send stays enabled: a second message queues instead");
    q.s.el("input").value = "second"; q.s.send(); await wait();
    assert.strictEqual(q.s.turns.length, 1, "the same chat still has one turn");
    assert.strictEqual((q.s.chat.queue || []).length, 1, "and the second message is waiting, not lost");
    q.s.openChat("qb"); await wait();
    assert.strictEqual(q.s.el("send-btn").disabled, false, "another chat can send while A is answering");
    q.s.el("input").value = "in B"; q.s.send(); await wait();
    assert.strictEqual(q.s.turns.length, 2, "two chats, two turns");
    assert.deepStrictEqual(qbodies.map((b) => b.strata_conv), ["qa", "qb"],
                           "each request names the conversation it belongs to, so the server can hold one "
                           + "turn per conversation instead of letting a second start inside a tool call");
    assert.strictEqual(q.s.el("send-btn").disabled, false, "and Send stays enabled in B - a third message queues");
    q.s.el("spin-toggle").onclick();                 // show the mark on the open chat too, to see both at once
    const rowHtml = (id) => {
      const r = q.s.el("sidebar-list").children.find((c) => c.dataset && c.dataset.id === id);
      return (r && r._html) || "";
    };
    const markCls = (id) => {
      const r = q.s.el("sidebar-list").children.find((c) => c.dataset && c.dataset.id === id);
      const m = r && (r.children || []).find((x) => (x.className || "").split(/\s+/).includes("chat-item__state"));
      return m ? m.className : "";
    };
    assert.ok(markCls("qa").includes("chat-item__state run gen"), "A is the turn at the engine: " + markCls("qa"));
    assert.ok(markCls("qb").includes("chat-item__state run queue"), "B waits behind it: " + markCls("qb"));
    // and when the FIFO frees up mid-tool-call, the engine says so - the running chat stops being painted amber
    liveConv = "qb"; liveState = "running-tool";
    q.s.poll(); await wait();
    assert.ok(markCls("qb").includes("chat-item__state run wait"),
              "B is at the engine now, and the mark says so: " + markCls("qb"));
    assert.ok(markCls("qa").includes("chat-item__state run queue"),
              "A is the one waiting now: " + markCls("qa"));
    liveConv = "qa"; liveState = "generating";
    // the owner's complaint: clicking a conversation recreated every mark and restarted its spin. With both
    // marks showing, opening another chat must leave the other row's mark node exactly where it was.
    const before = markNode(q.s, "qa");
    q.s.openChat("qa"); await wait();
    assert.strictEqual(markNode(q.s, "qa"), before,
                       "clicking a chat does not remake the other chat's mark, so its spin keeps turning");
    q.s.el("spin-toggle").onclick();
    // A's queued message fires when its turn ends, so draining takes more than one pass - that is the queue
    // working, not a stuck turn
    for (let i = 0; i < 4 && q.s.turns.length; i++) {
      rel.slice().forEach((f) => f());
      await wait(); await wait();
    }
    assert.strictEqual(q.s.turns.length, 0, "every turn finished");
    assert.strictEqual((q.s.chats.find((c) => c.id === "qa").queue || []).length, 0, "and A's queue drained");
    assert.strictEqual(q.s.el("send-btn").disabled, false, "and the composer is free again");
    done.push("queue-other-chats: a turn belongs to its chat - another chat sends while one answers, and the marks show which is at the engine and which is queued");
  }

  // 110. queue-other-chats slice 2: the queue inside one chat.  A message sent while the chat is answering
  // waits on the chat record (so a crash or a reload does not eat it), shows in the chat as a queued post,
  // and fires on its own when the turn ahead of it ends.  One that came back from the record waits for Send.
  {
    const rel = [], sent = [];
    const q = run({fetch: async (u, opt) => {
        if (u.startsWith("metrics")) return {ok: true, json: async () => ({lite: true, live: {state: "generating", queued: 0, tok_s: 9}})};
        if (u === "health") return {ok: true, json: async () => ({model: "m", max_context: 4096, loaded: true})};
        if (u === "v1/chat/completions") {
          sent.push(JSON.parse((opt || {}).body || "{}"));
          return {ok: true, body: {getReader: () => ({read: () => new Promise((res) => {
            rel.push(() => res({value: undefined, done: true})); })})}};
        }
        return {ok: true, json: async () => ({})};
      }}, {"strata.chatId": JSON.stringify("qa")},
      {qa: {id: "qa", title: "chat A", time: Date.now(),
            messages: [{id: "a1", role: "user", text: "hi", time: Date.now()}]}});
    await wait();
    q.s.el("input").value = "one"; q.s.send(); await wait();
    q.s.el("input").value = "two"; q.s.send(); await wait();
    q.s.el("input").value = "three"; q.s.send(); await wait();
    assert.strictEqual(q.s.turns.length, 1, "one turn at a time per chat");
    assert.strictEqual(q.s.chat.queue.length, 2, "two messages waiting");
    assert.strictEqual(sent.length, 1, "and only the first reached the server so far");
    const queuedRows = () => q.s.el("chat").children.filter((c) => (c.className || "").includes("queued"));
    assert.strictEqual(queuedRows().length, 2, "both show in the chat, in order");
    assert.ok((queuedRows()[0]._html || "").includes(">two<"), "the earlier one first: " + (queuedRows()[0]._html || "").slice(0, 120));
    // the turn ahead finishes: the next queued message fires by itself
    rel[0](); await wait(); await wait();
    assert.strictEqual(sent.length, 2, "the queue moved up on its own when the turn ended");
    assert.strictEqual(q.s.chat.queue.length, 1, "one still waiting");
    // Cancel gives the text back to the box rather than eating it
    const bar = queuedRows()[0];
    bar._l && bar._l.click;                                   // the chat's delegated listener handles it
    q.s.el("chat")._l.click({target: {closest: (sel) => (sel === ".queued" ? bar
      : sel === "[data-q-cancel]" ? {} : null)}});
    assert.strictEqual(q.s.chat.queue.length, 0, "cancelled");
    assert.strictEqual(q.s.el("input").value, "three", "and the text is back in the composer, not lost");
    // a queued post that came back from the record waits for a click
    const held = run({fetch: async (u, opt) => {
        if (u === "v1/chat/completions") { sent.push(JSON.parse((opt || {}).body || "{}"));
          return {ok: true, body: {getReader: () => ({read: async () => ({value: undefined, done: true})})}}; }
        return {ok: true, json: async () => ({})};
      }}, {"strata.chatId": JSON.stringify("qb")},
      {qb: {id: "qb", title: "reloaded", time: Date.now(),
            messages: [{id: "b1", role: "user", text: "hi", time: Date.now()}],
            queue: [{id: "qq1", text: "was waiting", images: [], files: [], time: Date.now()}]}});
    await wait(); await wait();
    const before = sent.length;
    const rows = held.s.el("chat").children.filter((c) => (c.className || "").includes("queued"));
    assert.strictEqual(rows.length, 1, "the queued post came back with the chat");
    assert.ok((rows[0]._html || "").includes("was waiting"), "with its text: " + (rows[0]._html || "").slice(0, 140));
    assert.ok((rows[0]._html || "").includes("data-q-send"), "and the Send button it needs after a reload");
    assert.strictEqual(sent.length, before, "nothing fired on page load - a reload is not a request to continue");
    held.s.el("chat")._l.click({target: {closest: (sel) => (sel === ".queued" ? rows[0]
      : sel === "[data-q-send]" ? {} : null)}});
    await wait();
    assert.strictEqual(sent.length, before + 1, "and the click is what sends it");
    // and a held post stays held through a turn that finishes in this session: it was waiting before the page
    // was reloaded, and nothing since has asked for it
    const held2 = run({fetch: async (u, opt) => {
        if (u === "v1/chat/completions") { sent.push(JSON.parse((opt || {}).body || "{}"));
          return {ok: true, body: {getReader: () => ({read: async () => ({value: undefined, done: true})})}}; }
        return {ok: true, json: async () => ({})};
      }}, {"strata.chatId": JSON.stringify("qc")},
      {qc: {id: "qc", title: "reloaded 2", time: Date.now(),
            messages: [{id: "c1", role: "user", text: "hi", time: Date.now()}],
            queue: [{id: "qq2", text: "still waiting", images: [], files: [], time: Date.now()}]}});
    await wait(); await wait();
    // a click inside a queued row that is not one of its two buttons must not be swallowed
    const rows0 = held2.s.el("chat").children.filter((c) => (c.className || "").includes("queued"));
    held2.s.el("chat")._l.click({target: {closest: (sel) => (sel === ".queued" ? rows0[0] : null)}});
    assert.strictEqual(held2.s.chat.queue.length, 1, "clicking the bubble changes nothing");
    assert.strictEqual(held2.s.el("input").value, "", "and the click was passed on, not eaten");
    const n1 = sent.length;
    held2.s.el("input").value = "a new question"; held2.s.send();
    await wait(); await wait();
    assert.strictEqual(sent.length, n1 + 1, "the new message sent");
    assert.strictEqual(held2.s.chat.queue.length, 1, "the post that came back from the record is still waiting");
    assert.strictEqual(sent.length, n1 + 1, "and a finishing turn did not fire it");
    done.push("queue-other-chats: a message sent mid-turn waits on the record, shows as a queued post, fires when its turn is next, and survives a reload waiting for Send");
  }

  // 111. crash-recovers-last-turn: the record is written at the milestones, not only when the answer ends, so
  // a crash, an OOM kill or the machine sleeping does not lose the question, the thinking, or a tool call that
  // already ran.  What is asserted is what a reload would find mid-turn.
  {
    let crRelease = null, reads = 0;
    const frames = [];
    const enc = (s) => new TextEncoder().encode(s);
    const f = (o) => "data: " + JSON.stringify(o) + "\n\n";
    const cr = run({fetch: async (u) => {
        if (u === "v1/chat/completions") {
          const reader = {read: async () => {
            await Promise.resolve();
            if (reads < frames.length) return {value: enc(frames[reads++]), done: false};
            return new Promise((res) => { crRelease = () => res({value: undefined, done: true}); });
          }};
          return {ok: true, body: {getReader: () => reader}};
        }
        return {ok: true, json: async () => ({model: "m", max_context: 4096, loaded: true})};
      }}, {"strata.chatId": JSON.stringify("cc")},
      {cc: {id: "cc", title: "crash", time: Date.now(), messages: []}});
    await wait();
    // the frames are queued first: the reader blocks on the read after them, which is what keeps the turn open
    // while the record is read back - the whole point is what a reload would find mid-turn
    frames.push(f({choices: [{delta: {reasoning_content: "thinking about it"}}]}),
                f({choices: [{delta: {}}], strata_mcp: {event: "call", id: "t1", name: "easy__noop", tool: "noop",
                                                       server: "easy", arguments: {v: 7}, round: 1}}),
                f({choices: [{delta: {}}], strata_mcp: {event: "result", id: "t1", ok: true, text: "seven",
                                                        chars: 5, truncated: false, ms: 5}}));
    cr.s.el("input").value = "run a tool";
    cr.s.send();
    for (let i = 0; i < 8; i++) await wait();
    const rec = cr.records.cc;
    const dump = JSON.stringify(rec || {});
    assert.ok(dump.includes("run a tool"), "the question is on disk before the answer ends: " + dump.slice(0, 200));
    assert.ok(dump.includes("thinking about it"), "the thinking made it to the record mid-turn: " + dump.slice(0, 240));
    assert.ok(dump.includes("seven"), "and so did a tool call that already ran - it cannot be undone by re-asking");
    if (crRelease) crRelease();
    for (let i = 0; i < 4; i++) await wait();
    const last = cr.records.cc;
    assert.strictEqual(last.messages.length, 2, "the turn still ends with one assistant message, not two records");
    done.push("crash-recovers-last-turn: the record is written when the question is sent and again at each milestone, so a crash mid-turn keeps what happened");
  }

  // 112. multi-tab-sync: two tabs over one database. Before this, every save wrote the WHOLE record, so the
  // tab that saved last silently deleted whatever the other one had written. A write now announces itself and
  // the other tab re-reads the record before it writes anything.
  {
    closeChannels();
    const shared = makeIdb({}, {});
    let releaseA = null;
    const stream = {fetch: async (u) => {
        if (u === "v1/chat/completions") return {ok: true, body: {getReader: () => ({
          read: () => new Promise((res) => { releaseA = () => res({value: undefined, done: true}); })})}};
        return {ok: true, json: async () => ({model: "m", max_context: 4096, loaded: true})};
      }};
    const A = run(stream, {}, {}, shared);
    await wait();
    const B = run(stream, {}, {}, shared);
    await wait();
    // A renames its chat: that writes the record and announces it
    const rowOf = (s, id) => s.el("sidebar-list").children.find((r) => (r.dataset || {}).id === id);
    const idA = A.s.chat.id;
    A.s.renameChat(rowOf(A.s, idA), A.s.chat);
    const field = rowOf(A.s, idA).children.find((c) => (c.className || "").includes("chat-item__input"));
    field.value = "written by A";
    field._l["keydown"]({key: "Enter", preventDefault() {}});
    for (let i = 0; i < 6; i++) await wait();
    const inB = B.s.chats.find((c) => c.id === idA);
    assert.ok(inB, "B learned about the chat without reloading");
    assert.strictEqual(inB.title, "written by A", "with the name A gave it: " + JSON.stringify(inB.title));
    // A sends a message (the stream stays open); B adopts the record at the question milestone
    A.s.openChat(idA); await wait();
    A.s.el("input").value = "asked in A";
    A.s.send();
    for (let i = 0; i < 6; i++) await wait();
    assert.strictEqual((shared.records[idA].messages || []).length, 2,
                       "the record holds the question and the streaming answer");
    // B, which now holds the same chat, writes something of its own. Its write must be based on the copy it
    // adopted, not the stale one it loaded at open - that is the clobber this whole item is about.
    B.s.openChat(idA); await wait();
    B.s.renameChat(rowOf(B.s, idA), B.s.chat);
    const f2 = rowOf(B.s, idA).children.find((c) => (c.className || "").includes("chat-item__input"));
    f2.value = "renamed by B";
    f2._l["keydown"]({key: "Enter", preventDefault() {}});
    for (let i = 0; i < 6; i++) await wait();
    const after = shared.records[idA];
    assert.strictEqual(after.title, "renamed by B", "B's rename landed");
    assert.strictEqual((after.messages || []).length, 2,
                       "and it did not delete what A had written: " + JSON.stringify(after.messages || []).slice(0, 160));
    if (releaseA) releaseA();
    for (let i = 0; i < 4; i++) await wait();
    // and a tab that still holds a chat deleted elsewhere must not write it back
    const stale = A.s.chats.find((c) => c.id === idA);
    const inB2 = B.s.chats.find((c) => c.id === idA);
    B.s.deleteChat(inB2);
    for (let i = 0; i < 6; i++) await wait();
    assert.ok(!shared.records[idA], "the delete landed in the store");
    assert.ok(!A.s.chats.some((c) => c.id === idA), "and A dropped it from its own list");
    // the save that was already in flight when the delete arrived - there is no UI left to drive it, because
    // A has already dropped the chat from its list, so this is the one place calling writeChat directly is the
    // faithful model rather than the function-call trap
    if (stale) A.s.writeChat(stale);
    for (let i = 0; i < 4; i++) await wait();
    assert.ok(!shared.records[idA], "a stale tab's write did not bring the chat back");
    closeChannels();
    done.push("multi-tab-sync: a write announces itself and the other tab re-reads before writing, so neither tab deletes the other's work");
  }

  // 113. code-syntax-highlight: a fence that NAMES a language gets its comments, strings, numbers and
  //      keywords coloured; a fence that names nothing, or names something the table does not know, is
  //      emitted exactly as it was - one esc(), no spans.  Driven through the page's own renderer and the
  //      page's own table, never a copy of either.
  {
    const s = run({}, {});
    const pre = (code, lang) => /<pre><code>([\s\S]*)<\/code><\/pre>/.exec(s.s.codeBlock(lang, code))[1];
    const strip = (h) => h.replace(/<span class="t-\w+">|<\/span>/g, "");   // the spans are the only markup added

    // the human's own report, typed as they wrote it
    const sh = "sudo smartctl -a /dev/nvme0n1\n# or: sudo nvme smart-log /dev/nvme0n1";
    const hsh = pre(sh, "bash");
    assert.ok(hsh.includes('<span class="t-kw">sudo</span>'), hsh);
    assert.ok(hsh.includes('<span class="t-flag"> -a</span>'), "a flag after a space: " + hsh);
    assert.ok(hsh.includes('<span class="t-cmt">'), "the # line is a comment to its end: " + hsh);
    assert.ok(!hsh.includes('t-flag"> -log'), "smart-log is a word, not a flag: " + hsh);
    assert.strictEqual(strip(hsh), s.s.esc(sh), "and the code itself is untouched - what the copy button reads");

    for (const [lang, code, want] of [
      ["python", "def run(a):  # go\n    return subprocess.run([\"x\"], check=True)", ["t-kw\">def", "t-cmt", "t-str", "t-fn\">run", "t-kw\">True"]],
      ["js", "const t = `x`;  // note\nif (o.#p) f(1)", ["t-kw\">const", "t-str\">`x`", "t-cmt\">//", "t-fn\">f"]],
      ["json", '{"a": 1, "b": "s"}', ["t-key\">&quot;a&quot;", "t-num\">1", "t-str\">&quot;s&quot;"]],
      ["diff", "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new", ["t-meta\">--- a/x", "t-meta\">+++", "t-hunk\">@@", "t-del\">-old", "t-ins\">+new"]],
      ["html", '<a href="u" data-x=1>hi</a>', ["t-tag\">&lt;a", "t-attr\">href", "t-str\">&quot;u&quot;", "t-tag\">&lt;/a"]],
      ["sql", "SELECT a FROM t -- note\nWHERE b IS NULL", ["t-kw\">SELECT", "t-cmt\">--", "t-kw\">NULL"]],
      ["css", ".k { color: #fff; margin: 4px }", ["t-attr\">color", "t-hex\">#fff", "t-num\">4px"]],
      ["yaml", "# c\nkey: value\nn: 3", ["t-cmt", "t-key\">key", "t-num"]],
      ["dockerfile", "FROM alpine\nRUN echo $VER", ["t-kw\">FROM", "t-kw\">RUN", "t-var\">$VER"]],
      ["powershell", "Get-ChildItem -Path $x  # note", ["t-cmd\">Get-ChildItem", "t-flag", "t-var\">$x", "t-cmt"]],
      ["c++", "#include <h>\nint main(){ return 0; } // end", ["t-meta\">#include", "t-kw\">int", "t-fn\">main", "t-cmt\">//"]],
      ["shell-session", "$ ls --all\nfile.txt", ["t-flag\"> --all"]],
    ]) {
      const h = pre(code, lang);
      // each want is the class, and where it matters what is inside it, the content too: `t-kw">def`
      for (const w of want) assert.ok(h.includes(`class="${w}`), `${lang}: wanted class="${w} in ${h}`);
      assert.strictEqual(strip(h), s.s.esc(code), `${lang}: the characters are untouched`);
    }

    // the default path: no name, or a name the table does not know, is byte for byte what it was
    for (const lang of ["", undefined, null, "klingon", "text", "markdown"]) {
      const h = pre('a = "1 < 2" # not coloured', lang);
      assert.ok(!h.includes("<span"), `${lang} must add no spans: ${h}`);
      assert.strictEqual(h, s.s.esc('a = "1 < 2" # not coloured'), `${lang}: the old esc(code)`);
    }
    // a block over the cap goes out plain, and the cap is a number rather than an accident
    assert.ok(typeof s.s.HL_MAX === "number" && s.s.HL_MAX > 1000, "HL_MAX is set");
    const huge = "x = 1  # c\n".repeat(Math.ceil(s.s.HL_MAX / 9) + 40);
    assert.ok(!pre(huge, "python").includes("<span"), "a block over HL_MAX is plain");
    assert.ok(pre(huge.slice(0, s.s.HL_MAX - 100), "python").includes("<span"), "and one under it is not");

    // nothing typed becomes markup, coloured or not: the escape-first rule survives the tokenizer
    const nasty = 'echo "<script>alert(1)</script>" & \'a"b\' # <b>raw</b>';
    for (const lang of ["bash", "python", "html", "js"]) {
      const h = pre(nasty, lang);
      assert.ok(!/<(?!\/?span)/.test(h.replace(/<span class="t-\w+">/g, "")), `${lang}: no markup but the spans: ${h}`);
      assert.strictEqual(strip(h), s.s.esc(nasty), `${lang}: every character escaped exactly once`);
    }

    // the table's own hygiene: a rule with an unnamed ( shifts every class after it, because the compiled
    // regex maps group N to rules[N][0]; and a class with no colour in the CSS is an invisible token
    const capturing = (src) => {
      let n = 0;
      for (let i = 0; i < src.length; i++) {
        const c = src[i];
        if (c === "\\") { i++; continue; }
        if (c === "[") { while (i < src.length && src[i] !== "]") { if (src[i] === "\\") i++; i++; } continue; }
        if (c === "(" && src[i + 1] !== "?") n++;
      }
      return n;
    };
    const css = fs.readFileSync(path.join(__dirname, "web", "components.css"), "utf8");
    const inCss = new Set([...css.matchAll(/\.st-code \.t-([a-z]+)\{/g)].map((m) => m[1]));
    const inTable = new Set();
    for (const fam of Object.keys(s.s.HL)) {
      assert.ok(Array.isArray(s.s.HL[fam]) && s.s.HL[fam].length, `${fam} has no rules`);
      for (const [cls, re] of s.s.HL[fam]) {
        assert.strictEqual(capturing(re.source), 0, `${fam}/${cls}: an unnamed capturing group shifts every class after it`);
        assert.ok(/^[a-z]+$/.test(cls), `${fam}/${cls}: a class must be a plain lowercase word`);
        inTable.add(cls);
        assert.ok(inCss.has(cls), `components.css has no colour for .t-${cls}`);
      }
      assert.ok(Object.values(s.s.HL_LANG).includes(fam), `family ${fam} is unreachable: no language name maps to it`);
    }
    for (const cls of inCss) assert.ok(inTable.has(cls), `.t-${cls} is coloured but the table can never emit it`);
    for (const [alias, fam] of Object.entries(s.s.HL_LANG)) {
      assert.ok(s.s.HL[fam], `${alias} maps to no family`);
      assert.ok(/^[a-z0-9+#.-]+$/.test(alias), `the name "${alias}" cannot survive the lookup's split`);
    }
    // the info string may carry more than the name; the label keeps what the reader typed
    assert.ok(pre("# c", 'bash,title="Disk"').includes('class="t-cmt">'), "the name is read out of the info string");
    assert.ok(s.s.codeBlock('bash,title="Disk"', "# c").includes("<span>bash,title=&quot;Disk&quot;</span>"),
              "and the label is still what they wrote");
    done.push("code-syntax-highlight: a named fence colours comments, strings, numbers and keywords for " +
              "13 families, an unnamed or unknown one is byte-identical to before, spans add no characters, " +
              "nothing typed becomes markup, and the table's groups, classes and aliases are checked");
  }

  // 114. a code fence inside a bullet (the owner's report, 2026-11-22): markdownBlocks() only strips fences at
  //      column 0, so an indented one fell to the list-continuation rule, its backticks were joined into the
  //      item's text, and inline() ate a pair - the command came out as one inline code span with a literal ``
  //      on each side and its line breaks gone.
  {
    const md = (t) => run({}, {}).s.markdown(t);
    const owner = "- **It boots** \u2192 you're in the BIOS, and in Ubuntu you can read what the firmware " +
      "actually sees:\n  ```bash\n  sudo dmidecode -t memory | grep -A15 \"Locator: DIMM\"\n  ```";
    const h = md(owner);
    assert.ok(h.startsWith("<ul><li>") && h.endsWith("</li></ul>"), "still one bullet: " + h.slice(0, 60));
    assert.ok(h.includes('<div class="st-code"'), "the fence became a code block, inside the li");
    assert.ok(h.includes("<span>bash</span>"), "with its language label");
    assert.ok(h.includes("data-code-copy"), "and the copy button");
    assert.ok(h.includes('<span class="t-str">&quot;Locator: DIMM&quot;</span>'), "and the highlighting");
    assert.ok(!h.includes("`"), "no backtick survives anywhere: " + h);
    assert.ok(!h.includes('<code class="inline">'), "and none of it is inline code");
    const code = /<pre><code>([\s\S]*)<\/code><\/pre>/.exec(h)[1];
    assert.strictEqual(code.replace(/<span class="t-\w+">|<\/span>/g, ""),
                       run({}, {}).s.esc('sudo dmidecode -t memory | grep -A15 "Locator: DIMM"'),
                       "the code is what was typed, dedented, nothing added");

    // the list around it survives, and the default path is byte-identical to what it was
    const s114 = run({}, {});
    const block = s114.s.codeBlock("bash", "ls");
    assert.strictEqual(md("- one\n- two\n  ```bash\n  ls\n  ```\n- three"),
                       "<ul><li>one</li><li>two" + block + "</li><li>three</li></ul>",
                       "three items, the block inside the middle one");
    assert.strictEqual(md("- a\n  line two of a\n- b"), "<ul><li>a line two of a</li><li>b</li></ul>",
                       "an ordinary continuation still joins with a space");
    const ol = md("1. first\n   ```bash\n   ls\n   ```\n2. second");
    assert.ok(ol.startsWith(`<ol><li>first${block}</li><li>second</li></ol>`),
              "an ordered list indents its fence by three: " + ol.slice(0, 80));
    // one block, not three: renderBubble writes the earlier ones once and updates only the last
    assert.strictEqual(run({}, {}).s.markdownBlocks(owner).length, 1, "the whole thing is one block while it streams");
    const half = "- streaming:\n  ```bash\n  sudo dm";
    const hh = md(half);
    assert.ok(hh.includes("<span>bash</span>") && hh.includes('<span class="t-kw">sudo</span> dm') && hh.endsWith("</li></ul>"),
              "an unclosed fence still closes the li and the ul: " + hh);
    // what is inside the fence is code, whatever it looks like
    const lookalike = md("- q\n  ```sh\n  > not a quote\n  ```");
    assert.ok(!lookalike.includes("<blockquote>") && lookalike.includes("&gt; not a quote"), lookalike);
    const nastySrc = 'echo "<script>alert(1)</script>"';
    const nasty = md("- x\n  ```bash\n  " + nastySrc + "\n  ```");
    const nastyCode = /<pre><code>([\s\S]*)<\/code><\/pre>/.exec(nasty)[1];
    assert.strictEqual(nastyCode.replace(/<span class="t-\w+">|<\/span>/g, ""), s114.s.esc(nastySrc),
                       "every character escaped exactly once, none of it markup: " + nasty);
    assert.ok(!/<script/.test(nasty) && nasty.includes("&lt;script&gt;"), nasty);
    // the bound: six spaces of indent is still a fence, seven is prose (spelled with repeat(), not counted by eye)
    const fenceAt = (n) => "- x\n" + " ".repeat(n) + "```bash\n" + " ".repeat(n) + "ls\n" + " ".repeat(n) + "```";
    assert.ok(md(fenceAt(6)).includes('<div class="st-code"'), "six spaces of indent is still a fence");
    assert.ok(!md(fenceAt(7)).includes('<div class="st-code"'), "seven is not");
    // a closer must be at least as long as its opener, so three backticks inside a four-backtick block are code
    const inner = md("- x\n  ````bash\n  ```\n  ls\n  ````");
    const innerCode = /<pre><code>([\s\S]*)<\/code><\/pre>/.exec(inner)[1];
    assert.strictEqual(innerCode.replace(/<span class="t-\w+">|<\/span>/g, ""), s114.s.esc("```\nls"),
                       "three backticks do not close a four-backtick fence, and the body is what was typed");
    // an indented fence after a paragraph closes the paragraph and stands as its own block
    assert.strictEqual(md("read this:\n  ```bash\n  ls\n  ```"), "<p>read this:</p>" + s114.s.codeBlock("bash", "ls"),
                       "a fence after a paragraph is its own block");
    done.push("fence-in-list: an indented ``` fence opens a real code block inside the bullet - language label, " +
              "copy button, highlighting - the list around it survives, an ordinary continuation is unchanged, " +
              "and nothing inside the fence is read as markup");
  }

  // 115. a code block being written keeps its <pre>, so the reader can scroll it.  The update path for a growing
  //      answer inserts a new element and removes the old one - right for a paragraph, and for a fence it threw
  //      away the <pre> and its scrollTop every frame, so a block could not be scrolled while it streamed (the
  //      owner, 2026-11-22).  Identity is what is asserted, because identity is what a scroll position belongs
  //      to; the follow rule is the one syncToolBody already uses (nearEnd, 48 px of slack).
  {
    const sc = run({}, {});
    await wait();
    const cm = {role: "assistant", text: "look:\n\n```bash\nls -la\n", reasoning: "", time: Date.now(), tools: []};
    const cel = sc.s.msgEl(cm, 0);
    const bub = cel.querySelector(".st-bubble");
    const isCode = (c) => (c.className || "").split(/\s+/).includes("st-code");
    const code0 = bub.children.find(isCode);
    assert.ok(code0, "the fence made one st-code element: " + bub.children.map((c) => c.className).join(" | "));
    const pre = code0.querySelector("pre"), codeEl = code0.querySelector("code");
    pre.clientHeight = 200;
    // at the bottom of the box: it follows the new code
    pre.scrollHeight = 200; pre.scrollTop = 0;
    const ins0 = bub._ins || 0;
    cm.text += "sudo dmidecode -t memory\n";
    sc.s.updateAssistant(cel, cm, true);
    assert.strictEqual(bub.children.find(isCode), code0, "the same element, not a copy - the <pre> survives");
    assert.strictEqual(bub._ins, ins0, "and the frame inserted no element at all");
    assert.strictEqual(code0._sets, undefined, "the block's own innerHTML was never reassigned");
    const shown = () => { const k = codeEl.querySelector(".hl-keep"), t = codeEl.querySelector(".hl-tail");
      const built = k.children.map((c) => c._html || "").join("") + (t._html || "");
      return built || (codeEl._html || ""); };          // wrapped once it has grown, plain on the first paint
    assert.ok(shown().includes("dmidecode"), "the code inside it did grow: " + shown());
    assert.strictEqual(pre.scrollTop, 200, "at the bottom: it follows the tail");
    // scrolled up: left where the reader put it
    pre.scrollHeight = 900; pre.scrollTop = 120;
    cm.text += "grep -A15 \"Locator: DIMM\"\n";
    sc.s.updateAssistant(cel, cm, true);
    assert.strictEqual(pre.scrollTop, 120, "scrolled up: not yanked back to the bottom");
    assert.strictEqual(bub.children.find(isCode), code0, "still the same element");
    // 30 px off the bottom is still "at" it
    pre.scrollTop = 900 - 200 - 30;
    cm.text += "more\n";
    sc.s.updateAssistant(cel, cm, true);
    assert.strictEqual(pre.scrollTop, 900, "just off the bottom: it still follows");
    // the fence closes: the block count changes, and the settled code block keeps its element anyway
    pre.scrollTop = 400;
    const kids = bub.children.length;
    cm.text += "```\n\nThat is the disk.\n";
    sc.s.updateAssistant(cel, cm, true);
    assert.strictEqual(bub.children.find(isCode), code0, "closing the fence did not remake the block you were reading");
    assert.strictEqual(pre.scrollTop, 400, "and the scroll position is where you left it");
    assert.ok(bub.children.length > kids, "the paragraph after it arrived: " + bub.children.length + " blocks");
    // and a paragraph still grows the way it always did - a new element per frame, this one is not scrolled
    const pc = bub.children[bub.children.length - 1];
    cm.text += "and one more line\n";
    sc.s.updateAssistant(cel, cm, true);
    assert.notStrictEqual(bub.children[bub.children.length - 1], pc, "a growing paragraph is still replaced");
    // sideways.  Replacing the tail empties the widest content in the box for a moment, and a browser clamps a
    // scroll offset that no longer fits, so a wide block could not be read across while it streamed (the owner,
    // 2026-11-22: "I still can't scroll (sideways) code blocks while the page is writing").
    pre.scrollLeft = 140; pre.scrollTop = 400;
    cm.text += "and a very long line of output that keeps going further and further right\n";
    sc.s.updateAssistant(cel, cm, true);
    assert.strictEqual(pre.scrollLeft, 140, "the sideways position survives a grow frame");
    assert.strictEqual(pre.scrollTop, 400, "and the reader is still where they scrolled, vertically as well");
    done.push("code-scroll: a growing code block keeps its <pre>, its scrollTop AND its scrollLeft, follows the " +
              "tail only if you were at the bottom, and survives the frame its fence closes on - while a " +
              "paragraph still updates the way it always did");
  }

  // 116. html-block-preview: a finished ```html block (and an untagged block that opens like a document) can be
  //      looked at, not just read - source while it streams, a sandboxed iframe when it is done, and Code /
  //      Split / Full to move between them.
  {
    const s116 = run({}, {});
    const md = (t) => run({}, {}).s.markdown(t);
    const doc = "<!doctype html>\n<html><body><p>hi</p></body></html>";
    const live = md("```html\n" + doc + "\n```");
    assert.ok(live.includes('class="st-code st-code--live st-code--run"'), "a finished html block is live: " + live.slice(0, 70));
    assert.ok(live.includes('<iframe class="st-code__frame"'), "with an iframe");
    assert.ok(live.includes('sandbox="allow-scripts allow-modals"'), "sandboxed: " + live);
    assert.ok(!live.includes("allow-same-origin"), "never the page's own origin");
    assert.ok(live.includes('data-code-mode') && live.includes("data-code-split") && live.includes("data-code-full"),
              "the three controls are in the head");
    // the srcdoc attribute carries the source, escaped so nothing can close it; decoded, it is exactly the code
    const sd = /srcdoc="([\s\S]*)"><\/iframe>/.exec(live)[1];
    const unesc = (t) => t.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    assert.strictEqual(unesc(sd), doc, "the frame is handed exactly what was written: " + sd);
    // while it is still being written there is no preview of a half page - highlighted source only
    const half = md("```html\n<html><body><p>hi");
    assert.ok(!half.includes("<iframe") && !half.includes("st-code--live"), "streaming: source only: " + half.slice(0, 70));
    assert.ok(half.includes('class="t-tag">&lt;html'), "and it is still coloured");
    assert.ok(md("```html\n<!doctype html>\n```").includes('class="t-tag">&lt;!doctype'), "a doctype is one tag");
    // an untagged block that opens like a document is the same thing; a fragment, or a tagged block, is not
    for (const start of ["<!doctype html>", "<html>", '<html lang="en">', "<body>"]) {
      assert.ok(md("```\n" + start + "\n```").includes("st-code--live"), "untagged and opens with " + start);
    }
    for (const start of ["<div>x</div>", "<p>hi", "text\n<html>"]) {
      assert.ok(!md("```\n" + start + "\n```").includes("st-code--live"), "untagged but not a document: " + start);
    }
    assert.ok(!md("```txt\n" + doc + "\n```").includes("st-code--live"), "```txt is the author's own label: stays source");
    assert.ok(!md("```js\n" + doc + "\n```").includes("st-code--live"), "and ```js is not html");
    // inside a bullet it works too (case 114 built the path this rides on)
    assert.ok(md("- a page:\n  ```html\n  " + doc.split("\n").join("\n  ") + "\n  ```").includes("st-code--live"),
              "a live block nested in a list item");
    // css and js inside the html are coloured as themselves, not as markup
    const nested = md("```html\n<style>.a{color:red}</style>\n<script>const x=1</script>\n```");
    assert.ok(nested.includes('class="t-attr">color'), "the <style> body is css: " + nested);
    assert.ok(nested.includes('class="t-kw">const'), "the <script> body is js: " + nested);
    const unclosedScript = md("```html\n<script>\nconst y=2\n");
    assert.ok(unclosedScript.includes('class="t-kw">const'), "a script still being written is js already");
    // and the nesting adds spans, never characters - this is what catches a region slice that double-counts
    const nestedSrc = "<style>.a{color:red}</style>\n<script>const x=1</script>";
    const nestedPre = /<pre><code>([\s\S]*)<\/code><\/pre>/.exec(nested)[1];
    assert.strictEqual(nestedPre.replace(/<span class="t-\w+">|<\/span>/g, ""), s116.s.esc(nestedSrc),
                       "css and js inside html change the colours and nothing else: " + nestedPre);

    // the controls: a real click through the page's own chat handler, on the block the page inserted
    const cm = {role: "assistant", text: "```html\n" + doc + "\n```", reasoning: "", time: Date.now(), tools: []};
    const cel = s116.s.msgEl(cm, 0);
    const bub = cel.querySelector(".st-bubble");
    const box = bub.children.find((c) => (c.className || "").split(/\s+/).includes("st-code"));
    assert.ok((box.className || "").includes("st-code--run"), "it starts as a preview");
    const fakeBtn = (attr, sel) => { const b = {className: "", dataset: {[attr]: ""}, setAttribute(k, v) { this[k] = v; }};
      b.closest = (q) => (q === sel ? b : (q === ".st-code" ? box : null)); return b; };
    const click = (b) => s116.s.el("chat")._l["click"]({target: b, ctrlKey: false, metaKey: false, shiftKey: false});
    click(fakeBtn("codeMode", "[data-code-mode]"));
    assert.ok(!box.className.includes("st-code--run"), "Code: the source is shown");
    click(fakeBtn("codeMode", "[data-code-mode]"));
    assert.ok(box.className.includes("st-code--run"), "and Run puts the preview back");
    click(fakeBtn("codeSplit", "[data-code-split]"));
    assert.ok(box.className.includes("st-code--split") && !box.className.includes("st-code--run"),
              "Split: both panes, the source not hidden");
    click(fakeBtn("codeFull", "[data-code-full]"));
    assert.ok(box.className.includes("st-code--full"), "Full takes the window");
    click(fakeBtn("codeFull", "[data-code-full]"));
    assert.ok(!box.className.includes("st-code--full"), "and the same button gives it back");
    // Escape leaves Full, and it goes first: a full-screen block is above every panel the Escape chain closes
    click(fakeBtn("codeFull", "[data-code-full]"));
    s116.fireDoc("keydown", {key: "Escape"});
    assert.ok(!box.className.includes("st-code--full"), "Escape leaves Full");
    // the controls are inline SVG with names on them for a screen reader, and switching panes never touches
    // the frame - the reload button does that, on purpose
    const fr = box.querySelector(".st-code__frame");
    fr.setAttribute("srcdoc", "the source\n");
    click(fakeBtn("codeMode", "[data-code-mode]"));
    click(fakeBtn("codeMode", "[data-code-mode]"));
    click(fakeBtn("codeSplit", "[data-code-split]"));
    click(fakeBtn("codeSplit", "[data-code-split]"));
    assert.strictEqual(fr.srcdoc, undefined, "switching panes left the frame alone");
    click(fakeBtn("codeReload", "[data-code-reload]"));
    assert.strictEqual(fr.srcdoc, "the source\n", "the reload button re-armed it from the block's own srcdoc");
    const modeBtn = fakeBtn("codeMode", "[data-code-mode]");
    click(modeBtn);                                   // source -> preview
    assert.ok(modeBtn.innerHTML.includes("<svg") && !modeBtn.innerHTML.includes("<use"),
              "the icons are inline, so a stale sprite cannot blank them: " + modeBtn.innerHTML.slice(0, 90));
    assert.ok(modeBtn.innerHTML.includes("M8.5 8L4.5 12L8.5 16"), "in the preview it offers the </> glyph");
    assert.strictEqual(modeBtn["aria-label"], "Show the source", modeBtn["aria-label"]);
    const modeBtn2 = fakeBtn("codeMode", "[data-code-mode]");
    click(modeBtn2);                                  // preview -> source
    assert.ok(modeBtn2.innerHTML.includes("M8.5 6L17.5 12L8.5 18"), "in the source view it offers a play triangle");
    assert.strictEqual(modeBtn2["aria-label"], "Run the page", modeBtn2["aria-label"]);
    // every control is an icon button with a name, drawn inline
    const head116 = s116.s.codeBlock("html", "<!doctype html>", true);
    for (const attr of ["data-code-copy", "data-code-reload", "data-code-mode", "data-code-split", "data-code-full"]) {
      const tag = head116.slice(head116.indexOf(attr), head116.indexOf(attr) + 200);
      assert.ok(tag.includes("aria-label=") && tag.includes("<svg") && !tag.includes("<use"),
                `${attr} is an inline icon with a label: ${tag.slice(0, 110)}`);
    }
    // a pointer click must not leave focus behind on the control: a focused button activates on Space, which is
    // how the owner's game kept re-toggling Split instead of flapping.  A keyboard click keeps its focus.
    const ptr = (b, detail) => s116.s.el("chat")._l["click"]({target: b, detail, ctrlKey: false, metaKey: false, shiftKey: false});
    const sb1 = fakeBtn("codeSplit", "[data-code-split]"); sb1.blur = () => { sb1._blurs = (sb1._blurs || 0) + 1; };
    ptr(sb1, 1);
    assert.strictEqual(sb1._blurs, 1, "a pointer click gives the focus back");
    const sb2 = fakeBtn("codeSplit", "[data-code-split]"); sb2.blur = () => { sb2._blurs = (sb2._blurs || 0) + 1; };
    ptr(sb2, 0);
    assert.ok(!sb2._blurs, "a keyboard activation keeps focus where the reader expects it");
    for (const attr of ["data-code-copy", "data-code-reload", "data-code-mode", "data-code-split", "data-code-full"]) {
      const fb2 = fakeBtn(attr.replace(/data-code-(\w)/, (m, k) => k), `[${attr}]`);
      fb2.blur = () => { fb2._blurs = 1; };
      fb2.querySelector = () => ({innerHTML: "", textContent: "", setAttribute() {}, getAttribute: () => ""});
      ptr(fb2, 1);
      assert.strictEqual(fb2._blurs, 1, `${attr} blurs after a pointer click`);
    }
    // the preview can be tabbed into deliberately
    assert.ok(s116.s.codeBlock("html", "<!doctype html>", true).includes('<iframe class="st-code__frame" tabindex="0"'),
              "a keyboard reader can reach the preview");
    done.push("html-block-preview: a finished ```html block (or an untagged one that opens like a document) gets " +
              "a sandboxed iframe, Code/Split/Full controls, and css and js coloured inside it - while it streams " +
              "it stays highlighted source, and no frame is ever given this page's origin");
  }

  // 117. a growing code block is grown, not rebuilt (the owner, 2026-11-22: "it flashes with every word").
  //      The old path assigned the whole <code> innerHTML every frame; with colouring that is ~175 spans per
  //      2,000 characters, 60 times a second.  What is asserted: the settled part is never touched, the tail is
  //      the only thing rewritten, and the characters on screen are exactly what the whole-block path renders.
  {
    const s117 = run({}, {});
    // the split is invisible: keep + tail is byte for byte what one pass over the whole block gives
    for (const [lang, src] of [
      ["bash", "ls -la\nsudo dmidecode -t memory\n# a comment\n"],
      ["python", "def f(x):\n    return \"a string\"\n\n\"\"\"a docstring\nspanning lines\"\"\"\n"],
      ["js", "const a = {x: 1};\n/* a block\n   comment */\nlet b = `t${a.x}`;\n"],
      ["html", "<!doctype html>\n<html><body><p>hi</p>\n<style>.a{color:red}</style>\n<script>\nconst n=1;\n</script>\n</body></html>"],
      ["bash", "echo \"unclosed string\nstill going"],
      ["js", "let t = 1 /* comment that never closes"],
    ]) for (const cut of [0, 5, 17, src.length]) {
      const part = src.slice(0, cut);
      const sp = s117.s.hlSplit(part, s117.s.HL_LANG[lang] || lang);
      assert.strictEqual(s117.s.tokHtml(sp.keep) + s117.s.tokHtml(sp.tail), s117.s.hlRun(part, s117.s.HL_LANG[lang] || lang),
                         `splitting ${lang} at ${cut} changed the output`);
      assert.strictEqual(s117.s.codeSrc(sp.keep.length + sp.tail.length ? s117.s.hlRun(part, s117.s.HL_LANG[lang] || lang) : ""),
                         part, `the spans add no characters to ${lang}`);
    }
    // stream it through the page's own update path and count what each frame touches
    const cm = {role: "assistant", text: "```bash\nls -la\n", reasoning: "", time: Date.now(), tools: []};
    const cel = s117.s.msgEl(cm, 0);
    const bub = cel.querySelector(".st-bubble");
    const box = bub.children.find((c) => (c.className || "").split(/\s+/).includes("st-code"));
    const code = box.querySelector("code");
    const frames = ["sudo dmidecode -t memory\n", "grep -A15 \"Locator: DIMM\"\n", "sudo nvme smart-log /dev/nvme0n1\n",
                    "# the end\n", "```\n"];
    for (const f of frames) {
      cm.text += f;
      s117.s.updateAssistant(cel, cm, true);
    }
    assert.strictEqual(code._sets, 1, "the <code> subtree was assigned once, not " + (frames.length + 1) + " times");
    const keep = code.querySelector(".hl-keep"), tail = code.querySelector(".hl-tail");
    assert.ok(keep && tail, "the settled part and the tail are separate elements");
    assert.ok((keep._sets || 0) === 0, "the settled span was never reassigned: " + (keep._sets || 0));
    assert.ok((keep._ins || 0) >= 1, "and it only ever had tokens appended: " + (keep._ins || 0));
    assert.ok((tail._sets || 0) >= 1, "the tail is the part that is rewritten");
    // and what is on screen is exactly the source, spans aside
    const src = "ls -la\nsudo dmidecode -t memory\ngrep -A15 \"Locator: DIMM\"\nsudo nvme smart-log /dev/nvme0n1\n# the end\n";
    const onScreen = keep.children.map((c) => c._html || "").join("") + (tail._html || "");
    assert.strictEqual(s117.s.codeSrc(s117.s.hlRun(src, "shell")), src, "the whole-block render decodes back to the source");
    assert.ok(s117.s.codeSrc(onScreen).includes("sudo nvme smart-log /dev/nvme0n1"), "the grown text is there: " + s117.s.codeSrc(onScreen));
    // a block with an open construct in it (a docstring, a block comment, a <script>) must end up IDENTICAL to
    // a single pass over the same text: the tail rule is what makes that true, and it is the rule that decides
    // which tokens are allowed to settle
    for (const [lang, fam, body] of [
      ["python", "py", "x = 1\n\"\"\"a docstring\nthat spans lines\"\"\"\ny = 2\n"],
      ["js", "js", "let a = 1;\n/* a comment\n   over lines */\nlet b = 2;\n"],
      ["html", "html", "<html><body>\n<script>\nconst q = 1;\n</script>\n</body></html>"],
    ]) {
      const mm = {role: "assistant", text: "```" + lang + "\n", reasoning: "", time: Date.now(), tools: []};
      const mel = s117.s.msgEl(mm, 0);
      const mbox = mel.querySelector(".st-bubble").children.find((c) => (c.className || "").includes("st-code"));
      const lines = body.split("\n");
      for (const line of lines) {                 // one line per frame; markdownBlocks drops the last newline,
        mm.text += line + "\n";                   // so the block ends holding exactly `body`
        s117.s.updateAssistant(mel, mm, true);
      }
      const mk = mbox.querySelector("code").querySelector(".hl-keep"), mt = mbox.querySelector("code").querySelector(".hl-tail");
      const grown = mk.children.map((c) => c._html || "").join("") + (mt._html || "");
      assert.strictEqual(grown, s117.s.hlRun(body, fam), `${lang}: grown token by token is not what one pass makes`);
    }
    // the head order the owner asked for: copy first, then the live controls, maximize on the far right
    const head = s117.s.codeBlock("html", "<!doctype html>", true);
    const order = ["data-code-copy", "data-code-reload", "data-code-mode", "data-code-split", "data-code-full"]
      .map((a) => head.indexOf(a));
    assert.ok(order.every((n, i) => n > 0 && (i === 0 || n > order[i - 1])), "copy, reload, code, split, full: " + order);
    assert.ok(head.includes('data-code-full aria-label="Full screen"'), "the far-right button starts as full screen");
    // and it becomes Minimize with an inward arrow when you are full
    const cm2 = {role: "assistant", text: "```html\n<!doctype html><body>x</body>\n```", reasoning: "", time: Date.now(), tools: []};
    const cel2 = s117.s.msgEl(cm2, 0);
    const box2 = cel2.querySelector(".st-bubble").children.find((c) => (c.className || "").includes("st-code"));
    const fb = {className: "", dataset: {codeFull: ""}, setAttribute(k, v) { this[k] = v; }, innerHTML: ""};
    fb.closest = (q) => (q === "[data-code-full]" ? fb : (q === ".st-code" ? box2 : null));
    const click2 = (b) => s117.s.el("chat")._l["click"]({target: b, ctrlKey: false, metaKey: false, shiftKey: false});
    click2(fb);
    assert.ok(box2.className.includes("st-code--full"), "full");
    assert.strictEqual(fb["aria-label"], "Exit full screen", "the button now says exit: " + fb["aria-label"]);
    assert.ok(fb.innerHTML.includes("M6.5 6.5L17.5 17.5"), "with an X: " + fb.innerHTML);
    click2(fb);
    assert.ok(!box2.className.includes("st-code--full"), "and it comes back down");
    assert.strictEqual(fb["aria-label"], "Full screen");
    assert.ok(fb.innerHTML.includes("M9 4.5H4.5V9"), "back to the corner brackets");
    done.push("code-grow: a growing code block keeps its settled tokens on screen and rewrites only the tail " +
              "(one <code> assignment for five frames, and the settled span never reassigned), keep+tail is " +
              "byte-identical to one pass over the block, and the head is copy / Code / Split / Max-Min");
  }

  // 118. the sidebar order belongs to the moment you send, not to the moment the model answers. saveChat ran
  //      at every milestone of a turn and stamped c.time each time, so two running chats leapfrogged over each
  //      other several times a turn (the owner, 2026-11-22).
  {
    const rel = [];
    const s118 = run({fetch: async (u, opt) => {
        if (u.startsWith("metrics")) return {ok: true, json: async () => ({lite: true, live: {state: "generating", queued: 0, tok_s: 9}})};
        if (u === "health") return {ok: true, json: async () => ({model: "m", max_context: 4096, loaded: true})};
        if (u === "v1/chat/completions")
          return {ok: true, body: {getReader: () => ({read: () => new Promise((res) => {
            rel.push(() => res({value: undefined, done: true})); })})}};
        return {ok: true, json: async () => ({})};
      }}, {"strata.chatId": JSON.stringify("qa"), "strata.history": "true"},
      {qa: {id: "qa", title: "chat A", time: Date.now() - 100000, messages: []},
       qb: {id: "qb", title: "chat B", time: Date.now(), messages: []}});
    await wait();
    const order = () => s118.s.el("sidebar-list").children
      .filter((c) => (c.className || "").split(/\s+/).includes("chat-item")).map((c) => c.dataset.id);
    const chats = () => ({a: s118.s.chats.find((c) => c.id === "qa"), b: s118.s.chats.find((c) => c.id === "qb")});
    assert.deepStrictEqual(order(), ["qb", "qa"], "B is on top: it was the last one sent to");

    s118.s.el("input").value = "a question in A";
    const p = s118.s.send();
    await wait(); await wait();
    const t = chats().a.time;
    assert.ok(t > chats().b.time, "sending in A moved A to the top");
    assert.deepStrictEqual(order(), ["qa", "qb"], "and the list shows it there");

    // a milestone write during the turn must not stamp, and must not reorder anything.  Date.now is moved
    // forward deliberately: comparing two real stamps could pass inside the same millisecond, and that is
    // exactly the control that failed to bite when this was written.
    const real = Date.now;
    Date.now = () => t + 5000;
    s118.s.saveChat(chats().a);
    s118.s.saveChat(chats().a);
    Date.now = real;
    assert.strictEqual(chats().a.time, t, "saveChat no longer stamps the time");
    assert.deepStrictEqual(order(), ["qa", "qb"], "so two chats cannot leapfrog mid-turn");
    // and the end of the turn does not move it either
    rel.forEach((f) => f());
    await p; for (let i = 0; i < 4; i++) await wait();
    assert.strictEqual(chats().a.time, t, "the answer arriving changed nothing in the list");
    assert.deepStrictEqual(order(), ["qa", "qb"], "A stays on top until you send somewhere else");
    done.push("sidebar-order-on-send: the chat's time is stamped when you send, not at the milestones, so two " +
              "running chats stop leapfrogging over each other in the list");
  }

  // 119. stop belongs to the chat you are looking at, and "stopped" means stopped: the abort plus the posts
  //      waiting behind it, never another conversation's (the owner, 2026-11-22).
  {
    const rel = [];
    const s119 = run({fetch: async (u) => {
        if (u.startsWith("metrics")) return {ok: true, json: async () => ({lite: true, live: {state: "generating", queued: 0, tok_s: 9}})};
        if (u === "health") return {ok: true, json: async () => ({model: "m", max_context: 4096, loaded: true})};
        if (u === "v1/chat/completions")
          return {ok: true, body: {getReader: () => ({read: () => new Promise((res) => {
            rel.push(() => res({value: undefined, done: true})); })})}};
        return {ok: true, json: async () => ({})};
      }}, {"strata.chatId": JSON.stringify("qa"), "strata.history": "true"},
      {qa: {id: "qa", title: "A", time: Date.now(), messages: [{id: "a1", role: "user", text: "hi", time: Date.now()}]},
       qb: {id: "qb", title: "B", time: Date.now() - 5000, messages: [{id: "b1", role: "user", text: "yo", time: Date.now() - 5000}]}});
    await wait();
    const C = (id) => s119.s.chats.find((c) => c.id === id);

    // never await send() while the stream is held: the turn's promise resolves only when the reader ends, the
    // event loop empties, and node exits 0 printing nothing (the silent harness failure LESSONS.md warns of).
    s119.s.el("input").value = "one in A"; s119.s.send(); await wait(); await wait();
    s119.s.el("input").value = "two in A"; s119.s.send(); await wait(); await wait();   // queues behind A's turn
    s119.s.openChat("qb"); await wait();
    s119.s.el("input").value = "one in B"; s119.s.send(); await wait(); await wait();
    assert.strictEqual(s119.s.turns.length, 2, "A and B are both answering");
    assert.ok(!C("qa").queue.every((q) => q.held), "A has a post waiting behind its turn");

    s119.s.openChat("qa"); await wait();
    assert.strictEqual(s119.s.el("stop-btn").hidden, false, "Stop shows for the chat you are looking at");
    s119.s.el("stop-btn").onclick();
    const turnA = s119.s.turns.find((t) => t.chatId === "qa");
    const turnB = s119.s.turns.find((t) => t.chatId === "qb");
    assert.ok(turnA.controller.signal.aborted, "A's turn was aborted");
    assert.ok(!turnB.controller.signal.aborted, "B's turn was not");
    assert.ok(C("qa").queue.every((q) => q.held), "and A's queued post is held, so stopping A stops A");
    assert.ok(C("qa").queue.length === 1, "held, not thrown away - the text is still there for a Send click");

    // a chat with nothing running and nothing pending shows no Stop at all
    rel.forEach((f) => f());
    for (let i = 0; i < 8; i++) await wait();
    s119.s.openChat("qa"); await wait();
    assert.strictEqual(s119.s.el("stop-btn").hidden, true, "no turn and no pending post: no Stop button");
    // but a chat that is only holding queued posts still gets a Stop, because there is something to stop
    s119.s.queuePush(C("qa"), {text: "later", images: [], files: []});
    s119.s.setBusy();
    assert.strictEqual(s119.s.el("stop-btn").hidden, false, "a pending queue alone shows Stop");
    s119.s.el("stop-btn").onclick();
    assert.ok(C("qa").queue.every((q) => q.held), "and pressing it holds that queue with nothing running");
    done.push("stop-current-chat: Stop aborts the open chat's turn and holds the posts waiting behind it, leaves another chat's turn and queue alone, and shows when there is a queue to stop even with nothing running");
  }

  // 120. a turn whose server went away ends instead of hanging that chat forever (the owner's report,
  //      2026-11-28: the server was closed, the server restarted, the tab was never reloaded, and Submit did
  //      nothing).  The dead turn stayed in `turns` - its reader waits on a connection nobody will write to
  //      again - so send() queued every later post behind a turn that could not end.  Three failed polls now
  //      end it and the queue moves up; when the port answers again the tab re-reads /health, because the
  //      server that came back can be a different model, a different context, or vision on/off.
  {
    let down = false, healthReads = 0;
    const pend = [];                                  // the reads this stub has left unanswered
    const abortErr = () => Object.assign(new Error("The operation was aborted."), {name: "AbortError"});
    const dd = run({fetch: async (u) => {
        if (u.startsWith("metrics")) {
          if (down) throw new TypeError("Failed to fetch");
          return {ok: true, json: async () => ({lite: true, live: {state: "generating", queued: 0}})};
        }
        if (u === "health") { healthReads++; return {ok: true, json: async () => ({model: "m", max_context: 4096, loaded: true, images: true})}; }
        if (u === "v1/chat/completions")
          return {ok: true, body: {getReader: () => ({read: () => new Promise((res, rej) => { pend.push({res, rej}); })})}};
        return {ok: true, json: async () => ({})};
      }}, {"strata.chatId": JSON.stringify("qa")},
      {qa: {id: "qa", title: "A", time: Date.now(), messages: [{id: "a1", role: "user", text: "hi", time: Date.now()}]}});
    await wait();
    const A = () => dd.s.chats.find((c) => c.id === "qa");
    dd.s.el("input").value = "one"; dd.s.send(); await wait(); await wait();
    dd.s.el("input").value = "two"; dd.s.send(); await wait();
    assert.strictEqual(dd.s.turns.length, 1, "one turn running");
    assert.strictEqual(A().queue.length, 1, "the second post waits behind it");
    const t1 = dd.s.turns[0];
    down = true;
    for (let i = 0; i < 3; i++) { await dd.s.poll(); await wait(); }        // the polls notice the port is gone
    assert.ok(/the server stopped answering/.test(t1.lost || ""), "the polls gave the dead turn up with a reason");
    assert.ok(t1.controller.signal.aborted, "and aborted its fetch");
    pend.shift().rej(abortErr());                     // what a browser does to a read pending on an aborted fetch
    for (let i = 0; i < 4; i++) await wait();
    const asst = A().messages.filter((m) => m.role === "assistant");
    assert.ok(/the server stopped answering/.test(asst[0].error || ""), "the turn ends in the chat with that reason");
    assert.ok(!asst[0].stopped, "it is not marked stopped - the user never pressed Stop");
    assert.strictEqual(A().queue.length, 0, "the post that was queued behind it went");
    assert.strictEqual(dd.s.turns.length, 1, "and it is now the running turn - the chat is not stuck");
    if (pend[0]) pend[0].res({value: undefined, done: true});
    for (let i = 0; i < 4; i++) await wait();
    down = false;
    const before = healthReads;
    await dd.s.poll(); for (let i = 0; i < 3; i++) await wait();
    assert.ok(healthReads > before, "the tab re-read /health once the server answered again");
    done.push("server-went-away: three failed polls end the turns that were talking to the dead server and move the queue up, and the tab re-reads /health when the port answers again");
  }

  // 121. a stream that goes completely silent ends the turn.  A healthy stream is never quiet - the server
  //      sends a keep-alive every QUEUE_BEAT_S/KEEPALIVE_S = 10 s while a request waits its turn and while a
  //      tool argument is held back, and tokens in between - so TURN_QUIET_S with no byte at all is a dead
  //      connection, and reader.read() would otherwise wait forever with the chat's queue behind it.  A tool
  //      the server is running is the one silence that is normal, so the timer re-arms instead of giving up.
  {
    const pend = [];
    const q = run({fetch: async (u) => (u === "v1/chat/completions"
        ? {ok: true, body: {getReader: () => ({read: () => new Promise((res, rej) => { pend.push({res, rej}); })})}}
        : {ok: true, json: async () => ({lite: true, live: {}})})}, {});
    await wait();
    q.s.el("input").value = "go"; q.s.send(); await wait(); await wait();
    const armed = () => q.timers.filter((t) => t.f && t.ms === q.s.TURN_QUIET_S * 1000);
    assert.strictEqual(armed().length, 1, "the open stream armed one quiet timer");
    const t = q.s.turns[0];
    t.msg.tools = [{name: "a tool", state: "running"}];
    armed()[0].f();                                   // quiet, but the server is running a tool
    assert.ok(!t.controller.signal.aborted, "a tool the server is running is not a dead connection");
    assert.strictEqual(armed().length, 1, "the timer was re-armed rather than left to fire");
    t.msg.tools = [{name: "a tool", state: "done"}];
    armed()[0].f();                                   // quiet now, with nothing in flight
    assert.ok(/said nothing/.test(t.lost || ""), "so the silence gives the turn up, with a reason");
    assert.ok(t.controller.signal.aborted, "and aborts its fetch");
    pend.shift().rej(Object.assign(new Error("The operation was aborted."), {name: "AbortError"}));
    for (let i = 0; i < 4; i++) await wait();
    assert.strictEqual(q.s.turns.length, 0, "the turn is over, not waiting forever");
    const last = q.s.messages[q.s.messages.length - 1];
    assert.ok(/said nothing/.test(last.error || ""), "and the chat can see what happened");
    assert.ok(!last.stopped, "not marked stopped - the user never pressed Stop");
    done.push("quiet-stream: 60 s of total silence ends the turn with a reason instead of hanging the chat's queue; a tool the server is running only re-arms the timer");
  }

  // 122. anything the clipboard carries as a FILE becomes an attachment (the owner: copy/paste loses
  //      attachments).  The paste handler took image/* only, and only while health.images happened to be true
  //      - so a text file copied from the file manager did nothing at all, and a picture did nothing at all in
  //      a tab whose health had gone stale, with no word about either.
  {
    const pv = run({fetch: async (u) => (u === "health"
        ? {ok: true, json: async () => ({model: "m", max_context: 4096, loaded: true, images: false})}
        : {ok: true, json: async () => ({})})}, {});
    await wait();
    let prevented = 0;
    const ev = (files) => ({clipboardData: {files}, preventDefault: () => { prevented++; }});
    pv.s.el("input")._l.paste(ev([{name: "notes.txt", type: "text/plain", size: 12, text: "the file body"}]));
    await wait();
    assert.strictEqual(pv.s.attachments.length, 1, "a text file pasted from the file manager attaches");
    assert.strictEqual(pv.s.attachments[0].kind, "file", "as a file");
    assert.strictEqual(pv.s.attachments[0].text, "the file body", "with its contents");
    assert.strictEqual(prevented, 1, "and it is an attachment, not pasted text");
    pv.s.el("input")._l.paste(ev([{name: "shot.png", type: "image/png", size: 40}]));
    const titles = pv.s.el("toasts").children.map((x) => (x.querySelector(".st-toast__title").textContent || ""));
    assert.ok(titles.some((x) => x.includes("Pictures are off")),
              "a picture this model cannot take says so instead of vanishing silently");
    done.push("paste-attachments: every clipboard file goes through addFiles (text files attach; a refused picture says why)");
  }

  // 123. copying a user post copies what the model saw: its text AND the contents of the files attached to it
  //      (fileBlock is what put them in the prompt), so a copy and a paste of that post carries the attachment.
  //      A picture cannot ride in plain text, and the toast says that instead of letting the paste come back short.
  {
    const cp = run({}, {});
    await wait();
    const um = {id: "u123", role: "user", text: "look at this", time: Date.now(),
                images: [{name: "shot.png", url: "data:image/png;base64,AAA"}],
                files: [{name: "notes.txt", text: "the file body"}]};
    cp.s.messages.push(um);
    const el = cp.s.msgEl(um, 0); cp.s.el("chat").appendChild(el);
    const btn = el.querySelector("[data-msg-copy]");
    cp.s.el("chat")._l["click"]({target: {closest: (s) => s === "[data-msg-copy]" ? btn : (s === ".st-msg" ? el : null)}});
    await wait();
    assert.ok(cp.copied.some((x) => x.includes("look at this") && x.includes("File: notes.txt") && x.includes("the file body")),
              "the clipboard gets the post's text and its attached file");
    const tt = cp.s.el("toasts").children.map((x) => (x.querySelector(".st-toast__title").textContent || ""));
    assert.ok(tt.some((x) => x.includes("picture") && x.includes("cannot go in text")), "and says the picture is not in it");
    done.push("copy-user-post: a user post copies as the model saw it (text + attached files), naming the picture it cannot carry");
  }

  // 124. the tool-name aliases (todo #mcp-tool-alias): the box is filled from the config, a pair that points at
  //      nothing reads as broken, and Save writes the whole list once - not as you type.  A pair the reader has
  //      typed must survive the 10 s poll of /mcp, which is the trap every other text field in this page has hit.
  {
    let aliasCfg = {"easyMCP__fs_run_cmd": "easyCMP__run_cmd", "gone__x": "gone__y"};
    const posts124 = [];
    // the fixture mirrors what GET /mcp does: "aliases" comes from the running hub, so a pair is ok only while
    // its target is a tool the hub can route to, and it moves when the file is written
    const as124 = () => ({servers: [{name: "easyCMP", transport: "stdio", status: "ready", error: null, info: {},
        tools: [{name: "easyCMP__run_cmd", tool: "run_cmd", enabled: true, description: ""}]}], tools: 1,
        aliases: Object.entries(aliasCfg).map(([a, t]) => ({alias: a, target: t, ok: t === "easyCMP__run_cmd",
                                                            name: t === "easyCMP__run_cmd" ? t : null})),
        configured: {}, configured_aliases: aliasCfg});
    const s124 = run({fetch: async (url, opts) => {
      if (String(url).split("?")[0] === "mcp" && opts && opts.method === "POST") {
        posts124.push(JSON.parse(opts.body));
        if (opts.body.includes("mcp_aliases")) aliasCfg = JSON.parse(opts.body).mcp_aliases;
        return {ok: true, json: async () => ({changed: ["gone__x -> easyCMP__run_cmd"]})};
      }
      return {ok: true, json: async () => as124()};
    }}, {});
    await wait();
    await s124.s.loadMcp();
    const box124 = s124.s.el("mcp-alias-box");
    assert.strictEqual(box124.value, "easyMCP__fs_run_cmd = easyCMP__run_cmd\ngone__x = gone__y",
                       "the box opens with the pairs the file has, one per line");
    assert.strictEqual(s124.s.el("mcp-alias-save").disabled, true, "nothing typed, so Save is greyed");
    const rows124 = s124.s.el("mcp-alias-list")._html || "";
    assert.ok(/>easyMCP__fs_run_cmd → easyCMP__run_cmd</.test(rows124),
              "a saved pair that reaches a tool is shown plain: " + rows124);
    assert.ok(!/class="mcp-alias__row dead"[^>]*>easyMCP__fs_run_cmd/.test(rows124),
              "and carries no dead mark: " + rows124);
    assert.ok(/class="mcp-alias__row dead" title="there is no tool named gone__y to reach">gone__x/.test(rows124),
              "while a saved pair with no tool behind it reads as off and says why: " + rows124);
    assert.strictEqual(s124.s.el("mcp-alias-sum").textContent, "2 pairs · 1 with no tool behind it",
                       "the count names the broken one: " + s124.s.el("mcp-alias-sum").textContent);
    assert.deepStrictEqual(s124.s.aliasPairs("  # comment\nno equals here\nrun_cmd = easyCMP__run_cmd\n\n"),
                           {run_cmd: "easyCMP__run_cmd"}, "a line without = is not a pair, and blanks are skipped");
    // retarget the dead pair: the box is the reader's now, and a poll must not overwrite it mid-line
    box124.value = "easyMCP__fs_run_cmd = easyCMP__run_cmd\ngone__x = easyCMP__run_cmd";
    box124._l.input({target: box124});
    assert.strictEqual(s124.s.el("mcp-alias-save").disabled, false, "Save woke up: the box differs from the file");
    // a pair that is typed but not saved yet is NOT "broken" - its target is a real tool, and the hub simply has
    // no record of a pair the file does not have yet.  Saying so would be a lie about the tool.
    assert.strictEqual(s124.s.el("mcp-alias-sum").textContent, "2 pairs",
                       "no broken-pair count for an unsaved pair: " + s124.s.el("mcp-alias-sum").textContent);
    assert.ok(!/class="mcp-alias__row dead"/.test(s124.s.el("mcp-alias-list")._html || ""),
              "and no dead mark on it either");
    await s124.s.loadMcp();                                  // the 10 s poll lands while they type
    assert.strictEqual(box124.value, "easyMCP__fs_run_cmd = easyCMP__run_cmd\ngone__x = easyCMP__run_cmd",
                       "the poll did not eat what they typed");
    await s124.s.mcpAliasSave();
    assert.deepStrictEqual(posts124, [{mcp_aliases: {easyMCP__fs_run_cmd: "easyCMP__run_cmd",
                                                     gone__x: "easyCMP__run_cmd"}}],
                           "one write, the whole list, on Save only");
    assert.strictEqual(s124.s.el("mcp-alias-save").disabled, true, "and it goes grey again once saved");
    const rows124b = s124.s.el("mcp-alias-list")._html || "";
    assert.ok(/class="mcp-alias__row">gone__x → easyCMP__run_cmd</.test(rows124b),
              "and the retargeted pair is live now, with no restart: " + rows124b);
    assert.strictEqual(s124.s.el("mcp-alias-sum").textContent, "2 pairs",
                       "the broken-pair count went away on its own: " + s124.s.el("mcp-alias-sum").textContent);
    // a refused write keeps the box: the bad line has to be fixable
    const s124b = run({fetch: async () => ({ok: false, json: async () => ({error: {message: "an alias cannot have a space in it"}})})}, {});
    await wait();
    await s124b.s.loadMcp();
    const box124b = s124b.s.el("mcp-alias-box");
    box124b.value = "bad name = easyCMP__run_cmd";
    box124b._l.input({target: box124b});
    await s124b.s.mcpAliasSave();
    assert.strictEqual(box124b.value, "bad name = easyCMP__run_cmd", "the line they have to fix is still there");
    assert.strictEqual(s124b.s.el("mcp-alias-save").disabled, false, "and Save is still offering to try again");
    done.push("mcp-tool-alias: the box shows the config's pairs and survives a poll while you type, a pair with " +
              "no tool behind it reads as off, Save writes the whole list once, and a refused write keeps the line");
  }

  // 125. the tool block of an aliased call (todo #mcp-tool-alias): it names the tool that ANSWERED, and the name
  //      the model wrote is one hover away.  The server keeps both in the event on purpose - the block has to
  //      replay under the written name or the prompt prefix breaks at that round (serve/test_mcp.py pins that).
  {
    const s125 = run({}, {});
    await wait();
    const m = {role: "assistant", text: "", reasoning: "", tools: []};
    s125.s.onTool(m, {event: "call", id: "c1", name: "easyMCP__fs_run_cmd", server: "easyCMP", tool: "run_cmd",
                      arguments: {cmd: "ls"}, round: 1, alias: "easyMCP__fs_run_cmd"});
    s125.s.onTool(m, {event: "result", id: "c1", ok: true, text: "file1", chars: 5, truncated: false, ms: 12});
    const html125 = s125.s.toolHtml(m.tools[0], 0, m, false);
    assert.ok(/class="tool-call__name"[^>]*title="easyMCP__fs_run_cmd \(an alias for run_cmd\)"/.test(html125),
              "the summary names the tool that ran, and says the written name was an alias: " + html125.slice(0, 260));
    assert.ok(/>run_cmd</.test(html125), "the visible label is the real tool, not the typo: " + html125.slice(0, 260));
    // a plain call is byte-identical to what it was: no "(an alias for ...)" clause, no extra tooltip
    const p = {id: "c2", name: "files__read", tool: "read", server: "files", arguments: {}, state: "done", round: 1};
    assert.ok(/class="tool-call__name" title="files__read"/.test(s125.s.toolHtml(p, 0, m, false)),
              "a call that routed is unchanged: " + s125.s.toolHtml(p, 0, m, false).slice(0, 220));
    // and toolSync (the in-place repaint) has to agree with toolHtml, or the title flips between the two paths
    const det = {attrs: {}, dataset: {}, children: [], open: false,
                 querySelector: (sel) => det._q[sel], _q: {},
                 setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; }};
    det._q = {".tool-call__name": {textContent: "", attrs: {},
                                   setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; }},
              ".tool-call__server": {textContent: ""}, ".tool-call__preview": {textContent: ""},
              ".st-badge": {className: "", textContent: ""}, ".tool-call__ms": {textContent: ""},
              ".st-collapse__body": {innerHTML: ""}};
    s125.s.toolSync(det, m.tools[0], m, 0, false);
    assert.strictEqual(det._q[".tool-call__name"].attrs.title,
                       "easyMCP__fs_run_cmd (an alias for run_cmd)",
                       "the live repaint writes the same title the markup does");
    done.push("mcp-tool-alias-block: an aliased call is labelled with the tool that answered, names the written " +
              "name in its tooltip, and leaves a call that routed byte-identical");
  }


  // 126. a failed turn keeps what it produced, and the conversation stays resumable (the owner, 2026-11-28:
  //      "the error message replaces all of the messages... now the conversation is no longer resumable, even
  //      if I delete the error message").  Four things, all driven through one real stream that dies:
  //      the thinking, the tool call and the half-written answer stay on screen; the reason is its own block
  //      under the bubble with one way out; a turn that delivered nothing at all never goes back to the model,
  //      so the prompt is exactly what it was before the attempt; and one message that cannot be drawn does
  //      not blank the rest of the chat.
  {
    const ev = (o) => "data: " + JSON.stringify(o) + "\n\n";
    const dying = new TextEncoder().encode(
      ev({choices: [{delta: {reasoning_content: "let me open the picture"}}]}) +
      ev({strata_mcp: {event: "call", id: "c1", name: "files__read", tool: "read", server: "files",
                       arguments: {path: "shot.png"}, round: 1}}) +
      ev({strata_mcp: {event: "result", id: "c1", ok: true, text: "a result", chars: 8, truncated: false, ms: 12}}) +
      ev({choices: [{delta: {content: "Here is what I see so far"}}]}) +
      ev({error: {message: "the image could not be read: the vision encoder stopped"}}));
    let sent = [];
    const dead = run({fetch: async (u, o) => {
        if (u === "v1/chat/completions") {
          sent.push(JSON.parse(o.body).messages);
          return {ok: true, body: {getReader: () => ({read: async () => ({value: dying, done: false})})}};
        }
        if (u === "health") return {ok: true, json: async () => ({model: "m", max_context: 4096, loaded: true, images: true})};
        return {ok: true, json: async () => ({lite: true, live: {}})};
      }}, {});
    await wait(); await wait();
    dead.s.messages.push({id: "u0", role: "user", text: "an earlier question", time: 1});
    dead.s.messages.push({id: "a0", role: "assistant", text: "an earlier answer", time: 2});
    dead.s.el("input").value = "look at this picture";
    dead.s.send();
    for (let i = 0; i < 8; i++) await wait();

    const row = dead.s.el("chat").children[dead.s.messages.length - 1];
    const m = dead.s.messages[dead.s.messages.length - 1];
    assert.strictEqual(dead.s.messages.length, 4, "the failed turn is one more row in the chat, not a replacement for it");
    assert.ok(/the vision encoder stopped/.test(m.error || ""), "the reason is recorded");
    assert.strictEqual(m.text, "Here is what I see so far", "the half-written answer is still in the message");
    // the bubble still holds the turn's parts; the error is a block of its own under it
    const bubble = row.querySelector(".st-bubble");
    assert.deepStrictEqual(bubble.children.map((k) => k.className.trim()),
                           ["st-collapse think", "st-collapse tool-call", ""],
                           "the thinking block and the tool call survive the error, with the text after them");
    assert.strictEqual(bubble.children[2]._html, "<p>Here is what I see so far</p>", "and the answer is in it");
    assert.ok(!/msg-error/.test(bubble._html || ""), "and the bubble is not rebuilt as the error");
    const box = row.querySelector(".msg-error");
    assert.strictEqual(box.hidden, false, "the reason is shown in the row");
    assert.strictEqual(box.querySelector(".msg-error__text").textContent,
                       "the image could not be read: the vision encoder stopped", "in the server's own words");
    // the turn that delivered nothing is not sent back: the prompt is what it was before the attempt, with the
    // new question on the end - so the conversation resumes whether or not the reader deletes the error row
    const first = sent[0];
    dead.s.el("input").value = "and now?"; dead.s.send();
    for (let i = 0; i < 4; i++) await wait();
    const asked = sent[sent.length - 1];
    assert.deepStrictEqual(asked.slice(0, first.length), first,
                           "the retry sends the history back exactly as it was before the failure - the failed " +
                           "turn added nothing the engine would have to re-read");
    assert.strictEqual(asked[asked.length - 1].content, "and now?", "and the new question is on the end");
    assert.ok(!asked.some((x) => x.role === "assistant" && !x.content && !x.tool_calls),
              "the failed turn adds no empty assistant message: what it produced replays, what it did not is gone");
    // Try again: the failed answer goes, the question stays, and the same request is made once more
    const s2 = run({fetch: async (u, o) => {
        if (u === "v1/chat/completions") {
          sent.push(JSON.parse(o.body).messages);
          return {ok: true, body: {getReader: () => ({read: async () => ({value: new TextEncoder().encode(
            ev({error: {message: "the engine stopped"}})) + "data: [DONE]\n\n", done: true})})}};
        }
        return {ok: true, json: async () => ({lite: true, live: {}})};
      }}, {});
    await wait(); await wait();
    s2.s.messages.push({id: "u9", role: "user", text: "the question", time: 1});
    s2.s.messages.push({id: "a9", role: "assistant", text: "", error: "the engine stopped", time: 2});
    const el9 = s2.s.msgEl(s2.s.messages[1], 1);
    s2.s.el("chat").appendChild(el9);
    const retry = el9.querySelector(".msg-error") && el9._html.includes("data-msg-retry");
    assert.ok(retry, "the failed row offers Try again");
    // the click, not the function: a control nobody wired up is not a way out (LESSONS.md, run the negative control)
    const btn9 = {closest: (sel) => (sel === ".st-msg" ? el9 : null)};
    s2.s.el("chat")._l["click"]({target: {closest: (sel) => (sel === "[data-msg-retry]" ? btn9 : null)}});
    for (let i = 0; i < 6; i++) await wait();
    assert.ok(!s2.s.messages.some((x) => x.id === "a9"),
              "the click on Try again removed the failed answer - by id, so this fails when the control is not wired");
    assert.strictEqual(s2.s.messages.length, 2, "the question, plus the new turn's message");
    assert.strictEqual(s2.s.messages[0].text, "the question", "the question is the same one");
    // a turn that produced nothing at all is invisible to the model: keeping the row and deleting it give the
    // same prompt, which is the half of the report that deleting the error message did not fix
    const withRow = JSON.stringify(s2.s.apiMessages());
    s2.s.messages.push({id: "a8", role: "assistant", text: "", reasoning: "", error: "the engine stopped", time: 3});
    assert.strictEqual(JSON.stringify(s2.s.apiMessages()), withRow,
                       "an empty failed turn is not sent back at all - the prompt is exactly what it was");
    assert.strictEqual(s2.s.turns.length, 0, "the retry's turn ended - the chat is not stuck behind it");
    // One message that cannot be drawn must not take the rest of the chat with it: renderChat used to call
    // msgEl() bare, so a throw anywhere inside it left every later row undrawn - a chat that went blank from
    // that message on and blanked again on every redraw.
    const s3 = run({}, {});
    await wait(); await wait();
    const bad = {id: "ab", role: "assistant", text: "the answer you should still see", time: 2,
                 get md() { throw new Error("a record this page cannot read"); }};
    s3.s.messages.push({id: "ug", role: "user", text: "good one", time: 1});
    s3.s.messages.push(bad);
    s3.s.messages.push({id: "ug2", role: "user", text: "the one after it", time: 3});
    s3.s.renderChat();
    const rows3 = s3.s.el("chat").children;
    assert.strictEqual(rows3.length, 3, "every row is there: the bad one is a row, not a hole");
    const shown = (r) => { const b = r.querySelector(".st-bubble"); return (b.textContent || "") + (b._html || ""); };
    assert.ok(/good one/.test(shown(rows3[0])), "the one before it");
    assert.ok(/the one after it/.test(shown(rows3[2])), "and the one after it, which used to vanish");
    assert.strictEqual(rows3[1].dataset.i, 1, "the failed row keeps its index, so a click still means the right message");
    assert.ok(/could not be drawn/.test((rows3[1].querySelector(".msg-error__text").textContent || "")),
              "and says what happened instead of vanishing");
    // the same guard on the in-place repaint: a turn whose parts throw cannot leave the chat half-drawn
    assert.strictEqual(dead.s.emptyTurn({role: "assistant", text: "", reasoning: "", tools: []}), true,
                       "a turn that produced nothing is recognised as one");
    assert.strictEqual(dead.s.emptyTurn({role: "assistant", text: "x", reasoning: "", tools: []}), false,
                       "one that wrote something is not");
    done.push("error-not-replace-chat: a failed turn keeps its thinking, calls and half-written answer, names the " +
              "reason in its own block with Try again, sends nothing back to the model for a turn that produced " +
              "nothing (so the conversation resumes with or without the row), and a message that cannot be drawn " +
              "does not blank the chat");
  }

  // 127. a save the browser refuses cannot strand a chat.  writeChat used to call db.transaction() bare, and a
  //      closed connection (another tab deleted the database, the page was evicted in the background) throws from
  //      that call rather than reporting through the request.  It happened inside startTurn's milestone write,
  //      before the fetch, so the throw escaped startTurn as an unhandled rejection with the turn left in `turns`
  //      - and send() queued every later message of that chat behind a turn that had already stopped existing.
  //      Deleting the message that showed the problem fixed nothing, because what blocked the chat was the stuck
  //      turn, not the message (the owner, 2026-11-28: "the conversation is no longer resumable").
  {
    const hooks = {deadDb: false};
    const ok = new TextEncoder().encode("data: " + JSON.stringify({choices: [{delta: {content: "an answer"}}]}) +
                                        "\n\ndata: [DONE]\n\n");
    let reads = 0;
    const stream = () => ({getReader: () => ({read: async () =>
      (reads++ ? {value: undefined, done: true} : {value: ok, done: false})})});
    const d = run({deadDb: true, fetch: async (u) => (u === "v1/chat/completions"
        ? {ok: true, body: stream()}
        : {ok: true, json: async () => ({lite: true, live: {}})})}, {});
    await wait(); await wait();
    d.s.el("input").value = "go"; d.s.send();
    for (let i = 0; i < 8; i++) await wait();
    assert.strictEqual(d.s.turns.length, 0, "the turn ended even though the save threw");
    const last = d.s.messages[d.s.messages.length - 1];
    assert.strictEqual(last.text, "an answer", "and the answer arrived");
    const tt = d.s.el("toasts").children.map((x) => ((x.querySelector(".st-toast__title").textContent || "") + " " +
                                                 (x.querySelector(".t-text").textContent || "")));
    assert.ok(tt.some((x) => /chat list not saved/i.test(x)), "the reader is told the chat was not written: " + tt);
    d.s.el("input").value = "again"; d.s.send();
    for (let i = 0; i < 8; i++) await wait();
    assert.strictEqual(d.s.messages.filter((m) => m.role === "user").length, 2,
                       "the chat still takes a second message - it is not stuck behind the first");
    // and the instrument: a page that fails quietly is undebuggable.  The owner's report said the whole chat went
    // blank, and nothing on that path throws a name anyone can read - so an uncaught error now reaches the
    // reader, once, instead of only the console.
    d.win._l["error"].forEach((f) => f({message: "the chat could not be read", filename: "app.js:1234"}));
    d.win._l["error"].forEach((f) => f({message: "the chat could not be read", filename: "app.js:1234"}));
    const names = d.s.el("toasts").children.map((x) => ((x.querySelector(".st-toast__title").textContent || "") +
                                                        " " + (x.querySelector(".t-text").textContent || "")));
    assert.ok(names.some((x) => /Something on the page failed/.test(x) && /the chat could not be read/.test(x) &&
                              /app\.js:1234/.test(x)), "the failure is named, with where: " + names);
    assert.strictEqual(names.filter((x) => /Something on the page failed/.test(x)).length, 1,
                       "and the same failure is reported once, not on every redraw");
    done.push("dead-store: a chat record the browser refuses to write ends the turn normally and leaves the chat usable");
  }

  console.log(done.map((d) => "ok - " + d).join("\n"));
  // The scoreboard for the port: how many page functions the tests still reach for that the page does not
  // have. It shrinks as features land, and at zero this harness means what it meant before the rewrite.
  if (missingPageFunctions.size) {
    console.log(`\npage functions not defined by the loaded scripts: ${missingPageFunctions.size}`);
    console.log("  " + [...missingPageFunctions].sort().join(", "));
    process.exitCode = 1;
  }
})();