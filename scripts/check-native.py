"""No host or network mutations."""
from pathlib import Path
import sys
import uuid
import unittest
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'host'))
import drive_state as ds
import native_services as ns
from storagectl import place


class Cases(unittest.TestCase):
    def test_native_state(self):
        jobs=ns.parse('012  -15 task\n- 0 timer\n0  1 bad\npassword=hidden\n\t0   -   ready\n')
        self.assertEqual(set(jobs),{'task','timer','bad','ready'})
        for label,mode,state in [('task','常驻','running'),('timer','定时','scheduled'),
                                 ('bad','定时','failed'),('ready','按需','waiting')]:
            self.assertEqual(ns.classify(jobs[label],mode),state)
        self.assertEqual(ns.classify(None,'按需'),'unloaded')
        self.assertEqual(ns.classify(None,'可选'),'off')

    def test_inventory(self):
        with patch.object(ns,'registered',return_value={}),patch.object(ns,'capture',side_effect=[
            '124 0 dev.local.tailnet-health','- - com.apple.screensharing','/Applications/OrbStack.app/Contents/MacOS/OrbStack']):
            rows=ns.snapshot()
            self.assertTrue(all(r['protected'] and 'manage' not in r for r in rows))
            self.assertTrue(any(r['name']=='OrbStack' and r['state']=='running' for r in rows))

    def test_identity(self):
        identity={'mount':'/Volumes/Test','uuid':str(uuid.uuid4())}
        actual=dict(MountPoint=identity['mount'],FilesystemType='apfs',Internal=False,
                    WritableVolume=True,VolumeUUID=identity['uuid'],
                    APFSPhysicalStores=[dict(APFSPhysicalStore='disk17s2')])
        self.assertEqual(ds.match('disk1',identity,actual),'disk17')
        for d in [dict(VolumeUUID=str(uuid.uuid4())),dict(MountPoint='/'),
                  dict(Internal=True),dict(APFSPhysicalStores=[]),dict(WritableVolume=False)]:
            with self.assertRaises(ValueError):ds.match('disk1',identity,{**actual,**d})
        with patch.object(ds,'inspect',return_value={'physical':'disk17','online':True}):
            self.assertFalse(any(r['online'] for r in ds.bound({'disk1':identity,'disk2':identity}).values()))

    def test_smart(self):
        sample={'194':32,'5':0,'197':0,'198':0,'199':0,'failing':False}
        for field,value,level in [('194',38,'ok'),('194',46,'warning'),('194',52,'critical'),
                                  ('199',2,'warning'),('197',1,'critical'),('failing',True,'critical')]:
            self.assertEqual(ds.evaluate({**sample,field:value})['level'],level)

    def test_placement(self):
        disks={'disk1':dict(online=True,free=2**40),'disk2':dict(online=True,free=2**41)}
        pins={}
        row=dict(target='auto',mode='direct',name='photos',replica=True)
        item=place([row],disks,pins)[0]
        self.assertEqual((item['target'],item['secondary']),('disk2','disk1'))
        disks['disk1']['free']*=4
        self.assertEqual(place([row],disks,pins)[0]['target'],'disk2')
        with self.assertRaises(ValueError):place([row,dict(row,name='Photos')],disks,{})
        for bad in [dict(row,name='Photos'),dict(row,target='disk1'),dict(row,mode='stage'),dict(row,name='../photos')]:
            with self.assertRaises(ValueError):place([bad],disks,pins)
        disks['disk2']['online']=False
        with self.assertRaises(ValueError):place([row],disks,pins)
        with self.assertRaises(ValueError):place([row],disks,{})
        self.assertEqual(place([dict(row,replica=False)],disks,{})[0]['target'],'disk1')

if __name__=='__main__':
    unittest.main()
