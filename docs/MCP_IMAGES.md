# MCP raster images in the web chat

This is on by default when the loaded model can read pictures, and off when it cannot. To turn it off, add `"mcp": {"image_results": false}` to the run configuration (beside the other MCP settings); `true` turns it on. The value must be a JSON boolean (`true` or `false`); strings and numbers are rejected. When it is off, the model gets the tool's text only, and the stream events are the same as before.

## The bytes live in the conversation, not in a folder

A tool's picture comes back as an inline `data:` URL and is stored in the chat record, the same shape a
picture the reader attaches themselves arrives in. Nothing is written to disk, nothing is served back later,
and there is no cache to prune or to go stale underneath an old chat.

The limits are unchanged: at most four images per tool result, at most `MAX_IMAGE_B64_CHARS` (24,000,000)
base64 characters per image (about 18 MB decoded), and the magic bytes must match the mime type the MCP
server claimed — an MCP server gets to name its own content type, and that is not evidence. PNG, JPEG and
WebP are supported; SVG and arbitrary file/resource URIs are not rendered. A tool's own file names are never
exposed; the entry is named `tool-image.<ext>`.

> **Deliberate divergence from upstream.** Upstream caches each raster by SHA-256 in
> `<config-stem>.tool-media/`, sends the page a same-origin reference, and resolves `strata-tool-media:<basename>`
> on later turns. This fork does not: `serve/mcp.py` returns the `data:` URL, there is no `GET /tool-media/`
> route, no cache directory, and `Service.prepare()` no longer translates a reference. Re-merging upstream's
> `mcp.py` resurrects the cache unless this is re-applied. `serve/test_mcp_media.py` is the tripwire — it now
> asserts the old contract is *gone*, and `serve/test_mcp_image_default.py` pins that `tool_media_dir` is
> absent. See `port/HANDOFF.md` trap 11.

The browser keeps the original bytes in a second IndexedDB database (`terminal/serve/web/attstore.js`) and the
chat record carries a short pointer into it, so a conversation of several megabytes does not become a
multi-megabyte record. The picture a tool returned is therefore still there after a reload, and the model is
shown what it looked at on the next turn.

## When the model can see

When the server has a vision encoder, tool images enter its existing image preparation path. Later browser
turns send the `data:` URL the browser is holding, so the model re-reads the same bytes rather than a
reference the server has to resolve. With no vision encoder, images remain visible to the reader and the model
receives the existing text-only fallback. This adds image transport, not a vision model.

Search and image generation are supplied by configured MCP servers. Strata does not bundle a paid search
provider or a ComfyUI installation. Machine-specific adapters and lifecycle hooks are not included in this change.

## Validation without a GPU

```powershell
python -m unittest serve.test_mcp serve.test_mcp_media serve.test_mcp_image_default
node --check terminal/serve/web/app.js
git diff --check
```

The transport tests use an existing mock engine and a scripted tool response. They verify inline delivery,
invalid media rejection, the magic-byte check against a claimed mime type, streaming metadata, forwarding to
vision preparation, and that the retired `tool-media/` contract stays retired. They do not establish visual
understanding or generation quality.

## Browser layout checks

Use a configured image MCP fixture and the mock engine; no GPU is needed for the transport or layout check.
Include a long tool name and long text result, and check a running call while Stop is visible. At viewport
widths 320, 390, 640, 768 and 1280 pixels, the document must not be wider than the viewport and the preview
must fit its chat bubble. Also expand tool details, reload the page, and check that the preview and download
link return — the record carries a pointer, so a reload has to resolve it from the attachment database. A
picture that cannot be resolved must not prevent the next text turn.
