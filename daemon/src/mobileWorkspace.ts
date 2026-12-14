import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readlinkSync, realpathSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, sep } from 'node:path';

function privateDir(parent: string, name: string): string {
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

export function mobileScope(vault: string, clientId: string, home = homedir(), vaultName = basename(vault)) {
  if (typeof vaultName !== 'string' || !vaultName.trim() || vaultName.startsWith('.')
    || /[\\/:]/u.test(vaultName) || Array.from(vaultName).some(c => c.charCodeAt(0) < 32)
    || Buffer.byteLength(vaultName) > 255) throw new Error('Invalid device Vault name.');
  const source = realpathSync(vault);
  const root = realpathSync(home);
  const name = vaultName.normalize('NFC');
  const key = createHash('sha256').update(JSON.stringify([source, clientId, name])).digest('hex').slice(0, 16);
  for (const path of [join(root, 'Glovebox'), join(root, '.glovebox')]) {
    if (source === path || source.startsWith(path + sep) || path.startsWith(source + sep)) {
      throw new Error('Code workspace overlaps the Vault.');
    }
  }
  const project = privateDir(privateDir(root, 'Glovebox'), name);
  const workspace = privateDir(privateDir(project, 'workspace'), key);
  const sessions = privateDir(privateDir(project, 'sessions'), key);
  const codexHome = privateDir(privateDir(root, '.glovebox'), key);
  link(sessions, join(codexHome, 'sessions'));
  // Share host login and tool configuration without placing them in the project or copying credentials.
  const shared = process.env.CODEX_HOME || join(root, '.codex');
  for (const file of ['auth.json', 'config.toml', 'skills', 'AGENTS.md']) {
    link(join(shared, file), join(codexHome, file));
  }
  return { workspace, codexHome, sessions };
}

export function mobileWorkspace(vault: string, clientId: string, home = homedir(), vaultName?: string) {
  return mobileScope(vault, clientId, home, vaultName).workspace;
}
