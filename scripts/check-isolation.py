"""Crash only an ephemeral replica created by this script. No real root keys."""
from pathlib import Path
import socket
import subprocess as sp, json, tempfile, shutil, secrets, os, ssl, time, urllib.request, urllib.error
root=Path(__file__).resolve().parents[1]
assert __debug__
with tempfile.TemporaryDirectory(prefix='mc-isolate-') as t:
    tmp=Path(t);project='isolate-'+secrets.token_hex(5)
    for f in ('compose.yaml','nginx.conf'):shutil.copy(root/f,tmp/f)
    shutil.copytree(root/'app',tmp/'app')
    shutil.copytree(root/'accounts',tmp/'accounts')
    shutil.copytree(root/'deploy/broker',tmp/'deploy/broker')
    for d in ['stats','data','secrets','local']: (tmp/d).mkdir()
    shutil.copy(root/'console.example.json',tmp/'local/console.json')
    if not (tmp/'app/node_modules/ws').is_dir():
        sp.run(['npm','ci','--prefix','app','--ignore-scripts','--no-fund','--no-audit'],cwd=tmp,check=True)
    pw=secrets.token_hex(16)
    (tmp/'secrets/access.txt').write_text(pw)
    sp.run(['node','app/bootstrap.mjs'],cwd=tmp,check=True)
    sp.run(['openssl','req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','1','-subj','/CN=localhost','-keyout','secrets/lan.key','-out','secrets/lan.crt'],cwd=tmp,check=True,stderr=sp.PIPE)
    # Reserve a random loopback port from the test project, then set the
    # API host allowlist using that mapping. Disable all app deployments.
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0))
        port=sock.getsockname()[1]
    (tmp/'compose.override.yaml').write_text(f"""services:
  web:
    ports: !override ["127.0.0.1:{port}:10443"]
  api:
    extra_hosts: ["host.docker.internal:127.0.0.1"]
""")
    env=dict(os.environ,COMPOSE_FILE='compose.yaml:compose.override.yaml',COMPOSE_PROJECT_NAME=project,
        MAC_UID=str(os.getuid()),CONSOLE_HOSTS='localhost',LAN_IP='127.0.0.1',CACHE_STATS='./stats',
        BROKER_IMAGE='mini-nas-broker:compose-v1',ACCOUNTS_IMAGE='mini-console-accounts:local')
    def run(*a):
        return sp.check_output(['docker','compose','-p',project,*a],cwd=tmp,env=env,text=True,timeout=80).strip()
    def cid(s):
        c=run('ps','-q',s)
        assert len(c)==64 and json.loads(sp.check_output(['docker','inspect',c]))[0]['Config']['Labels']['com.docker.compose.project']==project
        return c
    def query(name,body=None,token=None):
        req=urllib.request.Request(base+'/'+name,data=json.dumps(body).encode() if body is not None else None,
          headers={'Content-Type':'application/json','Origin':base,'Authorization':'Bearer '+(token or '')})
        with urllib.request.urlopen(req,context=ssl._create_unverified_context(),timeout=6) as r:return r.read()
    def check_api():
        for i in range(50):
            try:
                if json.loads(query('health'))['ok']:return
            except Exception:pass
            time.sleep(.2)
        raise RuntimeError('no api')
    try:
        run('up','-d','--no-deps','--no-build','--wait','--wait-timeout','40','broker','api','web','accounts')
        addr=run('port','web','10443')
        assert addr.startswith('127.0.0.1:')
        env['CONSOLE_HOSTS']=addr
        base='https://'+addr
        run('up','-d','--no-build','--no-deps','--force-recreate','api')
        check_api()
        ids={s:cid(s) for s in ['api','broker','accounts','web']}
        def login():return json.loads(query('login',dict(username='root',password=pw)))['id']
        key=login()
        assert json.loads(query('status',{},key))['containers']
        time.sleep(1.8)
        run('pause','broker')
        try:
            t0=time.monotonic()
            assert json.loads(query('status',{},key))['containers'] is None
            elapsed=time.monotonic()-t0
            assert elapsed<4,elapsed
            check_api()
            print('Paused broker dashboard degraded in %.2fs PASS'%elapsed,flush=True)
        finally:run('unpause','broker')
        for name in ['accounts','broker','api','web']:
            assert cid(name)==ids[name]
            run('stop','-t','3',name)
            try:
                assert all(cid(s)==i for s,i in ids.items() if s!=name)
                if name=='api':
                    assert b'MINI' in query('services')
                    print('API offline, static UI served',flush=True)
                elif name!='web':
                    check_api()
                    key=login()
                    assert 'containers' in json.loads(query('status',{},key))
                print(name,'stopped, siblings retained PASS',flush=True)
            finally:run('start',name)
            check_api()
        # Force only the synthetic broker's worker to exit, leaving Compose
        # restart policy active. No production names or Docker API mutations.
        assert cid('broker')==ids['broker']
        sp.run(['docker','exec',ids['broker'],'sh','-ec','kill -KILL $(pgrep -x node)'],timeout=5)
        for _ in range(60):
            st=json.loads(sp.check_output(['docker','inspect',ids['broker']]))[0]
            if st['RestartCount'] and st['State']['Running']:break
            time.sleep(.2)
        else:raise AssertionError('broker not restarted')
        check_api()
        assert all(cid(s)==i for s,i in ids.items())
        print('Broker crash and same-container restart PASS',flush=True)
        # A corrupted optional catalog must not crash the broker.
        (tmp/'local/launch.json').write_text('{invalid')
        run('restart','broker')
        time.sleep(2)
        key=login()
        assert json.loads(query('status',{},key))['containers']
        print('Bad catalog, status survives PASS',flush=True)
    finally:
        run('down','-v','--timeout','2')
