"""No Docker, launchd or live volumes needed."""
from pathlib import Path
import sys, unittest, tempfile, json, time
from unittest.mock import patch
from types import SimpleNamespace
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'host'))
import mount_control as m


def row(name,group='',service='',sources=(),deps=(),state='running'):
    return dict(id=m.digest(name),name=name,service=service or name,sources=sources,project=group,
                deps=deps,status=state,policy='unless-stopped',auto=False)


class Control(unittest.TestCase):
    def setUp(self):
        self.cfg=dict(bindings={'disk3':dict(mount='/Volumes/Test')},project='console')
        self.items=[row('control','console'),row('smb','console','files',['/Volumes/Test/MiniNAS']),
                    row('custom',sources=['/Volumes/Test/X']),row('peer','photo','db'),
                    row('ui','photo','app',['/Volumes/Test/Pics'],['db']),
                    row('unrelated',sources=['/Volumes/Test2/X']),row('paused','photo',state='exited')]
    def test_select(self):
        rows=m.related(self.items,self.cfg)
        self.assertEqual({r['name'] for r in rows},{'smb','custom','peer','ui','paused'})
        self.assertLess(rows.index(self.items[3]),rows.index(self.items[4]))
        self.assertEqual(rows[-1]['name'],'smb')
        self.assertFalse(m.related([self.items[3]],self.cfg))

    def test_protect(self):
        for other in [row('control','console','api',['/Volumes/Test']),row('global',sources=['/Volumes'])]:
            with self.assertRaises(m.Blocked):m.related([other],self.cfg)
        with self.assertRaises(m.Blocked):
            m.related([row('a','group','a',['/Volumes/Test'],['b']),
                       row('b','group','b',[],['a'])],self.cfg)

    def test_identity_mismatch(self):
        identity=dict(uuid='a'*32,mount='/Volumes/Test')
        with patch.object(m,'command') as call,patch.object(m,'info',return_value=dict(VolumeUUID='b'*32)):
            with self.assertRaises(m.Blocked):m.switch_volume(identity,True)
            call.assert_not_called()

    def test_changed_inventory(self):
        with tempfile.TemporaryDirectory() as tmp:
            ctl=SimpleNamespace(ROOT=Path(tmp),RUN=Path(tmp))
            c=m.Controller(ctl,self.cfg,{},dict(id='b'*32,action='pause'))
            with patch.object(m,'inventory',return_value=self.items):
                c.q['token']=c.discover()
                self.items.append(row('new',sources=['/Volumes/Test']))
                with self.assertRaises(m.Blocked):c.pause(c.discover())
                self.assertFalse(c.journal.exists())

    def test_interrupted(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            (root/'data/share-apply').mkdir(parents=True)
            ctl=SimpleNamespace(ROOT=root,RUN=root)
            m.atomic(root/'local/mount-control.json',dict(enabled=True))
            q=dict(id='a'*32,action='pause',time=int(time.time()),revision=1)
            m.atomic(root/'data/share-apply/mount.json',q)
            m.atomic(root/'mount-pause.json',dict(rows=[],agents=[]))
            m.atomic(root/'stats/mount-control.json',dict(id=q['id'],state='busy'))
            with patch.object(m,'command') as call:
                self.assertTrue(m.handle(ctl,self.cfg))
                out=m.request(root/'stats/mount-control.json')
                self.assertTrue(out['held'])
                self.assertEqual(out['state'],'failed')
                self.assertTrue(m.handle(ctl,self.cfg))
                call.assert_not_called()


if __name__=='__main__':unittest.main()
