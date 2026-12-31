// serve/web/chatstore.js - the saved chats, kept in this browser (IndexedDB, database "strata", store "chats", one record per
// chat). Ported from PR #1787 by Scotty-Hudson. A chat can be several megabytes and localStorage holds about 5 MB for the whole
// page, so the chats live here and only small keys (which chat is open, the settings) stay in localStorage. Nothing goes to the
// server: the server has no endpoint for chats and never sees a title.
//
// Where the browser will not keep it (a private window, a blocked or full store) the list lives in memory for the visit, and
// onProblem(kind) tells the page once: "memory" (no store), "quota" (full), "failed" (a write the browser refused).
"use strict";
(function (root) {
  function createChatStore({indexedDB: idb = root.indexedDB, onProblem = () => {}, onRemote = () => {}} = {}) {
    let db = null, told = false;
    const problem = (kind) => { if (!told) { told = true; onProblem(kind); } };

    // PORT (fork, todo #multi-tab-sync): two tabs are two apps over one IndexedDB, and every save writes the
    // WHOLE chat record - so the tab that saves last silently overwrites the other's work. This is the cheap
    // half of the fix: say what changed, and let the other tab re-read it before it writes. The stream itself
    // cannot be shared (an in-flight answer belongs to one tab's fetch and AbortController) - that is a
    // different item. The tombstone is the other half: without it, a tab still holding a chat that another tab
    // deleted writes it back on its next save.
    const TAB_ID = Math.random().toString(36).slice(2);
    const chan = (typeof root.BroadcastChannel === "function") ? new root.BroadcastChannel("strata") : null;
    // A BroadcastChannel keeps its process alive until it is closed - harmless in a browser tab, which is
    // alive anyway, and a hang in the node harnesses that load this file (serve/test_web_history.js). unref()
    // says "do not hold the event loop for me" where it exists; browsers have no such method and are unaffected.
    if (chan && typeof chan.unref === "function") chan.unref();
    const tombstones = new Map();
    const TOMBSTONE_MS = 10 * 60 * 1000;
    const tell = (kind, id, extra) => {
      if (!chan) return;
      try { chan.postMessage({kind, id, tab: TAB_ID, at: Date.now(), ...(extra || {})}); }
      catch (e) { /* a closed channel changes nothing */ }
    };
    const tombstoned = (id) => {
      const at = tombstones.get(id);
      if (!at) return false;
      if (Date.now() - at > TOMBSTONE_MS) { tombstones.delete(id); return false; }
      return true;
    };
    if (chan) chan.onmessage = (e) => {
      const m = (e && e.data) || {};
      if (m.tab === TAB_ID) return;                     // our own echo
      if (m.kind === "deleted") tombstones.set(m.id, m.at || Date.now());
      onRemote(m);
    };

    function open() {
      return new Promise((resolve) => {
        let r;
        try { r = idb.open("strata", 1); } catch (e) { resolve(null); return; }       // private mode: memory only
        r.onupgradeneeded = () => {
          const d = r.result;
          if (!d.objectStoreNames.contains("chats")) d.createObjectStore("chats", {keyPath: "id"});
        };
        // a database already at version 1 does not run onupgradeneeded, so the store may not be there
        r.onsuccess = () => resolve(r.result.objectStoreNames.contains("chats") ? r.result : null);
        r.onerror = () => resolve(null);
        r.onblocked = () => resolve(null);          // another tab holds an older version of the database
      });
    }
    // true when the store is there; false: memory only (and the page has been told)
    async function start() {
      db = await open();
      if (!db) problem("memory");
      return !!db;
    }
    // Three answers, not one: the array when the store answered, [] when the store is genuinely empty, and
    // null when the read FAILED. Those are different facts, and the page read the third as the second: one
    // record whose payload file is gone aborts the whole batch (Chromium answers NotReadableError, "Data lost
    // due to missing file"), the page saw an empty list, ran the one-time migration off localStorage, and drew
    // a single blank row over sixty intact chats (the owner, 2026-12-31: "every time I reload, my chats
    // disappear"). A store that cannot be read must never look like a store with nothing in it.
    function all() {
      return new Promise((resolve) => {
        if (!db) { resolve([]); return; }              // no store at all: the memory list, exactly as before
        // the result is on the request, not on the store: reading it at oncomplete gives nothing
        let req;
        // A browser can close the connection under the page - another tab deleted the database, this tab was
        // evicted and restored - and transaction() then THROWS. A page that cannot read its chat list should
        // say so once and carry on, not fail to start at all.
        try { req = db.transaction("chats", "readonly").objectStore("chats").getAll(); }
        catch (e) { problem("failed"); resolve(null); return; }
        req.onsuccess = () => resolve(req.result || []);
        // deliberately NOT problem() here: it warns once a visit (the `told` flag), and the write that follows a
        // read failure has the better message. The page reports a failed read itself, where it knows what the
        // salvage read found - see openChats (chats-ui.js).
        req.onerror = () => resolve(null);
        req.transaction.onabort = () => resolve(null);    // an aborted read fires abort, not error: do not hang,
                                                          // and do not report an unreadable store as an empty one
      });
    }
    // The batch read died with one poisoned record in it: ask for the keys, then read each record in a
    // transaction of its own, so the one conversation the browser cannot deserialize costs that conversation
    // and not every other one. Measured on the owner's store on 2026-12-31: getAll() aborted, and 59 of 60
    // records came back one at a time.
    function allPerKey() {
      return new Promise((resolve) => {
        if (!db) { resolve({chats: [], unreadable: []}); return; }
        let req, t;
        try { t = db.transaction("chats", "readonly"); req = t.objectStore("chats").getAllKeys(); }
        catch (e) { resolve({chats: [], unreadable: [], failed: true}); return; }
        req.onsuccess = () => each(req.result || []);
        req.onerror = () => resolve({chats: [], unreadable: [], failed: true});
        t.onabort = () => resolve({chats: [], unreadable: [], failed: true});
        async function each(keys) {
          const chats = [], unreadable = [];
          for (const key of keys) {
            const rec = await new Promise((done) => {
              let t2, r2;
              try { t2 = db.transaction("chats", "readonly"); r2 = t2.objectStore("chats").get(key); }
              catch (e) { done(undefined); return; }                 // the connection closed under us
              r2.onsuccess = () => done(r2.result);
              r2.onerror = () => done(undefined);
              t2.onabort = () => done(undefined);                    // this record is the poisoned one
            });
            if (rec === undefined || rec === null) unreadable.push(key); else chats.push(rec);
          }
          resolve({chats, unreadable});
        }
      });
    }
    // one record read, for the other tab's re-read before a write
    function get(id) {
      return new Promise((resolve) => {
        if (!db) { resolve(null); return; }
        let req, t;
        try { t = db.transaction("chats", "readonly"); req = t.objectStore("chats").get(id); }
        catch (e) { resolve(null); return; }              // the connection is closed: nothing to read
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
        t.onabort = () => resolve(null);
      });
    }
    // a request that fails because the storage is full aborts the transaction, so it fires abort rather than error
    function watch(t) {
      const warn = () => problem(t.error && t.error.name === "QuotaExceededError" ? "quota" : "failed");
      t.onerror = warn; t.onabort = warn;
    }
    function put(chat, restored) {                        // one record per chat: not the whole list for one message
      if (!db) return;
      if (tombstoned(chat.id) && !restored) return;       // deleted in another tab: this one must not bring it back
      if (restored) tombstones.delete(chat.id);           // an Undo is deliberate, not a stale tab writing
      chat.rev = (chat.rev || 0) + 1;                     // a counter another tab can compare against
      // the same closed connection as above: a write that cannot start is a write that did not happen, and the
      // reader is told once - it must not take the turn, or the chat, down with it
      let t;
      try { t = db.transaction("chats", "readwrite"); } catch (e) { problem("failed"); return; }
      t.objectStore("chats").put(chat);
      watch(t);
      tell("chat", chat.id, restored ? {restored: true} : {});
    }
    function remove(id) {
      if (!db) return;
      tombstones.set(id, Date.now());
      let t;
      try { t = db.transaction("chats", "readwrite"); } catch (e) { problem("failed"); return; }
      t.objectStore("chats").delete(id);
      watch(t);
      tell("deleted", id);
    }
    return {start, all, allPerKey, get, put, remove,
            tombstoned, relive: (id) => tombstones.delete(id),
            get usable() { return !!db; }};
  }
  const api = {createChatStore};
  root.StrataChatStore = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
