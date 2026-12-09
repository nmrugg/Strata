"""serve/test_mcp.py - tools from MCP servers (serve/mcp.py) and the web app's tool loop, against the mock engine and
the fake MCP server in serve/mcp_fake_server.py (no GPU, no pack, no MCP SDK).

    python -m unittest serve.test_mcp -v
"""
from __future__ import annotations

import contextlib
import io
import json
import os
import sys
import shutil
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from serve import mcp as mcp_mod  # noqa: E402
from serve import server as serve_mod  # for patching serve.server's module attributes in tests
from serve import mcp_fake_server as fake  # noqa: E402
from serve.frontend import THINK_END, ChatTemplate  # noqa: E402
# a plain answer script, built from the parser's own constant: the boundary tags are never spelled out here
# (LESSONS.md, Existential - a session died twice while writing them inside a fenced block)
PLAIN_ANSWER = THINK_END + "\n\nDone."
from serve.mcp import McpCancelled, McpHub, hub_from_config  # noqa: E402
from serve.server import ByteTokenizer, MockEngine, Service, serve  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
FAKE = str(ROOT / "serve" / "mcp_fake_server.py")
CTX = 8192


def stdio(*args, **extra):
    return {"command": sys.executable, "args": [FAKE, *args], **extra}


def call_script(name, **params):
    """The model's text for one tool call, as Qwen's template asks for it."""
    body = "".join(f"<parameter={k}>\n{v}\n</parameter>\n" for k, v in params.items())
    return f"</think>\n\nLet me check.\n\n<tool_call>\n<function={name}>\n{body}</function>\n</tool_call>"


class FakeVision:
    """A stand-in encoder (serve/test_server.py's): every picture is three rows in one file it owns."""

    def __init__(self, d):
        self.dir = Path(d)
        self.rows = self.dir / "img.sve"
        self.rows.write_bytes(b"rows")

    def encode(self, source):
        return self.rows, 3


class ScriptedEngine(MockEngine):
    """A mock engine with one script per call (the last one repeats): a tool call first, then the answer."""

    def __init__(self, tok, scripts, max_context=CTX, delay_s=0.0):
        super().__init__(tok, list(scripts), max_context=max_context, delay_s=delay_s)
        self.prompts = []

    def generate(self, ids, max_new, sampling, cancel, embeddings=None):
        self.prompts.append(list(ids))
        yield from super().generate(ids, max_new, sampling, cancel, embeddings)

    def prompt_text(self, i):
        return bytes(t for t in self.prompts[i] if t < 256).decode("utf-8", "replace")


# ------------------------------------------------------------------------------------------------ the client
class Client(unittest.TestCase):
    """The stdio client against the fake server: start, pagination, calls, errors, crashes, timeouts, the cap."""

    @classmethod
    def setUpClass(cls):
        cls.log = tempfile.NamedTemporaryFile(delete=False, suffix=".jsonl")
        cls.log.close()
        os.environ["FAKE_MCP_LOG"] = cls.log.name
        cls.hub = McpHub({"fake": stdio(), "paged": stdio("--page", "4"), "broken": stdio("--crash-at-start"),
                          "missing": {"command": "strata-no-such-program"}},
                         {"timeout_s": 1.5, "max_result_chars": 1000, "image_results": True})
        # the hub asks the server whether the loaded model can read pictures; a double that leaves that out takes
        # the text-only branch, and the picture assertions below would be checking a path nothing exercises
        # (serve/mcp.py, item ai-image-visible)
        cls.hub.vision_reader = lambda: True
        cls.hub.start(wait=True)

    @classmethod
    def tearDownClass(cls):
        cls.hub.close()
        del os.environ["FAKE_MCP_LOG"]
        os.unlink(cls.log.name)

    def test_initialize_and_list_every_page(self):
        s = self.hub.servers["fake"]
        self.assertEqual(s.status, "ready")
        self.assertEqual(s.info["name"], "fake")
        self.assertEqual(s.info["protocol"], "2025-06-18")
        want = [t["name"] for t in fake.TOOLS]
        self.assertEqual([t["name"] for t in s.tools], want)         # 3 pages of 2
        self.assertEqual([t["name"] for t in self.hub.servers["paged"].tools], want)   # 2 pages of 4

    def test_namespaced_openai_tools(self):
        tools = self.hub.openai_tools()
        names = [t["function"]["name"] for t in tools]
        self.assertIn("fake__echo", names)
        self.assertIn("paged__echo", names)
        echo = next(t for t in tools if t["function"]["name"] == "fake__echo")
        self.assertEqual(echo["type"], "function")
        self.assertEqual(echo["function"]["parameters"]["properties"]["text"]["type"], "string")

    def test_a_server_that_fails_is_left_out(self):
        for name, why in (("broken", "missing configuration"), ("missing", "could not start")):
            with self.subTest(name=name):
                s = self.hub.servers[name]
                self.assertEqual(s.status, "failed")
                self.assertIn(why, s.error)
                self.assertFalse([t for t in self.hub.template_tools() if t["name"].startswith(name + "__")])
        st = {s["name"]: s for s in self.hub.status()["servers"]}
        self.assertEqual(st["broken"]["status"], "failed")
        self.assertEqual(st["fake"]["status"], "ready")

    def test_call(self):
        self.hub.routes()
        r = self.hub.call("fake__echo", {"text": "hello wörld"})
        self.assertEqual((r["ok"], r["text"], r["server"], r["tool"]), (True, "hello wörld", "fake", "echo"))
        self.assertEqual(self.hub.call("fake__add", {"a": 2, "b": 40})["text"], "42")
        # upstream's contract: the key is only there when a picture was cached, rather than always an empty
        # list - a consumer that asks with .get() cannot be told a picture arrived when none did
        self.assertEqual(self.hub.call("fake__echo", {"text": "hi"}).get("images", []), [])   # text-only

    def test_a_picture_result_is_a_picture(self):
        """An MCP image block (get_image, a screenshot) comes back as the picture itself, not only as a note."""
        self.hub.routes()
        r = self.hub.call("fake__image", {"n": 2})
        self.assertTrue(r["ok"])
        # The bytes ride with the conversation now, so the model is handed the picture - and the note that says it
        # was not shown is rewritten in the text the PERSON reads too.  That note describes the model's view; left
        # as it was, it read as "the picture is missing" on a model that had just described it.
        named = f"[image (image/png, {len(fake.PNG) * 3 // 4:,} bytes): image attached]"
        self.assertEqual(r["text"], f"a picture\n{named}\n{named}")            # the text still says one came
        self.assertIn("model_content", r, "the picture is handed over, not just noted")
        self.assertNotIn("not shown to the model", r["model_content"][0]["text"],
                         "and what the model reads says it was attached")
        self.assertEqual(r["model_content"][1]["type"], "image")
        urls = [i["url"] for i in r["images"]]
        # The payload itself, in the record - no folder on the drive, no reference to resolve later, and nothing
        # that can go missing under an old chat.
        self.assertEqual(len(urls), 2, "one payload per picture")
        for u in urls:
            self.assertTrue(u.startswith("data:image/png;base64,"), f"the bytes, not a reference: {u[:40]}")
        self.assertEqual(r["model_content"][1]["source"], urls[0], "the model reads the same payload the page holds")

    def test_a_picture_over_the_limit_is_only_named(self):
        """A server must not be able to hand the conversation a picture of any size.

        The cap is checked where the payload is taken from the tool's result, because that is the only place the
        bytes are now held at all.  The text still names the picture either way - the model knows something came,
        which is the point of the assertion."""
        with mock.patch.object(mcp_mod, "MAX_IMAGE_B64_CHARS", 10):
            images = mcp_mod.image_payloads(fake.image_result(1))
        self.assertEqual(images, [], "over the cap: nothing is taken, nothing is handed to the model")
        self.assertIn("[image (image/png,", mcp_mod.result_text(fake.image_result(1)),
                      "and the text still says a picture came")

    def test_errors_become_text(self):
        self.hub.routes()
        r = self.hub.call("fake__fail", {})                         # the tool's own error (isError)
        self.assertFalse(r["ok"])
        self.assertEqual(r["text"], "error: it failed on purpose")
        r = self.hub.call("nobody__nothing", {})                    # not a tool at all
        self.assertTrue(r["text"].startswith("error: there is no tool"))
        # a JSON-RPC error from the server
        s = self.hub.servers["fake"]
        with self.assertRaises(Exception) as ctx:
            s.call("no-such-tool", {}, 5)
        self.assertIn("unknown tool", str(ctx.exception))

    def test_timeout(self):
        self.hub.routes()
        t0 = time.monotonic()
        r = self.hub.call("fake__sleep", {"seconds": 5})
        self.assertLess(time.monotonic() - t0, 4)
        self.assertFalse(r["ok"])
        self.assertIn("timed out after 1.5 s", r["text"])
        self.assertEqual(self.hub.call("fake__echo", {"text": "still here"})["text"], "still here")

    def test_truncation(self):
        self.hub.routes()
        r = self.hub.call("fake__big", {"n": 50000})
        self.assertTrue(r["ok"])
        self.assertTrue(r["truncated"])
        self.assertEqual(r["chars"], 50000)
        self.assertTrue(r["text"].startswith("y" * 1000 + "\n\n[... truncated"))
        self.assertIn("50,000 characters", r["text"])
        self.assertLess(len(r["text"]), 1200)

    def test_crash_mid_call_then_restart(self):
        hub = McpHub({"solo": stdio()}, {"timeout_s": 5})
        hub.start(wait=True)
        try:
            hub.routes()
            r = hub.call("solo__die", {})
            self.assertFalse(r["ok"])
            self.assertIn("the server stopped", r["text"])
            self.assertIn("dying on purpose", r["text"])
            self.assertEqual(hub.servers["solo"].status, "stopped")
            self.assertIn("solo__echo", hub.routes())                # its tools stay: the next call restarts it
            self.assertEqual(hub.call("solo__echo", {"text": "back"})["text"], "back")
            self.assertEqual(hub.servers["solo"].status, "ready")
        finally:
            hub.close()

    def test_cancel(self):
        self.hub.routes()
        cancel = threading.Event()
        threading.Timer(0.3, cancel.set).start()
        t0 = time.monotonic()
        with self.assertRaises(McpCancelled):
            self.hub.call("fake__sleep", {"seconds": 1.2}, cancel)
        self.assertLess(time.monotonic() - t0, 1.0)
        time.sleep(0.3)
        seen = [json.loads(line) for line in Path(self.log.name).read_text().splitlines()]
        self.assertTrue(any("cancelled" in e for e in seen), seen)   # notifications/cancelled reached the server



class ToolOff(unittest.TestCase):
    """One tool of a server turned off in the config (todo #tool-exclude).  The model must never be told it
    exists, a call naming it must get the same answer as a tool that was never there, and the Monitor must still
    show it - as off, under the name the model would have seen - so it can be switched back on."""

    def setUp(self):
        self.log = tempfile.NamedTemporaryFile(delete=False, suffix=".jsonl")
        self.log.close()
        os.environ["FAKE_MCP_LOG"] = self.log.name
        self.hub = McpHub({"fake": stdio(disabled_tools=["echo"])},
                          {"timeout_s": 10, "max_result_chars": 500})
        self.hub.start(wait=True)

    def tearDown(self):
        self.hub.close()
        del os.environ["FAKE_MCP_LOG"]
        os.unlink(self.log.name)

    def test_offered_not_routed_and_still_listed(self):
        self.assertIn("fake__add", self.hub.routes())                # the server's other tools stay
        self.assertNotIn("fake__echo", self.hub.routes())
        self.assertNotIn("fake__echo", [t["name"] for t in self.hub.template_tools()])
        st = self.hub.status()
        self.assertEqual(st["tools"], len(self.hub.routes()))        # the count the Monitor prints
        row = {t["tool"]: t for t in st["servers"][0]["tools"]}
        self.assertIs(row["echo"]["enabled"], False)
        self.assertEqual(row["echo"]["name"], "fake__echo")          # the name the model would have seen
        self.assertIs(row["add"]["enabled"], True)
        r = self.hub.call("fake__echo", {"text": "x"})
        self.assertFalse(r["ok"])
        self.assertIn("no tool named", r["text"])

    def test_the_shape_is_checked_at_the_start(self):
        for bad in ("echo", {"a": 1}, ["ok", 5], ["  "], [""], 7):
            with self.subTest(bad=bad), self.assertRaises(SystemExit):
                mcp_mod.servers_from({"x": {"command": "c", "disabled_tools": bad}}, "test")
        self.assertEqual(mcp_mod.servers_from({"x": {"command": "c", "disabled_tools": ["a", "b"]}},
                                              "test")["x"]["disabled_tools"], ["a", "b"])


class HttpClient(unittest.TestCase):
    """Streamable HTTP: JSON answers, an event-stream answer, the session id."""

    @classmethod
    def setUpClass(cls):
        cls.httpd = fake.http_server(0)
        url = f"http://127.0.0.1:{cls.httpd.server_address[1]}/mcp"
        cls.hub = McpHub({"web": {"url": url}, "down": {"url": "http://127.0.0.1:9/mcp"}}, {"timeout_s": 1.5})
        cls.hub.start(wait=True)

    @classmethod
    def tearDownClass(cls):
        cls.hub.close()
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def test_list_and_call(self):
        s = self.hub.servers["web"]
        self.assertEqual(s.status, "ready", s.error)
        self.assertEqual(len(s.tools), len(fake.TOOLS))             # pages, with the session id on each request
        self.assertEqual(s.transport.session, "s-1")
        self.hub.routes()
        self.assertEqual(self.hub.call("web__echo", {"text": "over http"})["text"], "over http")   # event stream
        self.assertEqual(self.hub.call("web__fail", {})["text"], "error: it failed on purpose")

    def test_timeout_and_unreachable(self):
        self.hub.routes()
        r = self.hub.call("web__sleep", {"seconds": 4})
        self.assertIn("timed out", r["text"])
        self.assertEqual(self.hub.servers["down"].status, "failed")
        self.assertIn("could not reach", self.hub.servers["down"].error)


class Aliases(unittest.TestCase):
    """todo #mcp-tool-alias: a tool name the model writes wrong, repaired by a pair in the run config.  The rule
    the whole feature rests on is that an alias is tried ONLY for a name that routes to nothing - so a real tool
    can never be shadowed by one, and no alias is ever named to the model."""

    def setUp(self):
        self.log = tempfile.NamedTemporaryFile(delete=False, suffix=".jsonl")
        self.log.close()
        os.environ["FAKE_MCP_LOG"] = self.log.name
        self.hub = McpHub({"fake": stdio()}, {"timeout_s": 10, "max_result_chars": 500},
                          {"easyMCP__fs_run_cmd": "fake__echo", "run_cmd": "fake__add",
                           "gone__x": "fake__nothere_tool"})
        self.hub.start(wait=True)

    def tearDown(self):
        self.hub.close()
        del os.environ["FAKE_MCP_LOG"]
        os.unlink(self.log.name)

    def test_a_misspelled_name_reaches_the_tool_it_meant(self):
        self.hub.routes()
        r = self.hub.call("easyMCP__fs_run_cmd", {"text": "repaired"})
        self.assertTrue(r["ok"], r["text"])
        self.assertEqual(r["text"], "repaired")
        self.assertEqual(r["tool"], "echo", "and the block names the tool that answered")
        self.assertEqual(r["alias"], "easyMCP__fs_run_cmd", "and says the alias moved it")

    def test_a_name_missing_the_server_prefix_reaches_it_too(self):
        # the other slip: the model drops "fake__".  The alias's left side may name one tool alone.
        self.hub.routes()
        r = self.hub.call("run_cmd", {"a": 2, "b": 3})
        self.assertTrue(r["ok"], r["text"])
        self.assertIn("5", r["text"])

    def test_the_real_name_still_wins_and_is_not_reported_as_an_alias(self):
        self.hub.routes()
        r = self.hub.call("fake__echo", {"text": "direct"})
        self.assertEqual(r["text"], "direct")
        self.assertNotIn("alias", r, "a call that routes was never an alias case")

    def test_an_alias_cannot_shadow_a_real_tool(self):
        # the guard, spelled out: point an alias AT a name that exists, and the existing tool still answers.
        self.hub.aliases["fake__echo"] = "fake__add"
        self.hub.routes()
        r = self.hub.call("fake__echo", {"text": "not shadowed"})
        self.assertEqual(r["text"], "not shadowed", "the real tool, not the alias's target")

    def test_an_alias_whose_target_is_not_a_tool_is_still_the_old_error(self):
        self.hub.routes()
        r = self.hub.call("gone__x", {})
        self.assertFalse(r["ok"])
        self.assertIn("there is no tool named", r["text"], "no target, so nothing is run and the model is told")

    def test_the_page_sees_the_pairs_and_which_one_is_dead(self):
        st = self.hub.status()
        got = {a["alias"]: a for a in st["aliases"]}
        self.assertEqual(set(got), {"easyMCP__fs_run_cmd", "run_cmd", "gone__x"})
        self.assertTrue(got["run_cmd"]["ok"])
        self.assertEqual(got["run_cmd"]["name"], "fake__add")
        self.assertFalse(got["gone__x"]["ok"], "a pair pointing at nothing is shown as broken, not hidden")
        self.assertEqual(got["gone__x"]["name"], None)

    def test_an_alias_is_never_offered_to_the_model(self):
        # the tools block is the first system turn: adding a name to it would cost every conversation a
        # re-read, and a tool the model sees twice is a tool it can call by either name.
        names = [t["name"] for t in self.hub.template_tools()]
        self.assertIn("fake__echo", names)
        for a in self.hub.aliases:
            self.assertNotIn(a, names)

    def test_the_pairs_survive_a_config_change(self):
        self.hub.refresh_aliases({"later__name": "fake__echo"})
        self.assertEqual(self.hub.aliases, {"later__name": "fake__echo"})
        self.hub.routes()
        self.assertEqual(self.hub.call("later__name", {"text": "live"})["text"], "live")

    def test_the_shape_is_checked_at_the_start(self):
        for bad in ("x", [], {"a": 7}, {"": "fake__echo"}, {"a b": "fake__echo"}, {"a": "a"},
                    {"  a  ": "a"}, {"x" * 65: "fake__echo"}):
            with self.subTest(bad=str(bad)), self.assertRaises(SystemExit):
                hub_from_config({"mcp_servers": {"fake": stdio()}, "mcp_aliases": bad})
        hub = hub_from_config({"mcp_servers": {"fake": stdio()}, "mcp_aliases": {"run_cmd": "fake__echo"}})
        self.assertEqual(hub.aliases, {"run_cmd": "fake__echo"})
        self.assertEqual(mcp_mod.alias_map({"mcp_aliases": {"run_cmd": " fake__echo "}}),
                         {"run_cmd": "fake__echo"}, "and the names are trimmed")


class Config(unittest.TestCase):
    def test_both_spellings_and_the_file(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "claude_desktop_config.json")
            Path(path).write_text(json.dumps({"mcpServers": {"b": {"url": "http://x/mcp"}, "a": stdio()}}),
                                  encoding="utf-8")
            hub = hub_from_config({"mcp_servers": {"a": {"command": "old"}},
                                   "mcpServers": {"c": stdio(), "off": {"command": "x", "disabled": True}},
                                   "mcp": {"timeout_s": 5, "max_result_chars": 100, "max_rounds": 3}}, path)
            self.assertEqual(sorted(hub.servers), ["a", "b", "c"])
            self.assertEqual(hub.servers["a"].cfg["command"], sys.executable)   # the file wins a name clash
            self.assertEqual(hub.servers["b"].kind, "http")
            self.assertEqual((hub.settings["timeout_s"], hub.settings["max_result_chars"], hub.settings["max_rounds"]),
                             (5.0, 100, 3))
        self.assertIsNone(hub_from_config({}))
        self.assertEqual(McpHub({}).settings["max_result_chars"], 20000)

    def test_bad_entries_stop_the_start(self):
        for cfg in ({"mcp_servers": {"x": {}}}, {"mcp_servers": {"x": {"command": "a", "args": "b"}}},
                    {"mcp_servers": ["x"]}, {"mcpServers": {"x": {"url": "http://a", "type": "sse"}}},
                    {"mcp_servers": {"x": {"command": "a"}}, "mcp": {"timeout_s": 0}},
                    {"mcp_servers": {"x": {"command": "a"}}, "mcp": {"max_rounds": 1.5}}):
            with self.subTest(cfg=cfg), self.assertRaises(SystemExit):
                hub_from_config(cfg)
        with self.assertRaises(SystemExit):
            hub_from_config({}, os.path.join(tempfile.gettempdir(), "strata-no-such-mcp.json"))


# ------------------------------------------------------------------------------------------------ the tool loop
class LoopFixture(unittest.TestCase):
    """The web app's chat against the fake MCP hub: one script per engine call, the streamed answer read
    back as events.  Shared by ToolLoop and UnknownCall, so neither one inherits the other's tests."""

    def setUp(self):
        self.log = tempfile.NamedTemporaryFile(delete=False, suffix=".jsonl")
        self.log.close()
        os.environ["FAKE_MCP_LOG"] = self.log.name
        self.hub = McpHub({"fake": stdio(), "broken": stdio("--crash-at-start")},
                          {"timeout_s": 10, "max_result_chars": 500, "max_rounds": 2, "image_results": True})
        # A tool's picture now travels as the payload itself, in the conversation, with no folder behind it.  The
        # hub still asks the server whether the loaded model can read pictures, so the double has to answer that
        # question or every picture test below asserts the text-only branch (item ai-image-visible).  Production
        # wires it at the start and on every MCP config reload (serve/server.py).
        self.hub.start(wait=True)
        self.httpd = None

    def tearDown(self):
        if self.httpd:
            self.httpd.shutdown()
            self.httpd.server_close()
        self.hub.close()
        del os.environ["FAKE_MCP_LOG"]
        os.unlink(self.log.name)

    #: whether a well-formed call for a name the request did not declare is a call at all (#4622).
    #: Upstream's default is "text"; the fork's unknown-call recovery needs "call", so the class that tests
    #: that feature says so rather than the default being changed for every client.
    undeclared = "text"

    def start(self, *scripts, delay_s=0.0):
        tok = ByteTokenizer()
        self.engine = ScriptedEngine(tok, list(scripts), delay_s=delay_s)
        self.svc = Service(self.engine, tok, ChatTemplate(ROOT / "serve/chat_template.jinja"))
        # getattr, not self.undeclared: test_mcp_media.ImageLoop borrows these methods by assignment rather
        # than inheriting the class, so it has no class attribute to find
        self.svc.undeclared_tool_calls = getattr(self, "undeclared", "text")
        self.svc.mcp = self.hub
        self.hub.vision_reader = self.svc.has_vision      # the same wiring serve/server.py does at start
        self.httpd = serve(self.svc, port=0)
        self.base = f"http://127.0.0.1:{self.httpd.server_address[1]}"

    def post(self, body, headers=None, stream=True):
        body = {"model": "m", "messages": [{"role": "user", "content": "check it"}], "stream": stream, **body}
        req = urllib.request.Request(self.base + "/v1/chat/completions", data=json.dumps(body).encode(),
                                     headers={"Content-Type": "application/json", **(headers or {})})
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                text = r.read().decode()
                return r.status, text
        except urllib.error.HTTPError as e:
            with e:
                return e.code, e.read().decode()

    @staticmethod
    def chunks(text):
        return [json.loads(line[6:]) for line in text.splitlines() if line.startswith("data: {")]


class AliasLoop(LoopFixture):
    """todo #mcp-tool-alias, in a live chat turn: the model writes the wrong name and the loop runs the right
    tool.  It has to count as a real tool round, not as an unknown call, or the BAD_CALL_STREAK cap the
    unknown-name answer relies on would stop a working turn (serve/server.py, run_with_mcp)."""
    # an alias is consulted for a name that routes to nothing, and the parser only hands such a name to the
    # loop when undeclared_tool_calls is "call" (#4622) - so this class asks for it rather than moving the default
    undeclared = "call"

    def test_a_misspelled_call_runs_and_is_not_counted_as_an_unknown_name(self):
        self.hub.aliases = {"fake__nothere": "fake__echo"}
        self.start(call_script("fake__nothere", text="hello from the alias"), PLAIN_ANSWER)
        code, text = self.post({"strata_mcp": True})
        self.assertEqual(code, 200, text)
        mcp = [c["strata_mcp"] for c in self.chunks(text) if "strata_mcp" in c]
        call = next(m for m in mcp if m["event"] == "call")
        self.assertEqual(call["name"], "fake__nothere", "the block keeps the name the model wrote")
        self.assertEqual((call["server"], call["tool"]), ("fake", "echo"), "and names what answered")
        self.assertEqual(call["alias"], "fake__nothere", "and says an alias moved it")
        result = next(m for m in mcp if m["event"] == "result")
        self.assertTrue(result["ok"], result["text"])
        self.assertEqual(result["text"], "hello from the alias")
        self.assertEqual(self.svc.totals.get("unknown_tool_calls", 0), 0, "it was not an unknown call")
        self.assertEqual(len(self.engine.prompts), 2, "the model read the result and answered once more")

    def test_an_aliased_round_breaks_the_bad_call_streak(self):
        # Five unknown rounds in a row is the cap.  Six unknowns with a real (aliased) round between them is
        # ordinary agent work, and every one of them gets an answer.  Without the alias counting as a real
        # round, the last of the six is refused instead - which is what the control below shows.
        self.hub.settings["max_rounds"] = 9
        self.hub.aliases = {"fake__nothere2": "fake__echo"}
        self.start(call_script("fake__nothere", text="a"), call_script("fake__nothere", text="b"),
                   call_script("fake__nothere", text="c"), call_script("fake__nothere2", text="runs"),
                   call_script("fake__nothere", text="d"), call_script("fake__nothere", text="e"),
                   call_script("fake__nothere", text="f"), PLAIN_ANSWER)
        code, text = self.post({"strata_mcp": True})
        self.assertEqual(code, 200, text)
        mcp = [c["strata_mcp"] for c in self.chunks(text) if "strata_mcp" in c]
        skipped = [m for m in mcp if m["event"] == "result" and m.get("skipped")]
        self.assertEqual(skipped, [], "the streak reset, so none of the six was refused")
        ran = [m for m in mcp if m["event"] == "result" and m.get("ok")]
        self.assertEqual([m["text"] for m in ran], ["runs"], "and the aliased call really executed")
        self.assertEqual(self.svc.totals.get("unknown_tool_calls"), 6, "all six unknowns counted")

    def test_the_round_goes_back_in_the_history_under_the_name_the_model_wrote(self):
        # run_with_mcp's round_msg uses c.name, and the page replays the round from the event's name.  If either
        # switched to the resolved name the two rebuilds would differ at that message, the exact-prefix reuse
        # would stop matching there, and the chat would re-read everything after it.
        self.hub.aliases = {"fake__nothere": "fake__echo"}
        self.start(call_script("fake__nothere", text="the aliased result"), PLAIN_ANSWER)
        code, text = self.post({"strata_mcp": True})
        self.assertEqual(code, 200, text)
        second = self.engine.prompt_text(1)
        self.assertIn("fake__nothere", second, "the name the model wrote is the one that went back")
        self.assertIn("the aliased result", second, "beside the result the tool gave")


class ToolLoop(LoopFixture):
    """The web app's chat (`"strata_mcp": true`): the model calls an MCP tool, the server runs it and the model
    answers with its result; plain API requests never see the MCP tools."""


    def test_argument_pieces_stream_when_the_client_asks(self):
        # todo #tool-args-stream: the page asks for a call's JSON as it is written, so it can show what the model is typing
        # instead of a static "(being written)".  It only happens for a request that asks - the test above
        # asserts the plain start/call/result sequence for one that does not.
        self.start(call_script("fake__echo", text="hello from the tool"), "</think>\n\nThe tool said hello.")
        code, text = self.post({"strata_mcp": True, "strata_mcp_args": True})
        self.assertEqual(code, 200, text)
        mcp = [c["strata_mcp"] for c in self.chunks(text) if "strata_mcp" in c]
        kinds = [m["event"] for m in mcp]
        self.assertEqual(kinds[0], "start")                      # the block appears before its JSON does
        self.assertIn("args", kinds)
        self.assertGreater(len([k for k in kinds if k == "args"]), 1, "pieces, not one lump at the end")
        self.assertEqual(kinds[-2:], ["call", "result"])         # the finished call still arrives whole
        pieces = "".join(m["text"] for m in mcp if m["event"] == "args")
        call = next(m for m in mcp if m["event"] == "call")
        self.assertEqual(json.loads(pieces), call["arguments"], "the pieces reassemble into the call's arguments")
        self.assertTrue(all(m["id"] == call["id"] for m in mcp if m["event"] == "args"),
                        "and they belong to that call")

    def test_the_turn_numbers_survive_the_tool_wait(self):
        # the Context fill gauge reads live.prompt_tokens + live.generated, and every one of those was gated on
        # busy - which is False between engine rounds. So mid-turn, while a tool ran, the gauge showed 0%
        # (the human's report). The numbers are in status for the whole turn; the gate had to include the wait.
        self.start(call_script("fake__sleep", seconds=1.5), "</think>\n\ndone.")
        threading.Thread(target=self.post, args=({"strata_mcp": True},), daemon=True).start()
        base = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        seen, deadline = None, time.time() + 6
        while time.time() < deadline:
            with urllib.request.urlopen(base + "/metrics", timeout=5) as r:
                live = json.loads(r.read())["live"]
            if live["state"] == "running-tool":
                seen = live
                break
            time.sleep(0.03)
        self.assertIsNotNone(seen, "never caught the tool running")
        self.assertIsNotNone(seen["prompt_tokens"], "the prompt this turn is holding, still named during the wait")
        self.assertIsNotNone(seen["elapsed_s"])
        self.assertGreater(seen["prompt_tokens"], 0)

    def test_a_running_tool_is_a_state_of_its_own(self):
        # measured 2026-10-23: while an MCP call ran, /metrics answered live.state = "idle" in 3 of 3 samples -
        # the one moment a user wants to know something is happening was reported as nothing happening (todo #waiting-state)
        self.start(call_script("fake__sleep", seconds=1.2), "</think>\n\ndone.")
        threading.Thread(target=self.post, args=({"strata_mcp": True},), daemon=True).start()
        base = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        states, tools = [], []
        deadline = time.time() + 4
        while time.time() < deadline:
            try:
                with urllib.request.urlopen(base + "/metrics", timeout=5) as r:
                    live = json.loads(r.read())["live"]
            except (urllib.error.URLError, KeyError):
                time.sleep(0.05)
                continue
            states.append(live["state"])
            if live["state"] == "running-tool":
                tools.append(live["tool"])
            if tools:
                break
            time.sleep(0.05)
        self.assertIn("running-tool", states, states)
        self.assertEqual(set(tools), {"fake__sleep"}, tools)
        first = states.index("running-tool")
        self.assertNotIn("idle", states[first:],
                         "once a turn of ours is in hand, the tab is never told nothing is happening")

    def test_tool_call_then_answer(self):
        self.start(call_script("fake__echo", text="hello from the tool"), "</think>\n\nThe tool said hello.")
        code, text = self.post({"strata_mcp": True})
        self.assertEqual(code, 200, text)
        cs = self.chunks(text)
        mcp = [c["strata_mcp"] for c in cs if "strata_mcp" in c]
        self.assertEqual([m["event"] for m in mcp], ["start", "call", "result"])
        self.assertEqual(mcp[1]["arguments"], {"text": "hello from the tool"})
        self.assertEqual((mcp[1]["server"], mcp[1]["tool"]), ("fake", "echo"))
        self.assertEqual((mcp[2]["ok"], mcp[2]["text"]), (True, "hello from the tool"))
        self.assertEqual(len({m["id"] for m in mcp}), 1)
        content = "".join((c["choices"][0]["delta"].get("content") or "") for c in cs)
        self.assertEqual(content, "Let me check.The tool said hello.")
        self.assertFalse([c for c in cs if c["choices"][0]["delta"].get("tool_calls")])   # nothing for the client to run
        self.assertEqual(cs[-1]["choices"][0]["finish_reason"], "stop")
        self.assertEqual(len(self.engine.prompts), 2)
        first, second = self.engine.prompt_text(0), self.engine.prompt_text(1)
        self.assertIn('"name": "fake__echo"', first)                 # the MCP tools are in the prompt
        self.assertNotIn("broken__", first)                          # the server that failed is left out
        self.assertIn("<function=fake__echo>\n<parameter=text>\nhello from the tool\n</parameter>", second)
        self.assertIn("<tool_response>\nhello from the tool\n</tool_response>", second)
        self.assertEqual(cs[-1]["usage"]["prompt_tokens"], len(self.engine.prompts[1]))

    def test_a_call_the_output_ends_inside_is_answered_and_never_run(self):
        """#211: the model's turn ends inside an MCP call, so nothing runs (it used to run with no arguments).
        What changed 2026-11-21 is what the chat does with that: instead of the block closing as "not run" and
        the turn ending with no answer, the call gets a result naming where it stopped and the model gets
        another turn to write it whole (item unread-call-recovery; the owner chose this over leaving it)."""
        script = call_script("fake__echo", text="hello from the tool")
        self.start(script[:script.index("from the tool")], PLAIN_ANSWER)
        code, text = self.post({"strata_mcp": True})
        self.assertEqual(code, 200, text)
        cs = self.chunks(text)
        mcp = [c["strata_mcp"] for c in cs if "strata_mcp" in c]
        self.assertEqual([m["event"] for m in mcp], ["start", "call", "result"],
                         "the block is closed with what the model was told, not left hanging open")
        bad = [m for m in mcp if m["event"] == "result"][0]
        self.assertFalse(bad["ok"])
        self.assertIn("stopped part-way through", bad["text"], bad["text"][:200])
        self.assertIn('"text"', bad["text"], "and it names the parameter the call stopped inside")
        self.assertIn("fake__echo", bad["text"], "and the tool it was calling")
        self.assertNotIn('"call"', Path(self.log.name).read_text())    # nothing ran - the point of #211
        self.assertEqual(len(self.engine.prompts), 2, "the model was given a turn after the note")
        self.assertEqual(cs[-1]["choices"][0]["finish_reason"], "stop")
        self.assertEqual(self.svc.totals.get("cut_tool_calls"), 1, "counted as the shape")
        self.assertEqual(self.svc.totals.get("cut_tool_calls_answered"), 1, "and as answered")

    def test_non_stream(self):
        self.start(call_script("fake__add", a=2, b=3), "</think>\n\n5.")
        code, text = self.post({"strata_mcp": True}, stream=False)
        self.assertEqual(code, 200, text)
        msg = json.loads(text)["choices"][0]["message"]
        self.assertEqual(msg["content"], "Let me check.5.")
        self.assertEqual(msg["strata_mcp"][-1]["text"], "5")

    def test_plain_requests_get_no_mcp_tools(self):
        self.start(call_script("fake__echo", text="x"), "</think>\n\nnever")
        code, text = self.post({})
        self.assertEqual(code, 200, text)
        self.assertNotIn("fake__echo", self.engine.prompt_text(0))
        cs = self.chunks(text)
        self.assertFalse([c for c in cs if "strata_mcp" in c])
        # upstream's contract for a call naming a tool the request never declared: it stays text, and the
        # response carries strata_rejected_tool_calls so the client can apply its own policy instead of
        # receiving a call for a tool it never offered.  ("undeclared_tool_calls": "call" is the opt-in that
        # returns it as a call; this fixture leaves the default alone, as every plain client gets.)
        self.assertEqual(cs[-1]["choices"][0]["finish_reason"], "stop")
        self.assertEqual(cs[-1].get("strata_rejected_tool_calls"), [{"name": "fake__echo", "reason": "undeclared"}],
                         "named for the client, not silently dropped")
        self.assertEqual(len(self.engine.prompts), 1)
        self.assertNotIn('"call"', Path(self.log.name).read_text())    # nothing ran
        for req in ({"strata_mcp": "yes"}, {"strata_mcp": 1}):         # only a real true opts in
            self.post(req)
            self.assertNotIn("fake__echo", self.engine.prompt_text(-1))

    def test_own_tools_still_go_to_the_client(self):
        own = [{"type": "function", "function": {"name": "lookup", "parameters": {"type": "object", "properties": {
            "q": {"type": "string"}}}}}]
        self.start(call_script("lookup", q="x"), "</think>\n\nnever")
        code, text = self.post({"strata_mcp": True, "tools": own})
        cs = self.chunks(text)
        calls = [tc for c in cs for tc in c["choices"][0]["delta"].get("tool_calls") or []]
        self.assertEqual(calls[0]["function"]["name"], "lookup")
        self.assertEqual(cs[-1]["choices"][0]["finish_reason"], "tool_calls")
        self.assertIn('"name": "lookup"', self.engine.prompt_text(0))
        self.assertIn('"name": "fake__echo"', self.engine.prompt_text(0))
        self.assertEqual(len(self.engine.prompts), 1)

    def test_tool_error_is_a_result(self):
        self.start(call_script("fake__fail"), "</think>\n\nIt failed.")
        code, text = self.post({"strata_mcp": True})
        mcp = [c["strata_mcp"] for c in self.chunks(text) if "strata_mcp" in c]
        self.assertEqual((mcp[-1]["ok"], mcp[-1]["text"]), (False, "error: it failed on purpose"))
        self.assertIn("<tool_response>\nerror: it failed on purpose\n</tool_response>", self.engine.prompt_text(1))
        self.assertEqual(self.chunks(text)[-1]["choices"][0]["finish_reason"], "stop")

    def test_truncated_for_the_model(self):
        self.start(call_script("fake__big", n=3000), "</think>\n\nLong.")
        self.post({"strata_mcp": True})
        second = self.engine.prompt_text(1)
        self.assertIn("y" * 500 + "\n\n[... truncated: the tool returned 3,000 characters", second)
        self.assertNotIn("y" * 501, second)

    def test_max_rounds(self):
        self.start(call_script("fake__echo", text="again"))          # the model never stops calling
        code, text = self.post({"strata_mcp": True})
        mcp = [c["strata_mcp"] for c in self.chunks(text) if "strata_mcp" in c]
        self.assertEqual(len(self.engine.prompts), 3)                # 2 rounds of tools, then the limit
        self.assertEqual(sum(m["event"] == "call" for m in mcp), 2)
        self.assertIn({"event": "limit", "max_rounds": 2}, mcp)
        # upstream ends the loop differently: rather than marking the last calls skipped, it runs one final
        # pass with no tools offered so the model answers from the results it already has.  A client gets an
        # answer instead of a truncation, and the limit event is still what says why the tools stopped.
        self.assertNotIn("call", [m["event"] for m in mcp[-2:]], "no tool is offered on the final pass")
        self.assertEqual(self.chunks(text)[-1]["choices"][0]["finish_reason"], "stop")

    def test_a_picture_a_tool_returned_reaches_the_encoder(self):
        """The get_image case: the picture comes back as an image part of the tool's message, so the vision encoder
        sees it (the note in the text tells the model a picture came with the result)."""
        tok = ByteTokenizer()
        pad = tok.encode("<|image_pad|>", parse_special=True)[0]
        start = tok.encode("<|vision_start|>", parse_special=True)[0]
        self.start(call_script("fake__image", n=2), "</think>\n\nI see two pictures.")
        with tempfile.TemporaryDirectory() as d:
            self.svc.vision = FakeVision(d)
            code, text = self.post({"strata_mcp": True})
            self.assertEqual(code, 200, text)
            mcp = [c["strata_mcp"] for c in self.chunks(text) if "strata_mcp" in c]
            self.assertEqual(len(mcp[2]["images"]), 2)                        # the web app's block says so
            first, second = self.engine.prompts[0], self.engine.prompts[1]
            self.assertEqual((first.count(start), second.count(start)), (0, 2))    # the tool's turn has the pictures
            self.assertEqual(second.count(pad), 6)                          # two pictures, three rows each
            body = self.engine.prompt_text(1)                               # specials are dropped there
            # upstream says outright that the picture was attached, which is the honest note now that the
            # bytes really do reach the model through the cache
            self.assertIn(f"[image (image/png, {len(fake.PNG) * 3 // 4} bytes): image attached]", body)

    def test_a_picture_without_an_encoder_is_a_note(self):
        """No vision encoder here: the call still works, the model reads the note, and the chat does not break."""
        tok = ByteTokenizer()
        start = tok.encode("<|vision_start|>", parse_special=True)[0]
        self.start(call_script("fake__image", n=1), "</think>\n\nI cannot see it.")
        code, text = self.post({"strata_mcp": True})
        self.assertEqual(code, 200, text)
        self.assertEqual(self.engine.prompts[1].count(start), 0)               # no image reached the prompt
        # upstream's note is generic - it says the model did not see a picture, not why.  The fork's named the
        # reason ("this server has no image encoder"), which is friendlier when a config enables images and the
        # encoder failed to start; adopting upstream's keeps the prompt text identical for every client.
        self.assertIn(": not shown to the model]", self.engine.prompt_text(1))
        self.assertEqual("".join((c["choices"][0]["delta"].get("content") or "")
                                 for c in self.chunks(text)), "Let me check.I cannot see it.")

    def test_stop_during_a_tool(self):
        """Closing the connection while a slow tool runs stops the tool (notifications/cancelled) and the loop."""
        self.start(call_script("fake__sleep", seconds=8), "</think>\n\nnever")
        body = {"model": "m", "messages": [{"role": "user", "content": "x"}], "stream": True, "strata_mcp": True}
        req = urllib.request.Request(self.base + "/v1/chat/completions", data=json.dumps(body).encode(),
                                     headers={"Content-Type": "application/json"})
        r = urllib.request.urlopen(req, timeout=30)
        for raw in r:
            if b'"event": "call"' in raw:
                break
        r.close()                                                    # the web app's Stop aborts the fetch
        t0 = time.monotonic()
        while time.monotonic() - t0 < 6 and "cancelled" not in Path(self.log.name).read_text():
            time.sleep(0.1)
        self.assertIn("cancelled", Path(self.log.name).read_text())
        self.assertLess(time.monotonic() - t0, 6)
        time.sleep(0.5)
        self.assertEqual(len(self.engine.prompts), 1)                # no second round
        self.assertFalse(self.svc.status["busy"])

    def test_only_from_the_app_s_own_page(self):
        self.start("</think>\n\nhi")
        req = urllib.request.Request(self.base + "/v1/chat/completions", data=json.dumps(
            {"model": "m", "messages": [{"role": "user", "content": "x"}], "strata_mcp": True}).encode(),
            headers={"Content-Type": "text/plain"})                  # a cross-site "simple" request
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(req, timeout=10)
        self.assertEqual(ctx.exception.code, 415)
        code, _ = self.post({"strata_mcp": True}, {"Origin": "http://evil.example"})
        self.assertEqual(code, 403)
        self.assertEqual(self.engine.prompts, [])
        host = self.base.split("://", 1)[1]
        code, _ = self.post({"strata_mcp": True}, {"Origin": "http://" + host})
        self.assertEqual(code, 200)

    def test_get_mcp(self):
        self.start("</think>\n\nhi")
        with urllib.request.urlopen(self.base + "/mcp", timeout=10) as r:
            st = json.loads(r.read())
        servers = {s["name"]: s for s in st["servers"]}
        self.assertEqual(servers["fake"]["status"], "ready")
        self.assertEqual(servers["fake"]["transport"], "stdio")
        self.assertIn("fake__echo", [t["name"] for t in servers["fake"]["tools"]])
        self.assertEqual(servers["broken"]["status"], "failed")
        self.assertIn("missing configuration", servers["broken"]["error"])
        self.assertEqual(st["tools"], len(fake.TOOLS))
        self.assertEqual(st["settings"]["max_rounds"], 2)
        self.svc.api_key = "k"
        with self.assertRaises(urllib.error.HTTPError):
            urllib.request.urlopen(self.base + "/mcp", timeout=10)
        self.svc.api_key = ""


    def test_a_request_can_carry_its_own_tool_list(self):
        # todo #mcp-live-toggles: the tools block is the FIRST system turn (serve/chat_template.jinja), and reuse
        # is exact token-prefix matching, so a conversation must keep seeing exactly the list it started with or
        # its next message re-reads its whole history.  "strata_mcp_tools" is how the client says which list that is.
        self.start("</think>\n\nhi")
        code, text = self.post({"strata_mcp": True, "strata_mcp_tools": ["fake__add"]})
        self.assertEqual(code, 200, text)
        p = self.engine.prompt_text(0)
        self.assertIn("fake__add", p)
        self.assertNotIn("fake__echo", p)                      # the server's other tools are not in this prompt
        self.assertNotIn("fake__sleep", p)
        self.assertIn("# Tools", p)                            # the block is there, just smaller

    def test_a_bad_tool_list_is_refused_before_anything_runs(self):
        self.start("</think>\n\nhi")
        for bad in ("x", [1], [""], {"a": 1}):
            code, text = self.post({"strata_mcp": True, "strata_mcp_tools": bad})
            self.assertEqual(code, 400, (bad, text))
            self.assertIn("strata_mcp_tools", text)

    def test_the_chip_switch_is_live_and_a_frozen_chat_keeps_its_tool(self):
        # the Monitor's chip changes what NEW conversations see, with no restart; a conversation that already
        # carries the tool in its prompt keeps rendering AND running it, because a tool the model can see but
        # cannot call is a broken turn and dropping it would cost that chat a re-read.
        offered = lambda: [t["name"] for t in self.hub.template_tools()]
        self.assertIn("fake__echo", offered())
        self.assertTrue(self.hub.set_tool_disabled("fake", "echo", True))     # the chip, live
        self.assertNotIn("fake__echo", offered())                             # new chats: gone, no restart
        self.assertIn("fake__echo", [t["name"] for t in
                                     self.hub.template_tools(only=["fake__echo"], include_disabled=True)])
        self.start(call_script("fake__echo", text="still here"), "</think>\n\nran.")
        code, text = self.post({"strata_mcp": True, "strata_mcp_tools": ["fake__echo"]})
        self.assertEqual(code, 200, text)
        mcp = [c["strata_mcp"] for c in self.chunks(text) if "strata_mcp" in c]
        self.assertEqual([m["event"] for m in mcp][-2:], ["call", "result"], "the frozen tool still runs")
        last = mcp[-1]
        self.assertTrue(last["ok"], last)                 # an error result has the same two events: check it ran
        self.assertIn("still here", last["text"], last)   # and the tool really produced its answer
        self.assertTrue(self.hub.set_tool_disabled("fake", "echo", False))    # and back on again
        self.assertIn("fake__echo", offered())

    def test_turning_a_whole_server_off_and_on_live(self):
        self.assertTrue(self.hub.set_server_disabled("fake", True))
        self.assertNotIn("fake", self.hub.servers)
        self.assertEqual(self.hub.template_tools(), [])              # nothing to offer: the chat runs without them
        self.assertTrue(self.hub.set_server_disabled("fake", False, stdio()))
        self.hub.wait(10)
        self.assertIn("fake__echo", [t["name"] for t in self.hub.template_tools()])
        self.assertFalse(self.hub.set_server_disabled("nope", True))  # a name that is not there changes nothing

    def test_a_change_in_the_tool_list_is_announced_and_counted(self):
        # the tools block is the first system turn, so a round whose list differs re-reads every conversation from
        # there.  Measured on this box: 580,567 tokens, 228 s, and nothing said which round did it.  A server that
        # merely finishes starting is enough - this uses the same hub call a switch in the page makes.
        self.start("</think>\n\nHello.", "</think>\n\nHello again.")
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.post({"strata_mcp": True})
            self.assertNotIn("the MCP tool list changed", out.getvalue(), "the first request has nothing to compare to")
            self.hub.set_server_disabled("fake", True)
            self.post({"strata_mcp": True})
        said = out.getvalue()
        self.assertIn("the MCP tool list changed", said)
        self.assertIn("fake__echo", said, "and it names what went away")
        counts = [h.get("tools") for h in self.svc.history]
        self.assertEqual(counts[-2:], [7, 0], "and the per-request record shows the round where it broke")


    def test_a_picture_a_tool_returned_reaches_the_page(self):
        # item ai-image-visible: the model has always seen the picture; the page got a count and nothing else, so
        # the user could not see what the tool saw - and the round could not be replayed the way the loop built it
        self.start(call_script("fake__image", n=2), "</think>\n\nI see both.")
        code, text = self.post({"strata_mcp": True})
        self.assertEqual(code, 200, text)
        res = [c["strata_mcp"] for c in self.chunks(text)
               if "strata_mcp" in c and c["strata_mcp"]["event"] == "result"][0]
        self.assertEqual(len(res["images"]), 2, "the block can say how many came back")
        self.assertTrue(all("url" in im for im in res["images"]), "each one a reference the page can fetch")
        # the fork also pushed the picture BYTES inline (image_parts); under serve/mcp.py's cache the page
        # fetches the same bytes from the url, and test_a_tool_picture_reaches_the_page_as_a_reference_not_as_bytes
        # below pins that.  Asserting both contracts here would contradict the one we chose.

    def test_a_tool_picture_reaches_the_page_as_a_reference_not_as_bytes(self):
        """Retired on purpose.  This capped how many picture BYTES went inline to the browser
        (MCP_IMAGE_INLINE_MAX), because the page kept its record in this browser and a screenshot is megabytes -
        the 11 MB chats and the frozen import picker app.js documents.

        serve/mcp.py now caches the raster to disk and the page gets a same-origin url, so the record holds a
        short reference and the byte budget has nothing left to protect.  What still matters is asserted here: the
        picture is counted for the block's own label, and the bytes are NOT in the event."""
        self.start(call_script("fake__image", n=1), "</think>\n\nI see it.")
        code, text = self.post({"strata_mcp": True})
        self.assertEqual(code, 200, text)
        res = [c["strata_mcp"] for c in self.chunks(text)
               if "strata_mcp" in c and c["strata_mcp"]["event"] == "result"][0]
        self.assertEqual(len(res["images"]), 1, "still counted, for the block's own label")
        self.assertTrue(all(("url" in im) and ("source" not in im) for im in res["images"]),
                        "a reference, never the bytes")


class UnknownCall(LoopFixture):
    """The fork answers a call for a name nobody declared (item unread-call-recovery).  Upstream's default leaves it
    as text and rewrites the reply's end instead; that is what "undeclared_tool_calls" switches, so this class turns
    the switch on rather than changing the default for every other test and every plain API client."""

    undeclared = "call"
    """A call naming a tool that neither the request declared nor the hub offers.  Reproduced from a live death
    on this box: the turn returned 200 with finish_reason tool_calls, no MCP activity at all and an empty answer,
    while every parser counter stayed at zero - because a call WAS delivered, so the turn is not "empty", and it
    is not abandoned, refused, unread or drift.  The loop will not run a name it does not offer, and the page has
    no handler for a tool_calls delta (it only ever writes them, when rebuilding history), so the chat stops with
    nothing on screen.  item unread-call-recovery."""

    def test_a_call_for_an_undeclared_name_is_counted_and_logged(self):
        self.start(call_script("fake__nothere", text="hi"), "</think>\n\nNothing to say.")
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code, text = self.post({"strata_mcp": True})
        self.assertEqual(code, 200, text)
        said = out.getvalue()
        self.assertIn("neither the request declared nor this server offers", said, said[:400])
        self.assertIn("fake__nothere", said, "and it names what the model asked for")
        self.assertEqual(self.svc.totals.get("unknown_tool_calls"), 1)

    def test_the_model_is_told_the_tool_does_not_exist_and_gets_another_turn(self):
        # the fix: the hub has no server behind the name, so its own answer - "there is no tool named X" - goes
        # back as the tool result and the model gets a turn to pick the one it meant.  The page sees the usual
        # start/call/result, so it shows a block and replays the round: the two rebuilds stay identical and the
        # prompt prefix does not break (serve/web/app.js assistantMessages replays any tool with a result).
        self.hub.settings["max_rounds"] = 5
        self.start(call_script("fake__nothere", text="hi"),
                   call_script("fake__echo", text="now the right one"),
                   "</think>\n\nDone.")
        code, text = self.post({"strata_mcp": True})
        self.assertEqual(code, 200, text)
        mcp = [c["strata_mcp"] for c in self.chunks(text) if "strata_mcp" in c]
        kinds = [m["event"] for m in mcp]
        self.assertEqual(kinds[:3], ["start", "call", "result"], "the unknown call is a block, not a silence")
        bad = [m for m in mcp if m["event"] == "result"][0]
        self.assertFalse(bad["ok"])
        self.assertIn("there is no tool named", bad["text"], bad["text"][:120])
        self.assertEqual(len(self.engine.prompts), 3, "the model was given a turn after the error, and another")
        answer = "".join((c["choices"][0].get("delta") or {}).get("content") or "" for c in self.chunks(text))
        self.assertIn("Done.", answer, "and the chat ends with an answer instead of nothing")

    def test_the_answer_is_capped_so_a_model_inventing_names_cannot_burn_the_rounds(self):
        """Five rounds in a row, not two (raised 2026-11-21 at the owner's call): an agent turn is one request
        with thirty tool rounds in it, and three slips across thirty is ordinary work - the old cap of two
        killed a working turn on this box.  The cap is a STREAK, so a round that runs a real tool clears it,
        and it is still a hard stop rather than burning mcp.max_rounds (900 in this config)."""
        self.hub.settings["max_rounds"] = 9
        self.start(*([call_script("fake__nothere", text="hi")] * 7))
        code, text = self.post({"strata_mcp": True})
        self.assertEqual(code, 200, text)
        mcp = [c["strata_mcp"] for c in self.chunks(text) if "strata_mcp" in c]
        results = [m for m in mcp if m["event"] == "result"]
        answered = [m for m in results if not m.get("skipped")]
        self.assertEqual(len(answered), 5, "the error goes back five times, no more")
        self.assertEqual(len([m for m in results if m.get("skipped")]), 1,
                         "and the sixth is shown as not run, not swallowed on the way out")
        self.assertEqual(len(self.engine.prompts), 6, "then the turn ends rather than looping")
        self.assertEqual(self.svc.totals.get("unknown_tool_calls"), 6, "and every one is still counted")

    def test_a_real_round_between_two_slips_does_not_use_the_cap_up(self):
        """The cap is a streak, not a budget for the request.  An agent turn is ONE request with thirty tool
        rounds in it, so slip - real call - slip - real call - slip is ordinary work.  Counting it as a budget
        is what killed a real 30-round turn on this box on 2026-11-21: the third slip went to the over-cap
        branch, its call was shown as "not run", and the turn ended with no answer - the death item
        unread-call-recovery exists to remove, caused by the fix for it."""
        self.hub.settings["max_rounds"] = 9
        self.start(call_script("fake__nothere", text="one"),
                   call_script("fake__echo", text="working"),
                   call_script("fake__nothere", text="two"),
                   call_script("fake__echo", text="still working"),
                   call_script("fake__nothere", text="three"),
                   PLAIN_ANSWER)
        code, text = self.post({"strata_mcp": True})
        self.assertEqual(code, 200, text)
        mcp = [c["strata_mcp"] for c in self.chunks(text) if "strata_mcp" in c]
        results = [m for m in mcp if m["event"] == "result"]
        self.assertEqual(len(results), 5, "three slips and two real calls, all answered")
        self.assertEqual([bool(m.get("skipped")) for m in results], [False] * 5,
                         "every slip got the hub's own answer: a real round broke the streak between them")
        self.assertEqual(len([m for m in results if not m["ok"]]), 3, "and the three are the hub's error text")
        answer = "".join((c["choices"][0].get("delta") or {}).get("content") or "" for c in self.chunks(text))
        self.assertIn("Done.", answer, "the turn ends with an answer, not with a not-run block")
        self.assertEqual(self.svc.totals.get("unknown_tool_calls"), 3, "still counted, all three")

    def test_a_tool_the_client_declared_is_not_unknown(self):
        # the other half of the rule: a tool the request brought itself is the client's to answer, and that is
        # normal - counting those would make the number meaningless
        self.start(call_script("mine", q="x"), "</think>\n\nDone.")
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code, _ = self.post({"strata_mcp": True, "tools": [
                {"type": "function", "function": {"name": "mine", "parameters": {"properties": {}}}}]})
        self.assertEqual(code, 200)
        self.assertIsNone(self.svc.totals.get("unknown_tool_calls"), "absent means zero")
        self.assertNotIn("neither the request declared", out.getvalue())


class CutCall(LoopFixture):
    """A call the model opened and never finished - the shape the corpus records as
    recorded-cut-call-2026-11-21, the first one these counters named on this box.  It used to end the turn: the
    block closed as "not run", nothing was delivered, and the chat looked dead.  Now it is answered the way an
    unknown name is answered, and the model gets another turn (owner's decision, 2026-11-21)."""

    def cut(self, name="fake__echo"):
        whole = call_script(name, text="hello from the tool")
        return whole[:whole.index("from the tool")]

    def test_five_cuts_in_a_row_are_answered_and_the_sixth_is_not(self):
        self.hub.settings["max_rounds"] = 9
        self.start(*([self.cut()] * 8))
        code, text = self.post({"strata_mcp": True})
        self.assertEqual(code, 200, text)
        mcp = [c["strata_mcp"] for c in self.chunks(text) if "strata_mcp" in c]
        results = [m for m in mcp if m["event"] == "result"]
        self.assertEqual([bool(m.get("skipped")) for m in results], [False] * 5 + [True],
                         "the streak is capped at five, as the unknown-call answer is")
        self.assertEqual(len(self.engine.prompts), 6, "then the turn ends rather than looping")
        self.assertEqual(self.svc.totals.get("cut_tool_calls"), 6, "all six counted")
        self.assertEqual(self.svc.totals.get("cut_tool_calls_answered"), 5, "five answered")

    def test_a_real_round_between_cuts_resets_the_cap(self):
        """Same rule as the unknown-call cap, and for the same reason: an agent turn is ONE request with
        dozens of rounds in it, so a per-request budget would kill ordinary work."""
        self.hub.settings["max_rounds"] = 9
        self.start(self.cut(),
                   call_script("fake__echo", text="one"),
                   self.cut(),
                   call_script("fake__echo", text="two"),
                   self.cut(),
                   PLAIN_ANSWER)
        code, text = self.post({"strata_mcp": True})
        self.assertEqual(code, 200, text)
        mcp = [c["strata_mcp"] for c in self.chunks(text) if "strata_mcp" in c]
        results = [m for m in mcp if m["event"] == "result"]
        self.assertEqual(len(results), 5, "three cuts and two real calls; the closing answer runs no tool")
        self.assertEqual([bool(m.get("skipped")) for m in results], [False] * 5,
                         "no cut was refused: a round that ran broke the streak each time")
        answer = "".join((c["choices"][0].get("delta") or {}).get("content") or "" for c in self.chunks(text))
        self.assertIn("Done.", answer, "and the turn ends with an answer")

    def test_a_cut_call_is_never_run_even_though_its_name_is_a_real_tool(self):
        """The safety half.  fake__echo exists in the hub, so the loop COULD run the half-written call - and
        that is the shape this item already documents twice: a call that ran with nothing in it and answered as
        if it had worked.  Here the hub must be asked for nothing, and the model must be told instead."""
        self.hub.settings["max_rounds"] = 4
        self.start(self.cut(), PLAIN_ANSWER)
        code, text = self.post({"strata_mcp": True})
        self.assertEqual(code, 200)
        self.assertEqual([l for l in Path(self.log.name).read_text().splitlines() if '"call"' in l], [],
                         "the hub was never asked to run the truncated call")
        results = [c["strata_mcp"] for c in self.chunks(text)
                   if "strata_mcp" in c and c["strata_mcp"]["event"] == "result"]
        self.assertEqual(len(results), 1, "the block got exactly one result")
        self.assertIn("was not run", results[0]["text"], results[0]["text"][:200])
        self.assertEqual(results[0]["chars"], len(results[0]["text"]), "the note is the whole result")


class ConversationLock(LoopFixture):
    """item turn-lock-per-conversation.  The engine's FIFO is released between the rounds of an MCP turn - on
    purpose, so a slow tool is not dead time for every other conversation.  That gap is where a second request
    for the SAME conversation does damage: its prompt lacks the tool round that has not been fed back yet, and
    the running turn's next pass stops matching the prefix the engine holds.  The page cannot do this (a chat
    has one turn at a time); two tabs or an API client can."""

    def post_thread(self, token, out, i):
        body = {"model": "m", "messages": [{"role": "user", "content": "check it"}], "stream": True,
                "strata_mcp": True}
        if token:
            body["strata_conv"] = token
        def go():
            t0 = time.time()
            try:
                code, _ = self.post(body)
            except Exception as e:                                   # noqa: BLE001 - reported by the assertion
                code = repr(e)
            out[i] = (code, t0, time.time())
        th = threading.Thread(target=go, daemon=True)
        th.start()
        return th

    def test_a_second_request_for_the_same_conversation_waits_for_the_turn(self):
        self.hub.settings["max_rounds"] = 4
        self.start(call_script("fake__sleep", seconds=1.5), PLAIN_ANSWER, PLAIN_ANSWER)
        out, threads = {}, []
        threads.append(self.post_thread("convA", out, "first"))
        time.sleep(0.4)                                    # mid-tool-call: the FIFO is free right now
        threads.append(self.post_thread("convA", out, "second"))
        for th in threads:
            th.join(30)
        self.assertEqual((out["first"][0], out["second"][0]), (200, 200), out)
        self.assertGreater(out["second"][2], out["first"][2],
                           "the second turn of one conversation finished after the first, not inside its tool call")
        self.assertGreaterEqual(out["second"][1], out["first"][1], "and it was the later one to start")

    def test_another_conversation_still_uses_the_dead_time(self):
        self.hub.settings["max_rounds"] = 4
        self.start(call_script("fake__sleep", seconds=1.5), PLAIN_ANSWER, PLAIN_ANSWER)
        out, threads = {}, []
        threads.append(self.post_thread("convA", out, "first"))
        time.sleep(0.4)
        threads.append(self.post_thread("convB", out, "other"))
        for th in threads:
            th.join(30)
        self.assertEqual((out["first"][0], out["other"][0]), (200, 200), out)
        self.assertLess(out["other"][2], out["first"][2],
                        "a different conversation ran while the tool was still open - that is the point of "
                        "a per-conversation lock rather than a longer FIFO")

    def test_a_conversation_that_will_not_free_up_is_a_409_not_a_hung_request(self):
        self.hub.settings["max_rounds"] = 4
        self.start(call_script("fake__sleep", seconds=1.5), PLAIN_ANSWER, PLAIN_ANSWER)
        self.svc.conv_wait_s = 0.3
        out, threads = {}, []
        threads.append(self.post_thread("convA", out, "first"))
        time.sleep(0.4)
        threads.append(self.post_thread("convA", out, "second"))
        for th in threads:
            th.join(30)
        self.assertEqual(out["first"][0], 200, out)
        self.assertEqual(out["second"][0], 409, "refused rather than held forever: the queue is the client's")
        self.assertEqual(out["second"][1] >= out["first"][1], True)

    def test_no_token_means_no_lock_and_the_old_behaviour(self):
        self.hub.settings["max_rounds"] = 4
        self.start(call_script("fake__sleep", seconds=1.0), PLAIN_ANSWER, PLAIN_ANSWER)
        out, threads = {}, []
        threads.append(self.post_thread(None, out, "first"))
        time.sleep(0.3)
        threads.append(self.post_thread(None, out, "second"))
        for th in threads:
            th.join(30)
        self.assertEqual((out["first"][0], out["second"][0]), (200, 200), out)
        self.assertEqual(self.svc.conv_locks, {}, "no token, no entry: nothing was ever locked")


    def test_metrics_says_which_conversation_the_engine_holds(self):
        # item queue-other-chats: the page cannot tell which of its own turns is at the engine, because the
        # FIFO is released between MCP rounds.  live.conv is what tells it, so the mark is a fact and not a
        # guess about ordering.
        self.hub.settings["max_rounds"] = 4
        self.start(call_script("fake__sleep", seconds=0.8), PLAIN_ANSWER, PLAIN_ANSWER)
        out, threads = {}, []
        threads.append(self.post_thread("convA", out, "first"))
        time.sleep(0.3)
        with urllib.request.urlopen(self.base + "/metrics?lite=1", timeout=10) as r:
            self.assertEqual(json.loads(r.read())["live"]["conv"], "convA", "the turn at the engine is named")
        threads.append(self.post_thread("convB", out, "other"))
        time.sleep(0.2)
        with urllib.request.urlopen(self.base + "/metrics?lite=1", timeout=10) as r:
            self.assertEqual(json.loads(r.read())["live"]["conv"], "convB",
                             "and when the FIFO frees up mid-tool-call, the other conversation is the one running")
        for th in threads:
            th.join(30)
        self.assertEqual({v[0] for v in out.values()}, {200}, out)

    def test_a_request_that_names_no_conversation_leaves_the_field_null(self):
        self.start(PLAIN_ANSWER)
        code, _ = self.post({"strata_mcp": True})
        self.assertEqual(code, 200)
        with urllib.request.urlopen(self.base + "/metrics?lite=1", timeout=10) as r:
            self.assertIsNone(json.loads(r.read())["live"]["conv"], "no token in, nothing claimed")


class Inspector(LoopFixture):
    """item prompt-inspector: POST /inspect renders the request's own prompt and measures its parts, running
    nothing.  The figures have to come from the same template call and the same tokenizer the chat path uses,
    or the numbers are decoration."""

    def inspect(self, body):
        req = urllib.request.Request(self.base + "/inspect",
                                     data=json.dumps({"model": "m", **body}).encode(),
                                     headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, json.loads(r.read().decode())

    def test_the_parts_add_up_and_nothing_runs(self):
        self.start("</think>\n\nnever asked")
        code, out = self.inspect({"messages": [{"role": "user", "content": "check it"}], "strata_mcp": True})
        self.assertEqual(code, 200)
        self.assertGreater(out["tools_block"], 0, "the tools block is the thing worth seeing")
        self.assertTrue(out["tools"], "and the tools themselves are listed")
        self.assertEqual(out["prompt_tokens"], out["tools_block"] + out["system_prompt"] + out["messages"],
                         "the parts add up to the prompt")
        self.assertEqual(out["tools"][0]["tokens"], max(t["tokens"] for t in out["tools"]),
                         "sorted by what they cost, biggest first")
        self.assertEqual(len(self.engine.prompts), 0, "inspecting ran no engine turn")
        self.assertIsNone(out["pinned"], "this request pinned no list")

    def test_the_chat_system_prompt_is_its_own_number(self):
        self.start("</think>\n\nnever asked")
        plain = self.inspect({"messages": [{"role": "user", "content": "check it"}]})[1]
        with_sys = self.inspect({"messages": [{"role": "system", "content": "Today is Monday."},
                                              {"role": "user", "content": "check it"}]})[1]
        self.assertEqual(plain["system_prompt"], 0, "no system message, no line for it")
        self.assertGreater(with_sys["system_prompt"], 0)
        self.assertEqual(with_sys["messages"], plain["messages"], "the conversation part did not move")

    def test_a_pinned_list_that_matches_nothing_says_so_in_the_answer(self):
        self.start("</think>\n\nnever asked")
        _, out = self.inspect({"messages": [{"role": "user", "content": "check it"}], "strata_mcp": True,
                               "strata_mcp_tools": ["nosuch__tool"]})
        self.assertIn("matched none of the MCP tools on offer", out["note"] or "", str(out)[:300])
        self.assertTrue(out["tools"], "and it still lists what the request would actually be sent")


class NoTools(LoopFixture):
    """A request that asks for MCP tools and is given none.  The model then has no tools block at all: it cannot
    call anything, and it ends the turn with plausible text - not an empty turn, not an abandoned call, not
    unread or drift, no counter of any kind.  Measured on this box 2026-11-21: three such requests in a row in
    an agent chat that looked exactly like the engine had died, and nothing in the log said what had happened."""

    def test_a_request_that_gets_no_tools_says_why_and_counts_it(self):
        self.hub.close()
        self.hub = McpHub({"broken": stdio("--crash-at-start")}, {"timeout_s": 10, "start_timeout_s": 10})
        self.hub.start(wait=True)
        self.assertEqual(self.hub.routes(), {}, "the only server never came up")
        self.start(PLAIN_ANSWER)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code, _ = self.post({"strata_mcp": True})
        self.assertEqual(code, 200)
        said = out.getvalue()
        self.assertIn("asked for MCP tools and got NONE", said, said[:400])
        self.assertIn("no MCP server has any tools ready", said, "and it names which of the three reasons")
        self.assertIn("broken=failed", said, "and the state of each server, so the reason is checkable")
        self.assertEqual(self.svc.totals.get("mcp_requests_without_tools"), 1)

    def test_a_pinned_tool_list_that_matches_nothing_falls_back_to_the_current_one(self):
        # the other way to land there: the conversation carries its own list (strata_mcp_tools) and none of those
        # names is in the hub any more - a renamed or removed tool, or a tool server that came back different.
        # Falling back costs nothing the chat wasn't already paying: an empty tools block is a different tools
        # block, so its prefix is broken either way - and the pinned list exists to stop a re-read, not to
        # disarm the turn.
        self.hub.settings["max_rounds"] = 4
        self.start(call_script("fake__echo", text="still works"), PLAIN_ANSWER)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code, text = self.post({"strata_mcp": True, "strata_mcp_tools": ["nosuch__tool"]})
        self.assertEqual(code, 200, text)
        said = out.getvalue()
        self.assertIn("matched none of the MCP tools on offer", said, said[:400])
        self.assertIn("sending the current list instead", said, said[:400])
        ran = [l for l in Path(self.log.name).read_text().splitlines() if '"call"' in l]
        self.assertEqual(len(ran), 1, "the tool ran: the turn kept its tools")
        self.assertNotIn("asked for MCP tools and got NONE", said, "repaired, not just reported")
        self.assertIsNone(self.svc.totals.get("mcp_requests_without_tools"), "absent means zero")


class RuntimeChange(unittest.TestCase):
    """todo #mcp-server-add: a server can be added, changed or removed while Strata runs.  The hub has to
    construct and start an added entry, rebuild a changed one (a toggle would leave it answering with the tools
    the file no longer describes), and close a removed one."""

    def setUp(self):
        self.hub = McpHub({}, {"timeout_s": 10, "start_timeout_s": 30})
        self.assertEqual(self.hub.routes(), {}, "a hub with no servers routes nothing")

    def tearDown(self):
        self.hub.close()

    def test_a_server_added_at_runtime_starts_and_routes_its_tools(self):
        self.assertTrue(self.hub.replace_server("fake", stdio()))
        self.hub.wait(20)
        self.assertIn("fake__echo", self.hub.routes())
        self.assertEqual([s["name"] for s in self.hub.status()["servers"]], ["fake"])
        self.assertEqual(self.hub.status()["tools"], len(self.hub.routes()))

    def test_a_changed_entry_replaces_the_running_server(self):
        self.hub.replace_server("fake", stdio())
        self.hub.wait(20)
        old = self.hub.servers["fake"].transport
        self.assertIn("fake__echo", self.hub.routes())
        self.hub.replace_server("fake", stdio("--crash-at-start"))
        self.hub.wait(20)
        self.assertEqual([n for n in self.hub.routes() if n.startswith("fake__")], [],
                         "the old entry's tools are no longer offered")
        self.assertFalse(old.alive(), "and its process was ended, not left running next to the new one")
        self.assertEqual(self.hub.servers["fake"].status, "failed", "what the new entry actually does")

    def test_a_removed_server_stops_routing_and_its_process_ends(self):
        self.hub.replace_server("fake", stdio())
        self.hub.wait(20)
        proc = self.hub.servers["fake"].transport.proc
        self.assertIsNotNone(proc)
        self.assertTrue(self.hub.set_server_disabled("fake", True))
        self.assertEqual(self.hub.routes(), {})
        self.assertNotIn("fake", self.hub.servers)
        self.assertIsNotNone(proc.poll(), "the process closed with it (a stopped hub is not a stopped PC)")


class NoServers(unittest.TestCase):
    def test_opt_in_without_servers_is_a_plain_chat(self):
        tok = ByteTokenizer()
        svc = Service(ScriptedEngine(tok, ["</think>\n\nhi"]), tok, ChatTemplate(ROOT / "serve/chat_template.jinja"))
        httpd = serve(svc, port=0)
        try:
            base = f"http://127.0.0.1:{httpd.server_address[1]}"
            with urllib.request.urlopen(base + "/mcp", timeout=10) as r:
                self.assertEqual(json.loads(r.read()), {"servers": [], "tools": 0, "aliases": [], "configured": {},
                                                        "keep_round_thinking": False,
                                                        "entries": {}, "configured_aliases": {}})
                # the page rebuilds a tool turn's prompt itself (serve/web/app.js, assistantMessages), and that
                # rebuild has to agree with this server's about whether a round's thinking goes back - so the
                # answer carries the flag rather than leaving the page to guess or to carry its own switch
                svc.mcp_keep_round_thinking = True
                with urllib.request.urlopen(base + "/mcp", timeout=10) as r:
                    self.assertTrue(json.loads(r.read())["keep_round_thinking"],
                                    "the run config's mcp_keep_round_thinking reaches the page")
            req = urllib.request.Request(base + "/v1/chat/completions", data=json.dumps(
                {"model": "m", "messages": [{"role": "user", "content": "x"}], "strata_mcp": True}).encode(),
                headers={"Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=10) as r:
                self.assertEqual(json.loads(r.read())["choices"][0]["message"]["content"], "hi")
        finally:
            httpd.shutdown()
            httpd.server_close()



class HttpSessionRestart(unittest.TestCase):
    """#6014: an HTTP server restarted under a running engine (UE5's editor) forgets the session.  The next call starts
    a new session (initialize + initialized) and runs once, whether the server says so with a 404 or with a JSON-RPC
    "-32600 Unknown session id ...; client should reinitialize" in a 400 or a 200.  Nothing runs twice."""

    def setUp(self):
        self.log = tempfile.NamedTemporaryFile(delete=False, suffix=".jsonl")
        self.log.close()
        self.old_log = os.environ.get("FAKE_MCP_LOG")
        os.environ["FAKE_MCP_LOG"] = self.log.name

    def tearDown(self):
        if self.old_log is None:
            os.environ.pop("FAKE_MCP_LOG", None)
        else:
            os.environ["FAKE_MCP_LOG"] = self.old_log
        os.unlink(self.log.name)

    def events(self):
        return [json.loads(line) for line in Path(self.log.name).read_text().splitlines()]

    def hub_for(self, mode, timeout_s=5.0):
        httpd = fake.http_server(0, unknown_session=mode)
        hub = McpHub({"web": {"url": f"http://127.0.0.1:{httpd.server_address[1]}/mcp"}}, {"timeout_s": timeout_s})
        hub.start(wait=True)
        self.addCleanup(httpd.server_close)
        self.addCleanup(httpd.shutdown)
        self.addCleanup(hub.close)
        hub.routes()
        return httpd, hub

    def test_a_restarted_server_gets_a_new_session_and_the_call_runs_once(self):
        for mode in ("404", "jsonrpc-400", "jsonrpc-200"):
            with self.subTest(mode=mode):
                httpd, hub = self.hub_for(mode)
                self.assertEqual(hub.call("web__echo", {"text": "before"})["text"], "before")
                first = hub.servers["web"].transport.session
                httpd.restart()
                open(self.log.name, "w").close()
                r = hub.call("web__echo", {"text": "after"})
                self.assertTrue(r["ok"], r["text"])
                self.assertEqual(r["text"], "after")
                self.assertNotEqual(hub.servers["web"].transport.session, first)
                self.assertEqual(hub.servers["web"].status, "ready")
                seen = self.events()
                self.assertEqual(sum(1 for e in seen if e.get("call") == "echo"), 1, seen)
                self.assertEqual(sum(1 for e in seen if "initialize" in e), 1, seen)

    def test_two_callers_at_once_start_one_session(self):
        httpd, hub = self.hub_for("jsonrpc-200")
        httpd.restart()
        open(self.log.name, "w").close()
        out = {}
        threads = [threading.Thread(target=lambda k=k: out.__setitem__(k, hub.call("web__echo", {"text": k})))
                   for k in ("a", "b")]
        for t in threads:
            t.start()
        for t in threads:
            t.join(20)
        self.assertEqual({k: v["text"] for k, v in out.items()}, {"a": "a", "b": "b"})
        seen = self.events()
        self.assertEqual(sum(1 for e in seen if "initialize" in e), 1, seen)
        self.assertEqual(sum(1 for e in seen if e.get("call") == "echo"), 2, seen)

    def test_a_server_that_keeps_forgetting_is_not_retried_for_ever(self):
        httpd, hub = self.hub_for("jsonrpc-200")
        httpd.restart()
        httpd.forget_sessions = True
        open(self.log.name, "w").close()
        r = hub.call("web__echo", {"text": "x"})
        self.assertFalse(r["ok"])
        seen = self.events()
        self.assertEqual(sum(1 for e in seen if e.get("call") == "echo"), 0, seen)
        self.assertLessEqual(sum(1 for e in seen if "initialize" in e), 1, seen)

    def test_other_errors_do_not_start_a_new_session_or_run_again(self):
        httpd, hub = self.hub_for("jsonrpc-200", timeout_s=1.0)
        first = hub.servers["web"].transport.session
        open(self.log.name, "w").close()
        self.assertEqual(hub.call("web__fail", {})["text"], "error: it failed on purpose")
        self.assertIn("timed out", hub.call("web__sleep", {"seconds": 2})["text"])     # an answer lost after the work
        time.sleep(1.2)                                                                # let the slow call finish
        seen = self.events()
        self.assertEqual([e.get("call") for e in seen if "call" in e], ["fail", "sleep"], seen)
        self.assertFalse(any("initialize" in e for e in seen), seen)
        self.assertEqual(hub.servers["web"].transport.session, first)

    def setUp(self):
        self.log = tempfile.NamedTemporaryFile(delete=False, suffix=".jsonl")
        self.log.close()
        os.environ["FAKE_MCP_LOG"] = self.log.name
        self.hub = McpHub({"fake": stdio(), "broken": stdio("--crash-at-start")},
                          {"timeout_s": 10, "max_result_chars": 500, "max_rounds": 2})
        self.hub.start(wait=True)
        self.httpd = None

    def tearDown(self):
        if self.httpd:
            self.httpd.shutdown()
            self.httpd.server_close()
        self.hub.close()
        del os.environ["FAKE_MCP_LOG"]
        os.unlink(self.log.name)


class UpstreamToolLoopRounds(unittest.TestCase):
    def setUp(self):
        self.log = tempfile.NamedTemporaryFile(delete=False, suffix=".jsonl")
        self.log.close()
        os.environ["FAKE_MCP_LOG"] = self.log.name
        self.hub = McpHub({"fake": stdio(), "broken": stdio("--crash-at-start")},
                          {"timeout_s": 10, "max_result_chars": 500, "max_rounds": 2})
        self.hub.start(wait=True)
        self.httpd = None

    def tearDown(self):
        if self.httpd:
            self.httpd.shutdown()
            self.httpd.server_close()
        self.hub.close()
        del os.environ["FAKE_MCP_LOG"]
        os.unlink(self.log.name)

    def start(self, *scripts, delay_s=0.0):
        tok = ByteTokenizer()
        self.engine = ScriptedEngine(tok, list(scripts), delay_s=delay_s)
        self.svc = Service(self.engine, tok, ChatTemplate(ROOT / "serve/chat_template.jinja"))
        self.svc.mcp = self.hub
        self.hub.vision_reader = self.svc.has_vision      # the same wiring serve/server.py does at start
        self.httpd = serve(self.svc, port=0)
        self.base = f"http://127.0.0.1:{self.httpd.server_address[1]}"

    def post(self, body, headers=None, stream=True):
        body = {"model": "m", "messages": [{"role": "user", "content": "check it"}], "stream": stream, **body}
        req = urllib.request.Request(self.base + "/v1/chat/completions", data=json.dumps(body).encode(),
                                     headers={"Content-Type": "application/json", **(headers or {})})
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                text = r.read().decode()
                return r.status, text
        except urllib.error.HTTPError as e:
            with e:
                return e.code, e.read().decode()

    @staticmethod

    def chunks(text):
        return [json.loads(line[6:]) for line in text.splitlines() if line.startswith("data: {")]

    def test_a_call_the_output_ends_inside_is_not_run(self):
        """#211: the model's turn ends inside an MCP call: nothing runs (it used to run with no arguments).

        Upstream's own answer to this death was to leave the block unanswered - one "start" event, one prompt,
        and the web app renders "Not run" at the end.  This fork answers it instead: the model is told the call
        stopped part-way and gets a turn to write it whole (item unread-call-recovery), because a turn that ends
        with an unexplained dead block is the thing users report as the engine dying.  The invariant both designs
        share - and the one that actually matters - is that the half-written call NEVER runs."""
        script = call_script("fake__echo", text="hello from the tool")
        self.start(script[:script.index("from the tool")], "</think>\n\nnever")
        code, text = self.post({"strata_mcp": True})
        self.assertEqual(code, 200, text)
        cs = self.chunks(text)
        mcp = [c["strata_mcp"] for c in cs if "strata_mcp" in c]
        # start, then the call is announced (the page opens a block on start and closes it on call), then the
        # answer - so the block is closed with what happened rather than left hanging open
        self.assertEqual([m["event"] for m in mcp], ["start", "call", "result"], "answered, not left hanging")
        res = mcp[-1]
        self.assertTrue(res.get("cut"), "the block says the call was cut off, not that it failed")
        self.assertFalse(res["ok"])
        self.assertIn("was not run", res["text"], res["text"][:200])
        self.assertEqual(len(self.engine.prompts), 2, "the note goes back and the model gets another turn")
        self.assertNotIn('"call"', Path(self.log.name).read_text())    # nothing ran - the point of the whole item
        self.assertEqual(cs[-1]["choices"][0]["finish_reason"], "stop")

    def test_max_rounds_non_stream_with_existing_system(self):
        self.hub.settings["max_rounds"] = 1
        self.start(call_script("fake__add", a=2, b=3), "</think>\n\nThe result is 5.")
        code, text = self.post({"strata_mcp": True, "messages": [
            {"role": "system", "content": "Keep answers concise."},
            {"role": "developer", "content": "Use the provided evidence."},
            {"role": "user", "content": "Add 2 and 3."}]}, stream=False)
        self.assertEqual(code, 200, text)
        response = json.loads(text)
        self.assertIn("The result is 5.", response["choices"][0]["message"]["content"])
        final_prompt = self.engine.prompt_text(1)
        self.assertIn("Keep answers concise.", final_prompt)
        self.assertIn("Use the provided evidence.", final_prompt)
        self.assertIn("<tool_response>\n5\n</tool_response>", final_prompt)
        self.assertNotIn("<tools>", final_prompt)

    def test_max_rounds_counts_rounds_with_multiple_calls(self):
        self.hub.settings["max_rounds"] = 1
        self.start(call_script("fake__echo", text="source A") + "\n" +
                   call_script("fake__echo", text="source B"), "</think>\n\nBoth sources agree.")
        code, text = self.post({"strata_mcp": True})
        self.assertEqual(code, 200, text)
        chunks = self.chunks(text)
        mcp = [chunk["strata_mcp"] for chunk in chunks if "strata_mcp" in chunk]
        calls = [event for event in mcp if event["event"] == "call"]
        self.assertEqual([event["round"] for event in calls], [1, 1])
        self.assertEqual(len(self.engine.prompts), 2)
        self.assertIn("<tool_response>\nsource A\n</tool_response>", self.engine.prompt_text(1))
        self.assertIn("<tool_response>\nsource B\n</tool_response>", self.engine.prompt_text(1))
        self.assertIn("Both sources agree.", "".join(chunk["choices"][0]["delta"].get("content", "")
                                                  for chunk in chunks))

    def test_sixteen_rounds_then_final_answer(self):
        self.hub.settings["max_rounds"] = 16
        scripts = [call_script("fake__echo", text=f"source {index}") for index in range(16)]
        self.start(*scripts, "</think>\n\nSummary after sixteen rounds.")
        code, text = self.post({"strata_mcp": True})
        self.assertEqual(code, 200, text)
        chunks = self.chunks(text)
        mcp = [chunk["strata_mcp"] for chunk in chunks if "strata_mcp" in chunk]
        self.assertEqual(sum(event["event"] == "call" for event in mcp), 16)
        self.assertIn({"event": "limit", "max_rounds": 16}, mcp)
        self.assertEqual(len(self.engine.prompts), 17)
        final_prompt = self.engine.prompt_text(16)
        self.assertIn("<tool_response>\nsource 0\n</tool_response>", final_prompt)
        self.assertIn("<tool_response>\nsource 15\n</tool_response>", final_prompt)
        self.assertNotIn("<tools>", final_prompt)
        self.assertIn("Summary after sixteen rounds.", "".join(chunk["choices"][0]["delta"].get("content", "")
                                                              for chunk in chunks))

    def test_max_rounds_preserves_errors_and_disables_client_tools(self):
        self.hub.settings["max_rounds"] = 1
        own = [{"type": "function", "function": {"name": "lookup", "parameters": {"type": "object"}}}]
        self.start(call_script("fake__fail"), "</think>\n\nThe source failed; here is what is known.")
        code, text = self.post({"strata_mcp": True, "tools": own})
        self.assertEqual(code, 200, text)
        chunks = self.chunks(text)
        self.assertFalse(any(chunk["choices"][0]["delta"].get("tool_calls") for chunk in chunks))
        self.assertIn("error: it failed on purpose", self.engine.prompt_text(1))
        self.assertNotIn("<tools>", self.engine.prompt_text(1))
        self.assertIn("here is what is known", "".join(chunk["choices"][0]["delta"].get("content", "")
                                                     for chunk in chunks))

    def test_max_rounds_does_not_execute_more_calls(self):
        self.hub.settings["max_rounds"] = 1
        self.start(call_script("fake__echo", text="known"), call_script("fake__echo", text="must not run"))
        code, text = self.post({"strata_mcp": True})
        self.assertEqual(code, 200, text)
        self.assertEqual(len(self.engine.prompts), 2)
        mcp = [chunk["strata_mcp"] for chunk in self.chunks(text) if "strata_mcp" in chunk]
        self.assertEqual(sum(event["event"] == "call" for event in mcp), 1)
        self.assertNotIn("must not run", Path(self.log.name).read_text())

if __name__ == "__main__":
    unittest.main()
