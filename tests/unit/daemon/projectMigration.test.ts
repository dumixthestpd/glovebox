import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { approvedFolders, changeGrant, checkGrants, mobileScope } from '../../../daemon/src/mobileWorkspace';

it('keeps the project independent of host path, isolates clients and rejects ambiguous adoption', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gb-project-')));
  try {
    const vault = join(home, 'host');
    mkdirSync(vault);
    const scope = mobileScope(vault, 'tablet', home, 'Study');
    expect(scope.workspace).toBe(join(home, 'Glovebox/Study/workspace'));
    expect(scope.sessions).toBe(join(scope.codexHome, 'sessions'));
    expect(scope.codexHome).toMatch(/\.glovebox\/projects\/[\da-f-]{36}\/codex$/);
    expect(readFileSync(join(scope.codexHome,'config.toml'), 'utf8')).toContain('":root" = "deny"');
    expect(existsSync(join(scope.codexHome,'skills'))).toBe(false);
    renameSync(vault, vault + '2');
    expect(mobileScope(vault+'2', 'tablet', home, 'Study')).toEqual(scope);
    expect(mobileScope(vault+'2', 'other', home, 'Study').workspace).not.toBe(scope.workspace);
    mkdirSync(join(home, 'Glovebox/Legacy'));
    expect(() => mobileScope(vault+'2','tablet',home,'Legacy')).toThrow(/migrat/i);
    rmSync(scope.sessions, { recursive: true });
    symlinkSync(vault+'2', scope.sessions);
    expect(() => mobileScope(vault+'2','tablet',home,'Study')).toThrow();
  } finally { rmSync(home, { recursive:true,force:true }); }
});

it('restricts external folder choices to exact grants and keeps Vault copies private', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gb-policy-')));
  try {
    const project = { workspaces: [join(home,'Documents/Code')], references: [join(home,'Documents/Reading')] };
    const vault = join(home,'host');
    for(const p of [vault, ...project.workspaces, ...project.references]) mkdirSync(p, { recursive:true });
    expect(() => checkGrants(project, project.references[0], [])).toThrow();
    expect(() => checkGrants(project, undefined, [join(home,'Documents')])).toThrow();
    expect(() => checkGrants(project, project.workspaces[0], project.references)).not.toThrow();
    expect(approvedFolders([project],undefined).entries).toHaveLength(2);
    expect(() => approvedFolders([project],home)).toThrow();
  } finally { rmSync(home,{recursive:true,force:true}); }
});

it('requires a Mac grant and permits revocation after a folder is removed', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gb-grants-')));
  try {
    const vault = join(home, 'host');
    const ref = join(home,'Documents/Papers');
    const notes = join(home,'Documents/Obsidian/Vault');
    for (const path of [vault, ref, notes]) mkdirSync(path, {recursive:true});
    const scope = mobileScope(vault,'ipad',home,'Paper');
    const id = scope.project.id;
    changeGrant(id,'read',ref,vault,home);
    expect(mobileScope(vault,'ipad',home,'Paper').project.references).toEqual([ref]);
    expect(() => changeGrant(id,'write',notes,vault,home)).toThrow(/Vault/);
    rmSync(ref,{recursive:true});
    changeGrant(id,'revoke',ref,vault,home);
    expect(mobileScope(vault,'ipad',home,'Paper').project.references).toEqual([]);
  } finally { rmSync(home,{recursive:true,force:true}); }
});
