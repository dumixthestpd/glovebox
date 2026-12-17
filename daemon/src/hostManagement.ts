import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  closeSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync,
  statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { parse as parseToml } from 'smol-toml';

function hostedPreset(name: string, title: string, purpose: string, tools: string[]) {
  const url = 'https://' + name + '.caseyjhand.com/mcp';
  return {
    title,
    summary: purpose + ' This third-party service receives tool arguments at ' + url
      + '. Use public queries only. No local package or API key is required.',
    config: () => [
      '[mcp_servers.' + name + ']',
      'url = ' + JSON.stringify(url),
      'startup_timeout_sec = 12',
      'tool_timeout_sec = 30',
      'enabled_tools = ' + JSON.stringify(tools),
    ].join('\n'),
  };
}

const MCP_PRESETS = {
  zotero: {
    title: 'Zotero local library',
    summary: 'Install zotero-mcp-server 0.18.0 for local Zotero search and read-only article access.',
    config: (home: string) => [
      '[mcp_servers.zotero]',
      `command = ${JSON.stringify(join(home, '.local/bin/zotero-mcp'))}`,
      'startup_timeout_sec = 30',
      'enabled_tools = ["zotero_get_annotations", "zotero_get_notes", "zotero_get_page_layout", "zotero_get_item_metadata", "zotero_get_item_fulltext", "zotero_get_collections", "zotero_get_collection_items", "zotero_get_item_children", "zotero_get_tags", "zotero_list_libraries", "zotero_get_recent", "zotero_read_pdf_pages", "zotero_search_items", "zotero_search_by_citation_key", "zotero_advanced_search", "zotero_search_collections", "zotero_get_pdf_outline"]',
      'env = { ZOTERO_LOCAL = "true", ZOTERO_LOCAL_WRITE = "false", ZOTERO_MCP_SCHEMA_REFRESH = "0" }',
    ].join('\n'),
  },
  openalex: hostedPreset('openalex', 'OpenAlex · literature and citations',
    'Find publications, authors, references and citing papers.', [
      'openalex_search_entities', 'openalex_resolve_name', 'openalex_get_citation_graph',
      'openalex_describe_fields', 'openalex_analyze_trends',
    ]),
  pubchem: hostedPreset('pubchem', 'PubChem · compounds and structures',
    'Search compound names, molecular properties and structures.', [
      'pubchem_search_compounds', 'pubchem_get_compound_details', 'pubchem_get_compound_image',
      'pubchem_get_compound_xrefs',
    ]),
  calculator: hostedPreset('calculator', 'Calculator · math and units',
    'Calculate expressions, convert units, simplify algebra and differentiate.', ['calculate']),
  'sequential-thinking': {
    title: 'Sequential Thinking',
    summary: 'Install the official sequential-thinking MCP server 2026.8.31 with its single reasoning tool.',
    config: (home: string) => [
      '[mcp_servers.sequential-thinking]',
      `command = ${JSON.stringify(join(home, '.local/share/glovebox/mcp/sequential-thinking/node_modules/.bin/mcp-server-sequential-thinking'))}`,
      'startup_timeout_sec = 30',
      'enabled_tools = ["sequentialthinking"]',
    ].join('\n'),
  },
} as const;

export type McpPreset = keyof typeof MCP_PRESETS;

type PendingInstall = { preset: McpPreset; clientId: string; expiresAt: number };

function isInside(root: string, target: string): boolean {
  return target === root || target.startsWith(root + sep);
}

function allowedRoots(home = homedir()): string[] {
  return ['Documents', 'Desktop', 'Downloads', 'Developer', 'Projects']
    .map(name => join(home, name))
    .filter(path => {
      try { return !lstatSync(path).isSymbolicLink() && statSync(path).isDirectory(); }
      catch { return false; }
    });
}

function hasSymlinkBetween(root: string, target: string): boolean {
  const relative = target.slice(root.length).split(sep).filter(Boolean);
  let cursor = root;
  for (const part of relative) {
    cursor = join(cursor, part);
    try { if (lstatSync(cursor).isSymbolicLink()) return true; }
    catch { return true; }
  }
  return false;
}

export function browseHostFolders(input: unknown, vaultPath: string, home = homedir()) {
  const roots = allowedRoots(home).map(path => realpathSync(path));
  if (input === undefined) return { path: home, selectable: false, entries: roots.map(path => ({ name: basename(path), path })) };
  if (typeof input !== 'string' || !input.startsWith('/') || input.includes('\0')) throw new Error('Invalid folder path.');
  if (resolve(input) !== input) throw new Error('Folder path must be canonical.');
  if (input.slice(home.length).split(sep).some(part => part.startsWith('.'))) throw new Error('Hidden folders are unavailable.');
  if (input === home) return { path: home, selectable: false, entries: roots.map(path => ({ name: basename(path), path })) };
  try { if (lstatSync(input).isSymbolicLink()) throw new Error('Folder browsing does not follow symbolic links.'); }
  catch (error) { if (error instanceof Error && error.message.includes('symbolic links')) throw error; }
  let directory: string;
  try { directory = realpathSync(input); } catch { throw new Error('Folder not found.'); }
  const root = roots.find(candidate => isInside(candidate, input));
  if (!root || directory !== input || hasSymlinkBetween(root, input)) throw new Error('Folder browsing is limited to real folders in Documents, Desktop, Downloads, Developer and Projects.');
  const vault = realpathSync(vaultPath);
  const notes = join(home, 'Documents', 'Obsidian');
  if (isInside(notes, directory) || isInside(vault, directory)) throw new Error('The Obsidian Vault is not available as a host workspace.');
  const entries = readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (entry.name.startsWith('.') || !entry.isDirectory() || entry.isSymbolicLink()) return [];
    const path = join(directory, entry.name);
    try {
      const resolved = realpathSync(path);
      if (resolved !== path || !roots.some(root => isInside(root, resolved)) || isInside(vault, resolved) || isInside(notes, resolved)) return [];
      return [{ name: entry.name, path: resolved }];
    } catch { return []; }
  }).sort((a, b) => a.name.localeCompare(b.name));
  const parent = roots.includes(directory) ? home : dirname(directory);
  const overlapsVault = isInside(directory, vault) || isInside(vault, directory);
  return { path: directory, ...(parent ? { parent } : {}), selectable: !roots.includes(directory) && !overlapsVault, entries };
}

export function validateHostFolder(input: unknown, vaultPath: string, label: string, home = homedir()): string {
  if (typeof input !== 'string' || !input.startsWith('/') || input.includes('\0')) throw new Error(`Invalid ${label} folder.`);
  if (resolve(input) !== input) throw new Error(`${label} folder path must be canonical.`);
  try { if (lstatSync(input).isSymbolicLink()) throw new Error(`${label} folder must be a real folder without symbolic links.`); }
  catch (error) { if (error instanceof Error && error.message.includes('symbolic link')) throw error; }
  let resolved: string;
  try { resolved = realpathSync(input); } catch { throw new Error(`${label} folder does not exist.`); }
  if (!statSync(resolved).isDirectory()) throw new Error(`${label} path must be a folder.`);
  const roots = allowedRoots(home).map(path => realpathSync(path));
  const root = roots.find(candidate => isInside(candidate, input));
  if (!root || resolved !== input || roots.includes(resolved) || hasSymlinkBetween(root, input)) throw new Error(`${label} folder must be a real folder inside Documents, Desktop, Downloads, Developer or Projects.`);
  if (resolved.slice(home.length).split(sep).some(part => part.startsWith('.'))) throw new Error(`${label} folder cannot be hidden.`);
  const vault = realpathSync(vaultPath);
  const notes = join(home, 'Documents', 'Obsidian');
  if (isInside(notes, resolved) || isInside(resolved, notes) || isInside(vault, resolved) || isInside(resolved, vault)) throw new Error(`${label} folder cannot overlap the Obsidian Vault.`);
  if (resolved === join(home, '.codex') || isInside(join(home, '.codex'), resolved)
    || resolved === join(home, '.glovebox') || isInside(join(home, '.glovebox'), resolved)) {
    throw new Error(`${label} folder cannot be a Codex configuration directory.`);
  }
  return resolved;
}

function globalConfigPath(home = homedir()): string {
  return join(home, '.codex', 'config.toml');
}

function configHasServer(content: string, name: string): boolean {
  try {
    const parsed = parseToml(content) as { mcp_servers?: Record<string, unknown> };
    return Object.hasOwn(parsed.mcp_servers ?? {}, name);
  } catch { throw new Error('Codex config.toml is invalid. Fix it in Codex before installing an MCP.'); }
}

function appendServer(content: string, block: string): string {
  return `${content.trimEnd()}\n\n${block}\n`;
}

function run(command: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: 'ignore', env: process.env });
    const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error('MCP installation timed out.')); }, 5 * 60_000);
    child.once('error', () => { clearTimeout(timer); reject(new Error(`Could not start ${basename(command)}.`)); });
    child.once('exit', code => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`MCP installation failed (${code ?? 'terminated'}).`));
    });
  });
}

export class HostManagement {
  private readonly pending = new Map<string, PendingInstall>();

  constructor(private readonly vaultPath: string, private readonly home = homedir(),
    private readonly configFile = globalConfigPath(home)) {}

  browse(path?: unknown) { return browseHostFolders(path, this.vaultPath, this.home); }

  workspace(path: unknown) { return validateHostFolder(path, this.vaultPath, 'Workspace', this.home); }

  context(path: unknown) { return validateHostFolder(path, this.vaultPath, 'Linked context', this.home); }

  validateSelection(workspace: unknown, contexts: unknown) {
    const selectedWorkspace = workspace === undefined ? undefined : this.workspace(workspace);
    if (contexts === undefined) return { workspacePath: selectedWorkspace, contextPaths: [] as string[] };
    if (!Array.isArray(contexts) || contexts.length > 8) throw new Error('Link up to eight context folders.');
    if (selectedWorkspace) {
      for (const context of contexts) {
        if (typeof context === 'string') {
          let candidate: string;
          try { candidate = realpathSync(context); } catch { continue; }
          if (isInside(selectedWorkspace, candidate) || isInside(candidate, selectedWorkspace)) {
            throw new Error('A linked context folder cannot overlap the writable workspace.');
          }
        }
      }
    }
    const contextPaths = [...new Set(contexts.map(path => this.context(path)))];
    for (const context of contextPaths) {
      if (selectedWorkspace && (isInside(selectedWorkspace, context) || isInside(context, selectedWorkspace))) {
        throw new Error('A linked context folder cannot overlap the writable workspace.');
      }
    }
    return { workspacePath: selectedWorkspace, contextPaths };
  }

  presets() {
    const content = readFileSync(this.configFile, 'utf8');
    return Object.entries(MCP_PRESETS).map(([key, value]) => ({
      preset: key,
      title: value.title,
      installed: configHasServer(content, key),
    }));
  }

  prepareInstall(preset: unknown, clientId: string) {
    this.expire();
    if (this.pending.size >= 128) throw new Error('Too many pending installation requests. Wait five minutes.');
    if (typeof preset !== 'string' || !Object.hasOwn(MCP_PRESETS, preset)) throw new Error('Choose a supported MCP preset.');
    const key = preset as McpPreset;
    const definition = MCP_PRESETS[key];
    const content = readFileSync(this.configFile, 'utf8');
    if (configHasServer(content, key)) return { installed: true, preset: key, summary: `${definition.title} is already configured in this Codex configuration.` };
    const token = randomBytes(24).toString('hex');
    this.pending.set(token, { preset: key, clientId, expiresAt: Date.now() + 5 * 60_000 });
    return { installed: false, preset: key, token, summary: `${definition.summary} This updates the active Codex configuration after you confirm.` };
  }

  async commitInstall(token: unknown, clientId: string) {
    this.expire();
    if (typeof token !== 'string') throw new Error('Invalid MCP approval.');
    const pending = this.pending.get(token);
    if (!pending || pending.clientId !== clientId) throw new Error('MCP approval expired or belongs to another device.');
    this.pending.delete(token);
    const home = this.home;
    const definition = MCP_PRESETS[pending.preset];
    const configPath = this.configFile;
    const previous = readFileSync(configPath, 'utf8');
    if (configHasServer(previous, pending.preset)) return { message: `${definition.title} is already configured.` };
    if (pending.preset === 'sequential-thinking') {
      const installRoot = join(home, '.local/share/glovebox/mcp/sequential-thinking');
      mkdirSync(installRoot, { recursive: true, mode: 0o700 });
      await run('npm', ['install', '--prefix', installRoot, '--no-save', '--ignore-scripts', '--no-audit', '--no-fund', '@modelcontextprotocol/server-sequential-thinking@2026.8.31'], installRoot);
      if (!statSync(join(installRoot, 'node_modules/@modelcontextprotocol/server-sequential-thinking/dist/index.js')).isFile()) {
        throw new Error('Installed MCP package did not contain its expected entry point.');
      }
    } else if (pending.preset === 'zotero') {
      await run('uv', ['tool', 'install', '--from', 'zotero-mcp-server==0.18.0', 'zotero-mcp-server'], home);
      if (!statSync(join(home, '.local/bin/zotero-mcp')).isFile()) throw new Error('Zotero MCP executable is missing after installation.');
    }
    const configDir = dirname(configPath);
    const lockDir = join(configDir, '.glovebox-mcp-install.lock');
    try { mkdirSync(lockDir, { mode: 0o700 }); }
    catch { throw new Error('Another MCP configuration change is in progress. Try again shortly.'); }
    let temp: string | undefined;
    try {
      const latest = readFileSync(configPath, 'utf8');
      if (configHasServer(latest, pending.preset)) return { message: `${definition.title} was configured in another session.` };
      const info = lstatSync(configPath);
      if (info.isSymbolicLink() || !info.isFile() || realpathSync(configDir) !== configDir) {
        throw new Error('Refusing to replace a redirected Codex configuration.');
      }
      const updated = appendServer(latest, definition.config(home));
      parseToml(updated);
      temp = join(configDir, `.config.toml.${randomBytes(8).toString('hex')}.tmp`);
      const descriptor = openSync(temp, 'wx', info.mode & 0o777);
      try { writeFileSync(descriptor, updated); }
      finally { closeSync(descriptor); }
      renameSync(temp, configPath);
      temp = undefined;
    } finally {
      if (temp) {
        try { unlinkSync(temp); } catch { /* best-effort temp cleanup */ }
      }
      rmdirSync(lockDir);
    }
    return { message: `${definition.title} installed and registered in the active Codex configuration. Start a new conversation to load it.` };
  }

  private expire() {
    const now = Date.now();
    for (const [token, request] of this.pending) if (request.expiresAt < now) this.pending.delete(token);
  }
}
