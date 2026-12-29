"""Native Windows SMB directory-lease regression, using a disposable UNC folder.

Pass a test folder on a share that is already connected. Creates an exclusive
random child, never enumerates the supplied parent, and retains synthetic files.
No credentials or machine settings are required. Use stdout for JSONL results.
"""
import argparse
import ctypes as c
from ctypes import wintypes as w
import hashlib
import json
import os
from pathlib import Path
import secrets
import time
import unicodedata as ud

if os.name != 'nt':
    raise SystemExit('Run with Python 3 on a Windows SMB client')

kernel = c.WinDLL('kernel32', use_last_error=True)
create = kernel.CreateFileW
create.argtypes = [w.LPCWSTR, w.DWORD, w.DWORD, w.LPVOID, w.DWORD, w.DWORD, w.HANDLE]
create.restype = w.HANDLE
close = kernel.CloseHandle
close.argtypes = [w.HANDLE]
close.restype = w.BOOL
find = kernel.FindFirstFileW
find.argtypes = [w.LPCWSTR, c.POINTER(w.WIN32_FIND_DATAW)]
find.restype = w.HANDLE
end_find = kernel.FindClose
end_find.argtypes = [w.HANDLE]
end_find.restype = w.BOOL
invalid = w.HANDLE(-1).value


def emit(**fields):
    print(json.dumps(fields, ensure_ascii=True), flush=True)


def probe(path, *, search=False):
    # Never stat/read the requested alias before the lookup under test.
    data = w.WIN32_FIND_DATAW()
    args = (str(path), c.byref(data)) if search else (
        str(path), 0x80000000, 7, None, 3, 128, None)
    api, finish = (find, end_find) if search else (create, close)
    start = time.time_ns()
    c.set_last_error(0x5a5a)
    handle = api(*args)
    error = c.get_last_error()
    stop = time.time_ns()
    success = handle != invalid
    if success:
        c.set_last_error(0x5a5a)
        raw = finish(handle)
        close_error = c.get_last_error()
        if not raw:
            raise c.WinError(close_error)
    return dict(api=api.__name__, utc_ns=start, end_ns=stop, api_success=success,
                winerror=None if success else error, last_error_raw=error)


def sample(folder, name, form, group):
    folder.mkdir()
    src = folder / ud.normalize(form, name)
    alt = folder / ud.normalize('NFD' if form == 'NFC' else 'NFC', name)
    old, new = os.urandom(1024), os.urandom(1500)
    with src.open('xb') as f:
        f.write(old)
    initial = None if group == 'A' else os.listdir(folder)
    exact = [probe(p, search=True) for p in (src, alt)] if group == 'C' else []
    opened = probe(alt)
    # Only the owned original is deleted. Never overwrite an existing alias.
    src.unlink()
    with alt.open('xb') as f:
        f.write(new)
    final = os.listdir(folder)
    actual = alt.read_bytes()
    # Win32 search can filter wildcard listings locally. Score it separately.
    ok = (opened['api_success'] and (not exact or exact[0]['api_success'])
          and (initial is None or initial == [src.name])
          and final == [alt.name] and actual == new)
    emit(group=group, form=form, path=str(src), dst=str(alt), initial=initial,
         search=exact, lookup=opened, final=final, matches=actual == new,
         sha256=hashlib.sha256(actual).hexdigest(), ok=ok)
    return ok


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('parent', type=Path)
    args = parser.parse_args()
    if not args.parent.drive.startswith('\\\\') or '..' in args.parent.parts:
        parser.error('pass an existing, dedicated UNC test folder')
    root = args.parent / ('alias-' + secrets.token_hex(8))
    root.mkdir()
    emit(root=str(root))
    failures = 0
    for i in range(10):
        form = 'NFC' if i % 2 == 0 else 'NFD'
        for group in ('ABC' if i % 2 == 0 else 'CBA'):
            folder = root / (group + str(i))
            try:
                failures += not sample(folder, 'Photo-Café-Å.txt', form, group)
            except OSError as exc:
                emit(path=str(folder), group=group, ok=False,
                     winerror=exc.winerror, errno=exc.errno)
                failures += 1
    emit(failed=failures, total=30)
    return int(failures != 0)


if __name__ == '__main__':
    raise SystemExit(main())
