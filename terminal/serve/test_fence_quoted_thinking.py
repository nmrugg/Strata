"""serve/test_fence_quoted_thinking.py - a think tag quoted inside a code fence stays reasoning.

#537 treats a closing think tag as the model quoting it when it sits right after a quote or a backtick.  A model
that writes the tag on its own line BETWEEN fence markers is preceded by a newline, so that rule misses it: the
thinking ends in the middle of the example and the rest of the fence, plus the model's real answer, is delivered
as the answer.

This fork had that behind an opt-in ("fence_quoted_thinking") to keep every other case byte-identical.  Upstream
shipped the same rule unconditionally, so the switch is gone and this file now pins upstream's behaviour: the
quoted tag stays reasoning, and the shapes that are NOT a quoted example still end the thinking normally.
That is the better default - the fork's off-by-default left the bug live for anyone who did not find the key.

    python -m unittest serve.test_fence_quoted_thinking -v
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from serve.frontend import OutputParser  # noqa: E402

THINK_END = "<" + "/think" + ">"
FENCE = chr(96) * 3
TOOLS = [{"name": "lookup", "parameters": {"type": "object", "properties": {"term": {"type": "string"}}}}]


def parse(text, width=5):
    p = OutputParser(thinking=True, tools=TOOLS, stream_tools=True)
    evs = []
    for i in range(0, len(text), width):
        evs += p.feed(text[i:i + width])
    evs += p.finish()
    return ("".join(e.text for e in evs if e.kind == "reasoning"),
            "".join(e.text for e in evs if e.kind == "content"))


QUOTED = "the format is: " + FENCE + "\n" + THINK_END + "\n" + FENCE + "\nso I will not write it there."
AFTER_FENCE = FENCE + "\nx\n" + FENCE + "\n" + THINK_END + "\n\nTHE ANSWER"
LANG_FENCE = FENCE + "python\nx = 1\n" + FENCE + "\n" + THINK_END + "\n\nTHE ANSWER"
OPEN_FENCE = "```python\nx = 1\n" + THINK_END + "\n\nTHE ANSWER"
PLAIN = "just thinking\n" + THINK_END + "\n\nTHE ANSWER"
FENCED_ANSWER = "```python\nx = 1\n" + THINK_END + "\n\n" + FENCE + "sh\nls\n" + FENCE


class FenceQuoted(unittest.TestCase):
    def test_a_tag_between_fence_markers_stays_reasoning(self):
        """The shape #537 used to miss: the tag on its own line between ``` markers."""
        for width in (1, 2, 5, 9, 0):
            with self.subTest(width=width):
                rea, con = parse(QUOTED, width or 7)
                self.assertIn(THINK_END, rea, "the quoted tag is part of the example, not the end of the thinking")
                self.assertIn("so I will not write it there.", rea, "and the rest of the example stays with it")

    def test_the_shapes_that_are_not_a_quoted_example_still_end_the_thinking(self):
        for label, text in (("fence closed before the tag", AFTER_FENCE), ("with a language", LANG_FENCE),
                            ("plain", PLAIN), ("fence left open", OPEN_FENCE)):
            with self.subTest(label):
                rea, con = parse(text)
                self.assertIn("THE ANSWER", con, "the answer still arrives")
                self.assertNotIn(THINK_END, rea, "and the tag ended the thinking, as it should")

