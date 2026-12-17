"""serve/mcp.py - tools from MCP (Model Context Protocol) servers for the web app's chats.

The user lists servers in the run config (`"mcp_servers"`, or Claude Desktop's `"mcpServers"` block pasted as is) or
in a separate file (`--mcp-config`).  Each one is either a program Strata starts (`command`, `args`, `env`, `cwd`:
the stdio transport, newline-delimited JSON-RPC 2.0 on its stdin/stdout) or an address (`url`, `headers`: the
Streamable HTTP transport, JSON-RPC POSTed, answered as JSON or as an event stream).  Both are implemented here with
the standard library only; no MCP SDK is needed.

The run config can also name `"mcp_aliases"`: pairs of tool names, `"what the model wrote": "what it meant"`.  A
misspelling is ordinary work for these models - `easyMCP__fs_run_cmd` for `easyMCP__run_cmd` (there is no such tool
as `fs_run_cmd`), `run_cmd` for `easyMCP__run_cmd` with the server's name left off - and an alias is cheaper than
watching the model rediscover the right name.  An alias is tried
ONLY for a name that routes to nothing (see `McpHub.resolve`), so a real tool is never shadowed by one.
An alias whose TARGET names no server in the config repairs nothing at all - worth knowing, because the label in
these configs is a typo: the tool server's own name is `easyMCP` (its package.json says so), every run config on
this box called it `easyCMP` (54 of them in the old fork tree alone, and the name is in the repo since the
2026-10-23 docs commit), and the alias table had grown to map the CORRECT spelling back to the wrong one.  Check
an alias's target against `"mcp_servers"` before believing the alias does anything - serve/test_alias_names.py
does, and it is what caught this.

`McpHub` owns every configured server: it starts them in the background when the server starts, offers their tools to
the model as OpenAI function tools named `<server>__<tool>` (two servers may both have a `search`), and routes a call
back to the server that has it.  A server that does not start is left out with one log line; the chat works without
it.  A server that stops later (a crash) is started again on its next call.

Tool results reach the model as text: the MCP content blocks joined, capped at `max_result_chars` (a directory tree or
a web page can be megabytes, far more than a context holds) with a note saying so.  A picture is the exception: an
`image` block becomes a picture of the tool's message, so one a tool took (a screenshot, `get_image`) reaches the
vision encoder the way one the user attaches does; the text still says a picture came, and where there is no encoder
the part turns into a note.  A failed call - the tool's own error, a crash, a timeout - becomes a result that starts
with "error:", so the model can react instead of the chat breaking.
"""
from __future__ import annotations
import sys
if sys.platform == "win32":
    # CPython 3.12's WMI helper (_wmi, behind platform.system() / uname()) takes an access violation in a worker thread when WMI refuses the
    # account (0x80041003) and the caller has already gone (DIAG-WINHOST-0216). Without _wmi, platform uses the registry and the environment.
    sys.modules["_wmi"] = None

import collections
import base64
from pathlib import Path
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

from serve import lifeline

PROTOCOL = "2025-06-18"               # the MCP revision Strata asks for; the server's answer is used as given
# image_results: None = not set in the config, which means on when the loaded model has a picture reader (#2343, the owner's rule
# that every picture-capable model reads pictures by default); true / false in the config decide it (resolve_image_results)
DEFAULTS = {"timeout_s": 60.0, "max_result_chars": 20000, "max_rounds": 8, "start_timeout_s": 120.0, "image_results": None}


def resolve_image_results(settings: dict, has_picture_reader: bool) -> bool:
    """Whether MCP tool images reach the model: the config's mcp.image_results when it says true or false, else on exactly
    when the loaded model has a picture reader (#2343)."""
    value = settings.get("image_results")
    return value if isinstance(value, bool) else bool(has_picture_reader)


class McpError(RuntimeError):
    """A server answered with an error, stopped, or could not be reached."""


class McpTimeout(McpError):
    pass


class McpCancelled(McpError):
    """The chat was stopped while the call ran."""


class _Slot:
    """One request waiting for its response."""

    def __init__(self):
        self.done = threading.Event()
        self.msg = None
        self.error = None


class McpSessionGone(McpError):
    """An HTTP server no longer knows our session (it was restarted) and refused the request: nothing ran, so a new
    session may send it again."""


_SESSION_WORD = re.compile(r"\bsession", re.I)
_GONE_WORD = re.compile(r"unknown|invalid|expired|not found|no valid|missing|terminated|reinitiali[sz]e", re.I)


def _session_gone_error(err: dict) -> bool:
    """A JSON-RPC error that says the session is unknown: "Unknown session id '...'; client should reinitialize"
    (-32600), "Session not found" (-32001), "Bad Request: No valid session ID provided" (-32000 / -32600)."""
    msg = str(err.get("message") or "")
    return err.get("code") in (-32600, -32001, -32000) and bool(_SESSION_WORD.search(msg) and _GONE_WORD.search(msg))


def _session_gone_text(body: str) -> bool:
    """The same for the body of an HTTP 400 (a JSON-RPC error object, or one in a list)."""
    try:
        parsed = json.loads(body)
    except ValueError:
        return False
    for m in parsed if isinstance(parsed, list) else [parsed]:
        if isinstance(m, dict) and isinstance(m.get("error"), dict) and _session_gone_error(m["error"]):
            return True
    return False


def _wait(slot: _Slot, timeout: float, cancel: threading.Event | None, what: str):
    """Wait for a response, checking the chat's stop button and the deadline a few times a second."""
    deadline = time.monotonic() + timeout
    while not slot.done.wait(0.05):
        if cancel is not None and cancel.is_set():
            raise McpCancelled("stopped")
        if time.monotonic() > deadline:
            raise McpTimeout(f"{what} timed out after {timeout:g} s")
    if slot.error:
        raise slot.error
    msg = slot.msg
    if "error" in msg:
        err = msg["error"] if isinstance(msg["error"], dict) else {"message": str(msg["error"])}
        raise McpError(f"{err.get('message') or 'error'} (code {err.get('code')})")
    return msg.get("result") or {}


# ------------------------------------------------------------------------------------------------ transports
class StdioTransport:
    """A server Strata starts: JSON-RPC messages one per line on its stdin and stdout; its stderr is its log."""
    kind = "stdio"

    def __init__(self, name: str, cfg: dict):
        self.name, self.cfg = name, cfg
        self.proc = None
        self.lock = threading.Lock()                    # the pending requests
        self.write_lock = threading.Lock()              # stdin; separate, so a full pipe can't block the reader
        self.pending: dict[int, _Slot] = {}
        self.next_id = 0
        self.stderr = collections.deque(maxlen=40)       # its last log lines, for the error message when it fails
        self.protocol = PROTOCOL

    def start(self):
        env = dict(os.environ)
        env.update({str(k): str(v) for k, v in (self.cfg.get("env") or {}).items()})
        command = str(self.cfg["command"])
        # On Windows `npx`, `uvx` and friends are .cmd files that CreateProcess finds only with their extension
        exe = shutil.which(command, path=env.get("PATH")) or command
        extra = {}
        if os.name == "nt":
            extra["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        else:
            extra["start_new_session"] = True           # its own process group, so close() ends its children too
        try:
            self.proc = lifeline.popen([exe, *[str(a) for a in self.cfg.get("args") or []]], "mcp", stdin=subprocess.PIPE,
                                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=self.cfg.get("cwd") or None,
                                       env=env, **extra)
        except OSError as e:
            raise McpError(f"could not start {command!r}: {e}") from None
        self._err_reader = threading.Thread(target=self._read_stderr, daemon=True)
        self._err_reader.start()
        threading.Thread(target=self._read, daemon=True).start()

    def alive(self) -> bool:
        return self.proc is not None and self.proc.poll() is None and not getattr(self, "ended", False)

    @staticmethod
    def _lines(f):
        """A pipe's lines until it closes (or close() closed it under us)."""
        try:
            yield from f
        except (OSError, ValueError):
            return

    def _read_stderr(self):
        for raw in self._lines(self.proc.stderr):
            line = raw.decode("utf-8", "replace").rstrip()
            if line:
                self.stderr.append(line)
                if os.environ.get("STRATA_DEBUG"):
                    print(f"[mcp {self.name}] {line}", flush=True)

    def _read(self):
        for raw in self._lines(self.proc.stdout):
            line = raw.decode("utf-8", "replace").strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except ValueError:                           # a server that prints to stdout; the spec forbids it
                self.stderr.append(line)
                continue
            for m in msg if isinstance(msg, list) else [msg]:
                if isinstance(m, dict):
                    self._dispatch(m)
        self.ended = True
        # the server's last log line says why it stopped: let the stderr reader take it first (the pipe closes with
        # the process), or the error raced it and said only "the server stopped"
        self._err_reader.join(1.0)
        code = self.proc.poll()
        err = McpError(f"the server stopped{f' (exit code {code})' if code is not None else ''}{self._tail()}")
        with self.lock:
            slots, self.pending = list(self.pending.values()), {}
        for s in slots:
            s.error = err
            s.done.set()

    def _tail(self) -> str:
        return f": {self.stderr[-1][:300]}" if self.stderr else ""

    def _dispatch(self, m: dict):
        if "method" in m:
            if "id" in m:                                # a request from the server: we offer no client features
                try:
                    if m["method"] == "ping":
                        self._send({"jsonrpc": "2.0", "id": m["id"], "result": {}})
                    else:
                        self._send({"jsonrpc": "2.0", "id": m["id"],
                                    "error": {"code": -32601, "message": f"method not supported: {m['method']}"}})
                except McpError:
                    pass
            return                                       # notifications (log messages, list changes): not used
        with self.lock:
            slot = self.pending.pop(m.get("id"), None)
        if slot is not None:                             # an answer to a call that timed out is simply dropped
            slot.msg = m
            slot.done.set()

    def _send(self, msg: dict):
        data = json.dumps(msg, ensure_ascii=False).encode("utf-8") + b"\n"
        try:
            with self.write_lock:
                self.proc.stdin.write(data)
                self.proc.stdin.flush()
        except (OSError, ValueError):
            raise McpError(f"the server stopped{self._tail()}") from None

    def request(self, method: str, params: dict, timeout: float, cancel=None):
        if not self.alive():
            raise McpError(f"the server is not running{self._tail()}")
        slot = _Slot()
        with self.lock:
            self.next_id += 1
            rid = self.next_id
            self.pending[rid] = slot
        try:
            self._send({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
            return _wait(slot, timeout, cancel, method)
        except (McpTimeout, McpCancelled) as e:
            with self.lock:
                self.pending.pop(rid, None)
            try:                                         # tell the server to stop working on it
                self.notify("notifications/cancelled", {"requestId": rid, "reason": str(e)})
            except McpError:
                pass
            raise

    def notify(self, method: str, params: dict | None = None):
        self._send({"jsonrpc": "2.0", "method": method, **({"params": params} if params is not None else {})})

    def close(self):
        """As the spec says: close its stdin, give it a moment to exit, then end it (and what it started)."""
        p = self.proc
        if p is None:
            return
        try:
            p.stdin.close()
        except OSError:
            pass
        try:
            p.wait(timeout=2)
        except subprocess.TimeoutExpired:
            self._kill_tree(p)
        for f in (p.stdout, p.stderr):
            try:
                f.close()
            except OSError:
                pass

    @staticmethod
    def _kill_tree(p):
        try:
            if os.name == "nt":                          # npx.cmd -> node: end the whole tree
                subprocess.run(["taskkill", "/PID", str(p.pid), "/T", "/F"], stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, timeout=10)
            else:
                os.killpg(p.pid, signal.SIGTERM)
                try:
                    p.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    os.killpg(p.pid, signal.SIGKILL)
        except (OSError, subprocess.SubprocessError):
            pass
        try:
            p.kill()
        except OSError:
            pass


class HttpTransport:
    """A server at an address (Streamable HTTP): every message is a POST; the answer is JSON or an event stream that
    carries it.  The session id the server hands out at `initialize` rides on every later request."""
    kind = "http"

    def __init__(self, name: str, cfg: dict):
        self.name, self.url = name, str(cfg["url"])
        self.headers = {str(k): str(v) for k, v in (cfg.get("headers") or {}).items()}
        self.session = None
        self.protocol = None                             # sent as MCP-Protocol-Version once negotiated
        self.next_id = 0
        self.lock = threading.Lock()
        self.broken = None

    def start(self):
        pass

    def alive(self) -> bool:
        return self.broken is None

    def _headers(self) -> dict:
        h = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream",
             "User-Agent": "strata", **self.headers}
        if self.session:
            h["Mcp-Session-Id"] = self.session
        if self.protocol:
            h["MCP-Protocol-Version"] = self.protocol
        return h

    def _post(self, msg: dict, rid, timeout: float, slot: _Slot | None):
        try:
            req = urllib.request.Request(self.url, data=json.dumps(msg, ensure_ascii=False).encode("utf-8"),
                                         headers=self._headers(), method="POST")
            with urllib.request.urlopen(req, timeout=timeout) as r:
                if r.headers.get("Mcp-Session-Id"):
                    self.session = r.headers["Mcp-Session-Id"]
                if slot is None:                         # a notification: 202, nothing to read
                    return
                ctype = r.headers.get("Content-Type", "")
                if "text/event-stream" in ctype:
                    found = self._from_events(r, rid)
                else:
                    body = r.read()
                    found = None
                    parsed = json.loads(body) if body.strip() else None
                    for m in parsed if isinstance(parsed, list) else [parsed]:
                        if isinstance(m, dict) and m.get("id") == rid and "method" not in m:
                            found = m
                if found is None:
                    raise McpError("the server's answer did not contain a response")
                err = found.get("error")
                if self.session and isinstance(err, dict) and _session_gone_error(err):
                    # some servers answer a session they no longer know with a JSON-RPC error in a 200 (#6014)
                    self.broken = McpSessionGone("the server ended the session")
                    raise McpSessionGone(f"{err.get('message')} (code {err.get('code')})")
                slot.msg = found
        except urllib.error.HTTPError as e:
            body = ""
            try:
                body = e.read(65536).decode("utf-8", "replace")
            except OSError:
                pass
            detail = body[:300]
            gone = bool(self.session) and (e.code == 404 or (e.code == 400 and _session_gone_text(body)))
            if gone:                                     # the session expired: a restart starts a new one
                self.broken = McpSessionGone("the server ended the session")
            err = (McpSessionGone if gone else McpError)(f"HTTP {e.code} {e.reason}{': ' + detail if detail else ''}")
            if slot is None:
                raise err from None
            slot.error = err
        except (OSError, ValueError, McpError) as e:
            err = e if isinstance(e, McpError) else McpError(f"could not reach {self.url}: {e}")
            if slot is None:
                raise err from None
            slot.error = err
        finally:
            if slot is not None:
                slot.done.set()

    @staticmethod
    def _from_events(r, rid):
        """Read the event stream until the event that answers `rid` (it may carry notifications first)."""
        data = []
        for raw in r:
            line = raw.decode("utf-8", "replace").rstrip("\r\n")
            if line.startswith("data:"):
                data.append(line[5:].lstrip(" "))
            elif not line and data:
                try:
                    m = json.loads("\n".join(data))
                except ValueError:
                    m = None
                data = []
                for x in m if isinstance(m, list) else [m]:
                    if isinstance(x, dict) and x.get("id") == rid and "method" not in x:
                        return x
        return None

    def request(self, method: str, params: dict, timeout: float, cancel=None):
        if self.broken:
            raise self.broken
        with self.lock:
            self.next_id += 1
            rid = self.next_id
        slot = _Slot()
        # the POST runs on its own thread so the stop button and the deadline are noticed while it waits
        threading.Thread(target=self._post, args=({"jsonrpc": "2.0", "id": rid, "method": method, "params": params},
                                                  rid, timeout + 5, slot), daemon=True).start()
        try:
            return _wait(slot, timeout, cancel, method)
        except (McpTimeout, McpCancelled) as e:
            threading.Thread(target=self._quiet_notify, args=("notifications/cancelled",
                                                              {"requestId": rid, "reason": str(e)}), daemon=True).start()
            raise

    def _quiet_notify(self, method, params):
        try:
            self.notify(method, params)
        except McpError:
            pass

    def notify(self, method: str, params: dict | None = None):
        self._post({"jsonrpc": "2.0", "method": method, **({"params": params} if params is not None else {})},
                   None, 10, None)

    def close(self):
        if not self.session:
            return
        try:                                             # end the session on the server (it may not allow that)
            req = urllib.request.Request(self.url, headers=self._headers(), method="DELETE")
            urllib.request.urlopen(req, timeout=3).close()
        except (OSError, ValueError):
            pass


# ------------------------------------------------------------------------------------------------ one server
class McpServer:
    """One configured server: started once (and again after it stopped), with the tools it listed."""

    def __init__(self, name: str, cfg: dict, settings: dict):
        self.name, self.cfg, self.settings = name, cfg, settings
        self.kind = "http" if cfg.get("url") else "stdio"
        self.status = "idle"             # idle -> starting -> ready | failed; ready -> stopped when it ends
        self.error = None
        self.tools: list[dict] = []
        self.info: dict = {}
        self.transport = None
        self.lock = threading.Lock()
        self.last_start = 0.0
        # tools this config leaves out of the model's reach (todo #tool-exclude): the server's own tool names,
        # as the server lists them, not the namespaced name the model would see.  A disabled tool is not in
        # routes(), so the model is never told about it and a call naming it gets the "no such tool" answer.
        self.disabled_tools = {str(t) for t in (cfg.get("disabled_tools") or [])}

    def start(self) -> bool:
        with self.lock:
            return self._start()

    def _start(self) -> bool:
        if self.transport is not None:
            self.transport.close()
        self.status, self.error, self.last_start = "starting", None, time.monotonic()
        t = HttpTransport(self.name, self.cfg) if self.kind == "http" else StdioTransport(self.name, self.cfg)
        self.transport = t
        timeout = float(self.settings["start_timeout_s"])
        try:
            t.start()
            res = t.request("initialize", {"protocolVersion": PROTOCOL, "capabilities": {},
                                           "clientInfo": {"name": "strata", "title": "Strata", "version": "1"}},
                            timeout)
            t.protocol = str(res.get("protocolVersion") or PROTOCOL)
            self.info = {k: v for k, v in (res.get("serverInfo") or {}).items() if k in ("name", "title", "version")}
            self.info["protocol"] = t.protocol
            t.notify("notifications/initialized")
            tools, cursor = [], None
            for _ in range(100):                         # pages; a server that never stops paging is cut off
                try:
                    page = t.request("tools/list", {"cursor": cursor} if cursor else {}, timeout)
                except McpError as e:
                    if "code -32601" in str(e) and not tools:   # a server without tools (prompts/resources only)
                        break
                    raise
                tools += [x for x in page.get("tools") or [] if isinstance(x, dict) and x.get("name")]
                cursor = page.get("nextCursor")
                if not cursor:
                    break
            self.tools, self.status = tools, "ready"
            names = ", ".join(x["name"] for x in tools[:8]) + (", ..." if len(tools) > 8 else "")
            print(f"[strata] MCP server {self.name!r}: {len(tools)} tool{'s' * (len(tools) != 1)}"
                  f"{' (' + names + ')' if tools else ''}", flush=True)
            return True
        except McpError as e:
            self.status, self.error, self.tools = "failed", str(e), []
            t.close()
            print(f"[strata] MCP server {self.name!r} did not start: {e}. Its tools are left out; the chat works "
                  "without them.", flush=True)
            return False

    def call(self, tool: str, arguments: dict, timeout: float, cancel=None) -> dict:
        for attempt in (1, 2):
            with self.lock:
                if self.transport is None or not self.transport.alive():
                    # it stopped since its last call (a crash, an expired session): start it again; one that failed
                    # to start is tried again at most every 10 s, so a broken command does not run on every call.
                    # Callers that saw the same expired session wait here for one new session, not one each.
                    if self.status == "failed" and time.monotonic() - self.last_start < 10:
                        raise McpError(f"the server is not running ({self.error or 'it stopped'})")
                    print(f"[strata] MCP server {self.name!r} had stopped; starting it again", flush=True)
                    if not self._start():
                        raise McpError(f"the server could not be started again: {self.error}")
                t = self.transport
            try:
                return t.request("tools/call", {"name": tool, "arguments": arguments}, timeout, cancel)
            except McpSessionGone as e:
                # the server was restarted and refused the call without running it (#6014): a new session sends it
                # once more; a server that forgets the new session as well gets no third try
                with self.lock:
                    if self.transport is t:
                        self.status, self.error = "stopped", str(e)
                if attempt == 2:
                    raise
            except McpError as e:
                if not t.alive():
                    self.status, self.error = "stopped", str(e)
                raise

    def close(self):
        with self.lock:
            if self.transport is not None:
                self.transport.close()
            if self.status in ("ready", "starting"):
                self.status = "stopped"


# ------------------------------------------------------------------------------------------------ the hub
def result_text(result: dict) -> str:
    """An MCP tool result as the text the model reads: the text blocks as they are, other blocks named."""
    parts = []
    for block in result.get("content") or []:
        if not isinstance(block, dict):
            continue
        kind = block.get("type")
        if kind == "text":
            parts.append(str(block.get("text", "")))
        elif kind == "resource":
            res = block.get("resource") or {}
            parts.append(str(res["text"]) if "text" in res else f"[resource {res.get('uri', '')} "
                                                                  f"({res.get('mimeType', 'binary')}), not shown]")
        elif kind == "resource_link":
            parts.append(f"[resource link: {block.get('name') or ''} {block.get('uri', '')}]".replace("  ", " "))
        elif kind in ("image", "audio"):
            size = len(block.get("data") or "") * 3 // 4
            parts.append(f"[{kind} ({block.get('mimeType', '?')}, {size:,} bytes): not shown to the model]")
        else:
            parts.append(json.dumps(block, ensure_ascii=False))
    if not parts and result.get("structuredContent") is not None:
        parts.append(json.dumps(result["structuredContent"], ensure_ascii=False))
    return "\n".join(parts)


# The largest base64 payload a tool may hand over (about 18 MB decoded).  A server must not be able to give the
# conversation a picture of any size.  Named rather than a literal so the cap is checkable without editing the
# function (item ai-image-visible).
MAX_IMAGE_B64_CHARS = 24_000_000


def image_payloads(result):
    """A tool's raster outputs as inline data URLs.

    The bytes belong to the conversation, so they go into the chat record rather than into a folder on the
    drive: nothing is written, nothing is served back later, and there is no cache to prune or to go stale
    under an old chat.  The limits are the ones this function always had - at most four per result, a cap on
    the payload, and the magic bytes must match the mime type the server claimed, because an MCP server gets
    to name its own content type and that is not evidence.  A tool's own file names are still never exposed.
    """
    images = []
    types = {"image/png": ("png", b"\x89PNG\r\n\x1a\n"), "image/jpeg": ("jpg", b"\xff\xd8\xff"),
             "image/webp": ("webp", b"RIFF")}
    for block in result.get("content") or []:
        if not isinstance(block, dict):
            continue
        mime = block.get("mimeType")
        if block.get("type") != "image" or mime not in types or len(images) >= 4:
            continue
        encoded = block.get("data")
        if not isinstance(encoded, str) or len(encoded) > MAX_IMAGE_B64_CHARS:
            continue
        try:
            data = base64.b64decode(encoded, validate=True)
        except (ValueError, TypeError):
            continue
        ext, magic = types[mime]
        if not data.startswith(magic) or (ext == "webp" and data[8:12] != b"WEBP"):
            continue
        images.append({"url": f"data:{mime};base64,{encoded}", "mimeType": mime,
                       "name": f"tool-image.{ext}"})
    return images


def _clean(name: str) -> str:
    return re.sub(r"[^A-Za-z0-9_-]", "_", str(name)) or "x"


class McpHub:
    """Every configured server, and the merged, namespaced tool list the model sees."""

    def __init__(self, servers: dict[str, dict], settings: dict | None = None, aliases: dict | None = None):
        # Whether the LOADED model reads pictures is asked per call rather than snapshotted at startup: item
        # server-before-model means the port is up before the engine is, and an in-engine reader (Hy4 / Inkling /
        # Ling / strata-q4-lite) reports images=1 only once it has started - so a value decided at startup is
        # decided against an engine that has not answered yet.
        self.vision_reader = None
        self.settings = {**DEFAULTS, **(settings or {})}
        self.servers = {name: McpServer(name, cfg, self.settings) for name, cfg in servers.items()}
        self.threads: list[threading.Thread] = []
        self._routes: dict[str, tuple[McpServer, str]] = {}
        # todo #mcp-tool-alias: {"what the model wrote": "what it meant"}, as the run config's "mcp_aliases".
        # Both sides are names the MODEL sees ("server__tool"); an alias alone may name one, so a bare
        # "run_cmd" can point at "easyMCP__run_cmd".  Never consulted for a name that routes (resolve), so a
        # real tool cannot be shadowed by one.
        self.aliases = {str(a): str(t) for a, t in (aliases or {}).items()}

    def start(self, wait: bool = False):
        """Start every server on its own thread (npx may download a package first: that must not delay the chat)."""
        self.threads = [threading.Thread(target=s.start, daemon=True, name=f"mcp-{s.name}")
                        for s in self.servers.values()]
        for t in self.threads:
            t.start()
        if wait:
            self.wait(None)

    def wait(self, timeout: float | None) -> None:
        """Wait (up to `timeout` s in all) for servers that are still starting."""
        end = None if timeout is None else time.monotonic() + timeout
        for t in self.threads:
            t.join(None if end is None else max(0.0, end - time.monotonic()))

    def routes(self, include_disabled: bool = False) -> dict[str, tuple[McpServer, str]]:
        """tool name the model sees -> (server, the tool's own name).  A server that stopped after it was ready keeps
        its tools here: a call starts it again.

        `include_disabled`: also route the tools the config turned off.  Only a request that carries its own tool
        list (strata_mcp_tools, todo #mcp-live-toggles) asks for that - an older conversation whose prompt already
        names the tool must keep rendering AND running it, or its prompt changes and it re-reads.  Every other
        request sees exactly the enabled set."""
        out = {}
        for s in self.servers.values():
            if s.status not in ("ready", "stopped"):
                continue
            for t in s.tools:
                if t["name"] in s.disabled_tools and not include_disabled:
                    continue                                  # the config turned this one off (todo #tool-exclude)
                name = f"{_clean(s.name)}__{_clean(t['name'])}"[:64]
                n = 2
                while name in out:                       # two names that differ only in cleaned characters
                    name = f"{name[:60]}_{n}"
                    n += 1
                out[name] = (s, t["name"])
        if not include_disabled:
            self._routes = out
        return out

    def refresh_aliases(self, block):
        """Take the alias pairs from a config change that just happened (todo #mcp-tool-alias), so the running
        hub answers with them and no restart is needed - the same no-restart rule as the server and tool
        switches (todo #mcp-live-toggles).  Kept on the hub rather than read off the file per call because the
        aliases of a --mcp-config file are not written from the page, and the hub is what knows both places.
        `block` is already checked: runconfig.set_mcp_aliases raises before anything is written."""
        self.aliases = clean_aliases(block)

    def alias_routes(self, include_disabled: bool = False) -> dict[str, str]:
        """alias -> (server, tool), for the aliases that lead somewhere RIGHT NOW.  This is the hub's own answer
        to "will my pairs fire", which is what `python -m serve.mcp config.json` prints; the Settings page
        derives the same fact from the tool list it already has, so a pair you have typed but not saved yet is
        judged before it can mislead you (todo #mcp-tool-alias)."""
        routes = self.routes(include_disabled=include_disabled)
        return {a: routes[t] for a, t in self.aliases.items() if t in routes}

    def resolve(self, name: str, include_disabled: bool = False) -> tuple[McpServer | None, str, str]:
        """One name the model wrote -> (the server that answers it, the tool's own name, the alias that led
        there or "").  The name is tried exactly first, ALWAYS: an alias only applies to a call that would
        otherwise fail, which is the whole point of it and what keeps a real tool from being shadowed.  Nothing
        is offered to the model under an alias name (template_tools stays as it was), so the alias is a repair,
        not a second name for the same tool."""
        routes = self.routes(include_disabled=include_disabled) if include_disabled else (
            self._routes or self.routes())
        hit = routes.get(name)
        if hit is not None:
            return hit[0], hit[1], ""
        target = self.aliases.get(name)
        if target is not None:
            hit = routes.get(target)
            if hit is not None:
                return hit[0], hit[1], name
        return None, name, ""

    def template_tools(self, exclude=(), only=None, include_disabled: bool = False) -> list[dict]:
        """The tools in the chat template's form ({name, description, parameters}); `exclude`: names the request
        brought itself (those win).  `only`: the names one conversation already has in its prompt - the list is
        then exactly that subset, so its prefix keeps matching (todo #mcp-live-toggles)."""
        out = []
        for name, (s, tool) in self.routes(include_disabled=include_disabled).items():
            if name in exclude or (only is not None and name not in only):
                continue
            t = next(x for x in s.tools if x["name"] == tool)
            schema = t.get("inputSchema") if isinstance(t.get("inputSchema"), dict) else {}
            out.append({"name": name, "description": str(t.get("description") or t.get("title") or ""),
                        "parameters": schema or {"type": "object", "properties": {}}})
        return out

    def openai_tools(self) -> list[dict]:
        return [{"type": "function", "function": t} for t in self.template_tools()]

    def call(self, name: str, arguments: dict, cancel: threading.Event | None = None,
             include_disabled: bool = False) -> dict:
        """Run one tool -> {"ok", "text" (what the model reads, capped), "images" (its pictures, as parts of the
        tool's message; they are not part of the character cap), "chars" (its full length), "truncated", "ms",
        "server", "tool"}.  Errors become text starting with "error:"; only McpCancelled is raised.
        `include_disabled` matches the request's template_tools call: a conversation that already carries a
        turned-off tool in its prompt can still run it (todo #mcp-live-toggles)."""
        t0 = time.monotonic()
        server, tool, alias = self.resolve(name, include_disabled)
        out = {"server": server.name if server else None, "tool": tool}
        if alias:
            out["alias"] = alias          # todo #mcp-tool-alias: the name the model wrote, when an alias moved it
        images: list[dict] = []
        if server is None:
            text, ok = f"error: there is no tool named {name!r}", False
        else:
            try:
                res = server.call(tool, arguments if isinstance(arguments, dict) else {},
                                  float(self.settings["timeout_s"]), cancel)
                text, ok = result_text(res), not res.get("isError")
                if ok:                                    # the bytes ride with the conversation; nothing hits the disk
                    images = image_payloads(res)
                    if images:
                        out["images"] = images
                if not ok:
                    text = "error: " + (text or "the tool reported an error")
            except McpCancelled:
                raise
            except McpError as e:
                text, ok = f"error: {e}", False
        cap = int(self.settings["max_result_chars"])
        full = len(text)
        if cap > 0 and full > cap:
            text = text[:cap] + (f"\n\n[... truncated: the tool returned {full:,} characters; only the first "
                                 f"{cap:,} are shown]")
        # Can this model read a picture at all?  Asked now, not at startup (item server-before-model).  It is a
        # hard requirement, not just the default: an explicit "image_results": true must not hand the model a
        # picture the server has no encoder for, nor tell the person it was attached when it was not.
        can_receive = bool(self.vision_reader and self.vision_reader())
        reaches_model = bool(ok and out.get("images") and can_receive
                             and resolve_image_results(self.settings, can_receive))
        if reaches_model:
            # The note result_text() writes describes the MODEL's view.  It used to be the only text there was, so
            # the page showed it to the person as well - and once the model genuinely could see the picture that
            # sentence was simply false on screen ("it worked, but it still says not shown to the model").
            # Rewritten in `text` itself, so the person and the model read the same claim about one picture.
            text = text.replace(": not shown to the model]", ": image attached]")
            out["model_content"] = [{"type": "text", "text": text}] + [
                {"type": "image", "source": im["url"]} for im in out["images"]]
        out.update(ok=ok, text=text, chars=full, truncated=cap > 0 and full > cap,
                   ms=int((time.monotonic() - t0) * 1000))
        return out

    def status(self) -> dict:
        """GET /mcp: every server, its state and its tools (for the web app)."""
        routes = self.routes()
        servers = []
        for s in self.servers.values():
            names = {tool: n for n, (srv, tool) in routes.items() if srv is s}
            servers.append({"name": s.name, "transport": s.kind, "status": s.status, "error": s.error,
                            "info": s.info,
                            # "enabled" is what the config says about this tool (todo #tool-exclude): a disabled
                            # one is not in routes(), so the model is never told it exists and cannot call it.
                            # Its name is shown the way the model would see it, route or no route.
                            "tools": [{"name": names.get(t["name"], f"{_clean(s.name)}__{_clean(t['name'])}"),
                                      "tool": t["name"],
                                      "enabled": t["name"] not in s.disabled_tools,
                                      "description": str(t.get("description") or "")[:300]} for t in s.tools]})
        # todo #mcp-tool-alias: the alias pairs as the hub holds them, each with where it leads.  This is what
        # `python -m serve.mcp config.json` prints, so a pair that points at nothing is visible from the command
        # line as well as in the page (which works out the same fact from the tool list it already has).
        live = self.alias_routes()
        aliases = []
        for a, t in sorted(self.aliases.items()):
            hit = live.get(a)
            aliases.append({"alias": a, "target": t, "ok": hit is not None,
                            "name": f"{_clean(hit[0].name)}__{_clean(hit[1])}"[:64] if hit else None})
        return {"servers": servers, "tools": len(routes), "aliases": aliases,
                "settings": {k: self.settings[k] for k in ("timeout_s", "max_result_chars", "max_rounds")}}

    def set_tool_disabled(self, server: str, tool: str, off: bool) -> bool:
        """Apply a tool toggle to the hub that is already running (todo #mcp-live-toggles), so no restart is
        needed: a new conversation's next request sees the new set, and a conversation that already carries the
        tool in its prompt keeps it - its request names its own list, and rendering anything else would change
        the start of its prompt and make it re-read its whole history."""
        s = self.servers.get(server)
        if s is None:
            return False
        (s.disabled_tools.add if off else s.disabled_tools.discard)(str(tool))
        self.routes()                                     # refresh the cached map the Monitor and calls use
        return True

    def set_server_disabled(self, name: str, off: bool, cfg: dict | None = None) -> bool:
        """Take a server out of the running hub, or start it again, without restarting Strata.  Turning it off ends
        its process, so a conversation that had its tools cannot render them any more and re-reads on its next
        message - the honest cost of a live switch, and the page says it out loud."""
        if off:
            s = self.servers.pop(name, None)
            if s is None:
                return False
            try:
                s.close()
            except Exception as e:                        # a server that will not die must not fail the toggle
                print(f"[strata] MCP server {name}: closing it after turning it off failed: {e}", flush=True)
            self.routes()
            return True
        if name in self.servers or not isinstance(cfg, dict):
            return False
        s = McpServer(name, cfg, self.settings)
        self.servers[name] = s
        t = threading.Thread(target=s.start, daemon=True, name=f"mcp-{name}")
        self.threads.append(t)
        t.start()
        return True

    def replace_server(self, name: str, cfg: dict) -> bool:
        """Rebuild one server from a config entry that just changed (todo #mcp-server-add).  A toggle is not
        enough here: the entry names a different program or address now, and a hub still holding the old one would
        answer with tools the file no longer describes - the config and the hub drift apart, which is what made a
        chip click a no-op once.  The old process is ended first, the new one starts on its own thread (the card
        shows "starting" and the page polls again), and the name keeps its place in the list."""
        old = self.servers.get(name)
        if old is not None:
            try:
                old.close()
            except Exception as e:                        # a server that will not die must not fail the edit
                print(f"[strata] MCP server {name}: closing it before starting the changed entry failed: {e}",
                      flush=True)
        s = McpServer(name, cfg, self.settings)
        self.servers[name] = s
        t = threading.Thread(target=s.start, daemon=True, name=f"mcp-{name}")
        self.threads.append(t)
        t.start()
        self.routes()
        return True

    def close(self):
        for s in self.servers.values():
            try:
                s.close()
            except Exception:  # noqa: BLE001 - closing is best effort
                pass


# ------------------------------------------------------------------------------------------------ config
def entry_problem(name, cfg) -> str | None:
    """What is wrong with one MCP server entry, or None when it is usable.  The sentence without the
    "[strata] <where>: " prefix, so both callers can put it in their own words: _check_server below turns it into
    the SystemExit that stops a bad config from starting, and check_server turns it into the ValueError a request
    thread can answer 400 with (todo #mcp-server-add)."""
    if not isinstance(cfg, dict):
        return "must be an object with \"command\" or \"url\""
    if cfg.get("url"):
        if cfg.get("type") == "sse":
            return ("uses the old SSE transport (\"type\": \"sse\"); "
                    "Strata speaks Streamable HTTP - most servers offer it at /mcp")
        if not isinstance(cfg.get("headers") or {}, dict):
            return "\"headers\" must be an object"
        return None
    if not isinstance(cfg.get("command"), str) or not cfg["command"].strip():
        return "needs \"command\" (a program to start) or \"url\""
    if not isinstance(cfg.get("args") or [], list):
        return "\"args\" must be a list"
    if not isinstance(cfg.get("env") or {}, dict):
        return "\"env\" must be an object"
    if not isinstance(cfg.get("disabled_tools") or [], list) or \
            not all(isinstance(t, str) and t.strip() for t in (cfg.get("disabled_tools") or [])):
        return "\"disabled_tools\" must be a list of tool names"
    return None


def _check_server(name, cfg, where) -> dict:
    problem = entry_problem(name, cfg)
    if problem:
        raise SystemExit(f"[strata] {where}: MCP server {name!r} {problem}")
    return cfg


def check_server(name, cfg, where: str = "config") -> dict:
    """The start-up check, as a ValueError.  A request thread must not call _check_server: SystemExit there is not
    caught by the handler's `except ValueError` and would take the whole server down (todo #mcp-server-add).

    Stricter than the file's own check, because this is a form that just wrote the entry rather than a config that
    already starts: an entry with both a command and a url, an arg that is not text, an env or header value that is
    not text.  None of that changes what a config that starts today does - servers_from still calls _check_server."""
    problem = entry_problem(name, cfg)
    if problem is None:
        if cfg.get("url") and str(cfg.get("command") or "").strip():
            problem = "has both \"command\" and \"url\"; give it one or the other"
        elif any(k in cfg and cfg[k] is not None and not isinstance(cfg[k], str)
                 for k in ("command", "url", "cwd")):
            problem = "\"command\", \"url\" and \"cwd\" must be text"
        elif not all(isinstance(a, str) for a in (cfg.get("args") or [])):
            problem = "every \"args\" entry must be text"
        elif not all(isinstance(v, str) for m in ("env", "headers") for v in (cfg.get(m) or {}).values()):
            problem = "every \"env\" and \"headers\" value must be text"
    if problem:
        raise ValueError(f"{where}: MCP server {name!r} {problem}")
    return cfg


def servers_from(block, where: str) -> dict[str, dict]:
    """{"name": {...}} with the entries checked; `"disabled": true` leaves one out."""
    if block is None:
        return {}
    if not isinstance(block, dict):
        raise SystemExit(f"[strata] {where}: the MCP servers must be an object {{\"name\": {{...}}}}")
    return {str(n): _check_server(n, c, where) for n, c in block.items()
            if not (isinstance(c, dict) and c.get("disabled") is True)}


def clean_aliases(block) -> dict[str, str]:
    """A "mcp_aliases" block as {alias: target}, trimmed (todo #mcp-tool-alias).  alias_problem has already
    rejected anything malformed at the start, so a bad pair never reaches a hub; here a bad pair would be a
    silent no-op, which is worse than a line in the log."""
    out = {}
    for alias, target in (block if isinstance(block, dict) else {}).items():
        if isinstance(alias, str) and isinstance(target, str) and alias.strip() and target.strip():
            out[alias.strip()] = target.strip()
    return out


def alias_map(cfg: dict) -> dict[str, str]:
    """The run config's optional `"mcp_aliases"` block."""
    return clean_aliases(cfg.get("mcp_aliases"))


def alias_problem(block) -> str | None:
    """What is wrong with a whole `"mcp_aliases"` block, or None when it is usable.  The names are the ones the
    MODEL sees ("server__tool") on both sides; the left may name one alone ("run_cmd"), which is the common
    slip.  A pair whose target is not a real tool is NOT a problem here - a server may be down right now, and
    the page shows the pair as broken rather than refusing to save it."""
    if block is None:
        return None
    if not isinstance(block, dict):
        return 'the MCP aliases must be an object {"the name the model writes": "the tool it means"}'
    for alias, target in block.items():
        for what, v in (("alias", alias), ("target", target)):
            # a non-str alias is JSON's doing ({"7": "x"}), not the user's, but it still cannot name a tool
            if not isinstance(v, str) or not v.strip():
                return f"every {what} must be a tool name with text in it"
            if len(v.strip()) > 64:
                return f"an {what} must be 64 characters or fewer ({v.strip()[:70]!r} is longer)"
            if any(c.isspace() for c in v):
                return f"an {what} cannot have a space in it ({v!r})"
        if str(alias).strip() == str(target).strip():
            return f"alias {str(alias).strip()!r} points at itself"
    return None


def check_aliases(block, where: str = "config") -> dict:
    """The same check, as a ValueError a request thread can answer 400 with (see check_server)."""
    problem = alias_problem(block)
    if problem:
        raise ValueError(f"{where}: MCP aliases {problem}")
    return block if isinstance(block, dict) else {}


def settings_from(cfg: dict) -> dict:
    """The run config's optional `"mcp"` block: timeout_s, max_result_chars, max_rounds, start_timeout_s, image_results."""
    out = {}
    for key, value in (cfg.get("mcp") or {}).items():
        number = isinstance(value, (int, float)) and not isinstance(value, bool)
        if key == "image_results":
            if not isinstance(value, bool):
                raise SystemExit(f"[strata] config mcp.{key}={value!r}: expected a boolean")
            out[key] = value
        elif key in ("timeout_s", "start_timeout_s"):
            if not number or value <= 0:
                raise SystemExit(f"[strata] config mcp.{key}={value!r}: expected a number of seconds > 0")
            out[key] = float(value)
        elif key in ("max_result_chars", "max_rounds"):
            if not number or value != int(value) or value < 1:
                raise SystemExit(f"[strata] config mcp.{key}={value!r}: expected a positive integer")
            out[key] = int(value)
        else:
            print(f"[strata] config mcp.{key}={value!r}: unknown key, ignored", flush=True)
    return out


def hub_from_config(cfg: dict, mcp_config_path: str | None = None) -> McpHub | None:
    """The run config's `"mcp_servers"` (or `"mcpServers"`) plus the servers in the --mcp-config file (Claude
    Desktop's format: {"mcpServers": {...}}); a name in both takes the file's entry.  None when there are none."""
    servers = {}
    servers.update(servers_from(cfg.get("mcp_servers"), "config mcp_servers"))
    servers.update(servers_from(cfg.get("mcpServers"), "config mcpServers"))
    if mcp_config_path:
        try:
            with open(mcp_config_path, encoding="utf-8-sig") as f:
                data = json.load(f)
        except (OSError, ValueError) as e:
            raise SystemExit(f"[strata] --mcp-config {mcp_config_path}: {e}") from None
        block = data.get("mcpServers", data.get("mcp_servers")) if isinstance(data, dict) else None
        if block is None:
            raise SystemExit(f"[strata] --mcp-config {mcp_config_path}: expected {{\"mcpServers\": {{...}}}}")
        servers.update(servers_from(block, f"--mcp-config {mcp_config_path}"))
    if not servers:
        return None
    problem = alias_problem(cfg.get("mcp_aliases"))
    if problem:
        raise SystemExit(f"[strata] config mcp_aliases: {problem}")
    aliases = alias_map(cfg)
    if aliases:
        # one line, so a slip that does NOT get repaired is checkable: the pair is in the file, and whether the
        # hub could route its target is in the page (todo #mcp-tool-alias)
        print(f"[strata] MCP tool aliases: " +
              ", ".join(f"{a} -> {t}" for a, t in sorted(aliases.items())), flush=True)
    return McpHub(servers, settings_from(cfg), aliases)


if __name__ == "__main__":                               # python -m serve.mcp config.json: list what a config offers
    hub = hub_from_config(json.load(open(sys.argv[1], encoding="utf-8-sig")) if len(sys.argv) > 1 else {},
                          sys.argv[2] if len(sys.argv) > 2 else None)
    if hub is None:
        sys.exit("no MCP servers configured")
    hub.start(wait=True)
    print(json.dumps(hub.status(), indent=1))
    hub.close()
