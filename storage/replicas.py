"""Versioned, non-pruning secondary copies. No API or passwords in argv."""
from pathlib import Path
import re
import subprocess
from volume_guard import mounted, opened, require


class Replicas:
    def __init__(self, base, volumes, password):
        self.base = Path(base)
        self.volumes = volumes
        self.key = Path(password)
        require(self.key.is_file() and self.key.stat().st_size >= 32, 'missing replica key')

    def volume(self, slot):
        require(re.fullmatch(r'disk[1-9][0-9]*',slot) and slot in self.volumes, 'unknown slot')
        path = self.base / slot
        with opened(path) as fd:
            mounted(fd, self.volumes[slot])
        return path

    def run(self, slot, *args):
        path = self.volume(slot) / '.versions'
        require(not path.is_symlink(), 'invalid repository')
        return subprocess.check_output(['restic','--no-cache','--password-file',str(self.key),
                                        '-r',str(path),*args],text=True)

    def save(self,row):
        name = row['name']
        require(row['replica'] is True and re.fullmatch(r'[^\W_][\w -]{0,47}',name),
                'bad replica plan')
        slots = [row['target']]
        require(row['mode']=='direct','expected direct storage')
        second = row['secondary']
        require(re.fullmatch(r'disk[1-9][0-9]*',second) and second in self.volumes and second not in slots and
                len(set(self.volumes.values()))==len(self.volumes), 'replica must be independent')
        sources = [self.volume(s)/name for s in slots]
        require(all(p.is_dir() and not p.is_symlink() for p in sources), 'missing source')
        directory = self.volume(second)/'.versions'
        if not directory.exists():
            self.run(second,'init')
        self.run(second,'backup','--one-file-system','--host','mini-nas','--tag',name,
                 '--',*map(str,sources))
        self.run(second,'check')

    def restore(self, slot, snapshot, destination):
        require(re.fullmatch('[0-9a-f]{64}',snapshot),'specify full snapshot ID')
        target = Path(destination)
        target.mkdir(mode=0o700,parents=False,exist_ok=False)
        return self.run(slot,'restore',snapshot,'--verify','--overwrite','never','--target',str(target))
