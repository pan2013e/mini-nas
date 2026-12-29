"""Exercise Unicode names on a disposable, already mounted test directory.

Each run creates a new subtree. No retries, cleanup, existing-file replacement
or recursive traversal. Keep the JSONL and failing examples for comparison.
"""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
import secrets
import time
import unicodedata


def put(path, data):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o666)
    try:
        if os.write(fd, data) != len(data):
            raise OSError(5, 'short write')
        os.fsync(fd)
    finally:
        os.close(fd)


def open_only(path):
    os.close(os.open(path, os.O_RDONLY))


def read(path):
    with open(path, 'rb') as f:
        return f.read(4096)


def spelling(name):
    return dict(text=name, utf8=name.encode().hex(),
                points=['U+%04X' % ord(c) for c in name])


def sample(root, group, index, listed_control):
    directory = os.path.join(root, '%s-%03d-%s' % (group, index, secrets.token_hex(4)))
    forms = [unicodedata.normalize(f, 'Photo-Café-Å.txt') for f in ('NFC', 'NFD')]
    src, dst = forms if index % 2 == 0 else reversed(forms)
    a, b = os.path.join(directory, src), os.path.join(directory, dst)
    old, new = secrets.token_bytes(40), secrets.token_bytes(40)
    steps = {}

    def step(key, fn, *args):
        t = time.time_ns()
        start = time.perf_counter_ns()
        try:
            value = fn(*args)
            code = 0
        except OSError as exc:
            code = exc.errno or -1
            value = None
        end = time.perf_counter_ns()
        steps[key] = dict(ns=t, us=(end-start)/1000, errno=code)
        if isinstance(value, list):
            steps[key]['names'] = value
        return value

    step('mkdir', os.mkdir, directory)
    if not steps['mkdir']['errno']:
        step('create', put, a, old)
    if 'create' in steps and not steps['create']['errno']:
        initial = step('list', os.listdir, directory) if group != 'A' else []
        if group == 'C':
            step('stat_src', os.stat, a)
            step('stat_alt', os.stat, b)
        step('open', open_only, b)
        # Optional independent control. Do not perform a second unlink on
        # error. Never select an arbitrary entry or normalize a delete target.
        choices = [n for n in initial or [] if n in forms]
        if not listed_control or len(choices) == 1:
            target = choices[0] if listed_control else src
            step('unlink', os.unlink, os.path.join(directory, target))
            steps['unlink_name'] = target
            if not steps['unlink']['errno']:
                step('recreate', put, b, new)
        entries = step('final_list', os.listdir, directory)
        recreated = 'recreate' in steps and not steps['recreate']['errno']
        if recreated:
            steps['content_match'] = step('read_new', read, b) == new
        visible = [n for n in entries or [] if n in forms]
        if len(visible) == 1:
            steps['one_entry'] = len(entries) == 1
            steps['exact_dst'] = visible[0] == dst
            sidecar = '._' + visible[0]
            if sorted(entries) == sorted([visible[0], sidecar]):
                raw = step('read_sidecar', read, os.path.join(directory, sidecar))
                steps['appledouble_header'] = bool(raw and raw.startswith(bytes.fromhex('0005160700020000')))
            body = step('read_visible', read, os.path.join(directory, visible[0]))
            steps['visible_match'] = body == (new if recreated else old)
        steps['verified'] = bool(recreated and steps.get('content_match')
                                 and steps.get('visible_match')
                                 and (steps.get('one_entry') or steps.get('appledouble_header')))
        if steps.get('unlink', {}).get('errno'):
            steps['old_match'] = step('read_original', read, a) == old

    # Postpone formatting until after all measured filesystem calls.
    ok = bool(steps.get('verified'))
    for v in steps.values():
        if isinstance(v, dict):
            if v['errno']:
                ok = False
            v['utc'] = datetime.fromtimestamp(v['ns']/1e9, timezone.utc).isoformat(timespec='microseconds')
            if 'names' in v:
                v['names'] = [spelling(n) for n in v['names']]
    return dict(group=group, index=index, path=directory, direction=('NFC', 'NFD')[index % 2],
                src=spelling(src), dst=spelling(dst), listed_control=listed_control,
                original_sha256=hashlib.sha256(old).hexdigest(),
                new_sha256=hashlib.sha256(new).hexdigest(), steps=steps, ok=ok)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('root', help='existing isolated test folder')
    parser.add_argument('--count', type=int, default=30, help='samples per direction per group')
    parser.add_argument('--groups', default='ABC', choices=['A', 'B', 'C', 'ABC'])
    parser.add_argument('--listed-control', action='store_true',
                        help='separate B/C control using the single enumerated owner spelling')
    args = parser.parse_args()
    if args.count < 1 or args.count > 1000:
        parser.error('count must be in 1..1000')
    if args.listed_control and 'A' in args.groups:
        parser.error('select B or C for the listed control')
    root = os.path.join(os.path.abspath(args.root), 'smb-unicode-' + secrets.token_hex(8))
    os.mkdir(root)
    failed = 0
    for group in args.groups:
        for i in range(2 * args.count):
            row = sample(root, group, i, args.listed_control)
            print(json.dumps(row, ensure_ascii=False), flush=True)
            failed += int(not row['ok'])
    return int(bool(failed))


if __name__ == '__main__':
    raise SystemExit(main())
