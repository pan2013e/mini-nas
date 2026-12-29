"""Opt-in TierFS publishers in the approved storage Compose project."""
import hashlib
import json
from pathlib import Path
import subprocess


def view_id(name):
    return hashlib.sha256(name.encode()).hexdigest()


def service(name):
    return 'storage-'+view_id(name)[:20]


def extend(root, plan, binding, spec):
    enabled=[r for r in plan['shares'] if r.get('dockerAccess')]
    if not enabled:
        return
    if binding['stageDriver']!='tierfs':
        raise ValueError('Docker access requires TierFS')
    views={}
    files=spec['services']['files']
    common=spec['services']['maintenance']
    files['command']=[*files['command'][:-1],files['command'][-1].replace('flock -n 9','flock -s -n 9')]
    for row in enabled:
        access=row['dockerAccess']
        if access not in ('apps','ro','rw') or (access=='apps' and row['exportSMB']):
            raise ValueError('invalid application scope')
        name=row['name']
        key=view_id(name)
        slots=(['cache'] if row['mode']=='stage' else [])+[row['target']]
        paths=['/volumes/'+s+'/'+name for s in slots]
        ident=[name,paths[0],paths[1] if len(paths)>1 else None,[binding['volumes'][s] for s in slots]]
        token=hashlib.sha256(json.dumps(ident,ensure_ascii=False,separators=(',',':')).encode()).hexdigest()
        views[key]=token
        bus=root/'storage-runtime'/'views'/key
        reports=root/'stats'/'app-storage'/key
        for p in (bus/'view',reports):
            p.mkdir(parents=True,mode=0o700,exist_ok=True)
            if p.resolve()!=p or not p.is_dir() or '$' in str(p):
                raise ValueError('unsafe publication path')
        def directory(src,target,shared=False):
            options={'create_host_path':False}
            if shared:options['propagation']='rshared'
            return dict(type='bind',source=str(src),target=target,bind=options)
        mounts=[v for v in common['volumes'] if v['target'] in
                ['/policy','/guard','/work',*['/volumes/'+k for k in slots]]]
        if row['exportSMB']:
            files['volumes'].append(directory(bus/'view','/run/samba/tier-'+key))
        spec['services'][service(name)]=dict(
            image=files['image'],init=True,network_mode='none',read_only=True,
            volumes=mounts+[directory(bus,'/publish',True),directory(reports,'/report')],
            tmpfs=['/run/samba','/tmp'],devices=['/dev/fuse'],cap_add=['SYS_ADMIN'],
            security_opt=['no-new-privileges:true'],restart='unless-stopped',
            mem_limit='384m',pids_limit=96,stop_grace_period='25s',
            labels={**files['labels'],'mini-nas.view':key},
            environment=dict(NAS_VIEW=key,NAS_BINDING=token,NAS_ACCESS=access,
                             TIER_NAME_HINTS='1' if files['build']['target']=='runtime-names' else '0'),
            entrypoint=['python3','-Bu','/storage/provider.py'],
            healthcheck=dict(test=['CMD','python3','-B','/storage/provider.py','health'],
                             interval='5s',timeout='4s',retries=3,start_period='220s'))
    binding['appViews']=views


def active(ctl):
    path=ctl.RUN/'files.json'
    if not path.exists():return []
    return [k for k in ctl.read(path)['services'] if k.startswith('storage-')]


def stop_views(ctl,cfg):
    names=active(ctl)
    if names:
        subprocess.run(ctl.command(cfg,'stop',*names),timeout=75,check=True)


def start_views(ctl,cfg):
    names=active(ctl)
    if names:
        subprocess.run(ctl.command(cfg,'up','--no-build','--pull','never','-d','--wait',
                                   '--wait-timeout','300','--no-deps',*names),
                       timeout=340,check=True)
