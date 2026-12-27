"""Read-only namespace check. Run on quiescent, trusted roots before SMB admission."""
import argparse
from contextlib import ExitStack, contextmanager
import json
import os
from pathlib import Path
import stat
import struct
import unicodedata
import zlib
import sys


class NamespaceConflict(ValueError):
    pass


@contextmanager
def directory(path, parent=None):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        if parent is not None and os.fstat(fd).st_dev != os.fstat(parent).st_dev:
            raise NamespaceConflict("nested mount")
        yield fd
    finally:
        os.close(fd)


def inspect_tree(roots, depth=0):
    if depth > 64:
        raise NamespaceConflict("depth limit")
    names = {}
    for root in roots:
        with os.scandir(root) as entries:
            for entry in entries:
                name = entry.name
                name.encode("utf-8", "strict")
                key = unicodedata.normalize("NFC", name).casefold()
                if key.startswith(".tierfs-"):
                    raise NamespaceConflict("reserved path or orphan staging file")
                s = entry.stat(follow_symlinks=False)
                folder = stat.S_ISDIR(s.st_mode)
                if not folder and (not stat.S_ISREG(s.st_mode) or s.st_nlink != 1):
                    raise NamespaceConflict("unsupported file or link")
                if key in names:
                    prior, parents = names[key]
                    if prior != name or parents is None or not folder:
                        raise NamespaceConflict("ambiguous names across or within layers")
                    parents.append(root)
                else:
                    names[key] = (name, [root] if folder else None)
    count = len(names)
    for name, parents in names.values():
        if parents:
            with ExitStack() as stack:
                count += inspect_tree([stack.enter_context(directory(name, p)) for p in parents], depth + 1)
    return count


def pending(state):
    issues = []
    for item in state.iterdir():
        if item.name.startswith('incomplete-'):
            issues.append("incomplete write")
        if item.name in ('rename','publish','replace'):
            s = item.lstat()
            if not stat.S_ISREG(s.st_mode) or s.st_nlink != 1 or not 8 < s.st_size < 16384:
                raise ValueError("invalid journal")
            raw = item.read_bytes()
            magic, crc = struct.unpack("=II",raw[-8:])
            if magic != 0x54463432 or crc != zlib.crc32(raw[:-8]):
                raise ValueError("damaged journal")
            issues.append(item.name + " replay required")
    return issues


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("roots", nargs="+", type=Path)
    parser.add_argument("--state", type=Path)
    args = parser.parse_args()
    try:
        if args.state and (issues := pending(args.state)):
            raise ValueError(", ".join(sorted(set(issues))))
        with ExitStack() as stack:
            print(json.dumps(dict(entries=inspect_tree([stack.enter_context(directory(r)) for r in args.roots]))))
    except (NamespaceConflict,UnicodeError) as error:
        print(str(error),file=sys.stderr)
        raise SystemExit(42)
    except (ValueError, OSError) as error:
        raise SystemExit(str(error))
