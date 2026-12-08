"""serve/test_mcp_prefix_reuse.py - an MCP tool round must come back token-for-token as the engine wrote it.

The engine's prefix reuse compares the NEXT prompt against what it already holds: the previous prompt plus the
tokens it actually generated.  strata-q4-lite is unforgiving about that - q4_serve.hpp:406 reuses the whole
resident prefix or nothing (`start = fed`, otherwise `E.reset()`), with no partial checkpoint to fall back to
like the main host has.  On a 150,000-token agent prompt a reset measured ~58 s of prefill at 2,579 tok/s.

test_mcp_round_history already checks that the MCP loop and the web app rebuild a tool turn the SAME WAY as
each other.  It never checks the third party in the comparison: whether either of them rebuilds it the way the
ENGINE GENERATED it.  That is the precondition for reuse, and it is what this file pins.

Two ways the loop's rebuild diverges from the raw generation, both found from the owner's report that a chat
re-reads after "a tool call followed by thinking (or other output)" but never after tool calls in a row:

  - server.py:7709 writes round_msg["content"] and ["reasoning_content"] with .strip(); the model's own
    leading/trailing whitespace is gone, so the re-rendered turn is not the token string it emitted.  The
    other path that builds an assistant turn keeps it verbatim (frontend.py:972-974).
  - an MCP round's thinking is dropped unless the request asks (#2100), so a turn whose reasoning the engine
    generated comes back without it - the resident prefix has tokens the next prompt never had.

    python -m unittest serve.test_mcp_prefix_reuse -v
"""
from __future__ import annotations

import sys
import threading
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from serve.frontend import ChatTemplate, ToolCall  # noqa: E402
from serve.server import (ByteTokenizer, IM_END, MockEngine, Service, run_with_mcp)  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
TPL = ChatTemplate(ROOT / "serve" / "chat_template.jinja")
TOOL = "easy__noop"

# The call form this template and parser accept (the shape serve/test_mcp.py:46 scripts a call in).
CALL = '<tool_call>\n<function=easy__noop>\n</function>\n</tool_call>'
ANSWER = "Done - it returned ok."


class Recording(MockEngine):
    """MockEngine, but keeping every prompt's ids and every completion's ids, in order.

    MockEngine.last_prompt holds only the most recent one, and a two-round tool turn needs the earlier one too:
    the question is whether round 2 starts with round 1's ids plus the ids round 1 emitted.
    """

    def __init__(self, tokenizer, script):
        super().__init__(tokenizer, script)
        self.prompts, self.completions = [], []

    def generate(self, ids, max_new, sampling, cancel, embeddings=None):
        self.prompts.append(list(ids))
        got = []
        # register the list BEFORE yielding: the reader stops taking tokens as soon as it has the whole call,
        # so a generator that finished normally here would be describing a run that never happens
        self.completions.append(got)
        for chunk in super().generate(ids, max_new, sampling, cancel, embeddings):
            got.append(chunk)
            yield chunk


class FakeHub:
    """One server, one tool, a fixed answer - the tool's own behaviour is not what is under test.

    The members mirror serve/mcp.py's McpHub (settings, routes, resolve, call) for the same reason the double in
    test_mcp_round_history does: the loop asks for all of them every round, and a double that drifts hides it.
    """

    settings = {"max_rounds": 4}

    def __init__(self):
        self.calls = 0

    def routes(self):
        return {TOOL: (None, "noop")}

    def resolve(self, name, include_disabled=False):
        hit = self.routes().get(name)
        return (hit[0], hit[1], "") if hit else (None, name, "")

    def call(self, name, arguments, cancel, include_disabled=False):
        self.calls += 1
        return {"ok": True, "text": "ok", "chars": 2, "truncated": False, "ms": 0}


def drive(script, keep_thinking):
    """One MCP tool turn; returns (prompt ids per round, completion ids per round).

    The first prompt comes from Service.prepare, the same call the request path makes - rendering the template by
    hand here produced character ids while the loop's own re-render produced token ids, and the comparison was
    then meaningless rather than informative.
    """
    tok = ByteTokenizer()
    eng = Recording(tok, script)
    svc = Service(eng, tok, TPL)
    svc.undeclared_tool_calls = "text"
    msgs = [{"role": "user", "content": "call the tool, then answer"}]
    ids, thinking, _ = svc.prepare(msgs, [{"name": TOOL}], {}, 400)
    list(run_with_mcp(svc, FakeHub(), msgs, [{"name": TOOL}], {}, ids, thinking, 400, 400, {},
                      threading.Event(), {TOOL}, keep_thinking))
    return eng.prompts, eng.completions


class PrefixReuse(unittest.TestCase):
    def resident(self, round_index, prompts, completions):
        """What the engine holds after that round: the prompt it read, plus what it generated.

        The last token of a completion was never fed, so it is not part of the resident state (q4_serve.hpp:20).
        """
        return prompts[round_index] + completions[round_index][:-1]

    def common(self, want, got):
        n = 0
        while n < min(len(want), len(got)) and want[n] == got[n]:
            n += 1
        return n

    def re_read(self, script, keep_thinking):
        """What the NEXT request pays for one MCP round that generated `script`.

        Returns (tokens re-read, resident tokens, where the two prompts stopped matching).
        """
        prompts, completions = drive([script, ANSWER], keep_thinking)
        want = self.resident(0, prompts, completions)
        matched = self.common(want, prompts[1])
        # q4_serve.hpp:406 is all-or-nothing: common >= fed reuses the whole resident prefix, anything else is
        # E.reset() and the entire prompt read again.  A mismatch one token from the end costs exactly what a
        # mismatch in the system turn costs - which is why the same prompt fragility is nearly free on the main
        # host (it falls back to an earlier checkpoint) and expensive here.
        reused = len(want) if matched >= len(want) else 0
        return len(prompts[1]) - reused, len(want), matched

    # ---- what the round-trip does today ----------------------------------------------------------------

    def test_a_turn_the_model_wrote_the_way_the_template_expects_reuses(self):
        """Exact when the model put one newline before </think>: the template supplies that newline itself, so
        the stored turn rebuilds the generation token for token, and the next request reads only what is new."""
        again, resident, matched = self.re_read("\n</think>\n\n" + CALL, False)
        self.assertEqual(matched, resident, "the rebuild should match the generation exactly")
        self.assertLessEqual(again, 96,
                             f"a faithful turn should cost only the tool result, not {again} tokens")

    def test_the_same_turn_without_that_newline_re_reads_the_whole_prompt(self):
        """The bug.  chat_template.jinja:120 renders an assistant turn as reasoning_content + '\n</think>\n\n',
        so the newline before the closer comes from the TEMPLATE rather than from the model.  A model that ended
        its reasoning without one gets a turn rebuilt with a token it never generated.

        The two cases differ by a single character in what the model chose to emit.  Because the engine's rule is
        all-or-nothing, that character is the difference between reusing the prompt and re-reading all of it:
        scaled to the ~150,000-token agent prompt measured live at 2,579 tok/s, about 58 seconds."""
        again, resident, matched = self.re_read("</think>\n\n" + CALL, False)
        self.assertLess(matched, resident, "a template-inserted newline is not what the model generated")
        self.assertGreater(again, resident, "so the whole prompt is read again, not just the tail")

    def test_it_is_the_think_closer_not_the_prose_or_the_tool_call(self):
        """The owner's report: tool calls in a row never re-read, but a call after thinking or prose does.  Every
        thinking turn gets the template's '\n</think>', so the closer is what decides it - prose and bare calls
        render identically either way."""
        for script, label in ((CALL, "call only"), ("Here is what I will do.\n\n" + CALL, "prose then call")):
            with self.subTest(turn=label):
                faithful = self.re_read("\n</think>\n\n" + script, False)[0]
                unfaithful = self.re_read("</think>\n\n" + script, False)[0]
                self.assertLessEqual(faithful, 96, f"{label}: a faithful turn reuses")
                self.assertGreater(unfaithful, 1000, f"{label}: one newline costs a full re-read")

    def test_dropping_the_rounds_thinking_is_a_second_and_separate_break(self):
        """#2100's switch decides whether the reasoning is in the next prompt at all.  With real reasoning and
        the switch off, the engine holds tokens the rebuilt prompt never had - a second way to lose the prefix,
        independent of the newline.  Keeping it makes the round-trip exact for a faithful turn."""
        off = self.re_read("working\n</think>\n\n" + CALL, False)
        on = self.re_read("working\n</think>\n\n" + CALL, True)
        self.assertLessEqual(on[0], 96, "thinking kept: the round-trip is exact")
        self.assertGreater(off[0], 1000, "thinking dropped: those tokens are gone from the prompt")


if __name__ == "__main__":
    unittest.main()
