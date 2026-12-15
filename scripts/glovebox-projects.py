"""Offline Glovebox migration and device binding. Run with the daemon stopped."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import tempfile
import unicodedata
import uuid


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def read(path):
    return json.loads(path.read_text())


def save(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, mode='w', delete=False) as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name, path)


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def checked(path):
    require(path.is_dir() and path.resolve() == path, 'Missing or redirected folder: ' + str(path))
    return path


def rebase(db, old, new, old_work, new_work):
    with sqlite3.connect(db) as conn:
        require(conn.execute('pragma quick_check').fetchone() == ('ok',), 'Bad state database')
        cols = {r[1] for r in conn.execute('pragma table_info(threads)')}
        require({'id', 'rollout_path', 'cwd'} <= cols, 'Unsupported Codex schema')
        for key, path, cwd in conn.execute('select id,rollout_path,cwd from threads').fetchall():
            try:
                relative = Path(path).relative_to(old)
            except ValueError:
                # Codex may have stored either the symlink path or its real target.
                require((old/'sessions').is_symlink(), 'Unrecognized transcript root')
                relative = Path('sessions') / Path(path).relative_to((old/'sessions').resolve())
            require(relative.parts[0] in ('sessions', 'archived_sessions') and '..' not in relative.parts,
                    'Unknown session location')
            target = new / relative
            conn.execute('update threads set rollout_path=?, cwd=? where id=?',
                         (str(target), str(new_work) if cwd == str(old_work) else cwd, key))
    conn.close()


def migrate(home, config, apply):
    old = checked(home / '.glovebox')
    visible = checked(home / 'Glovebox')
    if (old/'projects').exists():
        require(not any(checked(old/'projects').iterdir()), 'Already using registered projects')
    host = str(Path(config['vaultPath']).resolve())
    tasks = []
    for project in visible.iterdir():
        if project.name == '.DS_Store':
            continue
        checked(project)
        require({p.name for p in project.iterdir()} <= {'workspace','sessions','.DS_Store'}, 'Unexpected project files')
        for folder in checked(project/'workspace').iterdir():
            if folder.name == '.DS_Store':
                continue
            checked(folder)
            name = unicodedata.normalize('NFC', project.name)
            require(not name.startswith('.') and not any(c in name for c in ':\\'), 'Unsupported Vault name')
            matches = [c['clientId'] for c in config['pairedClients'] if
                       digest(json.dumps([host, c['clientId'], name], ensure_ascii=False, separators=(',', ':')))[:16] == folder.name]
            require(len(matches) == 1, 'No unique device binding for ' + name)
            scope = checked(old/folder.name)
            sessions = checked(project/'sessions'/folder.name)
            require((scope/'sessions').is_symlink() and (scope/'sessions').resolve() == sessions, 'Session link mismatch')
            tasks.append((name, folder, scope, sessions, digest(matches[0])))
            print(name, len(list(sessions.rglob('*.jsonl'))), 'transcripts')
        require({x.name for x in (project/'sessions').iterdir() if x.name != '.DS_Store'} ==
                {x.name for x in (project/'workspace').iterdir() if x.name != '.DS_Store'}, 'Unmatched sessions')
    require(tasks and {x.name for x in old.iterdir() if x.name not in ('.DS_Store','projects')} == {t[2].name for t in tasks},
            'Unregistered or missing runtime, leaving originals in place')
    if not apply:
        return
    base = Path(tempfile.mkdtemp(prefix='.glovebox-rollback-', dir=home))
    print('Rollback directory', base)
    stage = base/'new'
    stage.mkdir()
    for name, folder, scope, sessions, device in tasks:
        pid = str(uuid.uuid4())
        if (stage/'Glovebox'/name).exists():
            name_on_disk = name + ' (' + pid[:8] + ')'
        else:
            name_on_disk = name
        codex = stage/'.glovebox'/'projects'/pid/'codex'
        codex.mkdir(parents=True)
        work = stage/'Glovebox'/name_on_disk/'workspace'
        shutil.copytree(folder, work, symlinks=True)
        work.chmod(0o700)
        shutil.copytree(sessions, codex/'sessions', symlinks=True)
        final = old/'projects'/pid/'codex'
        for f in scope.iterdir():
            if f.name in ('generated_images','archived_sessions','memories') and f.is_dir():
                shutil.copytree(checked(f),codex/f.name,symlinks=True)
            elif (f.suffix == '.sqlite' or f.name in ('session_index.jsonl','history.jsonl')) and not f.name.startswith('logs_'):
                require(not f.is_symlink(), 'Unexpected runtime link')
                if f.suffix == '.sqlite':
                    shutil.copy2(f,codex/f.name)
                    wal = Path(str(f)+'-wal')
                    if wal.exists():
                        shutil.copy2(wal,codex/wal.name)
                    with sqlite3.connect(codex/f.name) as db:
                        require(db.execute('pragma quick_check').fetchone() == ('ok',), 'Damaged database')
                    db.close()
                    if f.name.startswith('state_'):
                        rebase(codex/f.name,scope,final,folder,home/work.relative_to(stage))
                else:
                    shutil.copy2(f,codex/f.name)
        save(codex.parent/'project.json',dict(id=pid,folder=name_on_disk,bindings=[dict(device=device,vault=name)],
                                             references=[],workspaces=[]))
    moved = []
    try:
        for src,dst in [(old,base/'.glovebox'),(visible,base/'Glovebox'),
                        (stage/'.glovebox',old),(stage/'Glovebox',visible)]:
            src.rename(dst)
            moved.append((src,dst))
    except BaseException:
        for a,b in reversed(moved):
            b.rename(a)
        raise


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action',choices=['migrate','list','bind','unbind','relocate'])
    parser.add_argument('--config', type=Path)
    parser.add_argument('--project')
    parser.add_argument('--device',type=int)
    parser.add_argument('--vault')
    parser.add_argument('--old-home',type=Path)
    parser.add_argument('--apply',action='store_true')
    args = parser.parse_args()
    home = Path.home().resolve()
    config = read(args.config) if args.config else {}
    if args.action == 'migrate':
        require(config, 'Specify the daemon --config path')
        return migrate(home,config,args.apply)
    projects = checked(home/'.glovebox'/'projects')
    devices = [digest(c['clientId']) for c in config.get('pairedClients',[])]
    if args.action == 'list':
        for n,key in enumerate(devices):
            print('Device',n,key[:10])
        for path in projects.glob('*/project.json'):
            p = read(path)
            print(p['id'],p['folder'],[(b['device'][:10],b['vault']) for b in p['bindings']])
        return
    require(args.project and str(uuid.UUID(args.project)) == args.project, 'Specify project UUID')
    path = checked(projects/args.project)/'project.json'
    p = read(path)
    require(p['id']==args.project,'Project mismatch')
    if args.action == 'relocate':
        source = args.old_home
        require(source and source.is_absolute(),'Specify the previous home path')
        dest = checked(path.parent/'codex')
        work = checked(home/'Glovebox'/p['folder']/'workspace')
        print('Update runtime paths and reset device and folder grants for',p['folder'])
        if args.apply:
            auth = dest/'auth.json'
            if auth.is_symlink():
                auth.unlink()
            require(not auth.exists(), 'Remove copied login data and sign in on the new host')
            for db in dest.glob('state_*.sqlite'):
                rebase(db,source/dest.relative_to(home),dest,source/work.relative_to(home),work)
            p.update(bindings=[],references=[],workspaces=[])
            save(path,p)
        return
    require(args.vault and args.device in range(len(devices)), 'Specify --config, --vault and paired --device number')
    binding = dict(device=devices[args.device],vault=unicodedata.normalize('NFC',args.vault))
    if args.action=='bind':
        for other in projects.glob('*/project.json'):
            require(binding not in read(other)['bindings'],'Binding already exists. Unbind it explicitly first.')
        p['bindings'].append(binding)
    else:
        p['bindings'].remove(binding)
    print(args.action,p['folder'],args.vault)
    if args.apply:
        save(path,p)


if __name__=='__main__':
    main()
