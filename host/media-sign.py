#!/usr/bin/env python3
"""Local, per-Mac code identity. No system trust changes or TCC edits."""
from pathlib import Path
import os, secrets, subprocess as sp, sys, tempfile, shlex, re, fcntl, shutil

os.umask(0o077)
root=Path.home()/"Library/Application Support/Mini NAS/Signing"
chain=root/"Media.keychain-db"
password=root/"unlock"
pin=root/"certificate"
def run(*args,**kw):
    return sp.run(list(map(str,args)),check=True,**kw)
def listing():
    return shlex.split(sp.check_output(["/usr/bin/security","list-keychains","-d","user"],text=True))
def secure(*args):
    # Interactive mode keeps the secret off the command line and out of logs.
    if any(any(ch in str(arg) for ch in '"\r\n\\') for arg in args):
        raise ValueError("Unsupported keychain path")
    cmd=" ".join('"'+str(arg)+'"' for arg in args)
    p=sp.run(["/usr/bin/security","-i"],input=cmd+"\n",text=True,capture_output=True)
    if p.returncode: raise RuntimeError("Keychain operation failed: "+args[0])
def init():
    if any(x.exists() for x in (chain,password,pin)):
        raise SystemExit("Signing identity already exists. Refusing to replace it.")
    token=secrets.token_hex(32)
    with tempfile.TemporaryDirectory() as d:
        pair=Path(d)/"identity.p12"
        ssl=shutil.which("openssl")
        run(ssl,"req","-x509","-newkey","rsa:3072","-nodes","-subj","/CN=Mini NAS Media Local "+secrets.token_hex(5),
            "-days","3650","-addext","basicConstraints=critical,CA:FALSE","-addext","keyUsage=critical,digitalSignature",
            "-addext","extendedKeyUsage=critical,codeSigning","-keyout","key","-out","cert",cwd=d,stderr=sp.DEVNULL)
        run(ssl,"pkcs12","-export","-keypbe","PBE-SHA1-3DES","-certpbe","PBE-SHA1-3DES","-macalg","sha1",
            "-inkey","key","-in","cert","-out",pair,"-passout","stdin",input=token+"\n",text=True,cwd=d)
        password.write_text(token)
        try:
            secure("create-keychain","-p",token,chain)
            secure("import",pair,"-f","pkcs12","-k",chain,"-x","-T","/usr/bin/codesign","-P",token)
            secure("set-key-partition-list","-S","apple-tool:,apple:,codesign:","-s","-k",token,chain)
            result=sp.check_output(["security","find-identity","-p","codesigning",chain],text=True)
            identity=re.findall(r'[A-F0-9]{40}(?= "Mini NAS Media Local )',result)
            if len(set(identity))!=1: raise RuntimeError("No unique code signing identity")
            pin.write_text(identity[0])
            print("Local signing identity created")
        finally:
            if str(chain) in listing():
                run("security","list-keychains","-d","user","-s",*[c for c in listing() if c!=str(chain)])
def sign(app):
    fingerprint=pin.read_text().strip()
    if not re.fullmatch(r'[A-F0-9]{40}',fingerprint):raise ValueError("Invalid certificate fingerprint")
    secure("unlock-keychain","-p",password.read_text(),chain)
    isInput=app.name=="Mini NAS Input.app"
    ident="dev.local.mininas.input" if isInput else "dev.local.mininas.media"
    for target in ((app,) if isInput else (app/"Contents/MacOS/rtc",app)):
        run("/usr/bin/codesign","--force","--sign",fingerprint,"--keychain",chain,
            "--timestamp=none",target,timeout=30)
    dr=sp.check_output(["codesign","-d","-r-",app],stderr=sp.STDOUT,text=True)
    if fingerprint.lower() not in dr.lower() or ('identifier "'+ident+'"') not in dr:
        raise RuntimeError("Unexpected code identity")
    run("codesign","--verify","--deep","--strict",app)
    print("Verified stable local identity")
root.mkdir(mode=0o700,parents=True,exist_ok=True)
if root.is_symlink() or root.stat().st_uid!=os.getuid() or root.stat().st_mode & 0o077:
    raise SystemExit("Unsafe signing directory permissions")
with (root/"lock").open("a") as lock:
    fcntl.flock(lock,fcntl.LOCK_EX)
    try:
        if sys.argv[1:]==["init"]:init()
        elif len(sys.argv)==3 and sys.argv[1]=="sign":sign(Path(sys.argv[2]).resolve())
        else:raise SystemExit("Use init or sign <media bundle>")
    finally:
        if chain.exists():run("security","lock-keychain",chain)
