"""Reading a chat's pictures is minutes of CPU work that used to be invisible: no log line, no phase, no
byte to the client, and no end. The owner's chat held ~10 print-resolution pictures; every send sat in
`state=queued` with `http=None` for minutes while `strata-vision` burned eleven cores, and the chat looked
permanently broken. These tests drive the real Vision cache and Service over an in-memory ENC pipe: no GPU,
no model, no network.

    python -m unittest serve.test_vision_progress -v
"""
import contextlib
import hashlib
import io
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from serve import server
from serve.frontend import ChatTemplate

ROOT = Path(__file__).resolve().parents[1]


def picture(i):
    # the PNG signature is enough for normalize()'s pass-through; no image decoder is under test
    return b"\x89PNG\r\n\x1a\n" + i.to_bytes(4, "big")


def record(data):
    return hashlib.sha256(data).digest()


class EncoderPipe:
    """The encoder's stdin/stdout in one object. `slow` is what a print-resolution picture looks like on a
    CPU reader: tens of seconds each."""

    def __init__(self, root, slow=0.0):
        self.root, self.calls, self.slow, self.answer = root, 0, slow, ""

    def write(self, line):
        _, image, out = line.split()
        self.calls += 1
        (self.root / out).write_bytes(record((self.root / image).read_bytes()))
        self.answer = "OK 1 1 1 0\n"

    def flush(self):
        pass

    def readline(self):
        if self.slow:
            time.sleep(self.slow)
        return self.answer


class PictureProgress(unittest.TestCase):
    @contextlib.contextmanager
    def service(self, slow=0.0):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            v = server.Vision.__new__(server.Vision)
            v.dir, v.lock, v.cache, v.cache_batches = root, threading.RLock(), {}, 0
            v.stopped = False
            pipe = EncoderPipe(root, slow)
            v.proc = SimpleNamespace(stdin=pipe, stdout=pipe, poll=lambda: None)
            tok = server.ByteTokenizer()
            svc = server.Service(server.MockEngine(tok, "ok", max_context=131072), tok,
                                 ChatTemplate(ROOT / "serve/chat_template.jinja"), vision=v)

            def combined(*args):
                combined.n += 1
                return root / f"req-{combined.n}.sve"
            combined.n = 0
            with mock.patch.object(server, "combined_embeddings_path", side_effect=combined), \
                    mock.patch.object(server.Vision, "load", side_effect=lambda src: picture(int(src))):
                try:
                    yield svc, v, pipe
                finally:
                    svc.drop_embeddings()

    @staticmethod
    def prepare(svc, values):
        messages = [{"role": "user", "content": [{"type": "image", "source": str(i)} for i in values]}]
        return svc.prepare(messages, None, {"enable_thinking": False})

    def test_each_picture_says_which_one_it_is_while_it_is_being_read(self):
        with self.service() as (svc, v, pipe):
            seen, real = [], v.encode

            def enc(src, keep=()):
                seen.append((svc.encode_phase, svc.encode_pictures))
                return real(src, keep=keep)
            with mock.patch.object(server.Vision, "encode", side_effect=enc):
                self.prepare(svc, range(3))
            self.assertEqual([p for p, _ in seen],
                             ["reading picture 1 of 3", "reading picture 2 of 3", "reading picture 3 of 3"],
                             "the phase has to name the picture being read right now")
            self.assertEqual([c for _, c in seen], [(0, 3), (1, 3), (2, 3)],
                             "and how far along it is, for the page to show")
            self.assertIsNone(svc.encode_phase, "cleared once the pictures are read")
            self.assertIsNone(svc.encode_pictures)

    def test_the_phase_is_visible_before_any_request_is_admitted(self):
        """The whole bug: while pictures are read, `busy` is False and no engine turn has started, so the live
        view used to report nothing at all - and the page's watchdog, armed on bytes, saw silence."""
        with self.service() as (svc, v, pipe):
            svc.encode_phase, svc.encode_pictures = "reading picture 2 of 3", (1, 3)
            live = svc.metrics(full=True)["live"]
            self.assertEqual(live["state"], "pictures")
            self.assertEqual(live["phase"], "reading picture 2 of 3")
            self.assertEqual(live["pictures"], [1, 3])

    def test_the_wait_for_the_engine_is_named_too(self):
        """Encoding takes the engine's FIFO (an encode during a running request wedged both, reproduced
        upstream), so a request can wait there for minutes as well. That wait is a phase too."""
        with self.service() as (svc, v, pipe):
            svc.fifo.acquire()                            # somebody else holds the engine
            done = threading.Event()

            def go():
                try:
                    self.prepare(svc, range(1))
                finally:
                    done.set()
            t = threading.Thread(target=go, daemon=True)
            t.start()
            try:
                for _ in range(60):
                    if getattr(svc, "encode_phase", None):
                        break
                    time.sleep(0.05)
                self.assertEqual(svc.encode_phase, "waiting for the engine to read its pictures",
                                 "the FIFO wait in front of the picture read has to be named as well")
            finally:
                svc.fifo.release()
                self.assertTrue(done.wait(5), "the blocked prepare finished once the FIFO came free")
                t.join(5)
            self.assertIsNone(svc.encode_phase, "and the phase goes away when the wait does")

    def test_a_picture_that_takes_a_long_time_is_written_in_the_log(self):
        with self.service(slow=0.05) as (svc, v, pipe):
            with mock.patch.object(server, "VISION_SLOW_S", 0.01), contextlib.redirect_stdout(io.StringIO()) as out:
                self.prepare(svc, range(2))
            text = out.getvalue()
            self.assertIn("picture 1/2", text)
            self.assertIn("picture 2/2", text)
            self.assertRegex(text, r"in [0-9.]+ s")

    def test_a_runaway_picture_set_is_stopped_and_says_what_it_read(self):
        with self.service(slow=0.05) as (svc, v, pipe):
            with mock.patch.object(server, "VISION_BUDGET_S", 0.12):
                with self.assertRaises(ValueError) as cm:
                    self.prepare(svc, range(6))
            msg = str(cm.exception)
            self.assertRegex(msg, r"[1-9] of [0-9]+ pictures")
            self.assertIn("smaller", msg)
            self.assertLessEqual(pipe.calls, 4, f"it kept encoding after the budget: {pipe.calls}")

    def test_a_picture_a_tool_returned_is_named_and_counted_too(self):
        """On a chat like the owner's the pictures usually arrive through a tool - a screenshot of the cover, a
        Read of an image file - not as an attachment. Those encodes measured 7.5 s each on this box, and the log
        line said only `picture`: no index, no count, no phase, because this path never went through encode_all."""
        with self.service(slow=0.05) as (svc, v, pipe):
            messages = [{"role": "tool", "tool_call_id": "c1", "content": [{"type": "image", "source": "0"}]},
                        {"role": "tool", "tool_call_id": "c2", "content": [{"type": "image", "source": "1"}]}]
            seen, real = [], v.encode

            def enc(src, keep=()):
                seen.append((svc.encode_phase, svc.encode_pictures, getattr(v, "encoding_index", None)))
                return real(src, keep=keep)
            with mock.patch.object(server.Vision, "encode", side_effect=enc), \
                    mock.patch.object(server, "VISION_SLOW_S", 0.01), contextlib.redirect_stdout(io.StringIO()) as out:
                svc._note_unreadable_tool_images(messages)
            self.assertEqual(seen[0][0], "reading a picture a tool returned",
                             f"the phase said {seen[0][0]!r}")
            self.assertEqual([c for _, c, _ in seen], [(0, 2), (1, 2)], "and how far along the set is")
            self.assertEqual([ix for _, _, ix in seen], [(1, 2), (2, 2)],
                             "the encoder knows which of the two it is on, so the log line can say so")
            text = out.getvalue()
            self.assertIn("picture 1/2", text)
            self.assertIn("picture 2/2", text)
            self.assertIsNone(getattr(v, "encoding_index", "left over"), "the index does not outlive the request")

    def test_pictures_already_read_are_not_claimed_as_work(self):
        with self.service() as (svc, v, pipe):
            self.prepare(svc, range(2))
            svc.drop_embeddings()
            with contextlib.redirect_stdout(io.StringIO()) as out:
                self.prepare(svc, range(2))                       # same two pictures, now cached
            self.assertNotIn("picture 1/2", out.getvalue())
            self.assertEqual(pipe.calls, 2, "a cached picture must not be re-encoded")


if __name__ == "__main__":
    unittest.main(verbosity=2)
