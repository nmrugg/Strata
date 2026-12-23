#!/usr/bin/env python3
"""Run serve's test modules in parallel, and say which ones are slow.

`python -m unittest discover -s serve -p 'test_*.py' -t .` takes ~16 minutes for 2,983 tests on a 24-core
box, because it runs one test after another in one process.  This runs one MODULE per worker: a module is the
natural unit here (each is self-contained, most start their own servers on OS-assigned ports, and the global
state that leaks between tests - HOSTS caches, config homes, the engine singleton - is per process), so a
worker per module keeps the isolation the serial run had while using the cores.

    terminal/tools/ptest.py                  # everything, 8 workers
    terminal/tools/ptest.py -j 16            # more workers (watch for port and RAM contention)
    terminal/tools/ptest.py web runconfig    # only modules whose name matches a substring
    terminal/tools/ptest.py --serial         # one worker: the old behaviour, for when a failure needs reproducing
    terminal/tools/ptest.py -x               # stop after the first failing module

Exit 0 if nothing failed.  Output is one line per module plus a summary; the slowest modules are called out,
because "the suite is slow" is usually a handful of modules, not all of them.

CAVEAT: a parallel run can produce contention flakes that the serial run does not - the e2e modules start real
server subprocesses, and this box has live engines on 8095 and 8099.  Observed at -j 12: serve.test_qwen4_serve_e2e
and serve.test_hy4_serve_e2e both fail in the sweep and pass 28/28 and 14/14 run alone.  So: trust the parallel
run to find failures, but re-run any NON-web failure on its own before treating it as real.  (The serial run
stays available with --serial for exactly this.)  A real bug in this family was found that way and fixed: those
tests were reading this machine's components folder instead of pinning the engine they reason about.
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import re
import subprocess
import sys
import time
from pathlib import Path

TERMINAL = Path(__file__).resolve().parents[1]          # .../terminal  (this file lives in terminal/tools/)
PY = sys.executable


def modules() -> list[str]:
    return sorted(f"serve.{p.stem}" for p in (TERMINAL / "serve").glob("test_*.py"))


def run_one(mod: str) -> tuple[str, float, int, list[str]]:
    t0 = time.time()
    r = subprocess.run([PY, "-m", "unittest", mod], cwd=TERMINAL, capture_output=True, text=True)
    out = (r.stdout or "") + (r.stderr or "")
    # A module that raises unittest.SkipTest at import (five of them need pytest, which is not installed here)
    # is SKIPPED under `discover`, which is how the serial run counted them.  Named explicitly, unittest calls
    # it a loader ERROR instead - so classify it here rather than report five failures that are not failures.
    if re.search(r"^unittest\.case\.SkipTest|SkipTest\(", out, re.M):
        return mod, time.time() - t0, 0, []
    # a module whose tests are all pytest fixtures/parametrize has nothing for unittest to collect: it exits
    # non-zero on "NO TESTS RAN", which is not a failure either
    if "NO TESTS RAN" in out:
        return mod, time.time() - t0, 0, []
    ids = re.findall(r"^(?:FAIL|ERROR): (\S+)", out, re.M)
    return mod, time.time() - t0, r.returncode, ids


def main() -> int:
    ap = argparse.ArgumentParser(description="parallel test runner for serve/")
    ap.add_argument("pattern", nargs="*", help="keep modules whose name contains any of these")
    ap.add_argument("-j", type=int, default=8, help="worker processes (default 8)")
    ap.add_argument("--serial", action="store_true", help="one worker, the old behaviour")
    ap.add_argument("-x", action="store_true", help="stop after the first failing module")
    ap.add_argument("--slow", type=int, default=12, help="list the N slowest modules (default 12)")
    a = ap.parse_args()

    mods = modules()
    if a.pattern:
        mods = [m for m in mods if any(p in m for p in a.pattern)]
    if not mods:
        print("no modules matched", file=sys.stderr)
        return 2
    workers = 1 if a.serial else a.j
    print(f"{len(mods)} modules, {workers} workers")

    bad, done, t0, times = [], 0, time.time(), []
    with cf.ThreadPoolExecutor(max_workers=workers) as ex:      # threads drive subprocesses: the work is external
        futs = [ex.submit(run_one, m) for m in mods]
        for fu in cf.as_completed(futs):                        # print as they finish, not in submission order:
            mod, secs, rc, ids = fu.result()                    # a slow first module would hide the rest
            done += 1
            times.append((secs, mod))
            flag = "ok  " if rc == 0 else "FAIL"
            print(f"[{done:>3}/{len(mods)}] {flag} {secs:6.1f}s  {mod}"
                  + (f"   {len(ids)} failing: {'; '.join(ids[:4])}{' ...' if len(ids) > 4 else ''}" if ids else ""),
                  flush=True)
            if rc != 0:
                bad.append((mod, ids))
                if a.x:
                    break
    wall = time.time() - t0

    failing = sum(len(i) for _, i in bad)
    print(f"\n{len(mods)} modules in {wall:.0f}s wall ({workers} workers): "
          f"{len(bad)} module(s) failing, {failing} test(s)")
    for mod, ids in bad:
        print(f"  {mod}: {', '.join(ids)}")
    serial = sum(s for s, _ in times)
    times.sort(reverse=True)
    print(f"\nsum of module times {serial:.0f}s; the slow end (where the wall time actually comes from):")
    for secs, mod in times[:a.slow]:
        print(f"  {secs:6.1f}s  {mod}")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
