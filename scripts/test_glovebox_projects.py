"""Run with python3 scripts/test_glovebox_projects.py."""
import json
import os
from pathlib import Path
import runpy
import sqlite3
import tempfile
import unittest

api = runpy.run_path(str(Path(__file__).with_name('glovebox-projects.py')))


class MigrationTest(unittest.TestCase):
    def test_mixed_rollouts_and_path_changes(self):
        with tempfile.TemporaryDirectory() as tmp:
            h = Path(tmp).resolve()
            vault = h / 'Host'
            vault.mkdir()
            device = 'test'
            config = dict(vaultPath=str(vault), pairedClients=[dict(clientId=device)])
            key = api['digest'](json.dumps([str(vault), device, 'Study'], separators=(',', ':')))[:16]
            home = h / '.glovebox' / key
            home.mkdir(parents=True)
            (h/'.glovebox/projects').mkdir()
            project = h/'Glovebox/Study'
            work = project/'workspace'/key
            work.mkdir(parents=True)
            sessions = project/'sessions'/key
            sessions.mkdir(parents=True)
            (home/'sessions').symlink_to(sessions)
            db = sqlite3.connect(home/'state_5.sqlite')
            db.execute('create table threads (id integer primary key,rollout_path text,cwd text)')
            for i, base in enumerate([sessions, home/'sessions']):
                f = base / f'rollout-{i}.jsonl'
                f.write_text('test')
                db.execute('insert into threads values (?,?,?)',(i,str(f),str(work)))
            db.commit()
            db.close()
            api['migrate'](h,config,True)
            root = next((h/'.glovebox/projects').iterdir())/'codex'
            dest = h/'other-home'
            dest.mkdir()
            os.rename(h/'.glovebox', dest/'.glovebox')
            os.rename(h/'Glovebox', dest/'Glovebox')
            relocated = dest/root.relative_to(h)
            target = dest/'Glovebox/Study/workspace'
            api['rebase'](relocated/'state_5.sqlite',root,relocated,project/'workspace',target)
            db = sqlite3.connect(relocated/'state_5.sqlite')
            for f, cwd in db.execute('select rollout_path,cwd from threads'):
                self.assertEqual(Path(f).read_text(),'test')
                self.assertEqual(Path(cwd),target)
            db.close()


if __name__ == '__main__':
    unittest.main()
