"""Run with the organizer virtualenv. All fixtures are in a private temp tree."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'host'))
from media_library import Organizer, identify, key


class Library(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base=Path(tmp.name).resolve()
        self.src=base/'complete'
        self.src.mkdir()
        self.dst=base/'library'
        self.org=Organizer(dict(source=str(self.src),output=str(self.dst),mount=str(base)))
        substitute=patch.object(self.org,'check')
        substitute.start()
        self.addCleanup(substitute.stop)

    def link(self,relative):
        p=self.src/relative
        p.parent.mkdir(parents=True,exist_ok=True)
        p.write_bytes(b'video fixture')
        return p

    def test_names_and_seasons(self):
        for name,part in [
            ('Test.Show.S02E03.2026.1080p.mkv','Test Show/Season 02/Test Show S02E03.mkv'),
            ('Test Show/Season 02/04.mkv','Test Show/Season 02/Test Show S02E04.mkv'),
            ('新剧.第二季.第七集.1080p.mp4','新剧/Season 02/新剧 S02E07.mp4'),
            ('Test.Show.S02E03-E04.mkv','Test Show/Season 02/Test Show S02E03-E04.mkv')]:
            self.assertEqual(identify(Path(name),{}),Path('Shows',part))
        self.assertEqual(identify(Path('bundle/Movie.Name.2025.mkv'),{}),Path('Movies/Movie Name (2025).mkv'))

    def test_ids_apply_only_to_the_correct_kind(self):
        rules={'series':{key('Example'):{'title':'测试','id':123,'year':2025}}}
        self.assertEqual(identify(Path('Example.S01E04.mp4'),rules),
                         Path('Shows/测试 (2025) [tmdbid-123]/Season 01/测试 S01E04.mp4'))
        self.assertEqual(identify(Path('Example (1998) [tmdbid-4321].mp4'),rules),
                         Path('Movies/Example (1998) [tmdbid-4321].mp4'))

    def test_file_title_override_preserves_series_identity(self):
        rules={'series':{'demo':dict(title='节目',fileTitle='Demo',id=77,year=2024)}}
        result=identify(Path('Demo.S02E03.PartB.2025.mp4'),rules)
        self.assertEqual(result,Path('Shows/节目 (2024) [tmdbid-77]/Season 02/Demo S02E03 - 02 下.mp4'))

    def test_versions_subtitles_and_flattening(self):
        for version in ('PartA','PartB','Pure'):
            self.link('bundle/Show.S02E05.'+version+'.mp4')
        self.link('Test.Film.2025.mkv')
        self.link('Test.Film.2025.zh.srt')
        self.link('other/Film.Name.2024.mkv')
        self.link('other/Sample/small.mp4')
        self.link('ignored.mkv.part')
        (self.src/'ignore.mkv').symlink_to(self.src/'Test.Film.2025.mkv')
        self.org.sync()
        rows=json.loads(self.org.state.read_bytes())
        self.assertEqual(len(rows),6)
        self.assertTrue(all((self.dst/k).resolve()==Path(v) for k,v in rows.items()))
        self.assertEqual(sum('S02E05 - ' in k for k in rows),3)
        self.assertIn('Movies/Test Film (2025).zh.srt',rows)
        self.assertIn('Movies/Film Name (2024).mkv',rows)

    def test_removal_and_replacement(self):
        orig=self.link('Example.2025.mkv')
        self.org.sync()
        link=next((self.dst/'Movies').iterdir())
        new=orig.rename(self.src/'Renamed.2025.mkv')
        self.org.sync({orig.name,new.name})
        self.assertFalse(link.is_symlink())
        self.assertEqual(new.read_bytes(),b'video fixture')
        dest=next((self.dst/'Movies').iterdir())
        dest.unlink()
        dest.write_bytes(b'keep')
        with self.assertRaises(ValueError):self.org.sync()
        self.assertEqual(dest.read_bytes(),b'keep')


if __name__=='__main__':unittest.main()
