// serve/web/attstore.js - the original bytes of the pictures and files you attach, kept in this browser.
// Fork todo #store-full-attachments, ported onto upstream's frontend by the owner's decision (2026-12-09).
//
// Two rules have to hold at once, and they pull against each other:
//   - the chat RECORD stays small.  history.js cleanMessages keeps a 480 px preview and drops the bytes
//     (upstream's #5998 review), and that is right: a record is rewritten whole at every milestone of a
//     stream, so a 20 MB picture in it is 20 MB written several times a turn.
//   - the picture you attached is still there when you come back.  A preview is not that.
// So the record carries a content key - a few characters - and the bytes live here, once, shared by every
// chat that uses the same file.
//
// A SECOND DATABASE ("strata-att", not "strata") on purpose: the chats database is at version 1 and other
// tabs hold it open.  Bumping its version to add a store would make the upgrade wait on those tabs - the
// page's own open() resolves null when it is blocked, which would have thrown the whole chat list back to
// memory for anyone who had an old tab open across an update.  A new database cannot block anything.
//
// TWO STORES for the same reason: eviction must never read a payload.  "attmeta" is {key, name, mime, size,
// at} and is small enough to hold in memory; "attdata" holds the data URL.  The cap is over the metadata.
//
// Nothing here is load-bearing.  If the browser will not keep it - private mode, a full store, a closed
// connection - the write is dropped, the page is told once, and the viewer falls back to the preview with a
// note.  A dangling pointer is a normal state, not a bug: it is what a refused or cleared blob looks like,
// and deleting a chat does not free its bytes because the Undo next to that delete needs them.
"use strict";
(function (root) {
  const CAP_BYTES = 128 * 1024 * 1024;   // the whole store, not one file. Sizes are data-URL characters, so
                                         // this is deliberately ~33% stricter than the bytes on disk.
  function keyOf(s) {
    // FNV-1a, 64 bits as two 32-bit lanes, with the length in the key.  crypto.subtle is missing on an
    // insecure origin - the page on a LAN address over http - and a hash is the only thing that ties a
    // record's pointer to bytes written once.  It runs once per attachment, at attach time, not per save.
    let h1 = 0x811c9dc5, h2 = 0x01000193;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 + c, 0x811c9dc5) >>> 0;
    }
    return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0") + "-" + s.length;
  }

  function createAttachments({indexedDB: idb = root.indexedDB, onProblem = () => {}, cap = CAP_BYTES} = {}) {
    let db = null, told = false, total = 0;
    const known = new Map();      // key -> true, this visit: a chat is saved at every milestone, the bytes go once
    const pending = new Map();    // key -> the data, before the store has answered: a click can beat the write

    function problem() { if (!told) { told = true; onProblem(); } }

    function open() {
      return new Promise((resolve) => {
        let r;
        try { r = idb.open("strata-att", 1); } catch (e) { resolve(null); return; }      // private mode
        r.onupgradeneeded = () => {
          const d = r.result;
          for (const s of ["attmeta", "attdata"]) {
            if (!d.objectStoreNames.contains(s)) d.createObjectStore(s, {keyPath: "key"});
          }
        };
        r.onsuccess = () => {
          const d = r.result;
          resolve(d && d.objectStoreNames.contains("attmeta") && d.objectStoreNames.contains("attdata") ? d : null);
        };
        r.onerror = () => resolve(null);
        r.onblocked = () => resolve(null);
      });
    }

    // one request, settled either way: a read that cannot start and a transaction that aborts both answer null
    function tx(store, mode, work) {
      return new Promise((resolve) => {
        if (!db) { resolve(null); return; }
        let t, req, done = false;
        const fin = (v) => { if (!done) { done = true; resolve(v); } };
        try { t = db.transaction(store, mode); req = work(t.objectStore(store)); }
        catch (e) { if (mode === "readwrite") problem(); fin(null); return; }   // a closed connection throws here
        req.onsuccess = () => fin(req.result != null ? req.result : null);
        req.onerror = () => fin(null);
        t.onabort = () => { if (mode === "readwrite") problem(); fin(null); };
        t.onerror = t.onabort;      // a transaction that fails without aborting must still settle the promise
      });
    }

    async function opened() {
      db = await open();
      if (!db) { problem(); return false; }
      const metas = await tx("attmeta", "readonly", (s) => s.getAll());
      total = (metas || []).reduce((n, m) => n + (m.size || 0), 0);
      return true;
    }
    // The page opens this store when it opens its chat list, but an attachment made before that answer lands is
    // still an attachment, so every path waits on one shared promise instead of on db having been set.  keep()
    // stays synchronous because the pointer it hands back goes straight into the message.
    let starting = null;
    const start = () => (starting || (starting = opened()));
    const ready = () => start();

    // least-recently-used to fit the cap.  Only the metadata is read, so the cap costs a few hundred bytes of
    // records no matter how big the pictures are.
    async function trim(limit = cap) {
      await ready();
      if (!db) return;
      const metas = await tx("attmeta", "readonly", (s) => s.getAll());
      if (!metas) return;
      total = metas.reduce((n, m) => n + (m.size || 0), 0);
      for (const m of metas.slice().sort((a, b) => (a.at || 0) - (b.at || 0))) {
        if (total <= limit) break;
        await tx("attmeta", "readwrite", (s) => s.delete(m.key));
        await tx("attdata", "readwrite", (s) => s.delete(m.key));
        known.delete(m.key); pending.delete(m.key);
        total -= (m.size || 0);
      }
    }

    // the bytes go once per content; the pointer is returned either way, because a pointer whose bytes never
    // landed is a state the viewer already knows how to read.
    function keep(data, meta) {
      if (data == null) return null;
      const key = keyOf(String(data));
      pending.set(key, data);
      if (!known.has(key)) {
        known.set(key, true);
        const size = String(data).length;
        total += size;
        ready().then(() => {
          if (!db) return;              // nothing to write to: the pointer stays, and reads as "not kept"
          tx("attdata", "readwrite", (s) => s.put({key, data})).then(() => trim());
          tx("attmeta", "readwrite", (s) => s.put({key, size, at: Date.now(),
                                                   name: (meta && meta.name) || "", mime: (meta && meta.mime) || ""}));
        });
      }
      return key;
    }

    // last-used is what eviction sorts on, so looking at a picture buys it another stay
    function touch(key) {
      if (!db || !key) return;
      tx("attmeta", "readwrite", (s) => s.get(key)).then((m) => {
        if (m) tx("attmeta", "readwrite", (s) => s.put({...m, at: Date.now()}));
      });
    }

    function get(key) {
      if (!key) return Promise.resolve(null);
      if (pending.has(key)) { touch(key); return Promise.resolve(pending.get(key)); }
      return ready().then(() => tx("attdata", "readonly", (s) => s.get(key))).then((r) => {
        const data = r && r.data;
        if (data != null) { pending.set(key, data); touch(key); }
        return data != null ? data : null;
      });
    }

    return {start, keep, get, trim, touch, keyOf,
            get usable() { return !!db; }, get bytes() { return total; }, get CAP() { return cap; }};
  }
  const api = {createAttachments, keyOf, CAP_BYTES};
  root.StrataAttachments = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
