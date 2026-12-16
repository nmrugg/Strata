"""The owner's real alias table, driven through the parser and the MCP hub.

  easyMCP__fs_run_cmd = easyCMP__run_cmd
  fs_write            = easyCMP__fs_write
  run_cmd             = easyCMP__run_cmd

Why a test file and not a probe in /tmp: these tests were written three times in /tmp and lost,
and the scroll probe taught the value of keeping the instrument in the repo.

Two questions, both measured:
  1. does each alias resolve to a real tool, and does the CALL carry the model's name while the
     RESULT names the tool that answered?
  2. does any of it work under the DEFAULT undeclared_tool_calls setting?  (It does not - which is
     the reason a made-up or misspelled name ends the turn with nothing on screen.)
"""
from __future__ import annotations

import json
import unittest

from serve.mcp import McpHub
from serve.test_mcp import AliasLoop, LoopFixture, PLAIN_ANSWER, call_script

# the owner's table, verbatim, against the tool names this hub really offers
OWNER_ALIASES = {"easyMCP__fs_run_cmd": "easyCMP__run_cmd",
                 "fs_write": "easyCMP__fs_write",
                 "run_cmd": "easyCMP__run_cmd"}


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
        # the easyMCP / easyCMP spelling differs in every entry, which is intentional: the model writes
        # easyMCP..., the hub's server is easyCMP.  Asserted so a future edit does not "fix" one side
        # and quietly break the mapping.
        for alias, target in OWNER_ALIASES.items():
            self.assertTrue(alias.split("__")[0] == "easyMCP" or "__" not in alias,
                            f"{alias!r}: an alias key the model writes")
            self.assertTrue(target.startswith("easyCMP__"),
                            f"{alias!r} -> {target!r}: the target must name the real server")

    def test_every_alias_points_at_a_tool_that_exists(self):
        offered = ["easyCMP__run_cmd", "easyCMP__fs_write"]
        for alias, target in OWNER_ALIASES.items():
            self.assertIn(target, offered,
                          f"alias {alias!r} points at {target!r}, which is not an offered tool")

    def test_the_real_table_resolves_against_the_real_tool_names(self):
        """All three of the owner's aliases, with their actual targets.  resolve() is pure lookup,
        so this needs no fixture server and tests exactly what is configured."""
        h = self.hub(["easyCMP__run_cmd", "easyCMP__fs_write"])
        want = {"easyMCP__fs_run_cmd": ("easyCMP__run_cmd", "run_cmd"),
                "fs_write": ("easyCMP__fs_write", "fs_write"),
                "run_cmd": ("easyCMP__run_cmd", "run_cmd")}
        for alias, (target, own_name) in want.items():
            server, tool, used = h.resolve(alias)
            self.assertIsNotNone(server, f"{alias!r} routed to no server")
            self.assertEqual(tool, own_name, f"{alias!r} should run {target!r}")
            self.assertEqual(used, alias, f"{alias!r} should be reported as the alias that led there")

    def test_each_alias_resolves_to_the_real_tool(self):
        h = self.hub(["easyCMP__run_cmd", "easyCMP__fs_write"])
        for alias, target in OWNER_ALIASES.items():
            server, tool, used = h.resolve(alias)
            self.assertIsNotNone(server, f"{alias!r} resolved to no server")
            self.assertEqual(tool, target.split("__", 1)[-1],
                             f"{alias!r} should run {target!r}")
            self.assertEqual(used, alias, f"{alias!r} should be reported as the alias that led there")

    def test_a_real_tool_name_is_tried_first_and_never_shadowed(self):
        # an alias maps run_cmd -> easyCMP__run_cmd; a call naming a real tool must still hit that tool
        h = self.hub(["easyCMP__run_cmd", "easyCMP__fs_write"])
        server, tool, used = h.resolve("easyCMP__run_cmd")
        self.assertEqual(used, "", "a declared name is answered directly, not through an alias")
        self.assertEqual(tool, "run_cmd")

    def test_an_unaliased_unknown_name_routes_to_nothing(self):
        h = self.hub(["easyCMP__run_cmd"])
        server, tool, used = h.resolve("easyCMP__nothing_at_all")
        self.assertIsNone(server)
        self.assertEqual(used, "", "no alias could help")


class EachAliasInALiveTurn(AliasLoop):
    """One test per alias, with the setting the agent configs now use.  The KEYS are the owner's
    actual aliases (that is what the model writes); the targets point at the fixture hub's real
    tools, since that is the only hub this fixture can actually call."""
    undeclared = "call"
    FIXTURE_TARGETS = {"easyMCP__fs_run_cmd": "fake__echo", "fs_write": "fake__echo",
                       "run_cmd": "fake__echo"}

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


if __name__ == "__main__":
    unittest.main()
