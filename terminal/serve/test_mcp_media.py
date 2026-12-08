"""Raster MCP delivery: what a tool may hand over, and how the picture reaches model and page. No GPU.

This file used to be about a cache: serve/mcp.py wrote each raster tool result to a folder on the drive, the
page fetched it from /tool-media/<sha>, and a chat record kept a `strata-tool-media:<file>` reference that the
server resolved again on every later turn.  The owner wanted the pictures in the conversation, where they
belong, rather than on the drive - so the bytes now travel with the record and nothing is written.

What that removes: the folder, the route, the reference syntax, and the whole class of failure where an old
chat points at a cache that has moved, been pruned, or never existed.  What it must not remove is the part
that was never about the folder - the bounds on what an MCP server may push into a conversation - so those
tests survive here, renamed to what they now guard.
"""
import base64
import json
import unittest
from pathlib import Path
from unittest.mock import patch

from serve.frontend import ChatTemplate, images_of
from serve.mcp import hub_from_config, image_payloads
from serve.server import ByteTokenizer, Service, serve
from serve import test_mcp as fixtures
from serve.test_mcp import ScriptedEngine, call_script

PNG = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB0kAAAAASUVORK5CYII=')
DATA_URL = "data:image/png;base64," + base64.b64encode(PNG).decode()


def image(data=PNG, mime='image/png'):
    return {'type': 'image', 'mimeType': mime, 'data': base64.b64encode(data).decode()}


class Configuration(unittest.TestCase):
    def test_documented_switch_reaches_hub_and_tool_result(self):
        hub = hub_from_config({'mcp_servers': {'fake': {'command': 'unused'}},
                               'mcp': {'image_results': True}})
        self.assertTrue(hub.settings['image_results'])
        server = hub.servers['fake']
        server.status = 'ready'
        server.tools = [{'name': 'image', 'inputSchema': {}}]
        hub.vision_reader = lambda: True
        with patch.object(server, 'call', return_value={'content': [image()]}):
            result = hub.call('fake__image', {})
        self.assertEqual(len(result['images']), 1)
        self.assertEqual(result['model_content'][1]['type'], 'image')

    def test_disabled_switch_stays_off_and_an_omitted_one_is_left_to_the_picture_reader(self):
        hub = hub_from_config({'mcp_servers': {'fake': {'command': 'unused'}}, 'mcp': {'image_results': False}})
        self.assertIs(hub.settings['image_results'], False)
        # #2343: not set = decided by whether the loaded model reads pictures (serve.mcp.resolve_image_results),
        # asked per tool result rather than at start-up (item server-before-model)
        hub = hub_from_config({'mcp_servers': {'fake': {'command': 'unused'}}, 'mcp': {}})
        self.assertIsNone(hub.settings['image_results'])

    def test_switch_rejects_non_booleans(self):
        for value in ('true', 'false', 0, 1, None, [], {}):
            with self.subTest(value=value), self.assertRaisesRegex(SystemExit, 'expected a boolean'):
                hub_from_config({'mcp_servers': {'fake': {'command': 'unused'}},
                                 'mcp': {'image_results': value}})


class Payloads(unittest.TestCase):
    """The bounds on what an MCP server may push into a conversation.

    These were the cache's bounds; they belong to the payload now.  An MCP server names its own content type,
    so the type is not evidence - the magic bytes are."""

    def test_null_and_non_object_content(self):
        self.assertEqual(image_payloads({'content': None}), [])
        self.assertEqual(image_payloads({'content': [None, False, 'bad', image()]}),
                         image_payloads({'content': [image()]}))

    def test_rejects_invalid_and_active_content(self):
        blocks = [image(b'not a PNG'),                       # claims png, is not
                  image(b'<svg/>', 'image/svg+xml'),         # a type that is not on the allow list
                  {'type': 'image', 'mimeType': 'image/png', 'data': '***'}]   # not base64 at all
        self.assertEqual(image_payloads({'content': blocks}), [])

    def test_caps_images_per_result(self):
        self.assertEqual(len(image_payloads({'content': [image()] * 8})), 4)

    def test_the_payload_is_the_picture_itself(self):
        """The whole point of the change: the bytes ride in the result, and there is no folder to fill."""
        got = image_payloads({'content': [image()]})
        self.assertEqual(len(got), 1)
        self.assertEqual(got[0]['url'], DATA_URL)
        self.assertEqual(got[0]['mimeType'], 'image/png')


class ImageLoop(unittest.TestCase):
    """A tool picture in a live MCP turn: what the page is told, and what the model is handed."""

    setUp = fixtures.ToolLoop.setUp
    tearDown = fixtures.ToolLoop.tearDown
    start = fixtures.ToolLoop.start
    post = fixtures.ToolLoop.post
    chunks = staticmethod(fixtures.ToolLoop.chunks)

    def test_default_stream_has_no_image_fields(self):
        self.start(call_script('fake__echo', text='hello'), '</think>\n\nDone.')
        code, text = self.post({'strata_mcp': True})
        self.assertEqual(code, 200)
        event = [c['strata_mcp'] for c in self.chunks(text) if c.get('strata_mcp', {}).get('event') == 'result'][0]
        self.assertEqual(set(event), {'event', 'id', 'ok', 'text', 'chars', 'truncated', 'ms'})

    def test_image_result_streams_and_reaches_vision_prepare(self):
        self.hub.settings['image_results'] = True
        im = image_payloads({'content': [image()]})
        self.start(call_script('fake__echo', text='picture'), '</think>\n\nImage received.')
        self.svc.vision = object()
        native = self.svc.prepare
        seen = []

        def prepare(messages, *args, **kwargs):
            seen.extend(images_of(messages))
            clean = [{**m, 'content': 'image delivered'} if isinstance(m.get('content'), list) else m for m in messages]
            return native(clean, *args, **kwargs)

        result = {'ok': True, 'text': 'image delivered', 'chars': 15, 'truncated': False, 'ms': 1,
                  'images': im,
                  'model_content': [{'type': 'text', 'text': 'image delivered'},
                                    {'type': 'image', 'source': im[0]['url']}]}
        with patch.object(self.hub, 'call', return_value=result), patch.object(self.svc, 'prepare', side_effect=prepare):
            code, text = self.post({'strata_mcp': True})
        self.assertEqual(code, 200)
        self.assertEqual(seen, [im[0]['url']],
                         "the model is handed the payload itself - no path, no reference to resolve")
        events = [c['strata_mcp'] for c in self.chunks(text) if 'strata_mcp' in c]
        self.assertEqual(events[-1]['images'], im)
        answer = ''.join((c['choices'][0]['delta'].get('content', '') for c in self.chunks(text)))
        self.assertIn('Image received.', answer)

    def test_a_picture_in_an_older_turn_is_replayed_from_the_record(self):
        """The guarantee the cache used to fail.

        Clients resend the history unchanged on every later turn.  When the picture lived in a server-side
        folder, a chat whose cache had moved, been pruned, or belonged to a server that never had one lost the
        image, and the turn degraded to "[image omitted: ...]".  The bytes are in the record now, so a resend
        carries the real picture - and there is no server-side state for it to fall back on, or fail to find.
        """
        self.start('</think>\n\nText reply survives.')
        self.svc.vision = object()                      # never asked to encode: prepare is wrapped below
        native, seen = self.svc.prepare, []

        def prepare(messages, *args, **kwargs):
            seen.append([str(s)[:24] for s in images_of(messages)])
            clean = [{**m, "content": [p for p in m["content"] if p.get("type") != "image"]}
                     if isinstance(m.get("content"), list) else m for m in messages]
            return native(clean, *args, **kwargs)

        history = [
            {'role': 'user', 'content': 'Create a picture'},
            {'role': 'assistant', 'content': '', 'tool_calls': [
                {'id': 'old', 'type': 'function', 'function': {'name': 'fake__echo', 'arguments': '{}'}}]},
            {'role': 'tool', 'tool_call_id': 'old', 'content': [
                {'type': 'text', 'text': 'Keep this original tool text.'},
                {'type': 'image_url', 'image_url': {'url': DATA_URL}}]},
            {'role': 'user', 'content': 'Continue with text only'}]
        for turn in range(2):
            for stream in (False, True):
                with self.subTest(turn=turn, stream=stream):
                    seen.clear()
                    with patch.object(self.svc, 'prepare', side_effect=prepare):
                        code, out = self.post({'messages': history}, stream=stream)
                    self.assertEqual(code, 200, out)
                    self.assertEqual(seen, [[DATA_URL[:24]]],
                                     "the resent turn carries the picture itself, not a reference to a folder")
                    prompt = self.engine.prompt_text(turn * 2 + int(stream))
                    self.assertIn('Keep this original tool text.', prompt)
                    self.assertNotIn('[image omitted:', prompt, "there is no cache that can be missing")


class NoServerSideState(unittest.TestCase):
    """There is no tool-picture endpoint, because there are no tool-picture files."""

    def test_the_media_route_is_gone(self):
        tok = ByteTokenizer()
        svc = Service(ScriptedEngine(tok, ['OK']), tok, ChatTemplate(Path(__file__).parent / 'chat_template.jinja'))
        httpd = serve(svc, port=0)
        base = f'http://127.0.0.1:{httpd.server_address[1]}/'
        try:
            import urllib.error
            import urllib.request
            with self.assertRaises(urllib.error.HTTPError) as error:
                urllib.request.urlopen(base + "tool-media/" + "0" * 64 + ".png")
            self.assertEqual(error.exception.code, 404)
        finally:
            httpd.shutdown()

    def test_server_py_no_longer_mentions_the_cache_at_all(self):
        src = (Path(__file__).resolve().parents[1] / "serve" / "server.py").read_text(encoding="utf-8")
        # comments may still name the old mechanism to explain the change; code may not
        code = "\n".join(l for l in src.splitlines() if not l.strip().startswith("#"))
        for gone in ("tool_media_dir", "media_dir", "strata-tool-media", '"/tool-media/"'):
            self.assertNotIn(gone, code, f"{gone} is gone with the folder")


if __name__ == '__main__':
    unittest.main()
