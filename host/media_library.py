"""Read-only download organizer. Generate two independent Jellyfin symlink trees."""
from __future__ import annotations
import argparse
import json
import hashlib
import os
from pathlib import Path
import plistlib
import queue
import re
import subprocess
import tempfile
import unicodedata
from guessit import guessit

VIDEO={'.mkv','.mp4','.m4v','.webm','.avi','.mpg','.mpeg','.ts','.m2ts','.mov','.wmv','.flv','.iso','.rmvb','.ogv','.vob','.m4p','.divx','.mxf'}
SUB={'.ass','.srt','.ssa','.vtt','.idx','.sub','.sup','.smi'}
SKIP={'sample','samples','extras','featurettes','trailers','proof','@eadir','bonus','extra','behind the scenes'}
S_E=re.compile(r'(?i)(?<![a-z0-9])s(\d{1,3})[ ._-]*e(\d{1,4})(?!\d)')
E=re.compile(r'(?i)(?<![a-z0-9])ep?[ ._-]?(\d{1,4})(?!\d)')
ZH=re.compile(r'(?:第\s*)?(\d{1,3})\s*季[ ._-]*第?\s*(\d{1,4})\s*[集话話期]|第\s*(\d{1,4})\s*[集话話期]')
SEASON=re.compile(r'(?i)(?:^|[ ._-])(?:s|season[ ._-]*)(\d{1,3})(?!\d)|第(\d{1,3})季')


def key(s):
    return ''.join(c for c in unicodedata.normalize('NFKC',str(s)).casefold() if c.isalnum())


def clean(s):
    s=re.sub(r'[/\\:\x00-\x1f<>|?*"]',' ',str(s))
    return re.sub(r'\s+',' ',s).strip(' ._-')[:64]


def num(n):
    if isinstance(n,list):n=n[0] if n else None
    return n if isinstance(n,int) else None


def season_of(s):
    m=SEASON.search(s)
    return int(m[1] or m[2]) if m else None


def visible(name):
    return not name.startswith(('.','@')) and name.casefold() not in SKIP


def files_at(path):
    if path.is_symlink() or not visible(path.name):return
    if path.is_dir():
        if any((path/t).is_dir() and not (path/t).is_symlink() for t in ('BDMV','VIDEO_TS')):
            yield path
            return
        for child in path.iterdir():yield from files_at(child)
    elif path.suffix.lower() in VIDEO|SUB and path.is_file() and path.stat().st_size:
        if not re.search(r'(?i)(?:^|[. _-])sample$',path.stem):yield path


def numbers(text):
    def expand(match):
        digits='零一二三四五六七八九'
        val=match[1].replace('两','二').replace('〇','零')
        if '十' in val:
            a,b=val.split('十',1)
            if len(a)>1 or len(b)>1 or '十' in b:return match[0]
            n=(digits.index(a) if a else 1)*10+(digits.index(b) if b else 0)
        else:n=int(''.join(str(digits.index(c)) for c in val))
        return '第'+str(n)
    return re.sub(r'第([零一二三四五六七八九十两〇]{1,3})(?=[季集话話期])',expand,text)


def explicit_id(name):
    m=re.search(r'(?i)[\[{]tmdb(?:id)?[-= ](\d+)[\]}]',name)
    return int(m[1]) if m else None


def identify(rel,rules,disc=False):
    stem=numbers(rel.name if disc else rel.stem)
    data=guessit(stem+'.mkv',options={'type':'movie'} if disc else {})
    title=clean(data.get('title') or stem)
    episode=num(data.get('episode'))
    season=num(data.get('season'))
    match=S_E.search(stem)
    loose=E.search(stem)
    zh=ZH.search(stem)
    if match:
        season,episode=int(match[1]),int(match[2])
    elif zh:
        episode=int(zh[2] or zh[3])
        if zh[1]:season=int(zh[1])
    elif loose:
        episode=int(loose[1])
    parent=numbers(rel.parent.name)
    folderseason=season_of(parent)
    numeric=re.fullmatch(r'(\d{1,3})(?:[ ._-].*)?',stem)
    if numeric and parent and (folderseason is not None or data.get('type')=='episode'):
        episode=int(numeric[1])
    if episode is not None and not disc and str(rel) not in rules.get('movies',{}):
        prefix=stem[:(match or zh or loose).start()] if match or zh or loose else ''
        prefix=clean(re.sub(r'[._]+',' ',prefix))
        if prefix and (zh or not data.get('title')):title=prefix
        if not prefix and parent and (numeric or match or zh or loose or not title):
            parenttitle=rel.parent.parent.name if re.fullmatch(r'(?i)(?:S|Season[ ._-]*)\d+|第\d+季',parent) else parent
            if parenttitle:
                title=clean(guessit(parenttitle+'.S01E01.mkv').get('title') or parenttitle)
                title=re.sub(r'第\d+季$', '',title).strip() or title
        aliases=rules.get('series',{})
        rule=aliases.get(key(prefix)) or aliases.get(key(title))
        if not rule:
            rule=next((v for k,v in rules.get('series_prefix',{}).items()
                       if k and key(title).startswith(k)),{})
        title=clean(rule.get('title',title))
        if not title:raise ValueError('missing series name')
        if season is None or season>999:season=folderseason if folderseason is not None else 1
        year=rule.get('year')
        tid=explicit_id(str(rel.parent)) or rule.get('id')
        folder=title+(f' ({year})' if year else '')+(f' [tmdbid-{tid}]' if tid else '')
        episode_id=f'S{season:02}E{episode:02}'
        multi=data.get('episode')
        if isinstance(multi,list) and len(multi)>1 and episode==multi[0] and multi[-1]>episode:
            episode_id+=f'-E{multi[-1]:02}'
        cut=re.search(r'(?i)(?:^|[ ._-])(parta|partb|pure)(?=[ ._-]|$)',stem)
        version={'parta':'01 上','partb':'02 下','pure':'03 纯享'}.get(cut[1].lower()) if cut else None
        basename=clean(rule.get('fileTitle', title)) or title
        name=basename+' '+episode_id+(' - '+version if version else '')
        return Path('Shows',folder,f'Season {season:02}',name+rel.suffix.lower())
    movie=rules.get('movies',{}).get(str(rel),{})
    title=clean(movie.get('title',title)) or clean(stem)
    year=movie.get('year') or num(data.get('year'))
    tid=explicit_id(stem) or movie.get('id')
    name=title+(f' ({year})' if year else '')+(f' [tmdbid-{tid}]' if tid else '')
    return Path('Movies',name if disc else name+rel.suffix.lower())


def disambiguate(desired,alias,src):
    if alias not in desired:return alias
    label=hashlib.sha256(os.fsencode(src)).hexdigest()[:8]
    name=alias.with_name(alias.stem+' - '+label+alias.suffix)
    if name in desired:raise ValueError('ambiguous alias')
    return name


def combine(groups):
    links={}
    videos={}
    subs=[]
    for group in sorted(groups):
        for source,target in groups[group].items():
            if target is None:
                subs.append(source)
                continue
            dest=disambiguate(links,target,source)
            links[dest]=source
            videos[(source.parent,source.stem)]=dest
    # Match sidecars across top-level files too, without re-reading their directories.
    for sub in subs:
        stem=sub.stem
        while stem:
            item=videos.get((sub.parent,stem))
            if item:
                name=item.with_name(item.stem+sub.name[len(stem):])
                links[disambiguate(links,name,sub)]=sub
                break
            stem=stem.rpartition('.')[0]
    return links


def store(file,obj):
    with tempfile.NamedTemporaryFile('w',delete=False,dir=file.parent) as stream:
        json.dump(obj,stream,ensure_ascii=False,sort_keys=True,indent=2)
        stream.flush();os.fsync(stream.fileno())
    os.replace(stream.name,file)


class Organizer:
    def __init__(self,cfg):
        self.cfg=cfg
        self.root=Path(cfg['source'])
        self.base=Path(cfg['output'])
        self.volume=Path(cfg['mount'])
        self.state=self.base/'index.json'
        self.groups={}
        if (not self.root.is_absolute() or not self.base.is_absolute() or self.base.is_relative_to(self.root)
             or self.root.is_relative_to(self.base) or not self.root.is_relative_to(self.volume)):
            raise ValueError('invalid root configuration')

    def check(self):
        v=plistlib.loads(subprocess.check_output(['/usr/sbin/diskutil','info','-plist',str(self.volume)],timeout=8))
        if (v.get('VolumeUUID')!=self.cfg['uuid'] or v.get('MountPoint')!=str(self.volume) or
            self.root.resolve(strict=True)!=self.root or not self.root.is_dir() or
            self.root.stat().st_dev!=self.volume.stat().st_dev or self.base.resolve()!=self.base):
            raise RuntimeError('media volume unavailable')

    def read(self,group):
        entries={}
        for path in sorted(files_at(self.root/group)):
            rel=path.relative_to(self.root)
            if path.suffix.lower() in SUB:
                entries[path]=None
                continue
            try:
                entries[path]=identify(rel,self.cfg,path.is_dir())
            except (ValueError,TypeError,IndexError):
                # A malformed release name must not prevent processing other files.
                entries[path]=Path("Movies",clean(path.stem)+path.suffix)
        if entries:self.groups[group]=entries
        else:self.groups.pop(group,None)

    def sync(self,changed=None):
        self.check()
        if changed is None:
            self.groups={}
            changed={p.name for p in self.root.iterdir() if visible(p.name)}
        for group in sorted(changed):
            if group and visible(group) and Path(group).name==group:self.read(group)
        desired=combine(self.groups)
        self.check()
        for d in ('Movies','Shows'):
            p=self.base/d
            if p.is_symlink():raise ValueError('invalid output')
            p.mkdir(parents=True,exist_ok=True)
        old=json.loads(self.state.read_text()) if self.state.is_file() else {}
        new={str(name):str(src) for name,src in desired.items()}
        # Never unlink sources or regular files. Only retire symlinks we created.
        for name,value in old.items():
            if new.get(name)==value:continue
            rel=Path(name)
            if rel.is_absolute() or '..' in rel.parts or rel.parts[0] not in ('Shows','Movies'):raise ValueError('invalid index')
            link=self.base/rel
            if link.parent.resolve()!=link.parent:raise ValueError('invalid output parent')
            if link.is_symlink() and os.readlink(link)==value:
                link.unlink()
                for d in link.parents:
                    if d.parent==self.base:break
                    try:d.rmdir()
                    except OSError:break
        for name,src in desired.items():
            dest=self.base/name
            if dest.parent.resolve()!=dest.parent:raise ValueError('unsafe output')
            dest.parent.mkdir(parents=True,exist_ok=True)
            if dest.is_symlink() and os.readlink(dest)==str(src):continue
            if dest.is_symlink() or dest.exists():raise ValueError('unexpected content in generated tree')
            dest.symlink_to(src)
        if old!=new:store(self.state,new)
        print('sync',len(changed),'groups,',len(desired),'links',flush=True)


def watch(org):
    from watchdog.events import FileSystemEventHandler
    from watchdog.observers import Observer
    pending=queue.Queue()

    class Handler(FileSystemEventHandler):
        def on_any_event(self,event):
            if event.event_type not in ('created','deleted','moved','modified'):return
            if event.is_directory and event.event_type=='modified':return
            for path in (event.src_path,getattr(event,'dest_path',None)):
                if not path:continue
                try:rel=Path(path).relative_to(org.root)
                except ValueError:continue
                if rel.parts and visible(rel.parts[0]):pending.put(rel.parts[0])

    org.check()
    observer=Observer()
    observer.schedule(Handler(),str(org.root),recursive=True)
    observer.start()
    try:
        org.sync()
        while True:
            try:changes={pending.get(timeout=60)}
            except queue.Empty:
                # Only check watcher liveness, never poll media folders.
                if not observer.is_alive() or not all(t.is_alive() for t in observer.emitters):
                    raise RuntimeError('event stream stopped')
                continue
            # Coalesce a folder move or a burst of completed writes.
            while True:
                try:changes.add(pending.get(timeout=10))
                except queue.Empty:break
            org.sync(changes)
    finally:
        observer.stop();observer.join()


if __name__=='__main__':
    os.umask(0o077)
    parser=argparse.ArgumentParser()
    parser.add_argument('config',type=Path)
    parser.add_argument('--watch',action='store_true')
    args=parser.parse_args()
    instance=Organizer(json.loads(args.config.read_text()))
    if args.watch:watch(instance)
    else:instance.sync()
