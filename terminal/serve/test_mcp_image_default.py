"""#2343: MCP tool images reach the model by default when the loaded model has a picture reader (the owner's rule: every
picture-capable model reads pictures by default). Without a reader they stay off; "image_results": false in the run config
keeps them off; true keeps them on. The limits stay as they were (4 per result, 24 MB of base64, PNG / JPEG / WebP)."""
from __future__ import annotations

import base64
import unittest
from pathlib import Path
from unittest.mock import patch

from serve.mcp import hub_from_config, resolve_image_results

ROOT = Path(__file__).resolve().parents[1]
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB0kAAAAASUVORK5CYII=")


class Default(unittest.TestCase):
    def test_not_set_follows_the_picture_reader(self):
        self.assertTrue(resolve_image_results({"image_results": None}, True))
        self.assertFalse(resolve_image_results({"image_results": None}, False))
        self.assertTrue(resolve_image_results({}, True))

    def test_an_explicit_value_is_respected(self):
        self.assertFalse(resolve_image_results({"image_results": False}, True))
        self.assertTrue(resolve_image_results({"image_results": True}, False))

    def tool_images(self, config: dict, has_reader: bool):
        """One tool call that returns three pictures, against a hub whose model can (or cannot) read them.

        The double answers the hub's question rather than pre-resolving the setting: whether the loaded model
        reads pictures is asked per tool result now, because with item server-before-model the engine's answer
        does not exist yet at start-up."""
        hub = hub_from_config({"mcp_servers": {"fake": {"command": "unused"}}, "mcp": config})
        hub.vision_reader = lambda: has_reader
        server = hub.servers["fake"]
        server.status = "ready"
        server.tools = [{"name": "shot", "inputSchema": {}}]
        block = {"type": "image", "mimeType": "image/png", "data": base64.b64encode(PNG).decode()}
        with patch.object(server, "call", return_value={"content": [{"type": "text", "text": "a shot"}, block] * 3}):
            return hub.call("fake__shot", {})

    def test_a_model_with_a_reader_gets_the_pictures_without_any_setting(self):
        result = self.tool_images({}, has_reader=True)
        self.assertEqual(len(result["images"]), 3)
        self.assertEqual([p["type"] for p in result["model_content"]], ["text", "image", "image", "image"])

    def test_without_a_reader_or_with_false_the_model_reads_text_only(self):
        for config, reader in (({}, False), ({"image_results": False}, True)):
            with self.subTest(config=config, reader=reader):
                result = self.tool_images(config, has_reader=reader)
                self.assertNotIn("model_content", result)      # the model is handed the text, and nothing else
                self.assertIn("not shown to the model", result["text"])
                # ... and the PERSON still gets the picture.  This used to assert assertNotIn("images", result),
                # which is why a tool's image disappeared from the chat completely on a model with no reader: the
                # setting that decides what the MODEL is given was also deciding whether the file was ever kept.
                self.assertEqual(len(result["images"]), 3)
                self.assertTrue(all(im["url"].startswith("data:image/png;base64,") for im in result["images"]),
                                "and the person still gets the picture itself - in the record, not in a folder")

    def test_the_server_wires_the_hub_to_ask_and_never_caches_to_disk(self):
        src = (ROOT / "serve" / "server.py").read_text(encoding="utf-8")
        # The hub is told HOW to ask, not WHAT the answer was at startup.  server-before-model means the port is
        # up before the engine, and an in-engine reader (Hy4 / Inkling / Ling / strata-q4-lite) answers
        # images=1 only once it has started - so a value resolved and stored in main() is decided against an
        # engine that has not answered yet, which is exactly how a Qwen4 with its picture reader installed kept
        # reporting every tool picture as "not shown to the model".
        self.assertEqual(src.count("hub.vision_reader = svc.has_vision"), 2,
                         "wired at start AND on the live MCP config reload, or editing the config turns "
                         "pictures off for the model until the server restarts")
        self.assertNotIn('hub.settings["image_results"] = resolve_image_results(hub.settings, svc.has_vision())', src)
        # and there is no cache folder any more: the bytes live in the conversation
        self.assertNotIn("media_dir", src)
        self.assertNotIn("tool_media_dir", src)


if __name__ == "__main__":
    unittest.main()
