import { createHash, randomUUID } from 'node:crypto';
import { renameSync, existsSync, readFileSync, readdirSync, writeFileSync, lstatSync, mkdirSync, readlinkSync, realpathSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, sep } from 'node:path';

import { validateHostFolder } from './hostManagement';

export function privateDir(parent: string, name: string): string {
  const dir = join(parent, name);
  try { mkdirSync(dir, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(dir) !== dir) {
    throw new Error('Refusing redirected code workspace.');
  }
  if (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077))) {
    throw new Error('Refusing unsafe code workspace permissions.');
  }
  return dir;
}

function link(target: string, path: string): void {
  try { symlinkSync(target, path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || readlinkSync(path) !== target) {
      throw new Error('Unexpected Codex runtime link.');
    }
  }
}


interface Project {
  id: string;
  folder: string;
  bindings: { device: string; vault: string }[];
  workspaces: string[];
  references: string[];
}

function deviceKey(clientId: string) {
  return createHash('sha256').update(clientId).digest('hex');
}

function checkName(name: string) {
  if (typeof name !== 'string' || !name.trim() || name.startsWith('.')
    || /[\\/:]/u.test(name) || Array.from(name).some(c => c.charCodeAt(0) < 32)
    || Buffer.byteLength(name) > 255) throw new Error('Invalid device Vault name.');
  return name.normalize('NFC');
}

function projects(home: string) {
  return privateDir(privateDir(realpathSync(home), '.glovebox'), 'projects');
}

export function deviceProjects(clientId: string, home = homedir(), vaultName?: string): Project[] {
  if (!existsSync(join(home, '.glovebox', 'projects'))) return [];
  const dir = projects(home);
  const accessible: Project[] = [];
  for (const id of readdirSync(dir)) {
    if (!/^[0-9a-f-]{36}$/.test(id)) continue;
    const file = join(privateDir(dir, id), 'project.json');
    if (!lstatSync(file).isFile()) throw new Error('Invalid Glovebox project file.');
    const project = JSON.parse(readFileSync(file, 'utf8')) as Project;
    if (project.id !== id || !Array.isArray(project.bindings) || !Array.isArray(project.references)
      || !Array.isArray(project.workspaces)) throw new Error('Invalid Glovebox project registration.');
    checkName(project.folder);
    if (project.bindings.some(b => b.device === deviceKey(clientId) &&
      (vaultName === undefined || b.vault === checkName(vaultName)))) accessible.push(project);
  }
  return accessible;
}

const defaults = `default_permissions = "glovebox"
[permissions.glovebox]
extends = ":workspace"
[permissions.glovebox.filesystem]
":root" = "deny"
":minimal" = "read"
":tmpdir" = "deny"
":slash_tmp" = "deny"
[permissions.glovebox.network]
enabled = false
`;

export function mobileScope(vault: string, clientId: string, home = homedir(), vaultName = basename(vault)) {
  const name = checkName(vaultName);
  const root = realpathSync(home);
  const source = realpathSync(vault);
  for (const path of [join(root, 'Glovebox'), join(root, '.glovebox')]) {
    if (source === path || source.startsWith(path + sep) || path.startsWith(source + sep)) {
      throw new Error('Code workspace overlaps the Vault.');
    }
  }
  const visible = privateDir(root, 'Glovebox');
  const device = deviceKey(clientId);
  const matches = deviceProjects(clientId, root).filter(p =>
    p.bindings.some(b => b.device === device && b.vault === name));
  if (matches.length > 1) throw new Error('Ambiguous Vault binding. Check the Mac project settings.');
  let project = matches[0];
  if (!project) {
    if (readdirSync(privateDir(root,'.glovebox')).some(p => /^[0-9a-f]{16}$/.test(p))) {
      throw new Error('Migrate existing Glovebox projects on the Mac before opening another Vault.');
    }
    const id = randomUUID();
    let folder = name;
    if (existsSync(join(visible, folder))) {
      const known = existsSync(join(root,'.glovebox','projects')) && readdirSync(projects(root)).some(key => {
        if (!/^[0-9a-f-]{36}$/.test(key)) return false;
        const meta = join(projects(root), key, 'project.json');
        if (!lstatSync(meta).isFile()) throw new Error('Invalid project registration.');
        return JSON.parse(readFileSync(meta, 'utf8')).folder === name;
      });
      if (!known) throw new Error('An unregistered workspace exists. Migrate it on the Mac first.');
      folder = name + ' (' + id.slice(0, 8) + ')';
    }
    mkdirSync(join(visible, folder), { mode: 0o700 });
    project = { id, folder, bindings: [{ device, vault: name }], references: [], workspaces: [] };
    writeFileSync(join(privateDir(projects(root), id), 'project.json'), JSON.stringify(project, null, 2),
      { flag: 'wx', mode: 0o600 });
  }
  if (!existsSync(join(visible, project.folder))) throw new Error('Restore the missing Mac project folder before continuing.');
  const workspace = privateDir(privateDir(visible, project.folder), 'workspace');
  const codexHome = privateDir(privateDir(projects(root), project.id), 'codex');
  const sessions = privateDir(codexHome, 'sessions');
  const file = join(codexHome, 'config.toml');
  if (!existsSync(file)) writeFileSync(file, defaults, { flag: 'wx', mode: 0o600 });
  if (!lstatSync(file).isFile()) throw new Error('Redirected project config.');
  const shared = process.env.CODEX_HOME || join(root, '.codex');
  link(join(shared, 'auth.json'), join(codexHome, 'auth.json'));
  return { workspace, codexHome, sessions, project };
}

type Grants = Pick<Project, 'workspaces' | 'references'>;

export function checkGrants(project: Grants, workspace: unknown, contexts: unknown) {
  if ((workspace !== undefined && !project.workspaces.includes(workspace as string)) ||
    (contexts !== undefined && (!Array.isArray(contexts) || contexts.some(p => !project.references.includes(p))))) {
    throw new Error('Folder access needs a Mac grant for this Vault. Use the default workspace or remove the unapproved link.');
  }
}

export function approvedFolders(list: Grants[], input: unknown) {
  const paths = [...new Set(list.flatMap(p => [...p.workspaces, ...p.references]))];
  if (!input) return { path: '', selectable: false, entries: paths.map(path => ({ path, name: basename(path) })) };
  if (typeof input !== 'string' || !paths.includes(input)) throw new Error('Folder is not approved on this Mac.');
  return { path: input, selectable: true, entries: [] };
}

export function sessionRoot(clientId: string, threadId: unknown, vaultName?: string, home = homedir()) {
  if (typeof threadId !== 'string' || !/^[0-9a-f-]{36}$/i.test(threadId)) return undefined;
  for (const project of deviceProjects(clientId, home, vaultName)) {
    const root = join(projects(home), project.id, 'codex', 'sessions');
    if (!existsSync(root) || realpathSync(root) !== root) continue;
    const match = readdirSync(root, { recursive: true, withFileTypes: true })
      .find(e => e.isFile() && e.name.endsWith('-' + threadId + '.jsonl'));
    if (match) return root;
  }
  return undefined;
}

export function mobileWorkspace(vault: string, clientId: string, home = homedir(), vaultName?: string) {
  return mobileScope(vault, clientId, home, vaultName).workspace;
}


export function changeGrant(id: string, mode: string, folder: string, vault: string, home = homedir()) {
  if (!/^[0-9a-f-]{36}$/.test(id) || !['read','write','revoke'].includes(mode) || !folder) {
    throw new Error('Usage: --project-folder PROJECT_UUID read|write|revoke ABSOLUTE_PATH HOST_ROOT');
  }
  const dir = join(projects(home), id);
  const meta = join(dir, 'project.json');
  if (realpathSync(meta) !== meta || !lstatSync(meta).isFile()) throw new Error('Unsafe project file.');
  const project = JSON.parse(readFileSync(meta, 'utf8')) as Project;
  if (project.id !== id) throw new Error('Project ID mismatch.');
  project.references = project.references.filter(p => p !== folder);
  project.workspaces = project.workspaces.filter(p => p !== folder);
  if (mode !== 'revoke') {
    validateHostFolder(folder, vault, 'Project', home);
    const other = mode === 'read' ? project.workspaces : project.references;
    if (other.some(p => p.startsWith(folder + sep) || folder.startsWith(p + sep))) {
      throw new Error('Read and write grants cannot overlap.');
    }
    (mode === 'read' ? project.references : project.workspaces).push(folder);
  }
  const temp = join(dir, randomUUID() + '.tmp');
  writeFileSync(temp, JSON.stringify(project, null, 2), { mode: 0o600, flag: 'wx' });
  renameSync(temp, meta);
}
