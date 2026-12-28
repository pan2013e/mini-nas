"""Explicitly opt-in Immich fixture. Only local images and a new internal network."""
import json
import os
import secrets
import subprocess as sp
import time
import threading
from pathlib import Path
from controller import docker, bind, read, HERE

SERVER = 'ghcr.io/immich-app/immich-server:v3.4.2'
PG = 'ghcr.io/immich-app/postgres:14-vectorchord0.4.3-pgvectors0.2.0'
CACHE = 'valkey/valkey:9'


class Gallery:
    def __init__(self,lab):
        lab.validate()
        self.lab = lab
        self.net = lab.tag+'-gallery'
        self.db,self.redis,self.app = [self.net+'-'+r for r in ('db','redis','server')]
        self.label = 'dev.mininas.gallery='+lab.tag
        self.secret = lab.root/'fixture.env'
        self.script = HERE/'gallery.cjs'

    def launch(self,name,mem,*args):
        return docker('run','-d','--pull','never','--network',self.net,
                      '--name',name,'--label',self.label,'--memory',mem,
                      '--cpus=2','--pids-limit=300','--security-opt','no-new-privileges',*args)

    def init(self):
        pg=os.getenv('LAB_PG_IMAGE',PG)
        for image in [pg,SERVER,CACHE]:
            docker('image','inspect','--format','{{.Id}}',image)
        with self.secret.open('x') as f:
            f.write('POSTGRES_PASSWORD='+secrets.token_hex(20)+'\n')
            f.write('LAB_PASSWORD='+secrets.token_urlsafe(22)+'A1!\n')
        self.secret.chmod(0o600)
        docker('network','create','--internal','--label',self.label,self.net)
        self.launch(self.db,'768m','--network-alias','database','--shm-size','128m',
                    '--env-file',str(self.secret),'-e','POSTGRES_DB=immich',
                    '-e','POSTGRES_INITDB_ARGS=--data-checksums',pg)
        self.launch(self.redis,'160m','--network-alias','redis',CACHE)

    def start(self):
        if docker('network','inspect','--format','{{.Internal}}',self.net)!='true':
            raise RuntimeError('network is not internal')
        args=[]
        generation=[]
        for share,dest,mode in [('photos','/data','rw'),('docs','/external','ro')]:
            base=self.lab.root/share
            status=read(base/'report/status')
            if status['phase']!='ready' or time.time()-(base/'report/status').stat().st_mtime > 3:
                raise RuntimeError('share not ready')
            generation.append(status['generation'])
            args+=bind(base/'publish/view',dest,ro=mode=='ro')
            args+=['-e',share.upper()+'='+status['device']]
        self.epoch=tuple(generation)
        return self.launch(self.app,'2048m','--user','1000:100','--group-add','1000',
                           '--cap-drop=ALL','--env-file',str(self.secret),
                           '-e','IMMICH_LOG_LEVEL=warn','-e','IMMICH_TELEMETRY_INCLUDE=',
                           '-e','IMMICH_MACHINE_LEARNING_ENABLED=false',
                           '-e','IMMICH_MEDIA_LOCATION=/data','-e','CPU_CORES=2',
                           *args,*bind(self.script,'/gallery.cjs',ro=True),SERVER,
                           'umask 007; export DB_PASSWORD="$POSTGRES_PASSWORD"; node /gallery.cjs guard && exec start.sh')

    def action(self,action):
        return docker('exec',self.app,'node','/gallery.cjs',action,timeout=90)

    def remove(self,name):
        matches=docker('ps','-a','-q','--no-trunc','--filter','label='+self.label,
                       '--filter','name=^/'+name+'$')
        if matches:
            docker('stop','-t','12',matches,timeout=20)
            docker('rm','-v',matches)

    def cleanup(self):
        for name in [self.app,self.redis,self.db]:
            self.remove(name)
        network=docker('network','ls','--filter','label='+self.label,'-q')
        if network:
            docker('network','rm',network)
        self.secret.unlink(missing_ok=True)

    def healthy(self):
        until=time.monotonic()+80
        while time.monotonic()<until:
            try:
                if docker('exec',self.app,'node','-e',
                          "fetch('http://127.0.0.1:2283/api/server/ping').then(r=>r.json()).then(x=>console.log(x.res))",
                          timeout=4)=='pong':
                    return
            except (RuntimeError,sp.TimeoutExpired):
                if docker('inspect','-f','{{.State.Status}}',self.app)=='exited':
                    raise RuntimeError('test server exited')
            time.sleep(.75)
        raise RuntimeError('Immich not ready')

    def test_external(self):
        from controller import atomic
        # Populate an independent share through a normal unprivileged writer.
        acl=self.lab.root/'docs/acl.json'
        original=read(acl)
        atomic(acl,dict(original,writer='rw'))
        writer=self.lab.name('docs','writer')
        try:
            for _ in range(60):
                rows=self.lab.inventory()
                if writer in rows and rows[writer][1]=='running':
                    break
                time.sleep(.2)
            data=sp.check_output(['docker','exec',self.app,'node','/gallery.cjs','seed'],timeout=15)
            sp.run(['docker','exec','-i',writer,'sh','-ec','umask 007;cat > /data/外部照片.jpg'],
                   input=data,check=True,timeout=10)
        finally:
            atomic(acl,original)
        print(self.action('library'),flush=True)

    def verify(self,rows):
        sp.run(['docker','exec','-i',self.app,'node','/gallery.cjs','verify'],
               input=json.dumps(rows).encode(),check=True,timeout=60)

    def transfer(self,rows):
        for row in rows:
            path=Path(row['path'])
            if not path.is_absolute():
                path=Path('/')/path
            rel=path.relative_to('/data')
            if '..' in rel.parts or rel.parts[0] not in ('upload','library'):
                raise ValueError('unexpected asset path')
            docker('exec',self.lab.name('photos','storage'),'tierfs','--move','/state/tier','/'+str(rel))
            base=self.lab.root/'photos'
            if not (base/'cold/share'/rel).is_file() or (base/'hot/share'/rel).exists():
                raise RuntimeError('transfer incomplete')

    def dependencies(self):
        providers=self.lab.inventory()
        versions=[]
        for s in ('photos','docs'):
            row=providers.get(self.lab.name(s,'storage'))
            status=self.lab.root/s/'report/status'
            if not row or row[1]!='running' or not status.exists():
                return None
            info=read(status)
            if (info['phase']!='ready' or info['generation']!=row[2] or
                    time.time()-status.stat().st_mtime > 3):
                return None
            versions.append(row[2])
        return tuple(versions)

    def follow(self, stop):
        # Monitor this one consumer only. The two storage owners do not
        # rely on this process to renew their leases.
        active=True
        while not stop.wait(.35):
            desired=self.dependencies()
            if active and self.epoch!=desired:
                self.remove(self.app)
                active=False
            if not active and desired:
                self.start()
                active=True

    def reattach(self,rows):
        from concurrent.futures import ThreadPoolExecutor
        before=self.lab.inventory()
        prior=docker('inspect','-f','{{.Id}}',self.app)
        stop=threading.Event()
        start=time.monotonic()
        with ThreadPoolExecutor(1) as pool:
            monitor=pool.submit(self.follow,stop)
            try:
                docker('kill',before[self.lab.name('photos','storage')][0])
                while time.monotonic()-start < 45:
                    if monitor.done():monitor.result()
                    cid=docker('ps','-q','--no-trunc','--filter','label='+self.label,
                               '--filter','name=^/'+self.app+'$')
                    if cid and cid!=prior:break
                    time.sleep(.25)
                else:raise RuntimeError('no replacement Immich')
                self.healthy()
                elapsed=time.monotonic()-start
                self.verify(rows)
                print(self.action('library'),flush=True)
                for role in ('indexer','storage'):
                    key=self.lab.name('docs',role)
                    if before[key]!=self.lab.inventory()[key]:
                        raise RuntimeError('other share changed')
                print('PASS isolated storage crash, automatic Immich reconnect, seconds',
                      round(elapsed,2),flush=True)
            finally:
                stop.set()
                monitor.result(timeout=30)

    def run(self):
        self.init()
        for _ in range(60):
            try:
                docker('exec',self.db,'pg_isready','-U','postgres','-d','immich','-h','127.0.0.1')
                break
            except RuntimeError:
                time.sleep(.4)
        self.start()
        self.healthy()
        print('PASS Immich startup',flush=True)
        rows=json.loads(self.action('init'))
        print('PASS real upload, thumbnails and originals',len(rows),flush=True)
        self.test_external()
        self.transfer(rows)
        self.verify(rows)
        print('PASS hot to cold',flush=True)
        self.remove(self.app)
        self.start()
        self.healthy()
        self.verify(rows)
        print(self.action('library'),flush=True)
        print('PASS server recreation',flush=True)
        self.reattach(rows)


def main():
    from controller import Lab
    from verify import Exercise, cleanup
    import secrets,sys
    output = Path(sys.argv[1])
    output.mkdir(parents=True,exist_ok=False)
    tag='nst-'+secrets.token_hex(8)
    (output/'id').write_text(tag)
    lab=Lab(tag)
    with (output/'build.log').open('w') as log:
        sp.run(['sh',str(HERE/'build.sh'),tag],stdout=log,stderr=sp.STDOUT,check=True)
    lab.init(gallery=True)
    test=Exercise(lab,output)
    g=Gallery(lab)
    test.start()
    try:
        test.wait(lambda rows: len(rows)==3 and all((lab.root/s/'report/status').exists()
                  and read(lab.root/s/'report/status')['phase']=='ready' for s in ('docs','photos')))
        g.run()
    finally:
        try:
            g.cleanup()
        finally:
            test.stop()
    cleanup(lab)
    print('PASS cleanup')


if __name__=='__main__':
    main()
