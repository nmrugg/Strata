"""Recover conversations from what the running server still holds, as a file the web app can import.

Strata keeps conversations in the BROWSER (IndexedDB, one record per chat).  The server keeps no conversation
file: `GET /api/requests` returns the last 100 requests from RAM (`api_requests`, deque maxlen 100), each with
its whole request body in `input` (cut at 262,144 characters, `input_truncated` says so) and the model's answer
in `output`/`reasoning` (cut at 262,144 characters each).  That is enough to rebuild a chat: every request
carries the messages that came before it, so the LAST request of a conversation holds its whole visible history.

    python tools/recover_chats.py --port 8095            # write chats.jsonl next to the newest data
    python tools/recover_chats.py --dump dir/            # read a directory of saved /api/requests?id= files

It is in memory, so it is gone when the server stops.  Run this BEFORE restarting.

The output is one line per chat in the format serve/web/app.js already imports (chatToJsonl / parseChatsJsonl):
Settings' import picker, or the sidebar's chat-settings panel.  Images and attached files come back as text and
data URLs when the request carried them; the model's thinking and its tool calls come back as text, because a
retained record holds the answer text, not the page's message objects.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import urllib.request
from pathlib import Path


def fetch(port: int, request_id: str | None = None, key: str = "") -> object:
    """One call to the running server.  `key` for a server started with --api-key."""
    url = f"http://127.0.0.1:{port}/api/requests" + (f"?id={request_id}" if request_id else "")
    req = urllib.request.Request(url, headers={"Authorization": "Bearer " + key} if key else {})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read())


def salvage_messages(raw: str) -> list[dict]:
    """The `messages` array of a request body, as far as the retained copy goes.

    `input` is the body pretty-printed with indent=2 and cut at 262,144 characters, so json.loads fails on a
    truncated one - 20 of the 23 requests retained on this box when this was written.  Walk the array by
    brace/string depth instead and keep every WHOLE object: the last one is usually the cut-off message, and a
    partial message is worse than nothing because it can be imported as a broken turn."""
    i = raw.find('"messages"')
    if i < 0:
        return []
    j = raw.find("[", i)
    if j < 0:
        return []
    out, k, depth, instr, esc = [], j + 1, 0, False, False
    start = None
    while k < len(raw):
        c = raw[k]
        if instr:
            if esc:
                esc = False
            elif c == "\\":
                esc = True
            elif c == '"':
                instr = False
        elif c == '"':
            instr = True
        elif c == "{":
            if depth == 0:
                start = k
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0 and start is not None:
                try:
                    out.append(json.loads(raw[start:k + 1]))
                except ValueError:
                    pass                       # a message with an unescaped control character: skip that one
                start = None
        elif c == "]" and depth == 0:
            break                              # the array closed: the rest of the body is settings, not history
        k += 1
    return [m for m in out if isinstance(m, dict) and m.get("role")]


def conv_id(raw: str) -> str:
    """Which conversation this request belongs to (the page sends strata_conv).  A client that does not send one
    gets its own group, so its history is never merged into another chat's."""
    m = re.search(r'"strata_conv"\s*:\s*"([^"]{1,128})"', raw)
    return m.group(1) if m else ""


def text_of(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(p.get("text", "") for p in content
                         if isinstance(p, dict) and p.get("type") == "text" and p.get("text"))
    return ""


def images_of(content) -> list[dict]:
    if not isinstance(content, list):
        return []
    out = []
    for p in content:
        if not isinstance(p, dict):
            continue
        url = (p.get("image_url") or {}).get("url") if isinstance(p.get("image_url"), dict) else p.get("source")
        if p.get("type") in ("image", "image_url") and isinstance(url, str) and url:
            out.append({"name": "image", "url": url})
    return out


def merge(groups: dict[str, list[tuple[float, dict]]]) -> list[dict]:
    """One chat per conversation: take its requests oldest first and append only the messages that are new.

    Every request carries the whole history plus the new turn, so the messages of request N+1 start with all of
    request N.  Comparing whole turns (not hashes of a truncated body) is what makes a chat whose early messages
    were cut off at 262,144 characters still come back: the cut ones are simply absent from that request and
    present in an earlier one."""
    chats = []
    for conv, items in groups.items():
        seen: set[str] = set()
        messages: list[dict] = []
        for started, rec in sorted(items, key=lambda x: x[0]):
            for m in salvage_messages(rec.get("input", "")):
                role = m.get("role")
                if role not in ("user", "assistant"):
                    continue                    # tool/system turns are the MCP loop's, not a chat's rows
                content = m.get("content")
                text = text_of(content)
                imgs = images_of(content)
                if not text and not imgs:
                    continue
                key = role + "\x00" + text + "\x00" + str(len(imgs))
                if key in seen:
                    continue
                seen.add(key)
                row = {"role": role, "content": [{"type": "text", "text": text},
                       *imgs] if imgs else text}
                messages.append(row)
            if not messages:
                continue
            # the answer this request wrote, if the history does not already carry it
            out = (rec.get("output") or "").strip()
            if out:
                key = "assistant\x00" + out + "\x000"
                if key not in seen:
                    seen.add(key)
                    messages.append({"role": "assistant", "content": out})
        if not messages:
            continue
        first = next((m["content"] if isinstance(m["content"], str)
                      else text_of(m["content"])) for m in messages if m["role"] == "user")
        title = first.split("\n")[0].strip()[:80] or "Recovered chat"
        chats.append({"title": title, "time": int(items[-1][0] * 1000), "messages": messages,
                      "strata": {"id": f"recovered{conv[:10]}", "messages": [
                          {"role": m["role"], "time": int(items[-1][0] * 1000)} for m in messages]}})
    return chats


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--port", type=int, default=8095, help="the server's port (default 8095)")
    ap.add_argument("--api-key", default="", help="for a server started with --api-key")
    ap.add_argument("--dump", default="", help="a directory of saved /api/requests?id= JSON files instead of a live server")
    ap.add_argument("--out", default="strata-recovered.jsonl")
    a = ap.parse_args(argv)

    records: list[dict] = []
    if a.dump:
        d = Path(a.dump)
        for f in sorted(d.glob("*.json")):
            if f.name == "index.json":
                continue
            try:
                records.append(json.loads(f.read_text(encoding="utf-8")))
            except (OSError, ValueError):
                print(f"  skipped {f.name}: not JSON", file=sys.stderr)
    else:
        try:
            listing = fetch(a.port, key=a.api_key)
        except (OSError, ValueError) as e:
            print(f"the server at port {a.port} did not answer ({e}).\n"
                  "The retained requests live in its memory: if it has been restarted, they are gone, and this\n"
                  "tool cannot help.  The browser's own copy is the other place to look.", file=sys.stderr)
            return 1
        ids = [r["id"] for r in listing.get("requests", [])]
        print(f"{len(ids)} requests retained (the cap is {listing.get('retention', 100)}; "
              f"persistent: {listing.get('persistent', False)})")
        for i, rid in enumerate(ids, 1):
            try:
                records.append(fetch(a.port, rid, a.api_key))
            except (OSError, ValueError) as e:
                print(f"  {rid}: {e}", file=sys.stderr)

    groups: dict[str, list[tuple[float, dict]]] = {}
    for r in records:
        if not isinstance(r, dict) or "input" not in r:
            continue
        groups.setdefault(conv_id(r.get("input", "")), []).append((r.get("started_at") or 0, r))

    chats = merge(groups)
    out = Path(a.out)
    out.write_text("".join(json.dumps(c, ensure_ascii=False) + "\n" for c in chats), encoding="utf-8")
    n = sum(len(c["messages"]) for c in chats)
    print(f"wrote {out}: {len(chats)} chat(s), {n} message(s)")
    for c in chats:
        print(f"  {c['title']!r}: {len(c['messages'])} messages")
    print("\nImport it in the web app: the sidebar's chat settings > Import, or Settings' import picker.")
    print("Recovered chats get a new id, so they arrive beside the ones the browser still has.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
