#!/usr/bin/env python3
"""Install a locally built strata-q4-lite as an engine COMPONENT, so Strata stops treating it as unvetted.

Why this exists: qwen4_kind gates --vision (and the other new flags) on
qwen4_family.vision_ready(), which asks strata_control for the version of the INSTALLED q4_lite component.  A
build tree like engine/build-q4lite/ is not a component, so the answer is "unknown", and the safe answer for
an unknown engine is the released one: no --vision, because a build that does not know the flag exits 2 and
takes the whole start down with it.  The result is a config that asks for pictures and an engine that supports
them, with the flag silently withheld and the model loading text-only.

This does not override that gate.  It makes the fact true: the binary is placed where the gate looks, with the
manifest strata_control validates (schema 2, id/name/shape matching, build_id, per-file sha256 and size,
entrypoint inside the file list, archs for a CUDA engine), and marked "local": true because it is an unsigned
build of this tree rather than a downloaded package.

    terminal/tools/install-q4lite-component.py [path-to-strata-q4-lite]
    terminal/tools/install-q4lite-component.py --remove

Then `strata components` / doctor should list it, and a qwen4 start keeps --vision.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path

TERMINAL = Path(__file__).resolve().parents[1]          # .../terminal  (this file lives in terminal/tools/)
sys.path.insert(0, str(TERMINAL))

from strata_control import engine_component as ec, qwen4_family as qf, shape_engine as se  # noqa: E402

SHAPE = "q4_lite"
CID = se.component_id(SHAPE)          # strata-q4-lite
DEFAULT_EXE = TERMINAL.parent / "engine" / "build-q4lite" / "strata-q4-lite"
PLATFORM = "linux-x86_64"
BACKEND = "cuda"
ARCHS = ["sm_86"]                     # every engine build on this box is sm_86 (port/HANDOFF.md)


def version_of(exe: Path) -> str:
    """`strata-q4-lite --version` -> `strata-q4-lite 0.1.75.2`.  Not --help: that segfaults on these builds."""
    out = subprocess.run([str(exe), "--version"], capture_output=True, text=True, timeout=60).stdout
    for word in out.split():
        if word[:1].isdigit() and "." in word:
            return word
    raise SystemExit(f"{exe} did not report a version: {out.strip()!r}")


def features_of(exe: Path) -> dict:
    out = subprocess.run([str(exe), "--features"], capture_output=True, text=True, timeout=60).stdout
    for line in out.splitlines():
        if line.startswith("features "):
            return dict(p.split("=", 1) for p in line.split()[1:] if "=" in p)
    return {}


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main() -> int:
    ap = argparse.ArgumentParser(description="install the local q4-lite build as a Strata engine component")
    ap.add_argument("exe", nargs="?", default=str(DEFAULT_EXE))
    ap.add_argument("--remove", action="store_true", help="remove the component installed from this build")
    a = ap.parse_args()

    dest_root = se.root(SHAPE) / "engine"
    if a.remove:
        if not dest_root.is_dir():
            print(f"nothing to remove: {dest_root} does not exist")
            return 0
        for folder in sorted(p for p in dest_root.iterdir() if p.is_dir()):
            shutil.rmtree(folder)
            print(f"removed {folder}")
        return 0

    exe = Path(a.exe)
    if not exe.is_file():
        raise SystemExit(f"no such build: {exe}")

    version = version_of(exe)
    feats = features_of(exe)
    print(f"{exe}\n  version  {version}\n  features {feats or '(the engine does not answer --features)'}")
    if feats.get("vision") != "1":
        print("  NOTE: this build reports no vision=1, so --vision would still be withheld by the engine's own answer.")

    folder = dest_root / f"{CID}-{version}-{PLATFORM}-{BACKEND}"
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / exe.name
    shutil.copy2(exe, target)
    target.chmod(0o755)

    manifest = {
        "schema_version": 2,
        "id": CID, "name": CID, "shape": SHAPE,
        "version": version, "platform": PLATFORM, "backend": BACKEND,
        "build_id": f"local-{version}-{sha256(target)[:12]}",
        "entrypoint": exe.name,
        "files": [{"path": exe.name, "sha256": sha256(target), "bytes": target.stat().st_size}],
        "archs": ARCHS,
        "min_driver": {},
        "signature": None,
        "local": True,                       # an unsigned build of this tree, not a downloaded package
        "notes": "installed by terminal/tools/install-q4lite-component.py from " + str(exe),
    }
    (folder / ec.MANIFEST).write_text(json.dumps(manifest, indent=1) + "\n", encoding="utf-8")

    read = ec.read_manifest(folder, CID)     # the same validator the start path uses
    print(f"\ninstalled: {folder}\n  read back: version={read.version} backend={read.backend} "
          f"archs={list(read.archs)} local={read.local}")
    print(f"  newest installed q4_lite: {se.newest_version(SHAPE)}")
    for feature in ("vision", "parallel", "mtp", "ram_reserve", "context_1m"):
        print(f"  engine_has({feature!r}) now: {qf.engine_has(feature)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
