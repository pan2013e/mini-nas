"""Local administrator only. Run inside the SMB container, never over HTTP."""
import argparse
from datetime import datetime, timezone
from pathlib import Path
import hashlib
import json
import os
import re
import secrets
import time

cfg=Path('/run/samba/save-window')
log=Path('/run/samba/save-events')


def arm(share,folder):
    if share not in json.loads(Path('/run/samba/published.json').read_text()):
        raise ValueError('share not published')
    view='/run/samba/tier-'+hashlib.sha256(share.encode()).hexdigest()
    if ' '+view+' fuse.tierfs ' not in Path('/proc/mounts').read_text():
        raise ValueError('not an active TierFS view')
    if not re.fullmatch(r'[A-Za-z0-9_-]{1,48}',folder):
        raise ValueError('expected a single ASCII test directory')
    if cfg.exists() or log.exists():
        raise ValueError('existing trace: export then clear first')
    root=folder+'/verify-'+secrets.token_hex(8)
    expires=int(time.time())+86400
    fd=os.open(log,os.O_WRONLY|os.O_NOFOLLOW|os.O_CREAT|os.O_EXCL,0o600)
    try:
        os.fchown(fd,0,100)
        os.fchmod(fd,0o660)
    finally:os.close(fd)
    temp=cfg.with_suffix('.new')
    temp.write_text(f'{view} {root} {expires}\n')
    temp.chmod(0o644)
    temp.replace(cfg)
    print(root,datetime.fromtimestamp(expires,timezone.utc).isoformat())


def report():
    def path(s):
        return bytes.fromhex(s).decode('utf-8','replace') if s!='-' else ''
    for raw in log.read_bytes().splitlines():
        try:
            ts,pid,op,mid,fnum,access,sharing,request,grant,flags,status,src,dst=raw.decode('ascii').split()
            print(json.dumps(dict(utc_us=int(ts),pid=int(pid),op=op,mid=int(mid),handle=int(fnum),
                access=access,sharing=sharing,requested=int(request,16),granted=int(grant,16),
                flags=flags,status=status,path=path(src),dest=path(dst)),ensure_ascii=False))
        except ValueError:
            print(json.dumps(dict(incomplete=True)))


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action',choices=['arm','report','clear'])
    parser.add_argument('--share')
    parser.add_argument('--folder',default='Windows-Test')
    args=parser.parse_args()
    if args.action=='arm':arm(args.share,args.folder)
    if args.action=='report':report()
    if args.action=='clear':
        cfg.unlink(missing_ok=True)
        log.unlink(missing_ok=True)
