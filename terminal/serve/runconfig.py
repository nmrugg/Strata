"""serve/runconfig.py - #564: the web page's Settings view of the run config (strata-<model>.json).

A short list of documented keys can be read and changed from Strata's own page (GET / POST /config).  Everything
else in the file - the keys setup writes, the network and security keys (host, api_key, cors_origins,
trusted_origins, allowed_hosts), the MCP servers and before_load (which run programs), sampling keys not listed
here - is kept as it is: a change touches only the keys it names (as setup run again keeps the user's keys, #629).
The earlier file is kept as strata-<model>.json.bak.  The server reads the config when it starts, so a change is
used from the next start on.
"""
from __future__ import annotations

import json
import shutil
from pathlib import Path

from serve import mcp as mcp_mod
from strata_control import user_args
from strata_control import atomic as _atomic_mod

# (key, kind, help).  kind: "bool", "int>=0", "num>=0", ("enum", values), "names", or ("sampling", check) for a key
# of the "sampling" block, ("arg", flag) for an engine option kept in "args".
EDITABLE = [
    ("sampling.temperature", ("sampling", "num>=0"),
     "Default temperature for requests that send none (0 = greedy; without it the model card's: 1.0 thinking, 0.7 not)"),
    ("sampling.top_p", ("sampling", "0<x<=1"), "Default top_p for requests that send none"),
    ("sampling.top_k", ("sampling", "1..64"), "Default top_k for requests that send none (1-64)"),
    ("sampling.min_p", ("sampling", "0<=x<=1"), "Default min_p for requests that send none"),
    ("reasoning_budget_tokens", "int>=0", "Cap the thinking of every request at this many tokens (0 or empty: no cap)"),
    ("fit_max_tokens", "bool", "Shorten a max_tokens that does not fit the context (on by default); off: answer 400 like llama.cpp"),
    ("anthropic_thinking", ("enum", ["model", "on_request"]),
     "Anthropic requests that do not ask for thinking: think as the model does (model) or not (on_request)"),
    ("effort_position", ("enum", ["start", "end"]),
     "Where a non-default reasoning effort goes: start (the default) or end (keeps the cache when it changes)"),
    ("slot_cache_mib", "int>=0", "Inkling-2-Mini: MiB of RAM that keep a conversation the engine would overwrite (a title, a summary) and put it back; 0 or empty: off"),
    ("conversation_cache_gb", "num>=0", "Inkling-2-Mini (CUDA): GB of disk that keep conversations across a slot overwrite or an engine restart (default 8; 0: off)"),
    ("aliases", "names", "Other model names the server lists and answers to (comma-separated)"),
    ("idle_unload_s", "num>=0", "Unload the model after this many seconds without requests (0 or empty: never)"),
    ("mtp", "bool", "Draft layer (MTP): off starts the engine without it (about 1 GB less graphics memory, slower words per second); "
                    "empty or on: as installed"),
    ("lazy_load", "bool", "Start without loading the model; the first request loads it (text only)"),
    ("engine_silence_s", "num>=0", "End a request when the engine says nothing for this long (default 300 s, 0 = wait)"),
    ("api_monitor", "bool", "Keep the last 100 requests' prompts and answers in memory for /api-monitor"),
    ("open_browser", "bool", "Open the chat page in the browser when the model is ready"),
    ("start_beep", "bool", "Ring the terminal's bell when the model is ready (the server's own window)"),
    ("vram_reserve_mib", ("arg", "--vram-reserve-mib"),
     "VRAM in MiB the engine leaves free for other programs (engine default 700)"),
]
SPEC = {k: kind for k, kind, _ in EDITABLE}


def _arg(cfg: dict, flag: str):
    a = cfg.get("args") if isinstance(cfg.get("args"), list) else []
    if flag in a[:-1]:
        v = str(a[a.index(flag) + 1])
        return int(v) if v.isdigit() else v
    return None


def value_of(cfg: dict, key: str):
    kind = SPEC[key]
    if isinstance(kind, tuple) and kind[0] == "sampling":
        s = cfg.get("sampling")
        return s.get(key.split(".", 1)[1]) if isinstance(s, dict) else None
    if isinstance(kind, tuple) and kind[0] == "arg":
        return _arg(cfg, kind[1])
    return cfg.get(key)


def view(cfg: dict, path: str | Path) -> dict:
    """GET /config: the editable keys with their values (None: not set, the default applies)."""
    out = []
    for key, kind, help_ in EDITABLE:
        k = kind[0] if isinstance(kind, tuple) else kind
        out.append({"key": key, "value": value_of(cfg, key), "help": help_,
                    "kind": "number" if k in ("sampling", "arg", "int>=0", "num>=0") else k,
                    **({"choices": kind[1]} if k == "enum" else {})})
    return {"file": Path(path).name, "keys": out,
            "note": "Saved to the run config; used from the next start of the model."}


def _number(key, v, whole=False, lo=0.0, hi=None, lo_open=False):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or (whole and v != int(v)) or \
            (v <= lo if lo_open else v < lo) or (hi is not None and v > hi):
        rng = f"{'more than' if lo_open else 'at least'} {lo:g}" + (f" and at most {hi:g}" if hi is not None else "")
        raise ValueError(f"{key}: expected a {'whole ' if whole else ''}number, {rng}, not {v!r}")
    return int(v) if whole else v


def check(key: str, v, cfg: dict):
    """The value to store for `key`, or a ValueError naming what is expected.  None removes the key (its default)."""
    if key not in SPEC:
        raise ValueError(f"{key!r} cannot be changed here (only the keys the Settings view lists)")
    if v is None:
        return None
    kind = SPEC[key]
    k = kind[0] if isinstance(kind, tuple) else kind
    if k == "bool":
        if not isinstance(v, bool):
            raise ValueError(f"{key}: expected true or false, not {v!r}")
        if key == "lazy_load" and v and cfg.get("vision"):
            raise ValueError("lazy_load: lazy loading is text-only, and this model reads images (\"vision\")")
        return v
    if k == "enum":
        if v not in kind[1]:
            raise ValueError(f"{key}: expected one of {', '.join(kind[1])}, not {v!r}")
        return v
    if k == "names":
        if isinstance(v, str):
            v = [x.strip() for x in v.split(",") if x.strip()]
        if not isinstance(v, list) or not all(isinstance(x, str) and x.strip() and len(x) <= 128 for x in v):
            raise ValueError(f"{key}: expected a list of model names, not {v!r}")
        return v or None
    if k == "int>=0":
        return _number(key, v, whole=True)
    if k == "num>=0":
        return _number(key, v)
    if k == "arg":
        return _number(key, v, whole=True)
    rule = kind[1]                                     # a sampling key: the server's own rules
    if rule == "num>=0":
        return float(_number(key, v))
    if rule == "0<x<=1":
        return float(_number(key, v, hi=1, lo_open=True))
    if rule == "0<=x<=1":
        return float(_number(key, v, hi=1))
    return _number(key, v, whole=True, lo=1, hi=64)


MCP_KEYS = ("mcp_servers", "mcpServers")          # both spellings are read (serve/mcp.py, config_mcp)
MCP_MANAGED = ("command", "args", "env", "cwd", "url", "headers")   # what the page's server form owns


def mcp_block(cfg: dict) -> tuple[dict, str | None]:
    """The run config's MCP server block and the key that holds it.  ({}, None) when the config names none -
    servers that came from --mcp-config live in that other file and are not written from here."""
    for k in MCP_KEYS:
        if isinstance(cfg.get(k), dict):
            return cfg[k], k
    return {}, None


def mcp_state(cfg: dict) -> dict:
    """What the config says about every MCP server, INCLUDING the ones it turns off: the hub only ever holds the
    enabled ones, so a disabled server would otherwise leave the page and could never be switched back on.
    {"name": {"disabled": bool, "disabled_tools": [str, ...]}}"""
    block, _ = mcp_block(cfg)
    out = {}
    for name, entry in block.items():
        if not isinstance(entry, dict):
            continue
        out[str(name)] = {"disabled": entry.get("disabled") is True,
                          "disabled_tools": sorted(str(t) for t in (entry.get("disabled_tools") or []))}
    return out


def mcp_entries(cfg: dict) -> dict:
    """What the page's form has to show about each configured server: the command line it would run, or the
    address it would connect to, and the NAMES of its env and header entries - never their values, which are
    usually API keys and are not handed to a page (todo #mcp-server-add, SECURITY.md)."""
    block, _ = mcp_block(cfg)
    out = {}
    for name, entry in block.items():
        if not isinstance(entry, dict):
            continue
        args = entry.get("args")
        out[str(name)] = {
            "transport": "http" if entry.get("url") else "stdio",
            "command": str(entry.get("command") or ""),
            "args": [str(a) for a in args] if isinstance(args, list) else [],
            "url": str(entry.get("url") or ""),
            "cwd": str(entry.get("cwd") or ""),
            "env": sorted(str(k) for k in (entry.get("env") if isinstance(entry.get("env"), dict) else {})),
            "headers": sorted(str(k) for k in (entry.get("headers") if isinstance(entry.get("headers"), dict) else {})),
        }
    return out


def mcp_aliases(cfg: dict) -> dict:
    """What the config says about the tool-name aliases (todo #mcp-tool-alias), as written: {"the name the model
    writes": "the tool it means"}.  {} when the config names none.  Read whole rather than per-server because
    an alias is not part of a server entry: "run_cmd" -> "easyMCP__run_cmd" says nothing about which server
    `easyMCP` is, and one pair can point across two of them.  Which is why serve/test_alias_names.py checks
    every target's prefix against the config's own "mcp_servers" keys: an alias aimed at a server the config
    does not declare repairs nothing."""
    block = cfg.get("mcp_aliases")
    if not isinstance(block, dict):
        return {}
    return {str(a): str(t) for a, t in block.items()}


def set_mcp_aliases(cfg: dict, want) -> tuple[dict, list[str], dict]:
    """The config with its "mcp_aliases" block replaced by `want` ({alias: target}, or None to drop the block);
    -> (the new config, what changed, the block as it will be written).  Everything else in the file is left
    exactly as it is, the same rule as apply() and set_mcp.

    Whole-block rather than one pair at a time, like the "tools" form of set_mcp: the page edits the list in a
    textarea, so a pair it removed has to go, and a diff of pairs would need the page to know which rows it
    touched.  Checked with mcp.check_aliases before anything is written (the ValueError form; alias_problem's
    SystemExit would take the request thread down)."""
    if want is not None and not isinstance(want, dict):
        raise ValueError('send {"mcp_aliases": {"<name the model writes>": "<the tool it means>", ...}}')
    cleaned = {}
    for alias, target in (want or {}).items():
        # stripped, not dropped when empty: an empty name is what the user left out of a line, and the check
        # below is what tells them, rather than the pair vanishing quietly.  The key is checked as it arrived:
        # JSON gives string keys, so anything else is a caller bug, not something to stringify into validity.
        a = alias.strip() if isinstance(alias, str) else alias
        t = target.strip() if isinstance(target, str) else target
        cleaned[a] = t
    mcp_mod.check_aliases(cleaned, "mcp_aliases")
    new = json.loads(json.dumps(cfg))
    had = mcp_aliases(cfg)
    changed: list[str] = []
    for a in sorted(set(had) - set(cleaned)):
        changed.append(f"{a} (removed)")
    for a in sorted(set(cleaned) - set(had)):
        changed.append(f"{a} -> {cleaned[a]} (added)")
    for a in sorted(set(had) & set(cleaned)):
        if had[a] != cleaned[a]:
            changed.append(f"{a} -> {had[a]} is now {cleaned[a]}")
    if cleaned:
        new["mcp_aliases"] = cleaned
    else:
        new.pop("mcp_aliases", None)                    # empty is no block, not an empty one
    return new, changed, cleaned


def _merge_map(name: str, old, sent, what: str) -> dict:
    """env / headers as the form sends them: the map it sends replaces the one in the file, and a value of null
    means keep the value already there - the page is never shown the values (todo #mcp-server-add).  Leaving a
    name out of the map is how a name is removed."""
    had = old if isinstance(old, dict) else {}
    if sent is None:                                      # the form did not touch this map
        return {str(k): v for k, v in had.items()}
    if not isinstance(sent, dict):
        raise ValueError(f'MCP server {name!r}: "{what}" must be an object')
    out = {}
    for k, v in sent.items():
        k = str(k).strip()
        if not k:
            raise ValueError(f'MCP server {name!r}: "{what}" needs a name on every line')
        if v is None:
            if k not in had:
                raise ValueError(f'MCP server {name!r}: "{what}" {k} has no saved value to keep')
            out[k] = had[k]
        elif isinstance(v, str):
            out[k] = v
        else:
            raise ValueError(f'MCP server {name!r}: "{what}" {k} must be text')
    return out


def _entry_change(block: dict, name: str, ch: dict, key: str) -> str | None:
    """Add, change or remove one whole server entry in `block`, in place; the label for what moved, or None when
    it turns out to be a no-op (todo #mcp-server-add).

    The form owns MCP_MANAGED and nothing else: "disabled" and "disabled_tools" - which the switches write - and
    any key Strata does not show are carried over exactly as they were.  A managed key the form leaves out is
    dropped, which is how a server switches from a command to an address.  The entry is checked with
    mcp.check_server before anything is written: that is the ValueError form of the start-up check, because
    _check_server raises SystemExit and that would take the request thread - and with it the server - down."""
    if not name or name != name.strip() or len(name) > 64 or any(c in name for c in "\r\n\t"):
        raise ValueError("an MCP server name must be text, with no line break in it and no spaces at the ends")
    if ch.get("remove") is not None:
        if ch["remove"] is not True:
            raise ValueError(f'MCP server {name!r}: "remove" must be true')
        if not isinstance(block.get(name), dict):
            raise ValueError(f"there is no MCP server {name!r} in {key}")
        block.pop(name)
        return f"{name} (removed)"
    adding = ch.get("add") is not None
    raw = ch.get("add") if adding else ch.get("edit")
    if not isinstance(raw, dict):
        raise ValueError(f"MCP server {name!r}: the entry must be an object")
    old = block.get(name)
    if adding and old is not None:
        raise ValueError(f"there is already an MCP server {name!r} in {key}")
    if not adding and not isinstance(old, dict):
        raise ValueError(f"there is no MCP server {name!r} in {key}")
    old = old if isinstance(old, dict) else {}
    merged = {k: v for k, v in old.items() if k not in MCP_MANAGED}
    for k in ("command", "url", "cwd"):
        v = raw.get(k)
        if v is None or (isinstance(v, str) and not v.strip()):
            continue
        if not isinstance(v, str):
            raise ValueError(f'MCP server {name!r}: "{k}" must be text')
        merged[k] = v.strip()
    if raw.get("args") is not None:
        if not isinstance(raw["args"], list) or not all(isinstance(a, str) for a in raw["args"]):
            raise ValueError(f'MCP server {name!r}: "args" must be a list of text entries')
        args = [a for a in raw["args"] if a.strip()]
        if args:
            merged["args"] = args
    for k in ("env", "headers"):
        m = _merge_map(name, old.get(k), raw.get(k), k)
        if m:
            merged[k] = m
    mcp_mod.check_server(name, merged, key)
    if merged == old:
        return None                                        # an edit that changes nothing is not an error
    block[name] = merged
    return f"{name} ({'added' if adding else 'edited'})"


def set_mcp(cfg: dict, changes: list, known: dict | None = None) -> tuple[dict, list[str]]:
    """Turn one MCP server off/on, or one of its tools off/on, in a copy of the config; every other key stays as
    it is.  A change is {"server": name, "disabled": true} or {"server": name, "tool": tool, "enabled": false},
    or {"server": name, "tools": [the tool names that should be ON]} - the last one is the Monitor writing a
    whole server at once, and it needs `known` ({server: [tool names]}) because the config itself never lists a
    server's tools: the running hub does.  Bad or unknown names raise ValueError and nothing is written - the
    same all-or-nothing rule as apply().  Tool names are the server's own, not the namespaced one the model sees.

    A change can also add, change or remove a whole server: {"server": name, "add": entry} / {"server": name,
    "edit": entry} / {"server": name, "remove": true}, where entry carries the fields the page's form owns -
    command, args, env, cwd, url, headers (see _entry_change).  An env or headers value of null keeps the value
    in the file, because the page is never shown the values (todo #mcp-server-add)."""
    if not isinstance(changes, list) or not changes:
        raise ValueError('send {"mcp": [{"server": "<name>", "disabled": true}, ...]}')
    _, key = mcp_block(cfg)
    adding = any(isinstance(ch, dict) and ch.get("add") is not None for ch in changes)
    if key is None and not adding:
        raise ValueError("this run config names no MCP servers (a --mcp-config file is not written from here)")
    new = json.loads(json.dumps(cfg))
    if key is None:                    # the first server this config will have: the documented spelling wins
        key = MCP_KEYS[0]
        new[key] = {}
    block = new[key]
    changed: list[str] = []
    for ch in changes:
        if not isinstance(ch, dict):
            raise ValueError("each MCP change must be an object")
        # a change that names nothing to change is a bug in the caller, not a no-op: catch it before the file write
        if not any(k in ch for k in ("disabled", "tool", "tools", "add", "edit", "remove")):
            raise ValueError('an MCP change must carry "disabled", "tool", "tools", "add", "edit" or "remove"')
        name = str(ch.get("server") or "")
        if any(k in ch for k in ("add", "edit", "remove")):
            label = _entry_change(block, name, ch, key)
            if label:
                changed.append(label)
            continue
        entry = block.get(name)
        if not isinstance(entry, dict):
            raise ValueError(f"there is no MCP server {name!r} in {key}")
        if "disabled" in ch:
            if not isinstance(ch["disabled"], bool):
                raise ValueError(f"MCP server {name!r}: \"disabled\" must be true or false")
            want = ch["disabled"]
            if (entry.get("disabled") is True) != want:
                entry["disabled"] = want
                changed.append(f"{name} ({'off' if want else 'on'})")
        if ch.get("tool") is not None:
            tool = str(ch["tool"])
            if not isinstance(ch.get("enabled", True), bool):
                raise ValueError(f"MCP tool {name}__{tool}: \"enabled\" must be true or false")
            was = {str(t) for t in (entry.get("disabled_tools") or [])}
            off = set(was)
            if ch.get("enabled", True):
                off.discard(tool)
            else:
                off.add(tool)
            if off != was:
                if off:
                    entry["disabled_tools"] = sorted(off)
                else:
                    entry.pop("disabled_tools", None)
                changed.append(f"{name}__{tool} ({'off' if tool in off else 'on'})")
        if ch.get("tools") is not None:
            # the whole server at once: everything the hub says it offers, minus what should be on, is off
            if not isinstance(ch["tools"], list) or not all(isinstance(x, str) and x.strip() for x in ch["tools"]):
                raise ValueError(f'MCP server {name!r}: "tools" must be a list of tool names')
            all_names = {str(x) for x in ((known or {}).get(name) or [])}
            if not all_names:
                raise ValueError(f"MCP server {name!r}: its tools are not known until it has started")
            want = {str(x) for x in ch["tools"]}
            off = all_names - want
            was = {str(x) for x in (entry.get("disabled_tools") or [])}
            if off != was:
                if off:
                    entry["disabled_tools"] = sorted(off)
                else:
                    entry.pop("disabled_tools", None)
                changed.append(f"{name} ({len(all_names & want)} of {len(all_names)} tools on)")
    # a change that turns out to be a no-op is not an error: the two views of these switches redraw from the
    # answer, and a UI that says "already set to that" behaves better than one that gets a 400 for a click
    return new, changed


def apply(cfg: dict, changes: dict) -> tuple[dict, list[str]]:
    """The config with `changes` ({key: value or None}) made, and the keys that changed.  Every value is checked
    first, so a request with one bad value changes nothing (ValueError)."""
    if not isinstance(changes, dict) or not changes:
        raise ValueError('send {"set": {"<key>": <value or null>, ...}}')
    checked = {k: check(k, v, cfg) for k, v in changes.items()}
    new = json.loads(json.dumps(cfg))                  # a deep copy: the caller's dict is left alone
    changed = []
    for key, v in checked.items():
        if value_of(new, key) == v:
            continue
        kind = SPEC[key]
        if isinstance(kind, tuple) and kind[0] == "sampling":
            s = dict(new.get("sampling") or {}) if isinstance(new.get("sampling"), dict) else {}
            sub = key.split(".", 1)[1]
            if v is None:
                s.pop(sub, None)
            else:
                s[sub] = v
            if s:
                new["sampling"] = s
            else:
                new.pop("sampling", None)
        elif isinstance(kind, tuple) and kind[0] == "arg":
            a = list(new.get("args") or [])
            flag = kind[1]
            if flag in a[:-1]:
                i = a.index(flag)
                if v is None:
                    del a[i:i + 2]
                else:
                    a[i + 1] = str(v)
            elif v is not None:
                a += [flag, str(v)]
            new["args"] = a
            mine = user_args.set_flag(user_args.capture(new), flag, v)   # a value set here is the person's: it survives setup and the app
            if mine:
                new[user_args.USER_KEY] = mine
            else:
                new.pop(user_args.USER_KEY, None)
            if user_args.WRITTEN_KEY in new:
                new[user_args.WRITTEN_KEY] = list(a)
        elif v is None:
            new.pop(key, None)
        else:
            new[key] = v
        changed.append(key)
    return new, changed


def save(path: str | Path, cfg: dict) -> Path:
    """The config written whole (a temporary file moved over the old one), the earlier one kept as <name>.bak."""
    path = Path(path)
    bak = path.with_name(path.name + ".bak")
    shutil.copyfile(path, bak)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(cfg, indent=1), encoding="utf-8")
    _atomic_mod.replace(tmp, path)
    return bak


def load(path: str | Path) -> dict:
    cfg = json.loads(Path(path).read_text(encoding="utf-8-sig"))
    if not isinstance(cfg, dict):
        raise ValueError(f"{Path(path).name} is not a JSON object")
    return cfg
