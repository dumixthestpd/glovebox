import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { browseHostFolders, HostManagement, validateHostFolder } from '../../../daemon/src/hostManagement';

const temporaryHomes: string[] = [];
afterEach(() => {
  for (const path of temporaryHomes.splice(0)) rmSync(path, { recursive: true });
});

function fixture() {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'glovebox-host-'));
  temporaryHomes.push(home);
  const documents = join(home, 'Documents');
  const project = join(documents, 'Project');
  const context = join(documents, 'Papers');
  const vault = join(documents, 'Vault');
  const config = join(home, '.codex');
  for (const dir of [project, context, vault, config]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(config, 'config.toml'), '[mcp_servers.existing]\ncommand = "true"\n');
  return { home, documents, project, context, vault, config };
}

describe('host workspace selection', () => {
  it('lists only configured user roots and real child folders', () => {
    const f = fixture();
    const roots = browseHostFolders(undefined, f.vault, f.home);
    expect(roots.entries.map(item => item.name)).toEqual(['Documents']);
    const result = browseHostFolders(f.documents, f.vault, f.home);
    expect(result.parent).toBe(f.home);
    expect(result.entries.map(item => item.name)).toEqual(['Papers', 'Project']);
    expect(result.entries.some(item => item.name === 'Vault')).toBe(false);
  });

  it('rejects symlinks, hidden folders and vault overlap', () => {
    const f = fixture();
    const link = join(f.documents, 'Linked');
    symlinkSync(f.project, link);
    expect(() => validateHostFolder(link, f.vault, 'Workspace', f.home)).toThrow(/real folder/);
    expect(() => validateHostFolder(f.documents, f.vault, 'Workspace', f.home)).toThrow(/inside/);
    expect(() => validateHostFolder(f.vault, f.vault, 'Workspace', f.home)).toThrow(/overlap/);
  });

  it('rejects linked context overlapping the writable workspace', () => {
    const f = fixture();
    const management = new HostManagement(f.vault, f.home);
    expect(() => management.validateSelection(f.project, [f.project])).toThrow(/overlap/);
    expect(() => management.validateSelection(f.project, [f.documents])).toThrow(/overlap/);
    expect(management.validateSelection(f.project, [f.context])).toMatchObject({ workspacePath: f.project, contextPaths: [f.context] });
  });

  it('blocks hidden paths and refuses unlisted installers', () => {
    const f = fixture();
    const hidden = join(f.project, '.private');
    mkdirSync(hidden);
    expect(() => browseHostFolders(hidden, f.vault, f.home)).toThrow(/hidden/i);
    expect(() => new HostManagement(f.vault, f.home).prepareInstall('arbitrary', 'device')).toThrow(/preset/);
  });

  it.each(['openalex', 'pubchem', 'calculator'])('only registers %s with a confirmed project request', async name => {
    const f = fixture();
    const path = join(f.config, 'config.toml');
    const management = new HostManagement(f.vault, f.home, path);
    const before = readFileSync(path, 'utf8');
    const proposal = management.prepareInstall(name, 'device');
    expect(proposal.summary).toContain(name + '.caseyjhand.com');
    expect(readFileSync(path, 'utf8')).toBe(before);
    await management.commitInstall(proposal.token, 'device');
    const installed = readFileSync(path, 'utf8');
    expect(installed).toContain(before.trim());
    expect(installed).toContain('https://' + name + '.caseyjhand.com/mcp');
    expect(installed).toContain('enabled_tools = [');
    expect(management.presets()).toContainEqual(expect.objectContaining({ preset: name, installed: true }));
    await expect(management.commitInstall(proposal.token, 'device')).rejects.toThrow();
  });

  it('binds install confirmation tokens to the requesting device', async () => {
    const f = fixture();
    const management = new HostManagement(f.vault, f.home);
    const pending = management.prepareInstall('sequential-thinking', 'device-a');
    expect(pending).toMatchObject({ installed: false, preset: 'sequential-thinking' });
    await expect(management.commitInstall(pending.token, 'device-b')).rejects.toThrow(/another device/);
    expect(management.presets()).toEqual(expect.arrayContaining([
      expect.objectContaining({ preset: 'zotero', installed: false }),
      expect.objectContaining({ preset: 'sequential-thinking', installed: false }),
    ]));
  });
});

it('keeps the Obsidian tree out of password-approved folder browsing', () => {
  const f = fixture();
  const notes = join(f.documents, 'Obsidian');
  mkdirSync(notes);
  expect(browseHostFolders(f.documents, f.vault, f.home).entries.map(e => e.name)).not.toContain('Obsidian');
  expect(() => browseHostFolders(notes, f.vault, f.home)).toThrow();
});
