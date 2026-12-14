import type { HostWorkspace } from '../core/runtime/ChatRuntime';

interface LocalStore {
  vault?: { getName(): string };
  loadLocalStorage(key: string): unknown;
  saveLocalStorage(key: string, value: HostWorkspace): void;
}

// Obsidian's local store is Vault-specific. Never accept Mac write targets from synced note metadata.
export class WorkspaceSelection {
  value: HostWorkspace = { contextPaths: [] };
  onChange?: () => void;
  private id: string | null = null;

  constructor(private storage: LocalStore, id: string | null) {
    this.restore(id);
  }

  private get key() { return 'glovebox.workspace.' + this.id; }

  restore(id: string | null) {
    this.id = id;
    const saved = id ? this.read() : null;
    this.value = saved && Array.isArray(saved.contextPaths) ? saved : { contextPaths: [] };
    this.onChange?.();
  }

  // Obsidian before 1.8.7 has no Vault-local storage helpers.
  private get legacyKey() { return JSON.stringify([this.storage.vault?.getName(), this.key]); }

  private read(): HostWorkspace | null {
    if (this.storage.loadLocalStorage) return this.storage.loadLocalStorage(this.key) as HostWorkspace | null;
    return JSON.parse(window.localStorage.getItem(this.legacyKey) ?? 'null') as HostWorkspace | null;
  }

  bindDraft(id: string) {
    this.id = id;
    this.save(this.value);
  }

  save(value: HostWorkspace) {
    if (this.id) {
      if (this.storage.saveLocalStorage) this.storage.saveLocalStorage(this.key, value);
      else window.localStorage.setItem(this.legacyKey, JSON.stringify(value));
    }
    this.value = value;
    this.onChange?.();
  }
}
