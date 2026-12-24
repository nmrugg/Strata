"""The chat sidebar: the conversations kept in this browser, the open one on the screen.
The feature is opt-in; with the switch off the page is the page from the last release.

The checks read the page and the script as text, like test_monitor.py's page check: a function body where the
check is about what a function does, and a string where the check is about a storage key or a message the user
sees. What the storage path does is run against app.js in test_chat_sidebar.js, with a stub DOM and a stub
IndexedDB; that one is skipped on a machine without node.
"""
import json
import re
import shutil
import subprocess
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path

from serve.frontend import ChatTemplate
from serve.server import ByteTokenizer, MockEngine, Service, serve


class ChatSidebar(unittest.TestCase):
    def setUp(self):
        web = Path(__file__).parent / "web"
        self.html = (web / "index.html").read_text(encoding="utf-8")
        self.js = (web / "app.js").read_text(encoding="utf-8")
        self.preview = (web / "preview.js").read_text(encoding="utf-8")
        self.store = (web / "chatstore.js").read_text(encoding="utf-8")
        self.history = (web / "history.js").read_text(encoding="utf-8")
        # upstream split the page into modules. Most of these checks are about the page, not about one file,
        # so they read the whole thing; self.js stays for the few that are specifically about app.js.
        self.page = "".join((web / f).read_text(encoding="utf-8") for f in
                            ("i18n.js", "preview.js", "math.js", "math-adapter.js", "history.js",
                             "chatstore.js", "ime.js", "experts.js", "chats-ui.js", "app.js"))
        # upstream split the chat-list code into chats-ui.js; the checks that were about app.js are now about
        # whichever file holds the function, so both are read and body()/uiBody() look in the right one.
        self.ui = (web / "chats-ui.js").read_text(encoding="utf-8")

    def body(self, name, src=None):
        """the source of a function, so a check is about what it does, not about one line of it.
        Defaults to the whole page: upstream split it across ten scripts, and which file a function
        lives in is not what these checks are about."""
        src = self.page if src is None else src
        found = re.search(rf"function {name}\(.*?\n}}", src, re.S)
        self.assertTrue(found, f"{name} is not in the page's scripts")
        return found.group(0)

    def block(self, start, end, src):
        """a named span of source, for the pure functions upstream writes as arrow consts: body() looks for
        `function name(`, and in history.js there is no function keyword to find."""
        i = src.index(start)
        return src[i:src.index(end, i)]

    def test_the_page_has_the_sidebar_and_its_switch(self):
        for el in ("sidebar", "sidebar-toggle", "sidebar-search", "sidebar-list", "sidebar-foot"):
            self.assertIn(f'id="{el}"', self.html)
            # upstream split the list out of app.js: the code that reads these ids is in chats-ui.js
            self.assertIn(f'"{el}"', self.js + self.ui)
        # PORT NOTE (owner's decision): the fork removed single-chat mode and showed the list always. Upstream
        # keeps the list behind the drawer's chatList switch (off by default) and the owner kept that, so the
        # rail starts hidden. What must stay true is that the markup and the code agree about the rail.
        self.assertIn('id="sidebar" data-open="true" aria-label="Chats"', self.html)
        self.assertIn('$("sidebar").hidden = !on;', self.ui)
        self.assertIn('[hidden] { display: none !important; }', (Path(__file__).parent / "web" / "app.css").read_text(encoding="utf-8"))

    def test_a_tool_call_shows_what_the_model_is_typing(self):
        # todo #tool-args-stream: the page asks for a call's argument pieces as they are written and shows them in the block,
        # instead of a static "(being written)".  serve/test_mcp.py pins the server half.
        self.assertIn("body.strata_mcp_args = true;", self.js)
        self.assertIn('x.event === "args"', self.js)
        self.assertIn('delete t.argsText;', self.js)          # the finished arguments replace the streamed text
        self.assertIn("const args = t.arguments != null ? JSON.stringify(t.arguments, null, 2) : (t.argsText || \"\");",
                      self.js)                                  # one place decides how arguments read


    def test_a_chat_row_marks_what_is_happening_in_it(self):
        # one state slot per row, before the name: run (a turn answering there now), new (a reply that landed
        # while you were elsewhere), draft (text you typed and never sent). One at a time, that priority.
        css = (Path(__file__).parent / "web" / "app.css").read_text(encoding="utf-8")
        draft_rule = re.search(r"\.chat-item__title\.draft::before \{([^}]*)\}", css).group(1)
        self.assertIn('content: "*"', draft_rule)
        self.assertNotIn("color", draft_rule)             # the row's own ink; colour means something else here
        # run/new live in a 12px gutter on the row, absolutely placed: they cost no title width on any row
        self.assertIn("position: relative; padding-left: 12px;", css)
        self.assertIn(".chat-item__state { position: absolute; left: 4px;", css)
        # 4px in rather than a smaller ring: at left 0 the 12px ring touched the row's 10px corner radius and
        # looked like it was leaving the highlighted row; one more pixel of clearance reads better (the owner,
        # 2026-11-22). Size unchanged.
        self.assertIn(".chat-item__state.run::before { content: \"\"; position: absolute; inset: 0;", css)
        self.assertIn(".chat-item__state.run::before", css)
        # the slot is only emitted when there is a marker, so an ordinary row keeps its full title width; and it
        # is a node of its own, because a node thrown away and made again restarts its spin
        self.assertIn("paintRow(row, c);", self.body("chatItem"))
        self.assertIn('node("span", `chat-item__state ${want.cls}`)', self.body("paintMark"))
        self.assertIn("mark.className =", self.body("paintMark"))          # recoloured in place, not remade
        self.assertIn("const sameShape = plan.length === kids.length", self.body("renderSidebar", self.ui))
        self.assertNotIn("margin-left: 8px", css)                     # no fixed left slot costing every row width
        self.assertIn("animation: st-spin 0.9s linear infinite", css)     # happening now: accent, spinning
        self.assertIn(".chat-item__state.new::before", css)
        self.assertIn("background: var(--st-info)", css)                  # happened: blue, go read it
        item = self.body("chatItem")
        # the gutter mark carries the engine's phase, in the colours the pill and the Monitor already use
        # (todo #sidebar-spinner-states); the behaviour itself is driven in the node harness, case 108
        self.assertIn("(own || waiting) && (c.id !== chatId || showSpin)", self.body("markFor"))   # a turn, or a queue waiting
        # PHASE_TIP holds functions, not strings: chats-ui.js loads before i18n has a language to read, so a
        # module-level tr() call would run too early (the fork's were plain English, which is why these six
        # tooltips were never translated)
        self.assertIn('return {cls: `run ${phase}`, tip: PHASE_TIP[phase]()};', self.body("markFor"))
        for phase, colour in (("read", "--st-info"), ("wait", "--st-ink-muted"),
                              ("queue", "--st-warn-text")):     # the badge's colour, not the pill's
            self.assertIn(f".chat-item__state.run.{phase} {{ --spin: var({colour}); }}", css)
        # every phase spins, including queued - only reduced motion stops it (the owner, 2026-11-22)
        self.assertNotIn(".chat-item__state.run.queue::before { animation: none", css)
        self.assertIn("@media (prefers-reduced-motion: reduce)", css)     # the spinner does not have to spin
        self.assertIn("refreshSpinners();", self.body("poll"))            # the mark follows the phase, per poll
        self.assertIn("if (renaming) return;", self.body("refreshSpinners"))   # and never over a rename
        self.assertIn('$("spin-toggle").onclick', self.ui)   # the always-show switch (wired with the rail's others)
        self.assertIn("renderSidebar();", self.body("setBusy"))          # the list follows turn start/end
        self.assertIn("turn.chat.unread = true;", self.body("generateReply"))   # upstream's name for the turn
        self.assertIn("c.unread = false;", self.body("showChat", self.ui))

    def test_markdown_inside_a_user_bubble_stays_legible(self):
        """#code-inline-on-accent.  A user bubble is painted on --st-accent with --st-accent-ink text, so every
        markdown element inside it has to re-derive from the bubble's own ink or it is invisible.  Measured on the
        defaults: code.inline on a user bubble was background #1d2226 with inherited text #052e20 in dark (black
        on black) and #f7f7f7 with #ffffff in light (white on white); a link was green on the accent's own green.

        This whole block existed on the fork and was LOST in the 0.2.28 merge: the merge took upstream's app.css
        and upstream never had it, because upstream's user bubble is not painted on the accent.  It went unnoticed
        because CSS is the one part of this suite that nothing executes - no browser, no layout - so a dropped rule
        fails silently forever.  Fenced blocks were unaffected, which is why only inline code looked broken:
        .st-code carries its own dark palette in both themes (tokens.css).
        """
        css = (Path(__file__).parent / "web" / "app.css").read_text(encoding="utf-8")
        # the precondition that makes the block necessary at all: if upstream ever stops painting the user bubble
        # on the accent, these overrides become dead code and this test should be deleted with the reason
        self.assertIn(".st-msg--user .st-bubble{background:var(--st-accent);color:var(--st-accent-ink)",
                      (Path(__file__).parent / "web" / "components.css").read_text(encoding="utf-8"))
        for sel, want in (
            (".st-msg--user .st-bubble code.inline", "color: inherit"),
            (".st-msg--user .st-bubble code.inline", "var(--st-accent-ink) 14%"),
            (".st-msg--user .st-bubble h3, .st-msg--user .st-bubble h4", "var(--st-accent-ink)"),
            (".st-msg--user .st-bubble blockquote", "color: inherit"),
            (".st-msg--user .st-bubble hr", "var(--st-accent-ink) 40%"),
            (".st-msg--user .st-bubble th, .st-msg--user .st-bubble td", "var(--st-accent-ink) 34%"),
            (".st-msg--user .st-bubble a", "var(--st-accent-ink)"),
        ):
            m = re.search(re.escape(sel) + r" ?\{([^}]*)\}", css)
            self.assertIsNotNone(m, f"app.css has no rule for {sel} - a user-bubble markdown override was lost")
            self.assertIn(want, m.group(1), f"{sel} no longer sets {want}")

    def test_the_width_setting_reaches_every_column(self):
        """Owner, 2026-12-15: "large widths don't actually increase the .st-bubble past 900."  The setting drove
        --st-chat-max on .chat and on the composer, but .st-msg carried its own independent max-width: min(100%,
        900px) - so the column widened and the rows refused to follow, and the control looked broken past 900.
        One variable has to answer for every column meant to move together.
        (CSS: the harness cannot measure layout, so this pins the rule rather than the pixels.)"""
        css = (Path(__file__).parent / "web" / "app.css").read_text(encoding="utf-8")
        # each rule is found by the property under test, not by the bare selector: .st-msg is declared three
        # times (width, min-width, max-width) and a selector-shaped regex hits the first one and proves nothing
        for sel in (".chat", ".st-composer", ".st-msg"):
            m = re.search(re.escape(sel) + r" \{[^}]*max-width:\s*([^;]+);", css)
            self.assertIsNotNone(m, f"app.css has no max-width on {sel}")
            self.assertIn("var(--st-chat-max", m.group(1),
                          f"{sel}'s max-width does not follow the conversation-width setting: {m.group(1).strip()}")
        # a fixed max-width on a row, without the variable, is the bug returning. Checked per-rule rather than
        # by grepping the whole file: min(100%, 1100px) is also the FALLBACK inside var(--st-chat-max, 1100px),
        # so a whole-file search finds that string in perfectly correct code.
        for sel in (".chat", ".st-composer", ".st-msg"):
            m = re.search(re.escape(sel) + r" \{[^}]*max-width:\s*([^;]+);", css)
            self.assertNotIn("900px", m.group(1), f"{sel} is capped at a fixed 900px again")

    def test_a_long_code_line_cannot_push_the_page_wide(self):
        # a bubble is a flex item sized to its content, so one long line in a <pre> made a user's post wider than
        # the message. The assistant bubble was capped, the user's was not. (CSS only: the harness cannot measure
        # layout, so the width itself is the human's to confirm in a browser.)
        css = (Path(__file__).parent / "web" / "app.css").read_text(encoding="utf-8")
        self.assertIn(".st-bubble { max-width: 100%; min-width: 0; }", css)
        self.assertIn(".st-bubble .st-code { min-width: 0; }", css)
        self.assertIn(".st-bubble .st-code pre { max-width: 100%; overflow-x: auto; }", css)

    def test_a_live_html_block_is_sandboxed_and_has_three_views(self):
        """item html-block-preview.  The behaviour is case 116 of test_chat_sidebar.js; what the node harness
        cannot show is the frame's isolation and the CSS that makes Code / Split / Full mean anything."""
        # PORTED TO UPSTREAM (item html-block-preview). The fork carried its own FRAME_SANDBOX =
        # "allow-scripts allow-modals"; upstream's preview.js is stricter and does more, so the fork's string
        # is gone rather than re-added. What must stay true is the isolation, and it is now asserted against
        # upstream's implementation: no allow-same-origin (that would hand the frame this page's origin, and
        # with it the chat records in this browser), a per-frame CSP, no referrer, and a frame that is
        # created rather than reused because sandbox only counts on creation.
        self.assertIn('const SANDBOX = {static: "", scripts: "allow-scripts"}', self.preview)
        self.assertIn('f.setAttribute("sandbox", scripts ? SANDBOX.scripts : SANDBOX.static);', self.preview)
        self.assertIn('f.setAttribute("referrerpolicy", "no-referrer");', self.preview)
        self.assertIn("default-src 'none'", self.preview)
        # one sandbox string, and it never carries this page's origin
        self.assertNotIn("allow-same-origin\"", self.js + self.preview)
        self.assertNotIn("allow-same-origin'", self.js + self.preview)
        self.assertIn('f.srcdoc = doc;', self.preview)      # the source reaches the frame as a document, once
        css = (Path(__file__).parent / "web" / "components.css").read_text(encoding="utf-8")
        for rule in (".st-code--run .st-code__frame{display:block}", ".st-code--run pre{display:none}",
                     ".st-code--split{display:grid", ".st-code--full{position:fixed;inset:0;z-index:80"):
            self.assertIn(rule, css)
        # an iframe with no height of its own is 150 px tall, and a 1fr row in an auto-height grid gives it
        # exactly that - so the split preview has to be told how tall it is
        split = re.search(r"\.st-code--split \.st-code__frame\{([^}]*)\}", css).group(1)
        self.assertRegex(split, r"height:\s*min\(")
        rows = re.search(r"\n\.st-code--split\{[^}]*grid-template-rows:([^;}]*)", css).group(1)
        self.assertNotIn("minmax(0,1fr)", rows)  # ordinary split: the block has no definite height, so a 1fr
                                                 # row resolves to content - and an iframe's content is 150 px
        full_rows = re.search(r"\n\.st-code--full\.st-code--split\{([^}]*)\}", css).group(1)
        self.assertIn("minmax(0,1fr)", full_rows)   # full screen: the block IS definite, so 1fr is real
        full_split = re.search(r"\.st-code--full\.st-code--split \.st-code__frame\{([^}]*)\}", css).group(1)
        self.assertIn("height:100%", full_split)   # NOT auto: a replaced element falls back to 150 px
        self.assertNotIn("height:auto", full_split)
        # DROPPED (few-changes decision): the Code / Split / Full view toggle is fork-only JS
        # (enterCodeFull / leaveCodeFull / codeMode, and Escape leaving Full first). Upstream ships the frame
        # CSS but no toggle, and its sandbox is stricter than the fork's - so the views are not worth the
        # divergence. The reason this test exists at all - the frame must never get this page's origin, or a
        # model's page could read the chat records in this browser - is asserted above against upstream's
        # implementation, which is the stronger of the two.

    def test_a_code_block_has_its_own_scroll_box(self):
        """Keeping a growing block's scrollTop only means anything if the block can scroll at all.  With no
        height limit the <pre> grows to fit whatever the model writes, so "scroll the code block" means
        scrolling the chat - which the page is pulling back to the bottom every frame (item code-block-scroll,
        the owner's report 2026-11-22).  The layout itself is the human's to confirm in a browser."""
        css = (Path(__file__).parent / "web" / "components.css").read_text(encoding="utf-8")
        rule = re.search(r"\.st-code pre\{([^}]*)\}", css).group(1)
        self.assertIn("overflow:auto", rule)
        self.assertIn("max-height:", rule)
        full = re.search(r"\.st-code--full pre[^{]*\{([^}]*)\}", css).group(1)
        self.assertIn("max-height:none", full)        # maximized, it uses the window instead of 65vh
        # PORTED TO UPSTREAM's shape (item code-block-scroll). The fork grew each code block in place
        # (syncCode / growCode), so it captured the scroll around its own write. Upstream rebuilds the whole
        # bubble with innerHTML every frame, so the capture-and-restore happens around that rebuild instead -
        # same rule, same reason: without it a wide block cannot be read across while it streams, because the
        # browser clamps a scroll offset that no longer fits and scrollLeft falls to 0 every frame.
        # RETARGETED 2026-12-15. These pinned the capture inside updateAssistant by its source text
        # (`follow: at};`, `now[i].scrollLeft = was[i].left;`). Two changes moved it: the capture went into the
        # scrollBoxSnapshot() helper, and the flat index-matched arrays were dropped - opening a tool block adds
        # two <pre> boxes, so every box after the one clicked shifted by two and got somebody else's offset
        # ("clicking a bubble scrolls the page somewhere strange"). The invariant was never the spelling; it is
        # that the geometry is read BEFORE the write, and that the reader's box is never moved on their behalf.
        upd = self.body("updateAssistant")
        snap = self.body("scrollBoxSnapshot")
        self.assertIn("follow: nearEnd(pre, 48)", snap)        # the decision is taken in the capture
        self.assertIn("touched: !!pre._readerTouched", snap)   # ...and carried across a rebuild, with the box
        self.assertLess(upd.index("const was = scrollBoxSnapshot(bubble);"),
                        upd.index("const next = answerHtml(m);"),
                        "the scroll geometry must be read before the bubble is written")
        # ownership is consulted, not absolute: the reader's flag only wins while they are away from the box's
        # own end, so a box that was scrolled once still follows later (the sticky version was half of
        # "it doesn't autoscroll to the bottom either")
        self.assertIn("if (box._readerTouched && !atOwnEnd) {", upd)
        self.assertIn("box.scrollLeft = prev.left;", upd)      # horizontal is always preserved
        # a streaming tool call's argument box is rebuilt the same way and clamps the same way, so it is
        # captured by the same pass; the node harness cannot drive that path, so the wiring is pinned here
        self.assertIn("SCROLL_BOXES", snap)                    # ONE selector, used on both sides
        self.assertIn("scrollBoxKeys(bubble, now)", upd)       # and the same keys on the restore side
        self.assertIn('.st-code pre, .tool-call__pre, .st-collapse__body.thinking',
                      self.js)                                     # ...and it covers all three kinds of box


    def test_the_copy_sizes_and_the_file_name(self):
        """PARTLY RESTORED (2026-12-10). The fork had one copy button in three sizes (plain = the answer,
        Shift = with the thinking, Ctrl/Cmd+Shift = with the tool calls too), one builder shared by the
        clipboard and the saved file so the two could not drift, and a saved file named for the conversation
        rather than only for the day. All three were on the dropped list at the merge; the owner asked for the
        copy sizes back, and they are in - see test_the_saved_markdown_follows_the_screen and case 138 of
        serve/test_chat_sidebar.js. The conversation-named file came with the import/export work (exportChatMd
        uses safeFileName(chatTitle(c))); the composer's own Export button still writes the day-only
        strata-chat-<day>.md, which is what the assertions below pin.

        Not silently: the export's SHAPE is load-bearing for the import half, which is covered - history.js
        parseChatMarkdown reads the "## You" / "## <model>" headings back into chats, and
        serve/test_web_history.js pins that round trip, including a "## " line inside a fence and the
        Thinking/Tool <details> blocks the export writes for itself. The ordering the fork's export preserved
        is the ordering the screen shows, pinned on the screen itself (cases 33 and 34 of the node harness).
        """
        self.assertIn("data-msg-copy", self.js)                 # one copy button, on the answer
        # upstream's day-only file name is kept, and it is built in one place now: the composer's export
        # button and the chat row's Export both go through chatMarkdown() + downloadBlob(), so the two cannot
        # drift into two different files
        self.assertIn("strata-chat-", self.js)
        self.assertIn("new Blob([chatMarkdown({messages})], {type: \"text/markdown\"})", self.js)
        self.assertIn("function chatMarkdown(c)", self.js)


    def test_the_saved_markdown_follows_the_screen(self):
        """RESTORED 2026-12-10 - and the reasoning that retired it was wrong.

        This was dropped because a saved multi-round turn could only keep "which thought led to which call" by
        walking the fork's bubble parts, and the bubble layer is not ported. It turns out the ordering does not
        need the layer: answerHtml interleaves thinking, text and calls from thinkRuns / roundCuts / t.at, and
        turnMarkdown now walks those SAME primitives, so the screen, the clipboard and the file agree without
        any part objects. The owner asked for the fork's three copy levels back; one shared builder is what
        stops them drifting into two versions of a turn.

        Coverage: serve/test_chat_sidebar.js case 138 asserts the order (thought, what it said, its call, next
        thought, the answer) at all three copy levels and for chatMarkdown, and fails if the interleave or the
        levels are removed. ThinkingPerRound still pins the on-screen ordering.
        """
        self.assertIn("function turnMarkdown(m, level = 2)", self.js)
        self.assertIn("function toolMarkdown(t)", self.js)
        self.assertIn("${turnMarkdown(m, 2)}", self.js)       # the export calls the shared builder
        self.assertIn("function answerHtml(m)", self.js)

    def test_a_turn_keeps_its_own_conversation_while_you_read_another(self):
        # todo #switch-while-running: switching chats mid-answer used to be refused, and the reason it could not simply be allowed
        # is that send() captured one element and renderChat() destroys them all (LESSONS.md, render-path trap 1).
        # The turn now belongs to a chat, and the row is looked up each frame.
        self.assertIn("function rowOf(m, c = chat)", self.js)
        # PORTED TO UPSTREAM: the fork's startTurn is generateReply there, and its paint resolves the row each
        # frame.  It no longer says `if (el)` and drops the frame silently: a paint that finds no row, or that
        # skips its rebuild because the reader has text selected, is re-armed (deferPaint /
        # flushDeferredPaints) - a deferred frame with no wake-up is how a finished answer kept a stale row
        # while the tool round looked hung (case 141, 2026-12-10).
        self.assertIn("const el = rowOf(m, turn.chat);", self.body("generateReply"))
        self.assertIn("deferPaint(m, turn.chat);", self.body("generateReply"))
        self.assertIn("function flushDeferredPaints()", self.js)
        self.assertIn('document.addEventListener("selectionchange"', self.js)
        # the turn records which conversation it belongs to - and with the queue it can belong to one that is
        # not on screen at all
        self.assertIn("chatId, chat};", self.js)
        self.assertIn("turns.push(turn);", self.body("generateReply"))
        self.assertIn("const turnIn = (id) => turns.find((t) => t.chatId === id) || null;", self.js)
        self.assertIn("saveChat(turn.chat, false);", self.body("generateReply"))   # not a new event in its life
        self.assertNotIn('$("chat").lastElementChild', self.js)         # the capture that made this unsafe is gone
        self.assertIn("function saveChat(c = chat, moved = true)", self.ui)
        oc = self.body("openChat", self.ui)
        self.assertNotIn("Still writing", oc)                             # reading another chat is allowed now
        # deleting a chat that owns a turn is not allowed - and with a turn per chat, "owns a turn" is per chat
        self.assertIn("if (turnIn(c.id))", self.body("deleteChat"))

    def test_the_composer_keeps_its_text_per_conversation(self):
        # the box keeps what you typed: per chat across a switch, and across a reload.  Every draft is keyed by
        # its chat's OWN id now, a blank chat included.  It used to be the shared key "blank" because blank
        # chats were never written to the store and newChat() invented a fresh id on every load; that shared
        # key is what made two blank chats share one composer, and the owner asked for several blank chats
        # (2026-12-24).  A blank chat now earns its record when it first holds text (saveDraft), which is what
        # makes the id stable enough to key on.  Behaviour: node cases 31 and 171.
        self.assertIn('const draftKeyOf = (id) => "draft." + id;', self.js)
        self.assertIn("const draftKey = () => draftKeyOf(chatId);", self.js)
        self.assertIn("if (v && listOn && !messages.length && !chat._drafted)", self.body("saveDraft"))
        self.assertIn("const LEGACY_BLANK_DRAFT = \"draft.blank\";", self.js)   # an old draft is carried, not lost
        show = self.body("showChat", self.ui)
        self.assertIn("if (c.id !== chatId) saveDraft();", show)
        self.assertIn("loadDraft();", show)
        self.assertIn('addEventListener("input", () => { autosize(); saveDraft(); });', self.js)
        self.assertIn("store.set(key, \"\");", self.body("send"))      # the key is taken before the message lands
        self.assertNotIn("chats.find((c) => !c.messages.length)", self.body("startChat", self.ui))
        self.assertIn("loadDraft();", self.body("openChats", self.ui))   # the list loads it once the store answers

    def test_the_thinking_block_follows_only_if_you_were_at_its_bottom(self):
        # the thinking body is its own scroll container (.st-collapse__body.thinking, max-height 420px in
        # app.css).  The chat already follows the answer only when you are at the bottom of it; the block had
        # nothing, so new thinking ran out of sight below the fold.
        # PORTED to upstream + per-round thinking: each round's thinking body now lives in the bubble, and the
        # follow rule is the same capture-and-restore that already protects code blocks and tool argument
        # boxes, with the thinking body added to the selector. That covers every round rather than only the
        # live one, and it is one mechanism instead of three.
        # RETARGETED 2026-12-15 with the capture/restore move into scrollBoxSnapshot() (see
        # test_a_code_block_has_its_own_scroll_box for why the flat index-matched arrays were dropped).
        upd = self.body("updateAssistant")
        snap = self.body("scrollBoxSnapshot")
        self.assertIn("SCROLL_BOXES", snap)
        self.assertIn(".st-code pre, .tool-call__pre, .st-collapse__body.thinking", self.js)
        self.assertIn("follow: nearEnd(pre, 48)", snap)
        # A thinking body is the case the element-level flag cannot cover: a live thought is rebuilt whenever the
        # diff cannot grow it in place, and the rebuilt node has no flag, so the follow rule came back and
        # dragged the reader down a frame after they scrolled - "impossible to scroll thinking bubbles while it's
        # thinking" (owner, 2026-12-15). The pin therefore has to travel in the SNAPSHOT, keyed by position, and
        # be written back onto the new node. The node harness cannot show this: its stub boxes survive an
        # innerHTML write, so it never loses the flag the way a browser does.
        self.assertIn("touched: !!pre._readerTouched", snap)
        self.assertIn("if (prev && prev.touched) box._readerTouched = true;", upd)
        # RETARGETED 2026-12-16: the flag used to be absolute (`if (box._readerTouched) continue`), so one
        # accidental wheel inside a thought left it frozen for the rest of the turn - the owner's "I can't
        # scroll, and it doesn't autoscroll to the bottom either".  It is now consulted alongside the box's own
        # end, and the drag listener clears it when the reader scrolls back to the end.
        self.assertIn("if (box._readerTouched && !atOwnEnd) {", upd)
        self.assertIn("if (nearEnd(box, 48)) box._readerTouched = false;", self.js)
        self.assertIn('function nearBottom() { return nearEnd($("chat-scroll"), 120); }', self.js)



    def test_the_chat_list_name_uses_the_whole_row_until_you_hover(self):
        """PORTED BACK at the owner's request. The row used to carry three buttons held open by `opacity: 0`,
        which keeps their space reserved: in a 260px rail (228px of content, 16px of the title's own padding)
        that cost the chat's name ~64px for controls nobody could see. There is one overflow button now, and it
        appears on hover instead of standing in a reserved gutter."""
        css = (Path(__file__).parent / "web" / "app.css").read_text(encoding="utf-8")
        base = re.search(r"\.chat-item__actions \{([^}]*)\}", css).group(1)
        self.assertIn("display: none", base)
        self.assertNotIn("opacity", base)
        self.assertIn(".chat-item:hover .chat-item__actions, .chat-item:focus-within .chat-item__actions { display: flex; }", css)
        # the field owns the row while renaming, and where there is no hover to summon it, show it
        self.assertIn(".chat-item:has(.chat-item__input) .chat-item__actions { display: none; }", css)
        self.assertIn("@media (hover: none) { .chat-item__actions { display: flex; } }", css)
        # and exactly one control lives in that span
        self.assertIn("acts.appendChild(more);", self.body("chatItem", self.ui))
        self.assertEqual(1, self.body("chatItem", self.ui).count("st-btn--icon"))   # one control, not three

    def test_nothing_pretends_to_be_output(self):
        # todo #no-placeholder: no "Writing" placeholder, no fake caret, and no answer bubble until there is real output.
        # (The word "Writing" survives in one place on purpose: TOOL_STATE's label for a tool call that is being
        # written, which IS real output.)
        self.assertNotIn('<span class="muted cursor">Writing</span>', self.js)
        self.assertNotIn('<span class="cursor">', self.js)
        self.assertNotIn("const ph =", self.js)                          # the placeholder branch is gone
        self.assertNotIn('classList.add("cursor")', self.js)             # and the caret with it
        # the error is shown in an element of its own, and written with textContent - never interpolated into
        # markup, so an error string containing HTML cannot inject. It now lives in a slot under the bubble
        # rather than replacing it (#error-not-replace-chat), and where an error is composed into markup
        # (a tool result) it is escaped instead.
        self.assertIn("function syncError(el, m) {", self.js)
        self.assertIn("box.textContent !== m.error", self.js)      # textContent, and only when it changed
        self.assertIn('<div class="msg-error">${esc(s.error)}</div>', self.js)
        self.assertNotIn("bubble.innerHTML = `<div class=\"msg-error\"></div>`;", self.js)
        css = (Path(__file__).parent / "web" / "app.css").read_text(encoding="utf-8")
        self.assertNotIn(".cursor::after", css)
        self.assertIn("@keyframes blink", css)                           # the Running/Writing tool badge blinks
        # the reason a turn failed is a block under the bubble, not a replacement for it (todo
        # #error-not-replace-chat): the row keeps its thinking, its calls and its half-written answer.  Scoped to
        # .st-msg because the MCP server card uses .msg-error for a plain line of text.
        self.assertIn(".st-msg .msg-error { display: flex;", css)
        self.assertNotIn("if (m.error) {\n    bubble.innerHTML", self.js)
        upd = self.body("updateAssistant")
        self.assertIn("const hasOutput = !!m.text || !!(m.tools && m.tools.length) || !!m.reasoning;", upd)
        self.assertIn("syncError(el, m);", upd)
        self.assertIn("bubble.hidden = !hasOutput;", upd)
        self.assertIn('el.querySelector(".st-msg__meta").hidden = false;', upd)   # stays visible during a turn so live stats show
        # PORTED TO UPSTREAM's shape: its thinking lives in a <details> outside the bubble, so the fork's
        # "thinking-only" class and the `&& !m.reasoning` guard have no counterpart. An empty bubble is a box
        # around nothing either way, and hiding it outright is the simpler equivalent. The meta row stays
        # visible during a turn so the live figures have somewhere to go (#edit-posts).
        # (the fork's ".st-bubble .st-collapse.think" spacing rule is not ported: it existed because the fork
        # nests thinking inside the bubble, where it needed its own margin. Upstream keeps thinking a sibling
        # of the bubble in the row, which already spaces its children.)
        # a collapsed thinking block previews one line of it, like a tool block previews its result
        self.assertIn(".st-collapse.think .think-preview {", css)
        self.assertIn(".st-collapse.think[open] .think-preview { display: none; }", css)
        self.assertIn('<span class="think-preview muted">${esc(thinkPreview(text))}</span>', self.js)
        self.assertIn("const thinkPreview = (t) => t.replace(/\\s+/g, \" \").trim().slice(0, 200);", self.js)
        # (the fork's version of this checked that a live thinking part re-took its slice on every paint -
        # "the first-word bug". Upstream rebuilds the block from m.reasoning each frame, so a slice cannot go
        # stale; the same invariant is pinned on the markup instead by case 34 of serve/test_chat_sidebar.js.)
        self.assertNotIn(".st-work", css)                              # the container is gone, and so is its CSS

    def test_an_open_tool_block_hides_its_one_line_preview(self):
        # todo #hide-preview-when-open: the preview line in the summary row duplicates the arguments and the
        # result that appear right below it once the block is open.  The thinking block has done this for a
        # while; a tool block did not.  CSS only - the element is still built, so a closed block keeps it and
        # toolSync keeps updating it every frame.
        css = (Path(__file__).parent / "web" / "app.css").read_text(encoding="utf-8")
        self.assertIn(".tool-call[open] .tool-call__preview { display: none; }", css)
        self.assertIn(".tool-call__preview { flex: 1;", css)           # the closed block's rule is untouched
        self.assertIn('<span class="tool-call__preview muted">${esc(preview.slice(0, 200))}</span>', self.js)
        # PORT NOTE: the fork refreshed the preview line in place every frame (toolSync reached for the node).
        # Upstream writes the whole block each frame, so the preview is simply part of that string - it cannot
        # go stale, which is what the old wiring was there to prevent. Case 45 of the node harness pins the
        # preview the reader sees when the block folds.

    def test_the_sidebar_width_is_the_readers_and_is_checked(self):
        # todo #sidebar-resize: drag the grip on the chat list's right edge and the width is kept in this
        # browser.  What the harness cannot see (it has no layout) is pinned here as wiring: the grip exists,
        # the width goes through a custom property with the old 260px as its fallback, and the stored number
        # is validated before it is used.  What the width must NOT be is a sampling setting - see LESSONS.md
        # on the drawer's dirty check; the behaviour side is case 84/85 in test_chat_sidebar.js.
        for el in ("sidebar-resize",):
            self.assertIn(f'id="{el}"', self.html)
            # the grip is wired in whichever script owns the sidebar - upstream moved that to chats-ui.js
            self.assertIn(f'"{el}"', self.js + self.ui)
        self.assertIn('role="separator" aria-orientation="vertical" tabindex="0"', self.html)
        css = (Path(__file__).parent / "web" / "app.css").read_text(encoding="utf-8")
        rail = re.search(r"\.chat-sidebar \{([^}]*)\}", css).group(1)     # so a failure names the rule, not the file
        self.assertIn("width: var(--sidebar-w, 260px);", rail)             # the fallback is the old fixed width
        self.assertIn("position: relative;", rail)                         # the grip is placed against the rail
        self.assertIn(".sidebar-resize { position: absolute;", css)
        self.assertIn(".chat-sidebar[data-open=\"false\"] .sidebar-resize { display: none; }", css)
        self.assertIn("@media (hover: none) { .sidebar-resize { display: none; } }", css)
        self.assertIn(".chat-sidebar[data-open=\"false\"] { width: 60px; }", css)   # the rail rule still wins
        # the sidebar code lives in chats-ui.js on upstream's layout; `side` is the same file's own variable
        both = self.js + self.ui
        self.assertIn('side.style.setProperty("--sidebar-w", sidebarW + "px");', both)
        self.assertNotIn('$("sidebar").style.width', both)      # an inline width would beat the rail rule
        self.assertIn("if (!sidebarOpen) return;", both)        # no width to change on a collapsed rail
        defaults = re.search(r"const DEFAULTS = \{[^}]*\}", self.js).group(0)
        self.assertNotIn("sidebarw", defaults)                     # not a drawer control, not sent anywhere
        self.assertIn('store.get("sidebarw", null)', both)
        self.assertIn('store.set("sidebarw", sidebarW)', both)
        sane = self.body("storedSidebarW", self.ui)
        self.assertIn("typeof v !== \"number\" || !Number.isFinite(v) || v < SIDEBAR_MIN || v > SIDEBAR_MAX", sane)


    def test_a_block_the_reader_touched_is_not_folded_and_a_call_folds_on_the_next_output(self):
        """todo #tool-fold-on-next-output, retargeted (policy 1). The fork marked a box the reader had touched
        on the element (det.dataset.touched = "1") and its per-part refresh carried the flag; that was its
        bubble layer's mechanism, and the layer is not ported. Upstream keeps the reader's choice on the
        MESSAGE instead - m._thinkOpen per round, t.open per call - which is stronger across a rebuild, because
        the element is thrown away every frame and the message is not.

        The fold rule itself is ported and pinned here: a call is open while it is writing or running, and
        folds once the model moves past it (text grew beyond t.at, reasoning beyond t.rat, or a later call
        arrived). Cases 45, 48 and 86 of serve/test_chat_sidebar.js drive the whole sequence through a stream;
        case 24 pins the click, and ThinkingPerRound below pins the thinking half.
        """
        self.assertIn('const toolLive = (t) => t.state === "writing" || t.state === "running";', self.js)
        self.assertIn("const toolFollowed = (m, t, k) => !!m && ((m.text || \"\").length > (t.at || 0) ||", self.js)
        self.assertIn('(m.reasoning || "").length > (t.rat || 0) ||', self.js)
        self.assertIn('(k == null ? (m.tools || []).indexOf(t) : k) + 1 < (m.tools || []).length);', self.js)
        self.assertIn('settings.show === "live" ? (toolLive(t) || (!!streaming && !toolFollowed(m, t, k)))', self.js)
        # and the reader's own choice outranks the policy, for the turn it was made in
        self.assertIn("t.open !== undefined ? !!t.open", self.js)
        # ...and for thinking the same, from the CLICK - never from a toggle event.  A browser fires toggle
        # when the PAGE inserts a <details open>, which is what every repaint of a live thinking block does,
        # so the page was storing its own rendering as a reader choice and "Fold when done" never folded
        # (the owner, 2026-12-10).
        self.assertIn("(m._thinkOpen = m._thinkOpen || {})[i] = !thinkWant(m, r, streaming);", self.js)
        self.assertNotIn('addEventListener("toggle"', self.js)
        # the scroll that marks a box as the reader's own is upstream's, on the scroller rather than per box
        self.assertIn('s.addEventListener("scroll", () => {', self.js)
        self.assertIn("stickToBottom = followAfterScroll(", self.js)

    def test_the_autoscroll_backs_off_when_the_reader_fights_it(self):
        """The chat follows a streaming answer only while the reader is at the bottom, and stops the moment
        they scroll up - and it must not switch itself off for good because of the page's OWN scroll.

        PORTED TO UPSTREAM'S RULE (todo #autoscroll-cooldown).  Our implementation remembered where it had
        scrolled to (autoTop) and compared the next scrollTop against it, which forced a subtle workaround:
        a real browser CLAMPS scrollTop to the bottom, so autoTop has to be read back after the assignment -
        recording scrollHeight instead would make the page's own follow look like the reader fighting it, and
        the follow would disable itself permanently.  Upstream's followAfterScroll() sidesteps the whole trap:
        it decides from the distance to the bottom and the time since the reader last touched the page, so
        there is no remembered position to misread.  Adopted, because it is both simpler and free of the
        clamping hazard.

        The rule is now exercised as the pure function it is, rather than pinned as event-wiring strings -
        upstream's browser suite does NOT cover this behaviour (tools/webtest/browser_test.mjs only checks the
        page does not scroll sideways), so dropping the assertion would have deleted the coverage outright."""
        if not shutil.which("node"):
            self.skipTest("node is not installed")
        start = self.js.index("const FOLLOW_SLACK")
        end = self.js.index("\n}\n", self.js.index("function followAfterScroll(")) + 3
        js = self.js[start:end] + r"""
// [distance to the bottom, was following, ms since the reader last touched the page, expect follow]
const CASES = [
  [0,   false, 9999, true],    // at the bottom: resume, even long after they scrolled up
  [24,  false, 9999, true],    // exactly FOLLOW_SLACK
  [25,  true,  9999, true],    // just past it, no recent input, was following: keep following
  [25,  false, 9999, false],   // just past it, was not following: no reason to resume
  [25,  true,   100, false],   // a scroll moments after the reader moved is THEIRS, not ours
  [500, true,  9999, false],   // far away: never resume
];
const bad = [];
for (const [d, was, ms, want] of CASES) {
  const got = followAfterScroll(d, was, ms);
  if (got !== want) bad.push({d, was, ms, want, got});
}
console.log(JSON.stringify(bad));
"""
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "follow_rule.js"
            path.write_text(js, encoding="utf-8")
            result = subprocess.run(["node", str(path)], capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr.strip())
        self.assertEqual(json.loads(result.stdout), [], "followAfterScroll broke the follow rule")
        # and the wiring that makes the rule run at all: the scroll handler feeds it, and an upward wheel
        # or PageUp/ArrowUp/Home stops the stick immediately
        self.assertIn("stickToBottom = followAfterScroll(", self.js)
        self.assertIn('addEventListener("wheel"', self.js)
        self.assertIn('["PageUp", "ArrowUp", "Home"].includes(e.key)', self.js)


    def test_the_mcp_panel_is_the_same_control_as_the_card(self):
        """DROPPED BY THE OWNER, RETIRED: the composer's MCP wrench panel was a shortcut to the MCP card - one
        state, one write path. The owner's decision list says to drop it ("Settings already has the switches"),
        so mcp-btn, the picker and its popover placement are not on this branch, and the fork's fourth
        Settings tab is not either (the card is upstream's, in the Monitor).

        Not silently: what the panel shared - the ONE state and the ONE write path - is still true and still
        pinned. test_the_mcp_card_holds_the_tool_name_aliases pins the card; cases 90 and 91 of
        serve/test_chat_sidebar.js drive the chips, the switch, the auto-apply and Undo through the card, and
        test_runconfig pins that there is one POST /mcp write path.
        """
        for gone in ("mcp-btn", "openMcpPicker", "mcp-picker"):
            self.assertNotIn(gone, self.html)
            self.assertNotIn(gone, self.js)
        # placePopover IS on the branch now - it serves the edit-mode menu and the chat row's menu - but there
        # is still exactly one MCP surface: the card. That is what this test was really protecting.
        self.assertIn("function openPopover", self.js)
        self.assertIn("function mcpCardHtml(s)", self.js)       # one card, one write path
        self.assertIn("async function mcpWrite(body, label)", self.js)

    def test_no_array_method_is_called_on_a_live_collection(self):
        """The harness's `children` is a plain JS array; a browser's is an HTMLCollection, which has no
        find/some/every/map/filter/reduce. So every one of those calls passes here and throws on the page -
        three of them shipped on 2026-11-22 and the owner caught them.  No runtime test can cover this class,
        so the guard is textual: no array method directly on .children / .childNodes / .cells /
        querySelectorAll(...).  Indexing, .length and for..of are fine and are not flagged."""
        bad = re.findall(r"\.(children|childNodes|cells|querySelectorAll\([^)]*\))"
                         r"\.(find|some|every|map|filter|flatMap|reduce|includes|indexOf|at|slice|concat)\b", self.js)
        self.assertEqual(bad, [], f"live collections used as arrays: {bad[:6]}")
        # `x.children || []` looks like a guard but still hands back the HTMLCollection; spread it or use
        # Array.from before reaching for an array method
        self.assertEqual(re.findall(r"\.children \|\| \[\]", self.js), [],
                         "`.children || []` does not convert anything")



    def test_the_settings_tab_holds_the_mcp_server_form(self):
        """todo #settings-page, ported back at the owner's request: a fourth view holding the controls, so the
        Info page keeps only what actually informs. The MCP card, the server form, the run config, the system
        prompt, the prompt inspector, whole-conversation import/export and this browser's own settings all
        live here - and the Load/Unload control, which was a header button and ate width the tab strip needs."""
        self.assertIn('data-tab="settings"', self.html)
        self.assertIn('id="view-settings"', self.html)
        m = re.search(r'tab = \[([^\]]*)\]\.includes\(name\)', self.js)
        known = set(re.findall(r'"([a-z]+)"', m.group(1)))
        self.assertTrue({"chat", "monitor", "about", "settings"} <= known, "showTab knows the Settings view")
        self.assertIn('if (tab === "settings") { mcpSnapshot(); loadMcp(); loadConfig(); renderSysCard(); }', self.js)
        # the controls, in the Settings section - and NOT in About any more
        def section(name):
            m = re.search(r'<section class="view view--%s".*?</section>' % name[5:], self.html, re.S)
            return m.group(0) if m else ""
        settings, about = section("view-settings"), section("view-about")
        self.assertTrue(settings and about, "both sections exist")
        for moved in ('id="cfg-card"', 'id="api-key"', 'id="dark-toggle"', 'id="mcp-card"',
                      'id="sys-card"', 'id="insp-card"', 'id="chats-card"', 'id="unload-btn"'):
            self.assertIn(moved, settings, "%s belongs on the Settings tab" % moved)
            self.assertNotIn(moved, about, "and not on the Info page")
        for info in ('id="facts-engine"', 'id="facts-hw"', 'id="facts-api"'):
            self.assertIn(info, about, "the Info page keeps what actually informs")
        # the header carries no theme switch and no unload button
        header = re.search(r"<header.*?</header>", self.html, re.S).group(0)
        self.assertNotIn('id="theme-btn"', header)
        self.assertNotIn('id="unload-btn"', header)
        # and the chat rail's gear is how you get there from a chat
        self.assertIn('$("sidebar-settings").onclick = () => showTab("settings");', self.ui)
        css = (Path(__file__).parent / "web" / "app.css").read_text(encoding="utf-8")
        self.assertIn(".settings { max-width: 860px;", css)
        self.assertIn(".view--monitor, .view--about, .view--experts, .view--settings { overflow-y: auto; }", css)
        # a textarea is not a one-line input: .st-input's 44px height and zero vertical padding made every
        # argument list a clipped strip with no padding above the text
        self.assertIn(".mcp-form textarea.st-input { height: auto; min-height: 6em; padding: 10px 14px;", css)

    def test_the_mcp_card_holds_the_tool_name_aliases(self):
        """todo #mcp-tool-alias: the alias box lives under the servers, in the one card that changes MCP.  The
        typing, the poll that must not eat a half-written line, and the Save are driven in
        serve/test_chat_sidebar.js (case 124); what is pinned here is the markup and the wiring."""
        for el in ("mcp-alias", "mcp-alias-box", "mcp-alias-list", "mcp-alias-save", "mcp-alias-sum"):
            self.assertIn(f'id="{el}"', self.html)
        self.assertIn('$("mcp-alias-save").onclick = mcpAliasSave;', self.js)
        self.assertIn('$("mcp-alias-box").addEventListener("input"', self.js)
        self.assertIn("renderMcpAliases();", self.body("renderMcp"),  # redrawn with the card, keeps a poll
                      "the box is redrawn with the rest of the card, so a poll keeps it current")
        # it goes through the one write path, not a fetch of its own (test_runconfig pins that there is one)
        self.assertIn("mcpWrite({mcp_aliases: aliasPairs(box.value)}", self.js)
        css = (Path(__file__).parent / "web" / "app.css").read_text(encoding="utf-8")
        self.assertIn(".mcp-alias__row.dead { opacity: .55; text-decoration: line-through; }", css,
                      "a pair with no tool behind it reads the way a disabled tool chip already does")
        # the words the reader sees (AGENTS.md: new UI text needs a check pinning the exact string).  Each half
        # is pinned as it stands, so re-wrapping the sentence in the source is not a test failure.
        self.assertIn("Tool name aliases", self.html)
        self.assertIn("Used only", self.html)
        self.assertIn("when that name matches no tool, so it can never hide one.", self.html)
        self.assertIn("a name the model writes = the tool it means", self.html)
        self.assertIn("with no tool behind it", self.js)
        # nothing is written as you type: the field listeners repaint the preview of the command line only.
        # PORTED to upstream's wiring (one listener on the box rather than the fork's shared forEach over text
        # fields), so the property is asserted rather than the spelling: typing repaints, and never posts.
        self.assertIn('$("mcp-alias-box").addEventListener("input"', self.js)
        box_wire = re.search(r'\$\("mcp-alias-box"\)\.addEventListener\("input", \(\) => \{[^}]*\}\);', self.js).group(0)
        self.assertIn("renderMcpAliases()", box_wire)
        self.assertNotIn("mcpWrite", box_wire)
        self.assertNotIn("mcpPost", box_wire)
        # PORT NOTE: the fork also carried the server ENTRY form here - the command line a server runs, said
        # out loud before it is written, and a delete confirm naming that command (SECURITY.md) - plus the
        # wrench panel's Add / Edit / Delete. None of it is on this branch (gap 5 in serve/test_chat_sidebar.js),
        # so adding or removing a server means editing the run config by hand. What the card does carry:
        self.assertIn("function mcpUndoRow()", self.js)                # one write, one way back
        self.assertIn("mcpCostText()", self.js)
        # PORT NOTE (policy 1, and gap 5 in serve/test_chat_sidebar.js): the fork moved the MCP controls to a
        # fourth Settings tab and stripped the Monitor's card. Upstream keeps one card, in the Monitor, and
        # this branch adopted that - with the fork's switches, chips, Undo and aliases grafted onto it. What
        # still matters, and is what the old assertions were really protecting, is that there is ONE place on
        # the page where MCP state is shown and written. A second copy is how they drift.
        self.assertEqual(self.html.count('id="mcp-card"'), 1)
        self.assertEqual(self.html.count('id="mcp-list"'), 1)
        self.assertEqual(self.html.count('id="mcp-sum"'), 1)
        self.assertEqual(self.js.count('$("mcp-list").innerHTML'), 1)     # one writer
        for gone in ("mcp-goto-settings", "mcpSwitchState", "mcpFrozen", "chatToolsFor", "mcpDefault",
                     "mcpSent", "updateMcpDot", "mcp-dot", "mcpDraft", "data-mcp-apply", "data-mcp-unfreeze"):
            self.assertNotIn(gone, self.html)
            self.assertNotIn(gone, self.js)
        # PORT NOTE: the fork split the Info page in two - what informs, and what you change (the run-config
        # the controls (the run-config card, the API key, the theme, the MCP card) sit on the Settings tab;
        # the Info page keeps only what actually informs about the model and the machine
        about = re.search(r'<section class="view view--about".*?</section>', self.html, re.S).group(0)
        for info in ('id="facts-engine"', 'id="facts-hw"', 'id="facts-api"'):
            self.assertIn(info, about, "the Info page keeps what actually informs")
        self.assertNotIn('id="cfg-card"', about, "and the controls are not information")
        # (the fork's last two rules here were for the MCP server form on its Settings tab - the textarea that
        # is not a one-line input, and the tab's own measure. Neither is on this branch; gap 5.)

    def test_the_drawer_warns_before_losing_unapplied_changes(self):
        # todo #drawer-discard-warn: only Apply writes, so the X, the scrim and Escape used to throw away moved switches in silence
        self.assertIn("function closeDrawer()", self.js)
        # every way out of the panel except Apply goes through closeDrawer(). Asserted as the routing, not one
        # spelling: upstream's handlers are arrow functions, and `= closeDrawer` and `= () => closeDrawer()`
        # are the same wiring. What must not happen is asserted below, by name.
        for opener in ('$("drawer-close").onclick', '$("scrim").onclick'):
            m = re.search(rf'{re.escape(opener)} = (.*?);', self.js)
            self.assertTrue(m and "closeDrawer" in m.group(1), f"{opener} does not route through closeDrawer")
        self.assertIn('=== "true") closeDrawer(); });', self.js)                 # Escape goes the same way
        self.assertIn("function drawerDirty()", self.js)
        self.assertIn("function drawerSettings()", self.js)
        self.assertIn("settings = {...settings, ...drawerSettings()};", self.js)
        # Apply and the dirty check read the controls through the ONE drawerSettings(), so they cannot drift.
        # This pinned the exact statement `settings = drawerSettings();` for a long time, and that spelling was
        # the bug: the drawer manages only its own keys, so replacing settings wholesale dropped every other
        # one - the conversation width reset to its default each time anyone pressed Apply.  The behaviour the
        # pin could not reach is now driven instead (test_chat_sidebar.js case 156).
        self.assertNotIn("settings = drawerSettings();", self.js)   # the wholesale replace must not come back
        self.assertNotIn('$("scrim").onclick = () => openDrawer(false);', self.js)


    def test_markdown_for_each_author_with_a_per_message_switch(self):
        """todo #md-per-author, ported back at the owner's request: the drawer sets formatting per author -
        the model's messages formatted by default, your own left exactly as typed."""
        for el in ("s-mdmine", "s-mdtheirs"):
            self.assertIn(f'id="{el}"', self.html)
            self.assertIn(f'"{el}"', self.js)
        self.assertIn("mdtheirs: true, mdmine: false", self.js)      # the model's formatted, mine verbatim
        self.assertIn('if (msgMd(m)) b.innerHTML = markdown(m.text || ""); else b.textContent = m.text;',
                      self.body("msgEl"))
        self.assertIn('if (!msgMd(m)) return `<p class="md-plain">${esc(text)}</p>`;',
                      self.body("answerMarkdown"))
        self.assertIn("mdtheirs: checked(\"s-mdtheirs\"), mdmine: checked(\"s-mdmine\"),", self.body("drawerSettings"))
        self.assertIn("settings.mdmine !== prev.mdmine", self.js)    # Apply redraws the chat for the author switches
        css = (Path(__file__).parent / "web" / "app.css").read_text(encoding="utf-8")
        self.assertIn(".st-bubble .md-plain { white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; }", css)
        # the safety property that made this test exist at all: the renderer escapes before it formats, so
        # switching either author's formatting on cannot turn a typed tag into markup. The chain is
        # markdown() -> blocks() -> inline(), and the escape lives in inline() - pinned on each link.
        # (searched in app.js, not the whole page: math.js has its own markdown(text, format))
        self.assertIn("esc(", self.body("inline", self.js))
        self.assertIn("blocks(", self.body("markdown", self.js))
        self.assertIn("inline(", self.body("blocks", self.js))
        # the per-MESSAGE override: the drawer sets the default per author, this button decides for one post,
        # and the message keeps the choice so it survives a redraw and a reload
        self.assertIn("data-md-toggle", self.js)
        self.assertIn("const msgMd = (m) => (m.md === undefined", self.js)
        self.assertIn("m.md = !msgMd(m);", self.js)

    def test_the_answer_is_updated_in_place_and_not_rebuilt(self):
        """RETIRED with the fork's bubble layer (HANDOFF item 3, and the owner's decision to adopt upstream's
        render path). The todo was #update-in-place: the flash was the whole answer being reassigned to the
        bubble every frame, throwing away and re-making every element in it - the two sprite icons per tool
        block above all. The fork answered it with ~280 lines of parts (makePart/updatePart/renderBubble/
        redrawBubble/toolSync). Upstream does assign the bubble once per frame, and the owner kept that.

        Not silently - the four things that layer was for are each fixed against the simpler path, and each is
        covered where it is fixed:
          the reader's selection survives a rebuild (readerHasSelection, and the case that drives it);
          a code block, a tool argument box and a thinking body keep their scroll across the rebuild
            (SCROLL_BOXES in updateAssistant; pinned by test_a_code_block_has_its_own_scroll_box and
            test_the_thinking_block_follows_only_if_you_were_at_its_bottom here, and by case 30 there);
          an open block's state lives on the message, not on the element about to be thrown away (cases 22, 23,
            24, 45, 48 and ThinkingPerRound below);
          a failed turn keeps its thinking, its calls and its half-written answer (syncError, test_nothing_
            pretends_to_be_output, and the case that drives a turn that fails mid-stream).
        The flicker that started it was re-making <use> references 60 times a second; the symbols are inlined
        into the page by the server now, so no frame fetches anything.
        """
        self.assertIn("const next = answerHtml(m);", self.body("updateAssistant"))   # one build per paint
        # ...but the WRITE is now incremental (owner, 2026-12-10: "it seems to be recreating every div on
        # every update... There's no reason to redraw old bubbles"): an identical bubble is not written at
        # all, and a grown one keeps its leading blocks and replaces only the tail.  The full write is the
        # fallback, inside writeBubble, not inline here.
        self.assertIn("paintBubble(bubble, next);", self.body("updateAssistant"))
        self.assertNotIn("bubble.innerHTML = next;", self.body("updateAssistant"))
        self.assertIn("function paintBubble(bubble, next)", self.js)
        self.assertIn("function topBlocks(html)", self.js)
        self.assertIn("if (next === prev) return true;", self.js)     # unchanged markup writes nothing
        # and the selection guard is GONE (owner, 2026-12-10): it held the rebuild while the reader had text
        # selected, which looked exactly like the answer freezing - three reports, all of them this guard.
        # A lost selection is a small annoyance; a page that stops updating is a broken tool.
        self.assertNotIn("readerHasSelection", self.js)
        # ...except a fence that is still open, which is appended to instead (gap 8): the <pre>, its scroll
        # and the reader's selection survive the frame, and the block is not re-escaped over and over
        self.assertIn("if (growOpenFence(bubble, next))", self.body("updateAssistant"))
        for gone in ("function renderBubble", "function redrawBubble", "function bubbleParts",
                     "function makePart", "function updatePart", "function toolSync", "const toolSync"):
            self.assertNotIn(gone, self.js)          # named in comments, defined nowhere - that is the point


    def test_a_tool_block_opens_on_the_click_and_not_on_a_rebuild(self):
        """todo #tool-click-open, retargeted (policy 1). The invariant is the one the owner reported: a click on
        a tool block must land, even when the answer is being rewritten around it. The two designs differ in
        who does the opening. The fork let the browser open the <details> and recorded the state in a toggle
        listener, because its bubble layer kept the element alive; upstream replaces the bubble's markup every
        frame, so the node under the pointer is gone before the next paint and the page takes the click itself:
        preventDefault, then the choice goes on the message. The toggle listener now carries only the thinking
        blocks. Case 24 of serve/test_chat_sidebar.js drives both.
        """
        click = re.search(r'\$\("chat"\)\.addEventListener\("click", \(e\) => \{(.*?)\n\}\);', self.js, re.S).group(1)
        self.assertIn('const sum = e.target.closest(".tool-call > summary");', click)
        self.assertIn("e.preventDefault();", click)                    # the page takes it, deliberately
        self.assertIn("t.open = !toolOpen(t, m, k, !!(busy && busy.msg === m));", click)
        # a click flips what the POLICY would have shown, not what is stored: with "always" the block is open
        # before anyone touches it, and `!t.open` on an unset flag would answer that first click by doing nothing
        # thinking blocks take the click too now - see the note above on the toggle event
        self.assertIn('const tsum = e.target.closest(".think > summary");', click)
        self.assertIn("(m._thinkOpen = m._thinkOpen || {})[i] = !thinkWant(m, r, streaming);", click)
        self.assertNotIn('addEventListener("toggle"', self.js)

    def test_show_thinking_is_one_three_way_control_for_both_kinds(self):
        # todo #keep-thinking-open and #4, and the fold switch that joined them, are now one segmented control: the drawer used
        # to carry four switches that answered the same question twice and contradicted each other (show /
        # openthink / opentools / autofold).  One key, three values, and the old stored booleans are mapped.
        self.assertIn('id="s-show"', self.html)
        self.assertIn('role="radiogroup" aria-label="Show thinking"', self.html)
        for v in ("folded", "live", "always"):
            self.assertIn(f'data-v="{v}"', self.html)
        self.assertIn("show: \"live\"", self.js)                             # the middle one is the default
        for gone in ("s-openthink", "s-opentools", "s-autofold"):
            self.assertNotIn(gone, self.html)                               # the four are gone, not hidden
            self.assertNotIn(f'"{gone}"', self.js)
        # the one decision, read once by both kinds of block
        self.assertIn("settings.show === \"always\" ? true", self.js)
        self.assertIn('settings.show === "live" ? (toolLive(t) ||', self.js)   # live: while it happens, and until
                                                                       # the model moves on (see toolFollowed)
        self.assertIn('const toolLive = (t) => t.state === "writing" || t.state === "running";', self.js)
        think = self.body("thinkWant")        # the policy, pulled out so the click can flip the same value
        self.assertIn("const want = thinkWant(m, r, streaming);", self.body("thinkHtml"))
        self.assertIn('settings.show === "always" ? true', think)
        self.assertIn('settings.show === "live" ? thinkLiveRun(m, r, streaming) : false;', think)
        # three tiers: the reader's click, then a scroll pin, then the policy - and the tiers are read in order
        self.assertIn("if (chosen !== undefined) return !!chosen;", think)
        # the middle tier is "the reader touched this block during the turn" - a flag set by real input.
        # It replaced a geometry inference (atEnd / _thinkPinned) that the owner's trace proved could never
        # fire: a box whose content fits is always at its end, so every interaction read as atEnd=true.
        # thinking has two rules only: the reader's click, then the setting.  The touched tier is
        # deliberately absent here - it is for calls.  "I scrolled past a thought" is not "keep this
        # open", and treating it as one is what made thinking never fold (2026-12-10).
        # one rule for every foldable block, thinking and calls alike: it folds when the model moves on from
        # it, UNLESS the reader interacted with it while it was open (the touched flag - it replaced a
        # geometry inference the owner's trace proved could never fire)
        self.assertIn("if (m._thinkTouched && m._thinkTouched[r.i]) return true;", think)
        self.assertIn("if (chosen !== undefined) return !!chosen;", think)
        # the reader's own click is the first tier, and it outranks both the scroll pin and the policy
        self.assertIn("const chosen = m._thinkOpen && m._thinkOpen[r.i];", think)
        self.assertIn("if (chosen !== undefined) return !!chosen;", think)
        # the reader's choice lives on the message, keyed by round: the element is rebuilt every frame, so a
        # choice kept on it (the fork's det.dataset.touched) would be thrown away by the next token
        self.assertNotIn("dataset.touched", self.js)
        # an old settings object has the four as booleans; map them once rather than let a saved true/false
        # decide how the drawer looks
        mig = self.body("migrateShow")
        self.assertIn("if (SHOWS.includes(s.show)) return s;", mig)          # a new object passes straight through
        self.assertIn("s.autofold === true ? \"live\"", mig)
        self.assertIn("(s.openthink === true || s.opentools === true) ? \"always\"", mig)
        self.assertIn('s.show === false ? "folded"', mig)
        self.assertIn("for (const k of [\"openthink\", \"opentools\", \"autofold\"]) delete out[k];", mig)
        self.assertIn("let settings = migrateShow({...DEFAULTS, ...store.get(\"sampling\", {})});", self.js)
        tool = self.body("toolHtml")
        self.assertIn("if (open) {", tool)                                     # the body exists only while open
        self.assertIn("const open = toolOpen(t, m, k, streaming);", tool)      # ...and the policy decides that
        # the control's box sizes itself to its buttons: .seg was a fixed 4-column grid, which left an empty
        # cell behind a 3-option control (Thinking has four, Show thinking has three)
        css = (Path(__file__).parent / "web" / "app.css").read_text(encoding="utf-8")
        seg_rule = re.search(r"\.seg \{([^}]*)\}", css).group(1)
        self.assertIn("display: flex", seg_rule)
        self.assertNotIn("repeat(4", seg_rule)
        self.assertIn(".seg button { flex: 1 1 0;", css)

    def test_a_click_on_a_tool_block_holds_for_the_turn_only(self):
        # the second half of the simplification: a block the reader opened used to keep that choice on the tool
        # record, which was written into the chat - so one tap pinned a call open through every reload after it
        # and no control could reclaim it.  A thinking block never did that, because its "the reader touched
        # this" lives on the DOM element.  Now both are display state: dropped when the turn ends, and kept out
        # of the record on the way out and on the way back in.
        self.assertIn("for (const m of messages) for (const t of m.tools || []) delete t.open;", self.body("send"))
        # cleanMessages lives in history.js upstream; it keeps the flag out of the record on the way out
        clean = self.block("const cleanMessages", "\n  // The preview of a picture", self.history)
        self.assertIn("open: undefined", clean)
        # ...and a record that already carries one is stripped on the way IN. It is stripped per chat, over that
        # chat's messages: a record is {id, title, time, messages}, so mapping the chat list itself matched
        # nothing and a stored open:true kept pinning its block open. Caught by case 49 of the node harness.
        self.assertIn("chats = (await chatStore.all()).map(dropToolOpenChat);", self.body("openChats", self.ui))
        self.assertIn("fromScreen ? messages : dropToolOpen(store.get(\"chat\", []))",            # older page wrote
            self.ui)
        self.assertIn("const dropToolOpen = (list) =>", self.ui)
        self.assertIn("const dropToolOpenChat = (c) => ({...c, messages: dropToolOpen(c.messages)});", self.ui)
        # and the page's own open/close must not be mistaken for the reader's.  This is a comparison, not a
        # consumed flag: a browser queues the toggle event, so with two events in flight the first used to eat
        # the flag and the second - the page's own change - was read as a click, which set t.open and meant the
        # block never folded again until send() cleared it at the end of the turn.
        # and the page's own open/close must never be mistaken for the reader's. Upstream never changes an
        # open attribute behind the reader's back - the click is the only thing that sets t.open, and the
        # rebuild reads it back out of the message - so the two-events-in-flight hazard that the fork's
        # comparison was guarding has no path here. The toggle listener takes thinking only.
        # ...and there is no toggle listener to mistake one: a browser queues a toggle when script inserts a
        # <details open>, which is what every repaint of a live block does.  Reading that as a reader choice is
        # why thinking blocks stopped folding under "Fold when done" (2026-12-10).
        self.assertNotIn('addEventListener("toggle"', self.js)
        # (the fork's last line here was `m.md = !msgMd(m)`: the per-message markdown choice, kept on the
        # message so it survived a reload. Dropped with the switch itself - see
        # test_markdown_for_each_author_with_a_per_message_switch.)


    def test_the_fold_knows_when_a_thought_is_over(self):
        """"the last run while streaming" is not when a thought is over: while a tool round runs, thinkRuns
        still reports one run, so that rule would hold it open through the whole call. Two signals say it is
        finished - `cut` (a call starts where the run ends) and `tstart` (answer text grew past where the run
        began, stamped as m.rts). m.rts is numbers only, so the replay cannot change.

        Retargeted to where the rule lives now: thinkRuns computes the signals, thinkHtml applies them. The
        fork's syncThink was its bubble layer. The stamps are pinned by cases 46 and 47 of
        serve/test_chat_sidebar.js, which drive a real stream through send() rather than setting rts by hand -
        the trap LESSONS.md names, where a test that supplies the stamp cannot see it missing.
        """
        runs = self.body("thinkRuns")
        self.assertIn("return {...r, i, secs, cut: i < cuts.length, tstart: (m.rts || [])[i]};", runs)
        # the live-run test and the policy now live in their own functions, so the click handler and the
        # renderer read the SAME value rather than each computing their own (thinkHtml calls both)
        live = self.body("thinkLiveRun")
        self.assertIn('return streaming && r.i === last && !r.cut && !(r.tstart != null && (m.text || "").length > r.tstart);', live)
        think = self.body("thinkWant")
        self.assertIn('settings.show === "live" ? thinkLiveRun(m, r, streaming) : false;', think)
        # three tiers: the reader's click, then a scroll pin, then the policy - and the tiers are read in order
        self.assertIn("if (chosen !== undefined) return !!chosen;", think)
        # the middle tier is "the reader touched this block during the turn" - a flag set by real input.
        # It replaced a geometry inference (atEnd / _thinkPinned) that the owner's trace proved could never
        # fire: a box whose content fits is always at its end, so every interaction read as atEnd=true.
        # thinking has two rules only: the reader's click, then the setting.  The touched tier is
        # deliberately absent here - it is for calls.  "I scrolled past a thought" is not "keep this
        # open", and treating it as one is what made thinking never fold (2026-12-10).
        # one rule for every foldable block, thinking and calls alike: it folds when the model moves on from
        # it, UNLESS the reader interacted with it while it was open (the touched flag - it replaced a
        # geometry inference the owner's trace proved could never fire)
        self.assertIn("if (m._thinkTouched && m._thinkTouched[r.i]) return true;", think)
        self.assertIn("if (chosen !== undefined) return !!chosen;", think)
        self.assertIn("const liveRun = thinkLiveRun(m, r, streaming);", self.body("thinkHtml"))
        # where the stamps come from: the run after a call in onTool, the first run in the stream loop
        self.assertIn("(m.rts = m.rts || [])[roundCuts(m).length] = (m.text || \"\").length;", self.js)
        self.assertIn("if (!m.reasoning || (lastTool && lastTool.rat === m.reasoning.length))", self.js)
        # display only: m.rts holds numbers, never text, so the replay cannot change - the byte-for-byte
        # tripwire is case 33/45 of serve/test_chat_sidebar.js, which compares the replayed turns to a literal

    def test_the_round_thinking_switch_is_a_drawer_control(self):
        """todo #drawer-mcpthink: whether a tool round's THINKING goes back into the prompt is the one decision
        that decides how big an agent turn gets.  The merge took the page's switch out and left only the run
        config's mcp_keep_round_thinking; on 2026-12-16 that key cost a live conversation its whole context
        window (485,781 tokens in the engine, 1,054,201 once every round's thinking was replayed), and there was
        nothing on the page to turn it down.  The owner asked for the switch back.

        Three words, not a switch: "As the server" sends no field at all, so the config keeps deciding for
        anyone who never opens the drawer.  The behaviour side - the field in the request, and the page's own
        replay changing with it - is driven in test_chat_sidebar.js case 167; this pins the wiring the stub
        cannot drive (the markup, the locale strings, the migration of the fork's old boolean)."""
        for el in ("mcp-think-row", "s-mcpthink", "o-mcpthink"):
            self.assertIn(f'id="{el}"', self.html)
        for v in ('data-v=""', 'data-v="drop"', 'data-v="keep"'):
            self.assertIn(v, self.html)                               # three choices, one of them "ask"
        self.assertIn('mcp-think-row" hidden', self.html)             # no tools on this server: no tool switch
        self.assertIn('for (const b of $("s-mcpthink").children) b.onclick', self.js)   # in the wiring list
        self.assertIn('mcpthink: segValue("s-mcpthink") || ""', self.body("drawerSettings"))
        self.assertIn('for (const b of $("s-mcpthink").children) b.setAttribute("aria-checked"', self.body("loadDrawer"))
        self.assertIn('$("mcp-think-row").hidden = !list.length;', self.body("renderMcp"))
        # the request and the page's rebuild read the SAME answer, or run_with_mcp and assistantMessages
        # tokenize the round differently and the engine's checkpoint stops matching
        self.assertIn('if (settings.mcpthink) body.strata_mcp_thinking = settings.mcpthink === "keep";', self.js)
        self.assertIn('const keepThinking = () => settings.mcpthink === "keep" ? true', self.js)
        self.assertIn('settings.mcpthink === "drop" ? false', self.js)
        self.assertIn(': mcpInfo.keep_round_thinking === true;', self.js)
        # the fork's frontend stored a BOOLEAN under this name, so real browsers still have mcpthink: false.
        # Nobody chose it - it was that frontend's default - so it migrates to "ask the server" rather than
        # silently deciding (and silently undoing the prefix-reuse fix).
        self.assertIn('const migrateThinkReplay = (s) => ({...s, mcpthink: s.mcpthink === "keep"', self.js)
        self.assertIn("settings = migrateThinkReplay(settings);", self.js)
        # every label the new rows carry is in en.json, not only in the inline fallback
        loc = json.loads((Path(__file__).parent / "web" / "locales" / "en.json").read_text(encoding="utf-8"))
        for key in ("drawer.mcpThinking", "drawer.mcpThinkingNote", "drawer.mcpThinkServer",
                    "drawer.mcpThinkDrop", "drawer.mcpThinkKeep", "drawer.mcpThinkAtServer"):
            self.assertIn(key, loc)

    def test_the_single_chat_mode_and_its_migration(self):
        """DROPPED FEATURE, KEPT MODE (owner's decision): the fork removed single-chat mode entirely
        (todo #drop-single-chat). Upstream keeps it behind the drawer's chatList switch, default off, and the
        owner chose to keep upstream's. So the fork's "the mode is gone" assertions are withdrawn rather than
        re-implemented.

        What still has to be true, and is what the original test was really protecting: a browser that only
        ever had "strata.chat" must not open on an empty list and look like it lost the conversation.
        Upstream reads that key once, when the store is empty, in openChats()."""
        self.assertIn('const old = fromScreen ? messages : dropToolOpen(store.get("chat", []));', self.ui)
        self.assertIn("chats = [c];", self.ui)                       # the migrated chat becomes a record
        self.assertIn("chatStore.put(H.cleanChat(c));", self.ui)     # ... and is written back like any other

    def test_the_list_stays_in_the_browser(self):
        # PORT: upstream took the store out of app.js into serve/web/chatstore.js, and the title rule into
        # history.js. Same contract, different file - and the file is asserted, because "the list is the
        # browser's, not the server's" is the point.
        self.assertIn('idb.open("strata", 1)', self.store)
        self.assertIn('createObjectStore("chats", {keyPath: "id"})', self.store)
        self.assertIn("function put(chat, restored)", self.store)         # one record per chat, not the whole list
        self.assertIn("function remove(id)", self.store)
        self.assertIn("chatStore.put(H.cleanChat(c", self.ui)             # the page writes through that store
        for src in (self.js, self.ui, self.store):
            self.assertNotIn('fetch("chats"', src)                        # nothing about it goes to the server
        self.assertIn("function chatTitle(c, untitled", self.history)     # what the user called it, else the first question

    def test_the_read_takes_the_result_from_the_request(self):
        # oncomplete is the transaction's event, and the store has no result: reading there gives nothing
        read = self.body("all", self.store)      # PORT: upstream moved the read into chatstore.js
        self.assertIn("req.onsuccess", read)
        self.assertIn("req.transaction.onabort", read)                 # an aborted read fires abort, not error
        self.assertNotIn("store.result", read)
        self.assertNotIn(".oncomplete", read)

    def test_the_store_is_opened_at_start_and_memory_only_still_works(self):
        open_db = self.body("open", self.store)   # PORT: upstream moved the open into chatstore.js
        self.assertIn("catch (e) { resolve(null); return; }", open_db)    # private mode: memory only
        self.assertIn("r.onblocked = () => resolve(null)", open_db)       # another tab holds an older version
        # a database already at version 1 does not run onupgradeneeded, so the store may not be there
        self.assertIn('objectStoreNames.contains("chats") ? r.result : null', open_db)
        self.assertIn("await chatStore.start();", self.body("openChats", self.ui))   # start-up, not behind a switch the
                                                                        # list is drawn when the read comes back
        self.assertIn('if (!db) problem("memory");', self.body("start", self.store))   # private mode: memory, and it says so


    def test_a_write_the_browser_refuses_still_shows_the_change(self):
        """Retargeted to upstream's split (policy 1): chatstore.js owns the store and reports the kind of
        problem once; chats-ui.js owns the list and re-renders it. The fork had putChat/dropChat in app.js,
        rendering as it wrote. The invariant is unchanged - a browser that refuses the write must not also
        refuse the screen - and it is now pinned on both halves, plus the memory-only path end to end in
        case 6 of serve/test_chat_sidebar.js.
        """
        # the store: a request that fails because the storage is full aborts the transaction, so it fires
        # abort, not error
        quota = self.body("watch", self.store)
        self.assertIn("t.onerror = warn; t.onabort = warn;", quota)
        self.assertIn('t.error.name === "QuotaExceededError"', quota)      # the message is about a full storage
        self.assertIn("return {start, all, get, put, remove,", self.store)            # one store, one way in
        # and a connection the browser closed under the page degrades to memory rather than taking the start
        # down with it (the transaction THROWS; case 126 of the harness drives it)
        self.assertEqual(self.store.count("catch (e) { problem(\"failed\")"), 3)
        # the list: the row changes whether or not the record did
        self.assertIn("renderSidebar();", self.body("deleteChat", self.ui))
        self.assertIn("renderChat();", self.body("showChat", self.ui))     # renderChat renders the list


    def test_the_list_is_rendered_once_per_change(self):
        """Retargeted to upstream's names (putChat/dropChat and writeChat/dropRecord were the fork's). The rule
        is the one that stops a double render: the write helpers write, and exactly one caller renders.
        """
        show = self.body("showChat", self.ui)
        self.assertIn("chatStore.put(H.cleanChat(chat))", show)
        self.assertNotIn("renderSidebar();", show)          # renderChat, called next, renders the list
        self.assertIn("renderChat();", show)
        dele = self.body("deleteChat", self.ui)
        self.assertIn("chatStore.remove(c.id);", dele)
        self.assertIn("else renderSidebar();", dele)        # only when the open chat is not the one removed


    def test_a_new_chat_stays_empty_after_a_reload(self):
        """The bug reported on #1787: the single chat from before the switch must not be copied into an empty
        chat on every load. Retargeted to upstream's name for the read - openChats, in chats-ui.js.
        """
        open_chats = self.body("openChats", self.ui)
        self.assertIn("chats = (await chatStore.all()).map(dropToolOpenChat);", open_chats)
        self.assertIn("const old = fromScreen ? messages : dropToolOpen(store.get(\"chat\", []))", open_chats)
        self.assertIn("if (!chats.length) {", open_chats)   # the old single chat is read only when the store is empty


    def test_new_chat_never_clears_the_chat_you_are_in(self):
        """Retargeted after the owner kept upstream's single-chat mode. The fork removed the mode, so "New chat"
        always started another conversation and the one you were in stayed in the list. Upstream keeps both
        buttons, and which one you have depends on the chatList switch: with the list on, the rail's New chat
        starts another conversation (startChat, and its toast says where the old one went); with it off, the
        composer's New chat clears the one chat, with an Undo - the page from before. Both are pinned here so
        neither path can quietly lose the other's behaviour.
        """
        self.assertIn('$("sidebar-new").onclick = startChat;', self.ui)
        self.assertIn("The one you were in is in the list on the left.", self.ui)   # list on: nothing is cleared
        self.assertIn('$("new-btn").onclick = () => {', self.js)                    # list off: clear, with an Undo
        self.assertIn("The last one was cleared.", self.js)
        self.assertIn('$("new-btn").hidden = on;', self.ui)                         # only one of the two shows
        blank = self.body("startChat", self.ui)
        # standing in a blank chat adds no row; that guard is the part of the old "at most one blank chat" rule
        # that was protecting something.  The other part - jumping back to a blank chat elsewhere in the list -
        # is gone by the owner's instruction of 2026-12-24 ("I want to be able to create multiple New Chats"),
        # and pinned gone here so it cannot come back quietly.  Behaviour: node case 171.
        self.assertIn('if (!messages.length && !chat.parent) { $("input").focus(); return; }', blank)
        self.assertNotIn("chats.find((c) => !c.messages.length)", blank)

    def test_the_record_keeps_a_preview_and_a_pointer_not_the_bytes(self):
        """CHANGED TO UPSTREAM'S CONTRACT (policy 1), then widened by the owner on 2026-12-09.

        The fork kept a post's image data URLs and file text in the IndexedDB record. Upstream's cleanMessages
        (serve/web/history.js, #5998 review) keeps the name plus a JPEG preview this page made, capped at
        THUMB_MAX_CHARS, because a record is rewritten whole at every milestone of a stream and a chat of
        original-size pictures runs into the same browser storage quota that
        test_a_write_the_browser_refuses_still_shows_the_change warns about. That rule still holds: this test
        is the proof that no data URL and no file text reaches the record.

        What was added is a POINTER - `att`, a content key into the second database serve/web/attstore.js
        keeps (fork todo #store-full-attachments) - so the record stays small AND the original comes back when
        the reader clicks. A few characters per attachment, not megabytes. The behaviour is driven end to end
        in serve/test_chat_sidebar.js case 131 (attach, save, reload over the same two databases, resolve the
        original, the cap, a refused write); this pin only holds the shape, which is what it was for.

        The rest of the rule is pinned where it lives - serve/test_web_history.js (makeThumb, validThumb,
        lostAttachments, and msgEl's shownSrc line) and serve/test_web_history.py
        (test_pictures_and_files_are_kept_as_names_only).
        """
        clean = self.block("const cleanMessages", "\n  // The preview of a picture", self.history)
        self.assertIn("validThumb(i.thumb) ? {name: i.name, thumb: i.thumb} : {name: i.name}", clean)
        self.assertIn("files: (m.files || []).map((f) => ({name: f.name, ...(f.att ? {att: f.att} : {})}))", clean)
        self.assertIn("...(i.att ? {att: i.att} : {})", clean)  # the pointer survives the cleaner
        self.assertNotIn("images: (m.images || []).map((i) => ({...i", clean)   # which is another way to say: no bytes
        self.assertNotIn("keepBytes", self.js)                  # the parameter that chose between the two is gone


    def test_the_search_and_the_day_groups(self):
        """Retargeted to upstream's split (policy 1): the search and the grouping are pure functions in
        history.js - filterChats and groupKey - which is why they can be tested without a page at all
        (serve/test_web_history.js), and chats-ui.js only turns a group key into a word the reader sees. The
        fork's quarter buckets past 30 days are not ported; the calendar-day rule that made "Yesterday" mean
        yesterday IS (todo #sidebar-yesterday), pinned in both suites.
        """
        filt = self.body("filterChats", self.history)
        self.assertIn("chatTitle(c, untitled).toLowerCase().includes(q)", filt)
        self.assertIn('c.messages.some((m) => (m.text || "").toLowerCase().includes(q))', filt)
        self.assertIn(".sort((a, b) => b.time - a.time)", filt)             # newest first
        self.assertIn("const list = H.filterChats(chats, sidebarQuery, untitled());", self.body("renderSidebar", self.ui))
        self.assertIn("function groupName(key)", self.ui)
        for group in ("Today", "Yesterday", "Previous 7 days", "Previous 30 days", "Older"):
            self.assertIn(f'"{group}"', self.ui)
        keys = self.body("groupKey", self.history)
        self.assertIn("const days = dayNo(now) - dayNo(t);", keys)          # calendar days, not 24-hour periods

    def test_the_open_chat_is_what_a_request_is_built_from(self):
        self.assertIn("messages = c.messages", self.page)                # the list and the screen share the array
        # upstream's apiMessages() reads the page's `messages`, which IS the open chat's array (setMessages
        # keeps them the same object). The fork passed the chat because its queue could build a request for a
        # chat that was not on screen; with upstream's one-park model there is no such case.
        self.assertIn("function apiMessages()", self.js)
        self.assertIn("for (const m of messages)", self.body("apiMessages"))
        self.assertIn("function showChat(c)", self.ui)
        self.assertIn("if (chat) chat.messages = next;", self.body("setMessages", self.ui))



class ThinkingPerRound(unittest.TestCase):
    """#think-per-round: each round's thinking sits next to the calls it produced, with its own duration and
    its own fold state. Rendered through the page's own answerHtml under node, because a source pin would not
    catch the ordering going wrong."""

    @classmethod
    def setUpClass(cls):
        cls.app = (Path(__file__).parent / "web" / "app.js").read_text(encoding="utf-8")

    def render(self, message, show="live"):
        if not shutil.which("node"):
            self.skipTest("node is not installed")
        fns = []
        for name in ("roundCuts", "thinkRuns", "thinkLiveRun", "thinkWant", "thinkBody", "thinkHtml", "answerHtml"):
            m = re.search(rf"^function {name}\(.*?\n}}", self.app, re.S | re.M)
            self.assertTrue(m, f"{name} is not in app.js")
            fns.append(m.group(0))
        js = ("const esc = (s) => String(s).replace(/[&<>\"']/g, (c) => ({\"&\":\"&amp;\",\"<\":\"&lt;\","
              "\"\u003e\":\"&gt;\",'\"':\"&quot;\",\"'\":\"&#39;\"}[c]));\n"
              "const icon = (n) => `<svg class=i-${n}></svg>`;\n"
              "const tr = (k, d, p) => Object.entries(p || {}).reduce((a, [x, v]) => a.replace(\"{\" + x + \"}\", v), d);\n"
              "const fmt = (n, d=0) => Number(n).toFixed(d);\n"
              "const thinkPreview = (t) => t.replace(/\\s+/g, \" \").trim().slice(0, 200);\n"
              f"let settings = {{show: {json.dumps(show)}}}; let busy = null;\n"
              # thinkHtml has a debug branch that asks this browser for the fold diagnostic; off by default,
              # and the extractor is not a browser
              "const store = {get: () => false, set: () => true};\n"
              "function toolHtml(t, k) { return `[[CALL ${k}]]`; }\n"
              "function toolImages(t) { return \"\"; }\n"
              # thinkBody's own collaborators: the message's markdown switch, the per-message render cache
              # (a WeakMap in the page, so it can never ride into a saved record), and the answer's markdown
              # path - stubbed here as escape-then-wrap, which is the rule that keeps a typed tag out of the
              # thought, and what test_the_thinking_text_is_escaped is really about.
              "const msgMd = (m) => m.md !== false;\n"
              "const thinkCache = new WeakMap();\n"
              "function answerMarkdown(m, t) { return t ? `[${esc(t)}]` : \"\"; }\n"
              + "\n".join(fns) + "\n"
              + f"process.stdout.write(answerHtml({json.dumps(message)}));\n")
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "render.js"
            path.write_text(js, encoding="utf-8")
            r = subprocess.run(["node", str(path)], capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout

    MSG = {"text": "before callafter callfinal answer",
           "reasoning": "thought one  thought two  thought three",
           "tools": [{"id": "a", "at": 11, "rat": 11, "tsec": 1.2},
                     {"id": "b", "at": 22, "rat": 24, "tsec": 2.5}],
           "rts": [0, 11, 22]}

    def test_each_rounds_thinking_precedes_the_calls_it_produced(self):
        html = self.render(self.MSG)
        order = [f"T{x[0]}" if x[0] else f"C{x[1]}"
                 for x in re.findall(r'data-think="(\d+)"|CALL (\d)', html)]
        self.assertEqual(" ".join(order), "T0 C0 T1 C1 T2",
                         "reading down the turn gives thought, its calls, next thought, its calls, then the answer")

    def test_each_finished_round_carries_its_own_duration(self):
        html = self.render(self.MSG)
        self.assertIn("Thought for 1.2 s", html)
        self.assertIn("Thought for 2.5 s", html)
        # the last run has no call after it, so it is not over and must not claim a duration
        self.assertEqual(len(re.findall(r"Thought for ", html)), 2)
        self.assertIn("Thoughts", html)

    def test_a_block_the_reader_opened_stays_open_across_a_rebuild(self):
        msg = dict(self.MSG, _thinkOpen={1: True})
        html = self.render(msg, show="folded")
        self.assertIn('data-think="1" open>', html, "the reader's choice outranks the policy")
        self.assertNotIn('data-think="0" open>', html, "and the policy still folds the ones they did not touch")

    def test_the_three_policies_differ(self):
        self.assertEqual(len(re.findall(r" open>", self.render(self.MSG, "folded"))), 0)
        self.assertGreaterEqual(len(re.findall(r" open>", self.render(self.MSG, "always"))), 3)

    def test_the_thinking_text_is_escaped(self):
        msg = dict(self.MSG, reasoning="x <script>alert(1)</script>")
        self.assertNotIn("<script>", self.render(msg))

class NothingGoesToTheServer(unittest.TestCase):
    """The list is the browser's; the server has no endpoint for it and never sees a chat title."""

    def setUp(self):
        self.tok = ByteTokenizer()
        self.service = Service(MockEngine(self.tok, "ok"), self.tok,
                               ChatTemplate(Path(__file__).parent / "chat_template.jinja"))
        self.httpd = serve(self.service, port=0)
        self.base = f"http://127.0.0.1:{self.httpd.server_address[1]}"

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()

    def get(self, path):
        try:
            with urllib.request.urlopen(self.base + path, timeout=10) as response:
                return response.status, response.read().decode()
        except urllib.error.HTTPError as error:
            return error.code, error.read().decode()

    def post(self, path, body):
        req = urllib.request.Request(self.base + path, data=json.dumps(body).encode(),
                                     headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=10) as response:
                return response.status, response.read().decode()
        except urllib.error.HTTPError as error:
            return error.code, error.read().decode()

    def test_the_page_and_its_script_are_served(self):
        code, app = self.get("/web/app.js")
        self.assertEqual(code, 200)
        # the list moved into its own module; what still has to be true is that the page loads it, and that the
        # script which keeps chats in this browser is the one being served
        code, store = self.get("/web/chatstore.js")
        self.assertEqual(code, 200)
        self.assertIn('idb.open("strata", 1)', store)
        html = (Path(__file__).parent / "web" / "index.html").read_text(encoding="utf-8")
        self.assertIn('src="web/chatstore.js"', html)
        self.assertLess(html.index('src="web/chatstore.js"'), html.index('src="web/app.js"'))

    def test_there_is_no_chat_history_endpoint(self):
        for path in ("/chats", "/api/chats", "/history", "/api/history"):
            with self.subTest(path=path):
                self.assertEqual(self.get(path)[0], 404)
        # the server answers, so those 404s are the routes that do not exist and not a broken page
        self.assertEqual(self.post("/v1/chat/completions", {"messages": [{"role": "user", "content": "hi"}]})[0], 200)


class TheStoragePath(unittest.TestCase):
    """The storage path, run against app.js with a stub DOM and a stub IndexedDB: the read, the write,
    private mode, a full storage, a store that is not there, and a reload. It is skipped on a machine
    without node, so the suite still runs there."""

    def test_the_storage_path(self):
        if not shutil.which("node"):
            self.skipTest("node is not installed")
        script = Path(__file__).parent / "test_chat_sidebar.js"
        result = subprocess.run(["node", str(script)], capture_output=True, text=True, timeout=60)
        if result.returncode:
            self.fail((result.stderr or result.stdout).strip())


if __name__ == "__main__":
    unittest.main()
