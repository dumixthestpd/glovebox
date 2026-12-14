import type { HostWorkspace } from '../core/runtime/ChatRuntime';

interface LocalStore {
  vault: { getName(): string };
  loadLocalStorage?(key: string): unknown;
  saveLocalStorage?(key: string, value: HostWorkspace): void;
}

// Obsidian scopes App storage to a Vault. Keep Mac write permissions off synced notes.
const key = 'glovebox.vault-workspace';
const selections = new WeakMap<LocalStore, WorkspaceSelection>();

export class WorkspaceSelection {
  private readonly listeners = new Set<() => void>();
  value: HostWorkspace;

  static forVault(app: LocalStore) {
    let selection = selections.get(app);
    if (!selection) {
      selection = new WorkspaceSelection(app);
      selections.set(app, selection);
    }
    return selection;
  }

  private constructor(private app: LocalStore) {
    const saved = (app.loadLocalStorage ? app.loadLocalStorage(key)
      : JSON.parse(window.localStorage.getItem(this.legacyKey) ?? 'null')) as HostWorkspace | null;
    this.value = saved && Array.isArray(saved.contextPaths) && saved.contextPaths.every(p => typeof p === 'string')
      && (saved.workspacePath === undefined || typeof saved.workspacePath === 'string') ? saved : { contextPaths: [] };
  }

  private get legacyKey() { return JSON.stringify([this.app.vault.getName(), key]); }

  subscribe(render: () => void) {
    this.listeners.add(render);
    render();
    return () => { this.listeners.delete(render); };
  }

  save(value: HostWorkspace) {
    if (this.app.saveLocalStorage) this.app.saveLocalStorage(key, value);
    else window.localStorage.setItem(this.legacyKey, JSON.stringify(value));
    this.value = value;
    for (const render of this.listeners) render();
  }
}
