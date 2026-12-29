"""Measure serial, flushed small files on a disposable, already mounted share.

Creates a private random subtree. No remount, credentials, recursive cleanup
or retry. Retains the seed data and failures for independent verification.
"""
import argparse
import json
import math
import os
from pathlib import Path
import secrets
import statistics
import time


def put(path, data):
    with path.open("xb") as out:
        if out.write(data) != len(data):
            raise OSError("short write")
        out.flush()
        os.fsync(out.fileno())


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def measure(label, action, count, width):
    elapsed = []
    for i in range(count):
        t = time.perf_counter_ns()
        action(i)
        elapsed.append((time.perf_counter_ns() - t) / 1e6)
    elapsed.sort()
    print(json.dumps(dict(
        directories=width, operation=label, count=count,
        ops=round(1000 / statistics.mean(elapsed), 1),
        p50_ms=round(statistics.median(elapsed), 3),
        p95_ms=round(elapsed[math.ceil(count * .95) - 1], 3),
    )), flush=True)


def trial(folders, count, expected):
    width = len(folders)
    token = secrets.token_hex(6)
    items = [folders[i % width] / f"资料-{token}-{i}.bin" for i in range(count)]
    renamed = [p.with_suffix(".saved") for p in items]
    values = [secrets.token_bytes(4096) for _ in items]

    def listing(i):
        names = os.listdir(folders[i % width])
        seeds = [n for n in names if n.startswith("seed-")]
        require(len(seeds) == len(expected) and set(seeds) == expected, "directory mismatch")

    def missing(i):
        try:
            (items[i].parent / f"missing-{token}-{i}").stat()
        except FileNotFoundError:
            return
        raise RuntimeError("unexpected name")

    def read(i):
        require(renamed[i].read_bytes() == values[i], "wrong contents")

    measure("list", listing, 4 * width, width)
    measure("missing", missing, count, width)
    measure("write-flush-close", lambda i: put(items[i], values[i]), count, width)
    measure("rename", lambda i: items[i].rename(renamed[i]), count, width)
    measure("read-verify", read, count, width)
    for i, folder in enumerate(folders):
        names = os.listdir(folder)
        actual = [n for n in names if n.startswith("资料-")]
        require(len(actual) == len(renamed[i::width]) and
                set(actual) == {p.name for p in renamed[i::width]}, "unexpected name after rename")
    measure("unlink", lambda i: renamed[i].unlink(), count, width)
    for i, folder in enumerate(folders):
        listing(i)
        require(not any(n.startswith("资料-") for n in os.listdir(folder)), "stale file")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("parent", type=Path)
    parser.add_argument("--seed", type=int, default=100, help="starter files per directory")
    parser.add_argument("--count", type=int, default=80)
    parser.add_argument("--mixed-first", action="store_true")
    args = parser.parse_args()
    if not 0 <= args.seed <= 10000 or not 4 <= args.count <= 1000:
        parser.error("seed must be in 0..10000 and count in 4..1000")
    root = args.parent / ("small-" + secrets.token_hex(10))
    root.mkdir()
    print(json.dumps(dict(folder=root.name, seed=args.seed)), flush=True)
    folders = [root / f"d{i}" for i in range(4)]
    expected = {f"seed-{i:05d}.dat" for i in range(args.seed)}
    for folder in folders:
        folder.mkdir()
        for name in sorted(expected):
            put(folder / name, b"seed")
    for width in ((4, 1) if args.mixed_first else (1, 4)):
        trial(folders[:width], args.count, expected)


if __name__ == "__main__":
    main()
