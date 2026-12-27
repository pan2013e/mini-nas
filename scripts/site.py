#!/usr/bin/env python3
"""Render a new local deployment or inventory an existing one. Never execute config as shell."""
from pathlib import Path
import argparse, ipaddress, json, os, re, secrets, subprocess
from urllib.parse import urlsplit

ROOT=Path(__file__).resolve().parents[1]
os.chdir(ROOT)
os.umask(0o077)

def read(name):
    return json.loads(Path(name).read_text())

def save(name,obj):
    with Path(name).open('x') as f:
        json.dump(obj,f,ensure_ascii=False,indent=2)
        f.write('\n')

def require(ok,message):
    if not ok:
        raise SystemExit(message)

def run(*args,**kw):
    subprocess.run(args,check=True,**kw)

def fields(obj,base):
    require(isinstance(obj,dict) and not obj.keys()-base.keys(),'Unknown setting in site file')
    for k,v in obj.items():
        require(type(v)==type(base[k]) or (isinstance(base[k],float) and type(v)==int),'Invalid value for '+k)
    return {**base,**obj}

def valid(path):
    example=read('deploy/site.example.json')
    obj=fields(read(path),example)
    require(obj['version']==1,'Unsupported version')
    host=obj['host']=fields(obj['host'],example['host'])
    edge=obj['network']=fields(obj['network'],example['network'])
    checks=obj['checks']=fields(obj['checks'],example['checks'])
    probe=checks['surge']=fields(checks['surge'],example['checks']['surge'])
    valid_id=lambda s:isinstance(s,str) and re.fullmatch(r'[a-zA-Z0-9][A-Za-z0-9_.-]{0,127}',s)
    require(all(map(valid_id,checks['containers'])) and all(valid_id(k) and valid_id(v) for k,v in checks['launchAgents'].items()),'Invalid check names')
    url=urlsplit(probe['url'])
    require(url.scheme=='https' and url.hostname and not url.username and not url.password and not url.query and not url.fragment and 0<probe['fraction']<=1 and 1<=probe['minimumFailures']<=100,'Invalid probe policy')
    require(re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,60}',obj['project']),'Invalid project')
    require(edge['mode'] in ('off','managed','external'),'Unknown network mode')
    for address in [obj['lanIP'],edge['bind']]+([obj['tailIP']] if obj['tailIP'] else []):
        ip=ipaddress.IPv4Address(address)
        require(not ip.is_unspecified and not ip.is_global and not ip.is_multicast and not ip.is_reserved,'Use an explicit local IPv4 address')
    require(obj['hosts'] and all(isinstance(h,str) and re.fullmatch(r'[a-zA-Z0-9.-]+(:[0-9]{1,5})?',h) for h in obj['hosts']),'Invalid HTTPS hosts')
    require(obj['lanIP']+':10443' in obj['hosts'],'Add your LAN address and port to hosts')
    if edge['mode']=='managed':
        require(obj['tailIP'] and edge['domain'] in obj['hosts'] and re.fullmatch(r'[a-z0-9][a-z0-9.-]+',edge['domain']),'Set the domain, allowed hosts and Tailnet address')
    require(re.fullmatch(r'(?:/|\./)[\w./ -]+',obj['cacheStats']) and '..' not in Path(obj['cacheStats']).parts,'Invalid cache path')
    require(not(host['media'] or host['directInput']) or host['clipboard'],'Input and media need clipboard IPC')
    require(host['media'] or not(host['virtualMic'] or host['muteSpeaker'] or host['stableSigning'] or host['displayName']),'Media features require the media agent')
    require(not (host['health'] and edge['mode']=='external'),'Do not overwrite an external health provider')
    require(type(obj['console'].get('desktop')) is bool,'Explicitly configure console.desktop')
    require(not host['checkTailnet'] or host['health'] or edge['mode']=='external','Enable the health collector for Tailnet checks')
    require(not host['health'] or edge['mode']=='managed','The integrated health collector requires the managed network overlay')
    run('node','--input-type=module','-e','''import {config} from "./app/policy.mjs";
import {rules} from "./app/operations.mjs";
import {catalog} from "./app/launch.mjs";
import fs from "node:fs";const x=JSON.parse(fs.readFileSync(0));config(x.console);rules(x.monitoring);catalog(x.launch,{LAN_IP:x.lanIP,TAIL_IP:x.tailIP});''',
        input=json.dumps(obj),text=True)
    return obj

def prepare(obj):
    require(not any(Path(p).exists() for p in ['.env','data','local','secrets','clip-ipc','compose.override.yaml']),'Only use prepare on a new checkout')
    host,net=obj['host'],obj['network']
    overlays=['compose.yaml']
    if net['mode']=='external':overlays.append('compose.override.yaml')
    if host['clipboard']:overlays.append('compose.clipboard.yaml')
    if net['mode']=='managed':overlays.append('compose.network.yaml')
    if obj['backup']:overlays.append('compose.backup.yaml')
    env=dict(COMPOSE_PROJECT_NAME=obj['project'],COMPOSE_FILE=':'.join(overlays),MAC_UID=os.getuid(),LAN_IP=obj['lanIP'],TAIL_IP=obj['tailIP'],CONSOLE_HOSTS=','.join(obj['hosts']),CACHE_STATS=obj['cacheStats'])
    if net['mode']=='managed':env.update(CONSOLE_FQDN=net['domain'],EDGE_BIND=net['bind'])
    for d in ['local','bin','secrets','stats/public']:Path(d).mkdir(parents=True,exist_ok=True)
    save('local/site.json',obj)
    save('local/console.json',obj['console'])
    save('local/monitoring.json',obj['monitoring'])
    save('local/launch.json',obj['launch'])
    if host['clipboard']:
        for d in ['clip-ipc/in','clip-ipc/out']:Path(d).mkdir(parents=True)
        Path('secrets/clip.key').write_bytes(secrets.token_bytes(32))
    if obj['backup'] and net['mode']!='external':Path('compose.override.yaml').write_text('services: {}\n')
    if host['muteSpeaker']:Path('local/mute-built-in-speaker').touch()
    with open('.env','x') as f:
        for k,v in env.items():f.write(f'{k}={v}\n')
    print("Local files generated. No service started. Review local/site.json before provisioning.")
    if net['mode']=='external':print("Restore your private compose.override.yaml and its external dependencies first.")

def capture(target):
    env=dict(line.strip().split('=',1) for line in Path('.env').read_text().splitlines() if '=' in line and not line.startswith('#'))
    parts=env.get('COMPOSE_FILE','compose.yaml').split(':')
    known={'compose.yaml','compose.override.yaml','compose.clipboard.yaml','compose.network.yaml','compose.backup.yaml'}
    require(not set(parts)-known,'Custom overlay list: inventory manually')
    mode='managed' if 'compose.network.yaml' in parts else 'external' if 'compose.override.yaml' in parts else 'off'
    example=read('deploy/site.example.json')
    console=fields(read('local/console.json'),example['console'])
    host=example['host']
    flags={'muteSpeaker':'mute-built-in-speaker','stableSigning':'stable-signing','virtualMic':'virtual-mic'}
    host.update({k:Path('local',v).is_file() for k,v in flags.items()})
    host['clipboard']='compose.clipboard.yaml' in parts
    host['media']=Path('clip-ipc/media-in').is_dir()
    agents=Path.home()/'Library/LaunchAgents'
    host['directInput']=host['clipboard'] and (Path.home()/'Applications/Mini NAS Input.app').is_dir()
    host['metrics']=(agents/'dev.local.mini-nas-sample.plist').exists()
    host['health']=mode!='external' and (agents/'dev.local.mini-nas-health.plist').exists()
    if Path('local/adaptive-display').is_file():
        named=subprocess.check_output(['swift','host/pin-display.swift','--name-only'],text=True).strip()
        require(named,'Cannot identify the pinned main display')
        host['displayName']=named
    monitor=read('local/monitoring.json') if Path('local/monitoring.json').exists() else {}
    if Path('data/settings.json').exists():monitor=read('data/settings.json').get('monitoring',monitor)
    result={**example,'project':env.get('COMPOSE_PROJECT_NAME','mini-console'),'lanIP':env['LAN_IP'],'tailIP':env.get('TAIL_IP',''),'hosts':env['CONSOLE_HOSTS'].split(','),'cacheStats':env.get('CACHE_STATS','./stats'),'console':console,'backup':'compose.backup.yaml' in parts,'monitoring':monitor,
        'network':{'mode':mode,'domain':env.get('CONSOLE_FQDN',''),'bind':env.get('EDGE_BIND','127.0.0.1')}}
    if Path('local/launch.json').is_file():result['launch']=read('local/launch.json')
    if Path('local/site.json').is_file():
        current=read('local/site.json')
        result['checks']=current['checks']
        host['checkTailnet']=current['host']['checkTailnet']
    require(Path(target).resolve().parent==(ROOT/'local').resolve(),'Keep inventory inside local/')
    save(target,result)
    valid(target)
    print('Saved private inventory. Review host flags and external services before reusing it.')

def provision(obj,install):
    host=obj['host']
    require(Path('.env').is_file() and obj==valid('local/site.json'),'Use the generated local/site.json')
    if obj['backup']:run('node','scripts/vault.mjs','init')
    run('./init.sh')
    if not install:return
    if host['stableSigning']:
        d=Path.home()/'Library/Application Support/Mini NAS/Signing'
        if not (d/'certificate').exists():run('python3','host/media-sign.py','init')
        Path('local/stable-signing').touch()
    if host['virtualMic']:
        require(Path('/Library/Audio/Plug-Ins/HAL/MiniMic.driver').is_dir(),'Install the optional virtual microphone driver first')
        Path('local/virtual-mic').touch()
    if host['displayName']:run('swift','host/pin-display.swift',host['displayName'])
    if host['clipboard']:run('./host/install-clipboard.sh')
    if host['directInput']:run('./host/install-input.sh')
    if host['media']:run('./host/install-media.sh')
    if host['metrics'] or host['health']:
        run('python3','host/install-stats.py',*[flag for k,flag in [('metrics','--metrics'),('health','--health'),('checkTailnet','--tailscale')] if host[k]])

if __name__=='__main__':
    ap=argparse.ArgumentParser()
    ap.add_argument('action',choices=['validate','prepare','capture','provision','install-host'])
    ap.add_argument('file',nargs='?',default='local/site.json')
    args=ap.parse_args()
    if args.action=='capture':capture(args.file)
    else:
        site=valid(args.file)
        if args.action=='validate':print("Valid site configuration")
        elif args.action=='prepare':prepare(site)
        else:provision(site,args.action=='install-host')
