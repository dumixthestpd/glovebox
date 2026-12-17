import { type App, Modal, Notice, Setting } from 'obsidian';

import type { HostWorkspace } from '../core/runtime/ChatRuntime';
import { authorize } from './FullAccess';
import { getRemoteClient } from './registration';
import type { WorkspaceSelection } from './WorkspaceSelection';

interface Directory {
  path: string;
  parent?: string;
  entries: { name: string; path: string }[];
  selectable: boolean;
}

interface InstallPlan { token: string; summary: string; installed: boolean }

const defaults = 'Private Glovebox workspace';

export function mountWorkspaceButton(app: App, container: HTMLElement, selection: WorkspaceSelection,
  idle: () => boolean) {
  const button = container.createEl('button', { cls: 'pocket-codex-host-choice', attr: { type: 'button' } });
  container.prepend(button);
  const unsubscribe = selection.subscribe(() => {
    const { workspacePath, contextPaths } = selection.value;
    const label = workspacePath?.split('/').pop() ?? 'Default';
    button.setText('Mac workspace  ·  ' + label + (contextPaths.length ? '  ·  ' + contextPaths.length + ' linked' : '') + '  ›');
    button.setAttribute('aria-label', 'Workspace settings · ' + (workspacePath || defaults));
  });
  button.onclick = () => {
    if (!idle()) { new Notice('Finish the current turn before changing workspace.'); return; }
    const original = selection.value;
    new WorkspaceSettings(app, original, value => {
      if (!idle() || original !== selection.value || !button.isConnected) throw new Error('Workspace changed. Reopen settings.');
      selection.save(value);
    }).open();
  };
  return unsubscribe;
}

export class WorkspaceSettings extends Modal {
  private draft: HostWorkspace;
  private revision = 0;
  private folderPermit?: string;

  private forgetPermit() {
    if (this.folderPermit) void getRemoteClient().rpc('access.cancel',{id:this.folderPermit}).catch(() => undefined);
    this.folderPermit = undefined;
  }

  constructor(app: App, original: HostWorkspace, private save: (value: HostWorkspace) => void) {
    super(app);
    this.draft = { ...original, contextPaths: [...original.contextPaths] };
  }

  onOpen() {
    this.contentEl.addClass('pocket-codex-host-settings');
    this.home();
  }

  onClose() { this.revision++; this.forgetPermit(); }

  private page(title: string) {
    this.revision++;
    this.setTitle(title);
    this.contentEl.empty();
    this.contentEl.scrollTop = 0;
    return this.revision;
  }

  private button(label: string, action: () => void | Promise<void>, primary = false) {
    const button = this.contentEl.createEl('button', { text: label, cls: primary ? 'mod-cta' : '' });
    button.onclick = () => { void action(); };
    return button;
  }

  private home() {
    this.forgetPermit();
    this.page('Workspace · ' + this.app.vault.getName());
    this.contentEl.createEl('small', { text: 'All chats in this vault use these folders from their next turn.' });
    const root = this.draft.workspacePath;
    new Setting(this.contentEl).setName('Mac workspace').setDesc(root ?? defaults)
      .addButton(b => b.setButtonText('Choose').onClick(() => this.browse('work')));
    if (root) this.button('Use default', () => { delete this.draft.workspacePath; this.home(); });
    this.contentEl.createEl('small', { text: 'Codex can change files here without review. Choose a dedicated project folder.' });
    new Setting(this.contentEl).setName('Linked folders').setDesc('Read-only folders approved on the Mac for this project.')
      .addButton(b => b.setButtonText('Link folder').onClick(() => this.browse('link')));
    for (const path of this.draft.contextPaths) {
      new Setting(this.contentEl).setName(path)
        .addButton(b => b.setButtonText('Remove').onClick(() => {
          this.draft.contextPaths = this.draft.contextPaths.filter(p => p !== path);
          this.home();
        }));
    }
    this.button('Save workspace', () => {
      try {
        this.save(this.draft);
        this.close();
        new Notice('Workspace saved for all chats in this vault.');
      } catch (error) { new Notice(String(error)); }
    }, true);
    new Setting(this.contentEl).setName('Passkey').setDesc('Register this device via private HTTPS with your Glovebox password.')
      .addButton(b => b.setButtonText('Register').onClick(async () => {
        try {
          await authorize(this.app, getRemoteClient(), {kind:'register',vaultName:this.app.vault.getName()});
          new Notice('Passkey registered for this device.');
        } catch (error) { new Notice(String(error)); }
      }));
    new Setting(this.contentEl).setName('Private HTTPS for iPad')
      .setDesc('Save Glovebox.mobileconfig to this vault. Open it in Files to review the certificate and DNS settings for glovebox.home.arpa.')
      .addButton(b => b.setButtonText('Save profile').onClick(async () => {
        try {
          const encoded = await getRemoteClient().rpc<string>('access.profile', {});
          const data = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
          const path = this.app.vault.getAbstractFileByPath('Glovebox.mobileconfig')
            ? 'Glovebox-' + Date.now() + '.mobileconfig' : 'Glovebox.mobileconfig';
          await this.app.vault.createBinary(path, data.buffer);
          new Notice('Saved ' + path + '. Verify the Mac certificate fingerprint before trusting it.');
        } catch (error) { new Notice(String(error)); }
      }));
    new Setting(this.contentEl).setName('MCP servers').setDesc('Review and enable tools for this Vault’s Mac project.')
      .addButton(b => b.setButtonText('Manage').onClick(() => this.presets()));
  }

  private async browse(mode: 'work' | 'link', path?: string) {
    const rev = this.page(mode === 'work' ? 'Choose Mac workspace' : 'Link a Mac folder');
    this.button('Back to settings', () => this.home());
    const vaultName = this.app.vault.getName();
    const id = this.folderPermit;
    if (!id && !path) this.button('Approve a new folder', async () => {
      try {
        const permit = await authorize(this.app, getRemoteClient(), {kind:'folders',vaultName,mode});
        if (rev !== this.revision) {
          void getRemoteClient().rpc('access.cancel',{id:permit.id}).catch(() => undefined);
          return;
        }
        this.folderPermit = permit.id;
        await this.browse(mode);
      } catch (error) { new Notice(String(error)); }
    });
    const status = this.contentEl.createEl('p', { text: 'Loading folders…' });
    try {
      const dir = await getRemoteClient().rpc<Directory>(id ? 'access.browse' : 'host.workspaces.browse', {path,vaultName,mode,...(id ? {id} : {})});
      if (rev !== this.revision) return;
      status.setText(dir.path || (dir.entries.length ? 'Approved Mac folders' : 'No approved folders yet.'));
      if (path) this.button('↑ Parent folder', () => this.browse(mode, dir.parent || undefined));
      if (dir.selectable) this.button(id ? (mode === 'work' ? 'Approve read/write workspace' : 'Approve read-only folder') :
        (mode === 'work' ? 'Use this workspace' : 'Link this folder'), async () => {
        const work = mode === 'work' ? dir.path : this.draft.workspacePath;
        const links = mode === 'link' ? [...new Set([...this.draft.contextPaths, dir.path])] : this.draft.contextPaths;
        if (links.length > 8) { new Notice('Link up to eight folders.'); return; }
        if (work && links.some(p => p === work || p.startsWith(work + '/') || work.startsWith(p + '/'))) {
          new Notice('Choose separate workspace and reference folders.'); return;
        }
        if (id) {
          try {
            const approved = await getRemoteClient().rpc<{path:string}>('access.approve', {id,vaultName,mode,path:dir.path});
            if (approved.path !== dir.path || this.revision !== rev) return;
            this.folderPermit = undefined;
            new Notice('Mac folder approved. Save to use it in this vault.');
          } catch (error) { new Notice(String(error)); return; }
        }
        this.draft = { workspacePath: work, contextPaths: links };
        this.home();
      }, true);
      const list = this.contentEl.createDiv({ cls: 'pocket-codex-host-folders' });
      for (const entry of dir.entries) {
        list.createEl('button', { text: entry.name + '  ›' }).onclick = () => this.browse(mode, entry.path);
      }
    } catch (error) { if (rev === this.revision) status.setText('Cannot browse this Mac. ' + String(error)); }
  }

  private async presets() {
    const rev = this.page('Mac MCP servers');
    this.button('Back to settings', () => this.home());
    const status = this.contentEl.createEl('p', { text: 'Checking project configuration…' });
    try {
      type Preset = { preset: string; title: string; installed: boolean };
      const { presets } = await getRemoteClient().rpc<{ presets: Preset[] }>('host.mcp.install.presets', { vaultName: this.app.vault.getName() });
      if (rev !== this.revision) return;
      status.setText('Public search and calculation tools send queries to a third party. Keep private material in local tools.');
      for (const { preset, title, installed } of presets) {
        const row = new Setting(this.contentEl).setName(title);
        if (installed) row.setDesc('Configured');
        else row.addButton(b => b.setButtonText('Review').onClick(() => this.prepare(preset, title)));
      }
    } catch (error) { if (rev === this.revision) status.setText(String(error)); }
  }

  private async prepare(preset: string, name: string) {
    const rev = this.page(name);
    this.button('Cancel', () => this.presets());
    const status = this.contentEl.createEl('p', { text: 'Checking Mac configuration…' });
    try {
      const plan = await getRemoteClient().rpc<InstallPlan>('host.mcp.install.prepare', { preset });
      if (rev !== this.revision) return;
      status.setText(plan.summary);
      if (plan.installed || !plan.token) return;
      const confirm = this.button('Confirm installation', async () => {
        if (confirm.disabled || rev !== this.revision) return;
        confirm.disabled = true;
        this.page('Installing on Mac');
        const result = this.contentEl.createEl('p', { text: 'Installing…' });
        try {
          const reply = await getRemoteClient().rpc<{ message: string }>('host.mcp.install.commit', { token: plan.token });
          result.setText(reply.message);
          new Notice(reply.message);
        } catch (error) { result.setText(String(error)); new Notice(String(error)); }
        this.button('Back to settings', () => this.home());
      }, true);
    } catch (error) { if (rev === this.revision) status.setText(String(error)); }
  }
}
