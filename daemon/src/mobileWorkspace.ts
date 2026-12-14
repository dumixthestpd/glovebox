import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';

export function mobileWorkspace(vault: string, clientId: string, home = homedir()): string {
  const source = realpathSync(vault);
  const key = createHash('sha256').update(JSON.stringify([source, clientId])).digest('hex');
  const dir = join(realpathSync(home), '.pocket-codex', 'workspaces', key);
  const overlaps = (a: string, b: string) => a === b || a.startsWith(b + sep) || b.startsWith(a + sep);
  if (overlaps(source, dir)) throw new Error('Code workspace overlaps the Vault.');
  for (const part of [join(realpathSync(home), '.pocket-codex'), join(realpathSync(home), '.pocket-codex', 'workspaces'), dir]) {
    mkdirSync(part, { recursive: true, mode: 0o700 });
    const info = lstatSync(part);
    if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(part) !== part) {
      throw new Error('Refusing redirected code workspace.');
    }
    if (process.getuid && (info.uid !== process.getuid() || (info.mode & (part === dir ? 0o077 : 0o022)))) {
      throw new Error('Refusing unsafe code workspace permissions.');
    }
  }
  return dir;
}
