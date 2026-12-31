// serve/web/chats-ui.js - the chat history on the page: the saved-chats list, and edit / regenerate / go back / branch / undo.
// One design for the proposals in PRs #1787 (list), #2615 (edit, regenerate, undo) and issue #3823 (rewind asks: here or a branch);
// the pure part is serve/web/history.js, the browser store is serve/web/chatstore.js.
//
// Both are opt-in (Chat settings > Chats) and off by default: off, the page keeps the one chat it always had, with "New chat"
// clearing it (and an Undo). Nothing here goes to the server.
//
// This file is loaded before app.js and uses its globals when its functions run: $, esc, icon, node, toast, store, settings,
// messages, attachments, busy, setBusy, renderChat, renderAttachments, autosize, generateReply, releasePending.
// app.js calls initChats() once, from start().
"use strict";

const H = StrataHistory;
const untitled = () => tr("chat.untitled", "New chat");
const node = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

// ------------------------------------------------------------------ state
let listOn = false;                  // the saved-chats list is on
let chats = [], chat = null, chatId = "";
let sidebarQuery = "", sidebarOpen = true;
// PORT (fork, todo #chat-row-state-marks): the list says which conversation is working, which one answered
// while you were somewhere else, and which one holds text you typed and never sent. Off by default the mark
// shows only in a chat you are NOT looking at - a spinner next to the question you are reading is noise - and
// the drawer's "Chat spinner, always" switch makes it show everywhere.
let showSpin = false;      // read from this browser in initChats: this file loads before app.js defines store
function setSpinAlways(on) {
  showSpin = !!on;
  store.set("showspin", showSpin);
  $("spin-toggle").setAttribute("aria-checked", String(showSpin));
  renderSidebar();
}

// The gutter mark carries the engine's PHASE, in the colours the pill and the Monitor already use for those
// states - one state, one colour, across all three (LESSONS.md).
const PHASE_OF = {reading: "read", generating: "gen", "running-tool": "wait", queued: "queue"};
// functions, not strings: this file loads before the page's tr() has a language to read
const PHASE_TIP = {read: () => tr("mark.read", "reading the prompt"), gen: () => tr("mark.gen", "answering"),
                   wait: () => tr("mark.wait", "waiting on a tool"),
                   queue: () => tr("mark.queue", "waiting behind another request")};
// Which of the page's turns the engine actually holds. The server says, through live.conv (from the
// strata_conv each request carries): the FIFO is released between MCP rounds, so a second chat really can be
// running while the first is in a tool call - and "the first one sent" painted a running chat amber for the
// whole turn. An older server sends no conv: fall back to the FIFO order, which is right until a tool opens
// the gap.
const atEngine = (t) => {
  const c = (lastMetrics && lastMetrics.live && lastMetrics.live.conv) || null;
  return c ? c === t.chatId : turns[0] === t;
};
function turnPhase() {
  const live = (lastMetrics && lastMetrics.live) || null;
  if (!live) return "gen";                       // nothing polled yet: the plain green spinner, as it was
  const ph = PHASE_OF[live.state];
  if (ph) return ph;
  // the engine says idle under us. That is amber only when something really is queued: between the rounds of
  // one MCP turn the engine also reports idle, and calling that "queued" would be a lie.
  return live.queued > 0 ? "queue" : "gen";
}
// PORT (fork, todo #queue-other-chats): a message sent while its chat is answering waits ON THE CHAT RECORD,
// not in one page-level slot. So it survives a reload and a crash, several can wait, and a turn in another
// chat is nobody's business. A post that came back from the record is `held`: the page will not send something
// the reader did not just ask for, so it waits for a Send click.
const queueWaiting = (c) => (((c || {}).queue) || []).some((q) => !q.held);
const mid = () => `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
function queuePush(c, item, mode) {
  (c.queue = c.queue || []).push({id: mid(), text: item.text, images: item.images || [],
                                  files: item.files || [], time: Date.now(), mode});
  chatStore.put(H.cleanChat(c));
  if (c.id === chatId) renderChat();
  renderSidebar();
}
function queueTake(c) {                              // the next message this chat will send by itself
  const q = c.queue || [];
  const i = q.findIndex((x) => !x.held);
  if (i < 0) return null;
  const [item] = q.splice(i, 1);
  chatStore.put(H.cleanChat(c));
  return item;
}
function queueDrop(c, id) {
  c.queue = (c.queue || []).filter((x) => x.id !== id);
  chatStore.put(H.cleanChat(c));
}
// What the mark should say for this chat: a phase for a running turn or waiting work, the unread dot, or
// nothing. Extracted so a row can be updated in place - the mark is a real child node, not part of the row's
// innerHTML string, because a node thrown away and made again starts its spin from 0deg, and clicking a
// conversation was recreating every mark on the list (the owner, 2026-11-22).
function markFor(c) {
  const own = turnIn(c.id);
  const waiting = !own && queueWaiting(c);
  const running = (own || waiting) && (c.id !== chatId || showSpin);
  const phase = running ? (own ? (atEngine(own) ? turnPhase() : "queue") : "queue") : "";
  if (phase) return {cls: `run ${phase}`, tip: PHASE_TIP[phase]()};
  if (c.unread) return {cls: "new", tip: tr("mark.unread", "unread reply")};
  return {cls: "", tip: ""};
}
function paintMark(row, c) {
  const want = markFor(c);
  const kids = row.children ? [...row.children] : [];
  const mark = kids.find((x) => (x.className || "").split(/\s+/).includes("chat-item__state"));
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
// the row's own parts, updated rather than rebuilt: the mark in place, the draft asterisk on the title, and a
// tooltip that says what the mark means in words.
function paintRow(row, c) {
  const t = H.chatTitle(c, untitled());
  const drafted = !!String(store.get(draftKeyOf(c.id, !c.messages.length), "")).trim();
  row.className = `chat-item${c.id === chatId ? " on" : ""}`;
  const btn = (row.children ? [...row.children] : []).find((x) => (x.className || "").split(/\s+/).includes("chat-item__title"));
  if (btn) {
    btn.className = `chat-item__title${drafted ? " draft" : ""}`;
    btn.textContent = t;
    const want = markFor(c);
    btn.setAttribute("title", `${t}${want.tip ? ` (${want.tip})` : ""}${drafted ? tr("mark.drafted", " (has draft)") : ""}`);
  }
  paintMark(row, c);
}
let undoState = null;                // one change, in memory until a new question, another chat or a reload
let renaming = false;                // a rename field is open: nothing may redraw the list under the caret
let panel = null;                    // the open "Rewind to here" panel or answer editor: {kind, index, el}
const chatStore = StrataChatStore.createChatStore({
  onProblem(kind) {
    toast("warn", tr("store.title", "Chat list not saved"), kind === "memory"
      ? tr("store.memory", "This browser will not keep the chat list. It stays in memory until you close the page.")
      : kind === "quota" ? tr("store.quota", "This browser cannot keep more. The chats on the screen are still there.")
      : tr("store.failed", "The chat list could not be saved. The chats on the screen are still there."), 6000);
  },
  // PORT (fork, todo #multi-tab-sync): another tab changed something in the one IndexedDB we share.
  onRemote(m) {
    if (m.kind === "deleted") dropLocalChat(m.id);
    else if (m.kind === "chat") adoptRemote(m.id, m.restored === true);
  },
});
// PORT (fork, todo #store-full-attachments): the ORIGINAL bytes of what you attach, kept out of the chat record
// so the record stays small (upstream's #5998 rule) and the picture still comes back.  A second database on
// purpose - see serve/web/attstore.js for why not a store inside "strata".  The record carries the pointer.
const attStore = StrataAttachments.createAttachments({
  onProblem() {
    // A browser that will not hold the chat list will not hold this either, and it has already been told so
    // once (case 6 counts the warnings). Say it only when it is news: the chats are being kept, the originals
    // are not.
    if (!chatStore.usable) return;
    toast("warn", tr("att.keepTitle", "Originals not kept"),
          tr("att.keepText", "This browser will not hold the full pictures and files you attach; chats keep their small previews instead."), 6000);
  },
});

// Take another tab's version of a chat, unless this tab is the one working on it: a live turn means local is
// ahead, because the other tab cannot see the stream and overwriting here would lose the answer being written.
// An open edit panel is the same kind of local-ahead state.
async function adoptRemote(id, restored) {
  if (!chatStore.usable || turnIn(id) || panel) return;
  if (restored) chatStore.relive(id);            // an Undo elsewhere: the chat is back on purpose
  else if (chatStore.tombstoned(id)) return;     // deleted elsewhere: do not resurrect it by re-reading it
  const rec = await chatStore.get(id);
  if (!rec) return;
  const i = chats.findIndex((c) => c.id === id);
  if (i >= 0) chats[i] = rec; else chats.push(rec);
  if (id === chatId) { chat = rec; chatId = rec.id; setMessages(rec.messages); renderChat(); }
  else renderSidebar();
}
function dropLocalChat(id) {
  const i = chats.findIndex((c) => c.id === id);
  if (i >= 0) chats.splice(i, 1);
  if (id === chatId) {
    const next = chats[0] || newChat();
    if (!chats.includes(next)) chats.push(next);
    showChat(next);
  }
  renderSidebar();
}

// the open chat's messages are the page's `messages`; with the list on they are also the chat's, the same array
function setMessages(next) {
  messages = next;
  if (chat) chat.messages = next;
}
// Takes the chat to write. With a turn per chat (#switch-while-running) the turn that just finished may
// belong to a chat you are no longer looking at, and saving "the open one" would write the wrong record.
// `moved` says whether this write is an event in the conversation's life. A turn's milestones write the
// record without restamping the time (todo #sidebar-send-order): the list is ordered by when you SENT, and
// a chat that jumps to the top every time a token lands is unreadable while it answers.
function saveChat(c = chat, moved = true) {
  if (!listOn) { store.set("chat", H.cleanMessages(messages)); return; }   // off: one chat, as before
  if (!c) return;
  if (moved) c.time = Date.now();
  chatStore.put(H.cleanChat(c));
  renderSidebar();
}
function stillWriting() { toast("warn", tr("busy.stillWriting", "Still writing"), tr("busy.stopFirst", "Stop the answer first.")); }

// ------------------------------------------------------------------ the list's width (PORT from the fork, todo #sidebar-resize)
// Drag the grip on the rail's right edge; the width is kept in this browser as strata.sidebarw.
// Stored as a NUMBER, not a CSS string, so a hand-edited profile, a value from an older version and the
// same profile on a much smaller screen all look like a number; anything that is not a plausible pixel
// count is rejected and the default width is used rather than a narrow, unusable rail.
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

// PORT (fork, todo #tool-open-not-persisted): whether a tool block is open is a reading choice for THIS
// turn, not part of the conversation. Upstream keeps it on the tool record, so one tap pins a call open
// through every reload after it - and a chat full of expanded calls is unreadable. Stripped where records
// arrive from the store, so an old record that already carries it is cleaned on the way in.
// It strips MESSAGES: a chat record is {id, title, time, messages}, so the caller reaches into each chat
// before handing its list over. Passing the chat list itself matched nothing at all and the flag survived -
// which is what serve/test_chat_sidebar.js case 49 caught, a stored open:true still pinning a block open.
// Open/closed state is a reading choice for the turn it was made in, never part of the conversation: a click
// that opened one call should not pin it open through every reload forever.  Stripped on the way IN from the
// store (and the scroll pin with it - display state, not content).
const dropToolOpen = (list) => (list || []).map((m) => !m ? m : {
  ...m,
  ...(m.tools ? {tools: m.tools.map((t) => ({...t, open: undefined, _touched: undefined}))} : {}),
  _thinkOpen: undefined, _thinkTouched: undefined,
});
const dropToolOpenChat = (c) => ({...c, messages: dropToolOpen(c.messages)});

// PORT (fork, todo #system-prompt): a chat starts with the words this browser holds as its default, resolved
// ONCE at that moment and frozen onto the record - so a conversation keeps the date, model and hardware it
// began with, and editing the default never rewrites a running chat. Absent when the default is empty, so old
// records and old prompts keep matching byte for byte.
function newChat() {
  const c = H.newChat();
  const t = store.get("sysdefault", "");
  if (String(t).trim()) c.sys = resolveSys(t);
  return c;
}

// ------------------------------------------------------------------ the saved-chats list (#1787)
// Turning the list on: the chat on the screen becomes the first record. Only when the switch is flipped in this visit: on a page
// load the list is the list, so a fresh chat stays empty and the single chat of before ("strata.chat") is read once, when the
// store is empty.
async function openChats(fromScreen) {
  await chatStore.start();
  attStore.start();     // the kept originals: a second database, and nothing waits for it (attstore.js keeps
                        // its one start promise, so an attach that lands first still gets its bytes written)
  const read = await chatStore.all();    // array: the store answered; []: it is empty; null: the read FAILED
  let unreadable = [], readFailed = false;
  if (read === null) {
    readFailed = true;
    const salv = await chatStore.allPerKey();        // one poisoned record must not hide the rest (chatstore.js)
    chats = salv.chats.map(dropToolOpenChat);
    unreadable = salv.unreadable || [];
  } else chats = read.map(dropToolOpenChat);         // a record is a chat: clean its messages, not itself
  // PORT (fork): posts that came back from the record are HELD. Restoring a queue and firing it on the
  // reader's behalf, minutes later, in a tab they just opened, is not what they asked for; the row shows a
  // Send button for exactly that reason.
  for (const c of chats) for (const q of (c.queue || [])) q.held = true;
  if (readFailed) {
    // said once, in the reader's language, with the count in it: an unreadable record that leaves no trace is
    // indistinguishable from a lost conversation, and the reader cannot tell which one they are looking at.
    // The 2026-12-31 case was sixty records in DevTools and a silent empty sidebar.
    toast("warn", tr("store.title", "Chat list not saved"), unreadable.length
      ? tr("store.unreadable", `${unreadable.length} conversation(s) could not be read and are not in the list. ` +
           `The other ${chats.length} are here - export them before anything else touches this store.`)
      : tr("store.unreadall", "The saved chat list could not be read. Your conversations are not necessarily gone: " +
           "reload, and do not clear this site's data - that is what would delete them."),
      9000,
      // the record is beyond reading, so leaving it costs the whole list on every load: offer to drop it, by
      // name, and write nothing until the reader says so (dropUnreadable)
      unreadable.length ? {label: tr("store.drop", "Delete the unreadable"), run: () => dropUnreadable(unreadable)} : null);
  }
  // A FAILED read is not an empty store. The one-time migration below turns the old single chat in
  // localStorage into a record - right when the list is genuinely empty, wrong when the store refused to answer
  // and the salvage read found nothing readable: writing a blank chat then buries the evidence of what failed.
  if (!chats.length && !readFailed) {
    const old = fromScreen ? messages : dropToolOpen(store.get("chat", []));
    if (old.length) {
      const c = {...H.newChat(), messages: old, time: old[old.length - 1].time || Date.now()};
      chats = [c];
      chatStore.put(H.cleanChat(c));                    // the migrated chat is a record like the others
    }
  }
  chat = chats.find((c) => c.id === store.get("chatId", "")) || chats[0] || newChat();
  if (!chats.includes(chat)) chats.push(chat);
  chatId = chat.id;
  setMessages(chat.messages);
  // PORT (fork, #per-chat-drafts): the box takes on the text that belongs to the chat the store opened.
  // Anything typed before the store answered has nowhere to go, so it is claimed by this chat first.
  if (!store.get(draftKey(), "")) saveDraft();
  loadDraft();
}
// A record the browser cannot read is not a conversation anyone can get back - the bytes are already gone - and
// it takes the whole list read down with it, every load, forever. The reader used to be left with a blank sidebar
// and no word about it; now they are told, shown the ids, and asked. Nothing is deleted unless they say yes.
// (the owner, 2026-12-31: "I don't want to manually find the broken one. There's no risk if it's already
// broken. It could ask if I want to delete the bad id.")
async function dropUnreadable(keys) {
  if (!keys || !keys.length) return;
  const shown = keys.slice(0, 8).join("\n");
  if (!confirm(tr("store.drop.ask",
      `${keys.length} conversation(s) cannot be read: the browser has lost their bytes, and that is why the chat ` +
      `list fails every time you load the page.\n\nDelete them? Export first if you are not sure.\n\n` +
      shown + (keys.length > 8 ? `\n…and ${keys.length - 8} more` : "")))) return;
  for (const k of keys) chatStore.remove(k);
  // IndexedDB runs a connection's transactions in the order they were opened, so the reads queued above have
  // all finished by the time this one starts: the answer below is about the store as it now is, not as it was.
  const again = await chatStore.all();
  toast(again === null ? "warn" : "success", tr("store.title", "Chat list not saved"),
    again === null
      ? tr("store.drop.still", "They are gone, but the list still cannot be read. Do not clear this site's data - " +
           "use Export to save what is on the screen.")
      : tr("store.drop.done", "Removed. The chat list reads normally again."), 7000);
}

async function setChatList(on, fromScreen) {
  listOn = on;
  $("sidebar").hidden = !on;
  $("new-btn").hidden = on;                              // the list has its own New chat
  if (!on) {                                             // off writes the single chat, so a reload shows the chat you were in
    if (chat) messages = chat.messages;
    chat = null;
    store.set("chat", H.cleanMessages(messages));
    renderChat();
    return;
  }
  await openChats(fromScreen);
  renderChat();
}

function groupName(key) {
  return {today: tr("group.today", "Today"), yesterday: tr("group.yesterday", "Yesterday"), week: tr("group.week", "Previous 7 days"),
          month: tr("group.month", "Previous 30 days"), older: tr("group.older", "Older")}[key];
}
function chatItem(c) {
  // PORT (fork): every part of the row is a node of its own, not one innerHTML string. The list reuses rows
  // between renders so a mark's spin survives a re-render - a string would have to be thrown away and
  // re-parsed to change anything, and clicking a conversation restarted every spinner on the list.
  const row = node("div", `chat-item${c.id === chatId ? " on" : ""}`);
  row.dataset.id = c.id;
  const btn = node("button", "chat-item__title");
  btn.setAttribute("data-open-chat", "");
  // One overflow button, not three: Rename / Duplicate / Export / Delete live in a fixed popover appended to
  // <body> (the list scrolls and would clip a menu placed inside a row), and the button itself only takes up
  // room when it is actually showing - a rail is narrow and a permanent three-button gutter eats the chat's
  // name.
  const acts = node("span", "chat-item__actions");
  const more = node("button", "st-btn st-btn--icon chat-item__more", "⋮");
  more.setAttribute("data-chat-menu", "");
  more.setAttribute("aria-haspopup", "menu");
  more.setAttribute("aria-label", tr("sidebar.actionsAria", "Chat actions"));
  more.setAttribute("title", tr("sidebar.actionsTitle", "Chat actions"));
  acts.appendChild(more);
  row.append(btn, acts);
  paintRow(row, c);                                   // title, tooltip, draft asterisk and the mark
  return row;
}
function renderSidebar() {
  if (!listOn) return;
  // the search reads every chat's message text, so the whole store is in memory after the first load
  const list = H.filterChats(chats, sidebarQuery, untitled());
  const box = $("sidebar-list");
  // the plan of nodes this render wants: a group heading when the bucket changes, then its rows
  const plan = [];
  let group = "";
  for (const c of list) {
    const g = H.groupKey(c.time);
    if (g !== group) { group = g; plan.push({head: groupName(g)}); }
    plan.push({chat: c});
  }
  const kids = box.children;
  // a row is reusable only while it is still the shape chatItem made: renameChat swaps the title button for a
  // field, and that row has to be built again (the rename must show, not linger as a field)
  const hasTitle = (r) => (r.children ? [...r.children] : []).some((x) => (x.className || "").split(/\s+/).includes("chat-item__title"));
  const sameShape = plan.length === kids.length && plan.every((p, i) =>
    p.head ? (kids[i].textContent || "") === p.head
           : (kids[i].dataset || {}).id === p.chat.id && hasTitle(kids[i]));
  if (sameShape) {                                    // same rows in the same places: update, do not remake
    plan.forEach((p, i) => { if (p.chat) paintRow(kids[i], p.chat); });
  } else {
    box.innerHTML = "";
    if (!plan.length) box.appendChild(node("p", "muted small sidebar-empty", sidebarQuery.trim() ? tr("sidebar.noMatch", "No chat matches") : tr("sidebar.none", "No chats yet")));
    else for (const p of plan)
      box.appendChild(p.head ? node("p", "sidebar-group", p.head) : chatItem(p.chat));
  }
  $("sidebar-foot").textContent = tr("sidebar.foot", {one: "{n} chat · kept in this browser", other: "{n} chats · kept in this browser"}, {n: chats.length});
}

function showChat(c) {
  clearUndo();
  c.unread = false;           // PORT (fork): opening it is how a reply stops being unread
  if (c.id !== chatId) saveDraft();      // PORT (fork, #per-chat-drafts): what you typed belongs to the chat you are leaving
  chat = c; chatId = c.id; messages = c.messages;
  store.set("chatId", chatId);
  chatStore.put(H.cleanChat(chat));       // renderChat renders the list, so the write here does not render it again
  renderChat();
  loadDraft();                            // and the box takes on the text that belongs to the chat you are entering
  rebindBusy();                           // #switch-while-running: Stop and the composer follow this chat now
}
// PORT (fork, todo #edit-posts): an open edit box is unsaved work. Switching chats used to rebuild the chat
// and drop it silently - the text typed into the box simply vanished.
function guardEdit() {
  if (!activeEdit) return true;
  if (!confirm(tr("post.discardSwitch", "Leave this chat? What you were typing is not saved."))) return false;
  activeEdit.close();
  return true;
}

function openChat(id) {
  // PORT (fork, #switch-while-running): switching mid-answer used to be refused. It is safe now because the
  // turn carries its own chat and the row is resolved every frame, so a paint can never land in the wrong
  // conversation - and `busy` follows the chat you moved to, so Stop still stops the right answer and the
  // composer shows the right state.
  const c = chats.find((x) => x.id === id);
  if (!c || c === chat) return;
  if (!guardEdit()) return;
  releasePending();
  closePanel();
  showChat(c);
}
function startChat() {
  // No busy guard, and that is deliberate (owner, 2026-12-15: "clicking New Chat in a currently running chat
  // shows 'Still writing / Stop the answer first'. That's nonsensical - I can create a new chat by clicking on
  // a different chat and then clicking New Chat").  Both halves of that are true, and the contradiction was in
  // the code: openChat() allows switching mid-turn on purpose (#switch-while-running, because a turn carries
  // its own chat and resolves its row every frame), while this guard still refused as if a turn belonged to the
  // screen.  So switching away then pressing New chat worked, and pressing it directly did not.
  // A turn in the chat you are leaving is untouched by opening a new one; the answer keeps streaming and lands
  // in its own conversation (harness case 159).
  if (!guardEdit()) return;
  if (!messages.length && !chat.parent) { $("input").focus(); return; }          // already a fresh chat
  releasePending();
  closePanel();
  const prev = chatId;
  // PORT (fork, #per-chat-drafts) CHANGED at the owner's request, 2026-12-24: the list used to hold at most
  // one blank chat and a second press jumped back to it - "I want to be able to create multiple New Chats.
  // Right now, if I press it twice, it just jumps to the first one."  Two reasons were given for that rule and
  // both are answered now.  (1) "a pile of empty rows": impossible from here, because the guard above already
  // returns when the chat you are standing in is blank - a blank row can only be made by leaving a chat you
  // were about to write into, which is exactly what a second parallel question looks like.  (2) "a blank
  // chat's draft is keyed 'blank', so a second blank chat would hide the text you typed in the first" - real,
  // and fixed where it lives: app.js's draftKeyOf now keys every draft by the chat's own id.
  const c = newChat();
  chats.push(c);
  showChat(c);
  $("input").focus();
  toast("info", tr("chat.newToast", "New chat"), tr("chat.newToastText", "The one you were in is in the list on the left."), 6000,
        {label: tr("undo", "Undo"), run: () => openChat(prev)});
}
// bring a saved chat back: a file the composer's save wrote (or any .md in that shape) becomes a chat in the list
// Bring conversations back: a Markdown file this page wrote, a Strata .jsonl (OpenAI messages plus a `strata`
// sidecar), a llama.cpp session .jsonl, or a .zip of any of those. Routing is by content, not just by name -
// a llama.cpp file and a Strata file share an extension.
async function importChatText(name, text) {
  const isJsonl = /\.jsonl$/i.test(name) || /^\s*\{/.test(text);
  if (!isJsonl) { const c = H.parseChatMarkdown(text); if (c) { importChatRecord(c); return true; } return false; }
  const ours = parseChatsJsonl(text);
  if (ours.length) { ours.forEach(importChatRecord); return true; }
  const llama = parseLlamaJsonl(text);
  if (llama.length) { llama.forEach(importChatRecord); return true; }
  const md = H.parseChatMarkdown(text);
  if (md) { importChatRecord(md); return true; }
  return false;
}
function importChatRecord(c) {
  const rec = {...c, id: newChat().id, time: Date.now()};
  chats.push(rec);
  chatStore.put(H.cleanChat(rec));
}

function importChats(files) {
  for (const file of files || []) {
    if (busy) { stillWriting(); return; }
    if (/\.zip$/i.test(file.name || "")) {                 // a zip of conversations: read it, then route each entry
      file.arrayBuffer().then(async (buf) => {
        const entries = await unzipEntries(buf);
        let n = 0;
        for (const e of entries) if (await importChatText(e.name, e.text)) n++;
        renderSidebar();
        toast(n ? "success" : "warn", n ? tr("sidebar.imported", "Chat brought back") : tr("sidebar.importFailed", "Nothing to bring back"),
              n ? tr("sidebar.importedN", "{n} conversation(s)", {n}) : tr("sidebar.importFailedText", "This file has no chat turns in it. Choose a file saved with “Save this chat as Markdown”."));
      }).catch(() => toast("error", tr("sidebar.importFailed", "Nothing to bring back"), ""));
      continue;
    }
    if (/\.(jsonl|json)$/i.test(file.name || "")) {         // a conversation file: route by content
      file.text().then(async (text) => {
        const ok = await importChatText(file.name, text);
        renderSidebar();
        toast(ok ? "success" : "warn", ok ? tr("sidebar.imported", "Chat brought back") : tr("sidebar.importFailed", "Nothing to bring back"),
              ok ? "" : tr("sidebar.importFailedText", "This file has no chat turns in it. Choose a file saved with “Save this chat as Markdown”."));
      }).catch(() => toast("error", tr("sidebar.importFailed", "Nothing to bring back"), ""));
      continue;
    }
    file.text().then((text) => {
      const c = H.parseChatMarkdown(text);
      if (!c) { toast("warn", tr("sidebar.importFailed", "Nothing to bring back"), tr("sidebar.importFailedText", "This file has no chat turns in it. Choose a file saved with “Save this chat as Markdown”."), 6000); return; }
      c.title = file.name.replace(/\.(md|markdown|txt)$/i, "");
      chats.push(c);
      showChat(c);
      toast("info", tr("sidebar.imported", "Chat brought back"), file.name, 6000);
    }, () => toast("warn", tr("sidebar.importFailed", "Nothing to bring back"), file.name, 6000));
  }
}
function deleteChat(c) {
  // #switch-while-running: "owns a running turn" is per chat now. The old guard asked `busy`, which follows
  // whichever chat is on screen - so with a turn running in a chat you are not looking at, deleting it would
  // have gone through and left the paint writing into a record that no longer exists.
  if (turnIn(c.id)) { stillWriting(); return; }
  const i = chats.indexOf(c), wasOpen = c.id === chatId;
  if (i < 0) return;                                // the list only ever passes a chat it holds
  chats.splice(i, 1);
  chatStore.remove(c.id);                           // the record; the Undo puts it back
  if (wasOpen) {
    releasePending();
    closePanel();
    const next = chats[0] || newChat();
    if (!chats.includes(next)) chats.push(next);
    showChat(next);
  } else renderSidebar();
  toast("info", tr("chat.deleted", "Chat deleted"), H.chatTitle(c, untitled()), 6000, {label: tr("undo", "Undo"), run: () => {
    if (chats.includes(c)) return;                  // already put back
    // PORT (fork, todo #multi-tab-sync): lifting the tombstone first is what makes an Undo deliberate rather
    // than a stale tab resurrecting a chat the user deleted in another tab.
    chatStore.relive(c.id);
    chats.splice(Math.min(i, chats.length), 0, c);  // the display is sorted by time, so only the index matters
    if (wasOpen) showChat(c); else { chatStore.put(H.cleanChat(c), true); renderSidebar(); }
  }});
}
// rename: the row turns into a field; Enter or a click outside keeps the name, Escape gives it up
// Rename / Duplicate / Export / Delete for one conversation. Duplicate is a fresh id and a deep-enough copy
// of the messages; display-only state (unread, an open queue) must not carry over to the clone.
function openChatMenu(btn, row, c) {
  openPopover(btn, [["rename", tr("sidebar.renameShort", "Rename"), false],
                    ["copy", tr("sidebar.duplicate", "Duplicate"), false],
                    ["export", tr("sidebar.export", "Export"), false],
                    ["delete", tr("sidebar.deleteShort", "Delete"), true]],
    (act) => {
      if (act === "rename") renameChat(row, c);
      else if (act === "copy") cloneChat(c);
      else if (act === "export") exportChatMd(c);
      else if (act === "delete") deleteChat(c);
    });
}
function cloneChat(c) {
  if (turnIn(c.id)) { stillWriting(); return; }
  const copy = {...c, id: newChat().id, time: Date.now(), unread: false};
  delete copy.queue;                                  // a queue belongs to the conversation it was typed into
  copy.messages = (c.messages || []).map((m) => ({...m, id: mid()}));
  chats.push(copy);
  chatStore.put(H.cleanChat(copy));
  renderSidebar();
  toast("success", tr("sidebar.duplicated", "Duplicated"), H.chatTitle(c, untitled()));
  return copy;
}

function renameChat(row, c) {
  renaming = true;                       // PORT (fork): the poll must not redraw the list mid-rename
  const title = row.querySelector(".chat-item__title");
  const input = node("input", "st-input chat-item__input");
  input.value = H.chatTitle(c, untitled());
  input.setAttribute("aria-label", tr("sidebar.nameFor", "Name for this chat"));
  title.replaceWith(input);
  input.focus(); input.select();
  let done = false;
  const finish = (keep) => {
    if (done) return;
    done = true;
    renaming = false;
    if (keep) { c.title = input.value.trim(); chatStore.put(H.cleanChat(c)); }
    renderSidebar();
  };
  const imeKey = StrataIme.watch(input);              // Enter and Escape inside an IME conversion are the IME's (#5071)
  input.addEventListener("keydown", (e) => {
    if (imeKey(e)) return;
    if (e.key === "Enter") { e.preventDefault(); finish(true); }
    else if (e.key === "Escape") { e.preventDefault(); finish(false); }
  });
  input.addEventListener("blur", () => finish(true));
}
function setSidebar(open, save) {
  sidebarOpen = open;
  $("sidebar").dataset.open = String(open);
  const t = open ? tr("sidebar.collapse", "Collapse the chat list") : tr("sidebar.expand", "Open the chat list");
  $("sidebar-toggle").title = t; $("sidebar-toggle").setAttribute("aria-label", t);
  $("sidebar-toggle").setAttribute("aria-expanded", String(open));
  if (save) store.set("sidebar", open);
}

// a chat that was branched from another says so, and links back while the original is still in the list
function renderParent() {
  const bar = $("chat-parent");
  const p = listOn && chat ? chat.parent : null;
  bar.hidden = !p;
  if (!p) return;
  const alive = chats.some((c) => c.id === p.id);
  bar.innerHTML = "";
  bar.appendChild(node("span", "muted", tr("branch.from", "Branched from “{title}”", {title: p.title})));
  if (alive) {
    const b = node("button", "st-btn st-btn--secondary", tr("branch.open", "Open the original"));
    b.type = "button";
    b.onclick = () => openChat(p.id);
    bar.appendChild(b);
  }
}

// ------------------------------------------------------------------ edit, regenerate, go back (#2615, #3823)
// Every change keeps the messages it replaced for one Undo: a new question, another chat or a reload ends it. The controls
// are off while an answer is written (stop it first), while something is open, and while a message waits to be sent.
// #switch-while-running: ANY chat's turn, not just the one on screen. The waiting posts are on the chat
// records now (chat.queue), so "something is waiting" asks the chats, not a page-level slot.
const anyQueueWaiting = () => chats.some((c) => queueWaiting(c));
const historyLocked = () => !!turns.length || !!panel || anyQueueWaiting();
function clearUndo() { undoState = null; renderUndoBar(); }
function renderUndoBar() {
  let el = $("history-undo");
  if (!settings.chatEdit || !undoState) { if (el) el.remove(); return; }
  if (!el) {
    el = node("div", "history-undo");
    el.id = "history-undo";
    el.setAttribute("role", "status");
    el.innerHTML = "<span></span><button type=\"button\" class=\"st-btn st-btn--secondary\"></button>";
    el.querySelector("button").onclick = undoHistory;
    $("composer").before(el);
  }
  el.querySelector("span").textContent = undoState.text;
  el.querySelector("button").textContent = tr("undo", "Undo");
  el.querySelector("button").disabled = historyLocked();
}
// replace the messages with `next`; text says what happened, for the Undo bar
function commit(next, text) {
  undoState = {messages, text, inserted: undefined, draftBefore: null};
  setMessages(next);
  saveChat();
  renderChat();
  return undoState;
}
function undoHistory() {
  if (!settings.chatEdit || !undoState || historyLocked()) return false;
  const u = undoState;
  setMessages(u.messages);
  if (u.inserted !== undefined && $("input").value === u.inserted && u.draftBefore) {   // the box still holds what the rewind put there
    $("input").value = u.draftBefore.text;
    attachments = u.draftBefore.attachments;
    renderAttachments(); autosize();
  }
  undoState = null;
  saveChat();
  renderChat();
  $("input").focus();
  return true;
}
const hiddenText = (n) => tr("hist.hidden", {one: "{n} message hidden", other: "{n} messages hidden"}, {n});

function msgActions(m, i) {
  if (!settings.chatEdit) return null;
  if (busy && busy.msg === m) return null;              // the answer being written has no buttons until it is done
  const row = node("div", "history-actions");
  const lock = historyLocked();
  const add = (label, title, run) => {
    const b = node("button", "st-btn st-btn--secondary", label);
    b.type = "button"; b.title = title; b.disabled = lock; b.onclick = run;
    row.appendChild(b);
  };
  const last = i === messages.length - 1;
  if (m.role === "assistant" || last) {
    add(tr("hist.regenerate", "Regenerate"), tr("hist.regenerateTitle", "Ask for a new answer to this question. Tools may run again."), () => regenerateAt(i));
  }
  if (m.role === "assistant") add(tr("hist.editAnswer", "Edit answer"), tr("hist.editAnswerTitle", "Correct the answer's text. No request is sent."), () => editAnswerAt(i));
  add(tr("hist.rewind", "Rewind to here"), tr("hist.rewindTitle", "Go back to this point in the chat"), () => openRewind(i));
  return row;
}
// true when a history change may start now (and says why not when it may not)
function historyReady() {
  if (!settings.chatEdit) return false;
  if (turns.length) { stillWriting(); return false; }   // historyReady: the store is about to be rewritten
  if (panel) { toast("warn", tr("hist.finishFirst", "Finish what is open first"), tr("hist.finishFirstText", "Save it or press Cancel.")); return false; }
  if (queueWaiting(chat)) { toast("warn", tr("hist.pendingFirst", "A message is waiting"), tr("hist.pendingFirstText", "Send it or take it back first.")); return false; }
  return true;
}
// the action rows under the messages follow the switch, without replacing any message (an answer may be streaming into one)
function syncActions() {
  for (const el of $("chat").querySelectorAll(".st-msg")) {
    const i = +el.dataset.i;
    const old = el.querySelector(".history-actions");
    if (old) old.remove();
    const row = messages[i] ? msgActions(messages[i], i) : null;
    if (row) el.appendChild(row);
  }
}
function closePanel() {
  if (!panel) return;
  const {el} = panel;
  const open = el.querySelector(".history-panel, .history-editor");
  if (open) open.remove();
  delete el.dataset.editing;
  panel = null;
  setBusy(!!busy);
}
function regenerateAt(i) {
  if (!historyReady()) return false;
  const plan = H.regenerate(messages, i);
  if (!plan) return false;
  if (H.lostAttachments(messages[plan.keep.length - 1])) {
    toast("warn", tr("hist.lostTitle", "Attachments need to be added again"), tr("hist.lostText", "This browser kept their names, not their contents. Start a new chat and attach them again."), 7000);
    return false;
  }
  commit(plan.keep, tr("hist.replaced", "The answer was replaced"));
  return generateReply();
}

// edit an answer: its text, in place. The old thinking and tool calls go, and so do the messages after it.
function editAnswerAt(i) {
  if (!historyReady() || !messages[i]) return false;
  const m = messages[i], el = $("chat").querySelector(`[data-i="${i}"]`);
  const later = messages.length - i - 1;
  const box = node("div", "history-editor");
  box.innerHTML = "<label></label><textarea class=\"st-input\" rows=\"6\"></textarea><p class=\"muted small\"></p>" +
    "<div class=\"history-editor__actions\"><button type=\"button\" class=\"st-btn st-btn--primary\" data-edit-save></button>" +
    "<button type=\"button\" class=\"st-btn st-btn--secondary\" data-edit-cancel></button></div>";
  const label = tr("hist.editLabel", "Edit the answer");
  box.querySelector("label").textContent = label;
  const input = box.querySelector("textarea");
  input.setAttribute("aria-label", label);
  input.value = m.text || "";
  box.querySelector("p").textContent = (later ? tr("hist.editRemoves", {one: "Saving hides the {n} message after it. ", other: "Saving hides the {n} messages after it. "}, {n: later}) : "") +
    tr("hist.editNote", "The answer's old thinking and tool calls are removed. No request is sent.");
  const save = box.querySelector("[data-edit-save]");
  save.textContent = tr("hist.save", "Save");
  box.querySelector("[data-edit-cancel]").textContent = tr("cancel", "Cancel");
  save.onclick = () => saveAnswerEdit(i, input.value);
  box.querySelector("[data-edit-cancel]").onclick = closePanel;
  const imeKey = StrataIme.watch(input);              // an Escape that cancels an IME conversion does not close the editor (#5071)
  input.onkeydown = (e) => {
    if (imeKey(e)) return;
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closePanel(); }
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save.click(); }
  };
  el.dataset.editing = "true";
  el.appendChild(box);
  panel = {kind: "edit", index: i, el};
  setBusy(!!busy);
  input.focus();
  input.scrollIntoView({block: "nearest"});
  return true;
}
function saveAnswerEdit(i, text) {
  if (busy || !panel || panel.kind !== "edit" || panel.index !== i) return false;
  if (typeof text !== "string" || !text.trim()) { toast("warn", tr("hist.empty", "The answer is empty"), tr("hist.emptyText", "Write something before saving.")); return false; }
  const plan = H.editAnswer(messages, i, text, tr("hist.edited", "Edited"));
  if (!plan) return false;
  closePanel();
  commit(plan.keep, plan.hidden ? tr("hist.editedHidden", {one: "Answer edited, {n} message hidden", other: "Answer edited, {n} messages hidden"}, {n: plan.hidden})
                                : tr("hist.editedOnly", "Answer edited"));
  return true;
}

// "Rewind to here" asks what to do (#3823): go back HERE (this chat, with an Undo) or BRANCH (a new chat, this one stays)
function openRewind(i) {
  if (!historyReady() || !messages[i]) return false;
  const m = messages[i], el = $("chat").querySelector(`[data-i="${i}"]`);
  const user = m.role === "user";
  const box = node("div", "history-panel");
  box.setAttribute("role", "group");
  box.setAttribute("aria-label", tr("rewind.title", "Rewind to here"));
  const choice = (label, text, run, primary) => {
    const row = node("div", "history-choice");
    const b = node("button", `st-btn ${primary ? "st-btn--primary" : "st-btn--secondary"}`, label);
    b.type = "button"; b.onclick = run;
    row.appendChild(b);
    row.appendChild(node("span", "muted small", text));
    box.appendChild(row);
  };
  choice(user ? tr("rewind.hereUser", "Edit and send again here") : tr("rewind.hereAnswer", "Continue from here"),
         user ? tr("rewind.hereUserText", "Hides this message and the ones after it, and puts your message in the box below. Undo brings them back.")
              : tr("rewind.hereAnswerText", "Hides the messages after this answer. Undo brings them back."),
         () => rewindHere(i), true);
  if (listOn) {
    choice(tr("rewind.branch", "Branch from here"),
           user ? tr("rewind.branchUserText", "Starts a new chat with the messages before this one, and puts your message in its box. This chat stays as it is.")
                : tr("rewind.branchAnswerText", "Starts a new chat with the messages up to this answer. This chat stays as it is."),
           () => branchHere(i), false);
  } else {
    box.appendChild(node("p", "muted small", tr("rewind.noList", "To start a new chat from here instead, turn on Saved chats in Chat settings.")));
  }
  const cancel = node("button", "st-btn st-btn--secondary", tr("cancel", "Cancel"));
  cancel.type = "button"; cancel.onclick = closePanel;
  box.appendChild(cancel);
  box.onkeydown = (e) => { if (e.key === "Escape") { e.preventDefault(); closePanel(); } };
  el.appendChild(box);
  panel = {kind: "rewind", index: i, el};
  setBusy(!!busy);
  box.querySelector("button").focus();
  box.scrollIntoView({block: "nearest"});
  return true;
}
function fillBox(draft) {
  $("input").value = draft.text;
  attachments = [...draft.images, ...draft.files];
  renderAttachments();
  autosize();
  if (draft.lost) toast("warn", tr("hist.lostTitle", "Attachments need to be added again"), tr("hist.lostText2", "This browser kept their names, not their contents. Attach them again."), 7000);
}
function rewindHere(i) {
  if (!settings.chatEdit || busy || queueWaiting(chat) || !panel || panel.kind !== "rewind") return false;   // called from the open panel
  const plan = H.rewind(messages, i);
  if (!plan) return false;
  const draftBefore = {text: $("input").value, attachments: attachments.slice()};
  closePanel();
  const u = commit(plan.keep, plan.hidden ? hiddenText(plan.hidden) : tr("hist.nothingHidden", "Back at this message"));
  if (plan.draft) { u.draftBefore = draftBefore; fillBox(plan.draft); u.inserted = $("input").value; }
  $("input").focus();
  return true;
}
function branchHere(i) {
  if (!listOn || busy || queueWaiting(chat) || !panel || panel.kind !== "rewind") return false;
  const plan = H.rewind(messages, i);
  if (!plan) return false;
  closePanel();
  const prev = chatId;
  const c = H.branch(chat, plan.keep, plan.keep.length, tr("branch.title", "Branch of {title}", {title: H.chatTitle(chat, untitled())}));
  chats.push(c);
  showChat(c);
  if (plan.draft) fillBox(plan.draft);
  $("input").focus();
  toast("info", tr("branch.started", "Branch started"), tr("branch.startedText", "The chat you were in is unchanged, in the list on the left."), 8000,
        {label: tr("branch.back", "Back to it"), run: () => openChat(prev)});
  return true;
}

// ------------------------------------------------------------------ wiring (called once by app.js)
function initChats() {
  // PORT (fork, #sidebar-resize): wired here, not at file scope - this file loads before app.js, so a
  // top-level $ here runs before app.js has initialized it.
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
  setSidebarW(storedSidebarW() ?? SIDEBAR_W_DEFAULT, false);   // the reader's width, when the stored one looks real
  $("sidebar-toggle").onclick = () => setSidebar(!sidebarOpen, true);
  $("sidebar-new").onclick = startChat;
  $("sidebar-search").addEventListener("input", () => { sidebarQuery = $("sidebar-search").value; renderSidebar(); });
  $("sidebar-list").addEventListener("click", (e) => {
    // a click inside the rename field is caret placement, not a click on the row: the row's handler would open the chat,
    // which re-renders the list and takes the field away mid-click
    if (e.target.closest(".chat-item__input")) return;
    const row = e.target.closest(".chat-item");
    if (!row) return;
    const c = chats.find((x) => x.id === row.dataset.id);
    if (!c) return;
    const menuBtn = e.target.closest("[data-chat-menu]");
    if (menuBtn) { openChatMenu(menuBtn, row, c); return; }
    openChat(c.id);
  });
  // a narrow screen starts with the list closed so the chat has room
  showSpin = store.get("showspin", false) === true;
  $("spin-toggle").onclick = () => setSpinAlways(!showSpin);
  $("spin-toggle").setAttribute("aria-checked", String(showSpin));
  $("sidebar-settings").onclick = () => showTab("settings");   // importing lives in Settings now, beside export
  setSidebar(store.get("sidebar", true) && !matchMedia("(max-width: 760px)").matches, false);
}
