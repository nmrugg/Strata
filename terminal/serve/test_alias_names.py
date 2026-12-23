"""The owner's real alias table, driven through the parser and the MCP hub.

  easyCMP__run_cmd      = easyMCP__run_cmd      # the label the configs used; see the naming note below
  easyMCP__fs_run_cmd   = easyMCP__run_cmd      # there is no fs_run_cmd in either spelling
  run_cmd               = easyMCP__run_cmd      # the model leaves the server's name off
  fs_write              = easyMCP__fs_write

Why a test file and not a probe in /tmp: these tests were written three times in /tmp and lost,
and the scroll probe taught the value of keeping the instrument in the repo.

Three questions, all measured:
  1. does each alias resolve to a real tool, and does the CALL carry the model's name while the
     RESULT names the tool that answered?
  2. does any of it work under the DEFAULT undeclared_tool_calls setting?  (It does not - which is
     the reason a made-up or misspelled name ends the turn with nothing on screen.)
  3. does every alias in the configs on this box point at a server that config actually declares?
     This is the one that was missing.  The configs called the tool server `easyCMP` for as long as
     the name has been in the repo (its own name is `easyMCP`: /programs/easy-mcp/package.json), and
     the table was written the other way round - it mapped the model's CORRECT `easyMCP__run_cmd` onto
     the typo, and mapped `run_cmd` onto `easyCMP__run_cmd`, a tool that exists only while the typo is
     the label.  An alias only ever fires for a name that routes to nothing, so an alias whose TARGET
     is not offered repairs nothing: it turns a repairable mistake into an unrepairable one.  The
     config check (ConfiguredAliasTargets) is what makes that state fail a test instead of a chat.
"""
from __future__ import annotations

import json
import unittest

from serve.mcp import McpHub
from serve.test_mcp import AliasLoop, LoopFixture, PLAIN_ANSWER, call_script

# the owner's table, verbatim, against the tool names this hub really offers.
# SERVER is the label the run config gives the tool server, and it is what the model sees as the tool
# prefix (serve/mcp.py: name = f"{server}__{tool}").  It used to be "easyCMP", a typo for the server's
# own name; "easyCMP__run_cmd" stays in the table as an ALIAS KEY so the conversations already full of
# that name keep working after the label is corrected.
SERVER = "easyMCP"
RETIRED = "easyCMP"
OWNER_ALIASES = {"easyCMP__run_cmd": "easyMCP__run_cmd",
                 "easyCMP__fs_run_cmd": "easyMCP__run_cmd",
                 "easyMCP__fs_run_cmd": "easyMCP__run_cmd",
                 "fs_write": "easyMCP__fs_write",
                 "run_cmd": "easyMCP__run_cmd"}


class ResolveWithoutATurn(unittest.TestCase):
    """Alias resolution at the hub: no model, no stream, no risk.  Uses the real McpHub.resolve,
    with routes() stood in for the servers' tool list - resolve() is pure lookup."""

    def hub(self, names):
        h = McpHub.__new__(McpHub)
        h.aliases = dict(OWNER_ALIASES)
        routes = {n: (object(), n.split("__", 1)[-1]) for n in names}
        h._routes = routes
        h.routes = lambda include_disabled=False: routes
        return h

    def test_the_alias_table_is_self_consistent(self):
        # The TARGET of every alias must name the server the config declares, or the alias repairs a
        # mistake with a bigger one.  This test used to assert the opposite ("the model writes easyMCP...,
        # the hub's server is easyCMP") because the configs' label was itself a typo for the server's name;
        # the label is fixed, so the check now points the way it always should have.
        for alias, target in OWNER_ALIASES.items():
            self.assertTrue(target.startswith(SERVER + "__"),
                            f"{alias!r} -> {target!r}: the target must name the real server")
            self.assertNotEqual(alias, target, f"{alias!r}: an alias to itself is dead weight")
        # and the retired label still has a path, so a conversation written while the typo was live keeps
        # calling its tools instead of thrashing (todo #mcp-tool-alias, and the LESSONS entry on it)
        self.assertIn(f"{RETIRED}__run_cmd", OWNER_ALIASES,
                      "the name old conversations carry must still resolve")

    def test_an_alias_that_names_a_real_tool_is_dead_weight(self):
        # resolve() tries the name exactly, ALWAYS, so a key that IS an offered tool can never fire.
        offered = [f"{SERVER}__run_cmd", f"{SERVER}__fs_write"]
        for alias in OWNER_ALIASES:
            self.assertNotIn(alias, offered,
                             f"{alias!r} is an offered tool: it is a tool list entry, not an alias")

    def test_every_alias_points_at_a_tool_that_exists(self):
        offered = [f"{SERVER}__run_cmd", f"{SERVER}__fs_write"]
        for alias, target in OWNER_ALIASES.items():
            self.assertIn(target, offered,
                          f"alias {alias!r} points at {target!r}, which is not an offered tool")

    def test_the_real_configs_every_alias_target_is_a_server_they_declare(self):
        """The check that would have caught the typo label: read every run config in port/ and insist that
        each mcp_aliases target names a server that SAME config declares in mcp_servers.  A config whose
        alias table points at an undeclared server is not forgiving a misspelling, it is inventing one."""
        import glob
        import json
        from pathlib import Path
        here = Path(__file__).resolve().parents[2]          # the worktree root, which holds port/
        seen = 0
        for cfg_path in sorted(glob.glob(str(here / "port" / "*.json"))):
            cfg = json.loads(Path(cfg_path).read_text(encoding="utf-8"))
            declared = set((cfg.get("mcp_servers") or {}).keys())
            for alias, target in (cfg.get("mcp_aliases") or {}).items():
                seen += 1
                self.assertIn("__", target, f"{cfg_path}: alias {alias!r} targets the bare {target!r}")
                self.assertIn(target.split("__", 1)[0], declared,
                              f"{cfg_path}: alias {alias!r} -> {target!r}, but this config declares "
                              f"{sorted(declared)}. The target can never resolve.")
        self.assertGreater(seen, 0, "no aliases found to check - the glob is wrong, not the configs")

    def test_the_real_table_resolves_against_the_real_tool_names(self):
        """Every entry of the owner's table, with its actual target.  resolve() is pure lookup,
        so this needs no fixture server and tests exactly what is configured."""
        h = self.hub([f"{SERVER}__run_cmd", f"{SERVER}__fs_write"])
        want = {"easyMCP__fs_run_cmd": (f"{SERVER}__run_cmd", "run_cmd"),
                "easyCMP__run_cmd": (f"{SERVER}__run_cmd", "run_cmd"),      # the retired label still works
                "fs_write": (f"{SERVER}__fs_write", "fs_write"),
                "run_cmd": (f"{SERVER}__run_cmd", "run_cmd")}
        for alias, (target, own_name) in want.items():
            server, tool, used = h.resolve(alias)
            self.assertIsNotNone(server, f"{alias!r} routed to no server")
            self.assertEqual(tool, own_name, f"{alias!r} should run {target!r}")
            self.assertEqual(used, alias, f"{alias!r} should be reported as the alias that led there")

    def test_each_alias_resolves_to_the_real_tool(self):
        h = self.hub([f"{SERVER}__run_cmd", f"{SERVER}__fs_write"])
        for alias, target in OWNER_ALIASES.items():
            server, tool, used = h.resolve(alias)
            self.assertIsNotNone(server, f"{alias!r} resolved to no server")
            self.assertEqual(tool, target.split("__", 1)[-1],
                             f"{alias!r} should run {target!r}")
            self.assertEqual(used, alias, f"{alias!r} should be reported as the alias that led there")

    def test_a_real_tool_name_is_tried_first_and_never_shadowed(self):
        # an alias maps run_cmd -> easyMCP__run_cmd; a call naming a real tool must still hit that tool
        h = self.hub([f"{SERVER}__run_cmd", f"{SERVER}__fs_write"])
        server, tool, used = h.resolve(f"{SERVER}__run_cmd")
        self.assertEqual(used, "", "a declared name is answered directly, not through an alias")
        self.assertEqual(tool, "run_cmd")

    def test_an_unaliased_unknown_name_routes_to_nothing(self):
        h = self.hub([f"{SERVER}__run_cmd"])
        server, tool, used = h.resolve(f"{SERVER}__nothing_at_all")
        self.assertIsNone(server)
        self.assertEqual(used, "", "no alias could help")


class EachAliasInALiveTurn(AliasLoop):
    """One test per alias, with the setting the agent configs now use.  The KEYS are the owner's
    actual aliases (that is what the model writes); the targets point at the fixture hub's real
    tools, since that is the only hub this fixture can actually call."""
    undeclared = "call"
    FIXTURE_TARGETS = {"easyMCP__fs_run_cmd": "fake__echo", "easyCMP__run_cmd": "fake__echo",
                       "fs_write": "fake__echo", "run_cmd": "fake__echo"}

    def _run_one(self, wrong_name):
        self.hub.aliases = dict(self.FIXTURE_TARGETS)
        self.start(call_script(wrong_name, text="hello from the alias"), PLAIN_ANSWER)
        code, text = self.post({"strata_mcp": True})
        self.assertEqual(code, 200, text)
        mcp = []
        for line in text.splitlines():
            if line.startswith("data: "):
                try:
                    o = json.loads(line[6:])
                    if "strata_mcp" in o:
                        mcp.append(o["strata_mcp"])
                except Exception:
                    pass
        return mcp

    def _assert_recovered(self, alias):
        mcp = self._run_one(alias)
        call = next((m for m in mcp if m.get("event") == "call"), None)
        self.assertIsNotNone(call, f"{alias!r}: no call event - the alias did not recover the turn")
        self.assertEqual(call["name"], alias, "the block keeps the name the model wrote")
        self.assertEqual((call.get("server"), call.get("tool")), ("fake", "echo"),
                         "and names the tool that actually answered")
        self.assertEqual(call.get("alias"), alias, "and says an alias moved it")
        self.assertTrue(any(m.get("event") == "result" for m in mcp), "the tool actually ran")
        # and it must NOT be counted as an unknown call, or BAD_CALL_STREAK would cap a working turn
        self.assertFalse(any(m.get("event") == "rejected" for m in mcp), "a recovered alias is not a rejected call")

    def test_easyMCP__fs_run_cmd_is_recovered(self):
        self._assert_recovered("easyMCP__fs_run_cmd")

    def test_the_retired_label_is_recovered(self):
        # every conversation written before the label was fixed names its tools easyCMP__run_cmd.  The
        # model repeats what its own history shows, so the old name has to keep answering, not just the
        # new one - and the hub answers under the name the model wrote, so the block on screen still
        # matches the record.
        self._assert_recovered("easyCMP__run_cmd")

    def test_fs_write_is_recovered(self):
        self._assert_recovered("fs_write")

    def test_run_cmd_is_recovered(self):
        self._assert_recovered("run_cmd")


class AliasesUnderUpstreamsDefault(LoopFixture):
    """The same alias, with "text": nothing is emitted, so the alias is never consulted and the
    turn ends with no tool round.  This is the failure mode that makes a bad tool name fatal.
    Subclasses LoopFixture, NOT AliasLoop: inheriting the parent's tests would run them again
    under the wrong setting and report them as this class's failures."""
    undeclared = "text"

    def test_nothing_is_recovered_under_text(self):
        self.hub.aliases = dict(OWNER_ALIASES)
        self.start(call_script("easyMCP__fs_run_cmd", text="hello"), PLAIN_ANSWER)
        code, text = self.post({"strata_mcp": True})
        self.assertEqual(code, 200, text)
        mcp = []
        for line in text.splitlines():
            if line.startswith("data: "):
                try:
                    o = json.loads(line[6:])
                    if "strata_mcp" in o:
                        mcp.append(o["strata_mcp"])
                except Exception:
                    pass
        self.assertEqual([m.get("event") for m in mcp], [],
                         "expected NO mcp events under undeclared_tool_calls='text'")


class AliasedCallStreams(unittest.TestCase):
    """An aliased tool name must still stream its arguments as they are written.

    The symptom (owner, 2026-12-23): "when writing tool calls it just shows a bare `{` and then pauses until
    the entire thing is finished. It's supposed to stream." The hub resolves `easyCMP__run_cmd` when the call
    RUNS, but the parser reads the declared properties of the name written in the markup to decide HOW to stream
    the value. With no schema for that name it takes the `raw` path, which by design holds the whole value until
    the call closes (#5493: it may be written again later, and its type is unknown) - hence "{" and then a pause.
    `arg_schemas` (set by Service.teach_call_aliases from the live hub) teaches the parser the types. Types only:
    acceptance is a separate question, and the second test below is the tripwire that keeps it that way."""
    TOOLS = [{"name": "easyMCP__run_cmd", "parameters": {"type": "object",
                                                         "properties": {"cmd": {"type": "string"}}}}]
    VALUE = "ls -la /programs/Strata/terminal/serve step-one step-two step-three step-four step-five"
    CALL = ("<tool_call>\n<function=%s>\n<parameter=cmd>\n" + VALUE +
            "\n</parameter>\n</function>\n</tool_call>")

    def pieces(self, written, aliased: bool, deferred: bool = True) -> list[tuple[str, str]]:
        from serve.frontend import OutputParser
        p = OutputParser(thinking=False, tools=self.TOOLS, recover=True, stream_tools=True, deferred=deferred)
        if aliased:
            # exactly what Service.teach_call_aliases builds from the hub's pairs
            p.arg_schemas = {a: p.schemas[t] for a, t in {"easyCMP__run_cmd": "easyMCP__run_cmd"}.items()
                             if a not in p.schemas and t in p.schemas}
        text = self.CALL % written
        out = []
        for i in range(0, len(text), 9):
            out += p.feed(text[i:i + 9])
        out += p.finish()
        return [(e.kind, e.text or "") for e in out if e.kind in ("tool_args", "tool_call", "content")]

    def test_a_declared_name_streams(self):
        got = [t for k, t in self.pieces("easyMCP__run_cmd", aliased=False) if k == "tool_args"]
        self.assertGreater(len(got), 4, f"a declared tool streams piece by piece, got {got}")
        self.assertIn("step-three", "".join(got))

    def test_an_aliased_name_streams_once_the_parser_knows_the_types(self):
        without = [t for k, t in self.pieces("easyCMP__run_cmd", aliased=False) if k == "tool_args"]
        self.assertLessEqual(len(without), 2,
                             f"control: with no schema the value is one block at the close, got {without}")
        got = [t for k, t in self.pieces("easyCMP__run_cmd", aliased=True) if k == "tool_args"]
        self.assertGreater(len(got), 4, f"an aliased name must stream too, got {got}")
        joined = "".join(got)
        self.assertIn("step-three", joined)
        self.assertEqual(json.loads(joined)["cmd"].strip(), self.VALUE.strip(),
                         "and the streamed pieces are the call's arguments, in order")

    def test_teaching_the_types_never_runs_an_undeclared_name(self):
        # #4622: under the default undeclared_tool_calls="text" the call stays text. arg_schemas must not change
        # that, or an alias would become a second way to declare a tool.
        kinds = [k for k, _ in self.pieces("easyCMP__run_cmd", aliased=True, deferred=False)]
        self.assertNotIn("tool_call", kinds, "an alias is a repair at the hub, not a declaration in the parser")
        self.assertIn("content", kinds, "it comes back as the text the model wrote")

    def test_an_alias_to_an_unknown_tool_teaches_nothing(self):
        from serve.frontend import OutputParser
        p = OutputParser(thinking=False, tools=self.TOOLS, recover=True, stream_tools=True, deferred=True)
        pairs = {"easyCMP__nothere": "easyMCP__nothere", "easyCMP__run_cmd": "easyMCP__run_cmd"}
        built = {a: p.schemas[t] for a, t in pairs.items() if a not in p.schemas and t in p.schemas}
        self.assertEqual(list(built), ["easyCMP__run_cmd"], "a pair naming a tool that does not exist is dropped")


if __name__ == "__main__":
    unittest.main()
