import { type App, MarkdownView, Modal, Notice, type TFile } from 'obsidian';

import { renderReviewFields } from '../features/chat/SelectionReview';
import { checkDelivery, maxDelivery, writeAttachment } from './attachment';

interface Snapshot {
  file: TFile;
  text: string;
  revision: string;
}

export function uniqueRange(text: string, before: string): number {
  const offset = text.indexOf(before);
  if (!before || offset < 0 || text.indexOf(before, offset + 1) !== -1) {
    throw new Error('Choose one unique nonempty passage from a fresh read.');
  }
  return offset;
}

function visible(path: string): boolean {
  return path.endsWith('.md') && !path.includes('\\') && path.split('/').every(part => part && !part.startsWith('.'));
}

export class MobileVault {
  private snapshot?: Snapshot;
  private modal?: Modal;
  private generation = 0;

  constructor(private app: App) {}

  cancel(): void {
    this.generation++;
    this.modal?.close();
    this.snapshot = undefined;
  }

  private reviewAttachment(path: string, bytes: Uint8Array, generation: number): Promise<unknown> {
    return new Promise(resolve => {
      const modal = new Modal(this.app);
      this.modal = modal;
      let saving = false;
      let closed = false;
      let preview: string | undefined;
      const timer = window.setTimeout(() => modal.close(), 240000);
      modal.onClose = () => {
        closed = true;
        window.clearTimeout(timer);
        if (preview) URL.revokeObjectURL(preview);
        if (!saving) {
          this.modal = undefined;
          resolve({ ok: false, status: 'rejected' });
        }
      };
      modal.onOpen = () => {
        modal.setTitle('Save to this Vault?');
        modal.contentEl.createEl('p', { text: path });
        modal.contentEl.createEl('small', { text: bytes.length.toLocaleString() + ' bytes' });
        if (!path.toLowerCase().endsWith('.pdf')) {
          const ext = path.split('.').pop()!.toLowerCase();
          preview = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type: 'image/' + (ext === 'jpg' ? 'jpeg' : ext) }));
          modal.contentEl.createEl('img', { cls: 'pocket-codex-attachment-preview', attr: { src: preview, alt: path, width: '100%' } });
        }
        const actions = modal.contentEl.createDiv({ cls: 'modal-button-container' });
        const reject = actions.createEl('button', { text: 'Reject' });
        const save = actions.createEl('button', { text: 'Save attachment', cls: 'mod-cta' });
        reject.onclick = () => modal.close();
        save.onclick = async () => {
          if (closed || saving || generation !== this.generation) return;
          saving = true;
          save.disabled = reject.disabled = true;
          try {
            await writeAttachment(this.app.vault, path, bytes);
            new Notice(`Saved on this device · ${path}`);
            resolve({ ok: true, status: 'applied', path });
          } catch {
            new Notice(`Check ${path} before retrying. Save unconfirmed.`, 10000);
            resolve({ ok: false, status: 'save_unconfirmed', path });
          } finally {
            this.modal = undefined;
            if (!closed) modal.close();
          }
        };
      };
      modal.open();
    });
  }

  private view(file: TFile): MarkdownView | undefined {
    return this.app.workspace.getLeavesOfType('markdown').map(leaf => leaf.view)
      .find((view): view is MarkdownView => view instanceof MarkdownView && view.file === file && view.getMode() === 'source');
  }

  async call(raw: unknown): Promise<unknown> {
    try {
      const generation = this.generation;
      const { action, path, revision, before, after, query } = raw as Record<string, unknown>;
      const { vault, workspace } = this.app;
      if (this.modal) throw new Error('Finish the existing proposal first.');
      const active = workspace.getActiveFile();
      if (action === 'deliver') {
        const { filename, base64 } = raw as Record<string, unknown>;
        if (typeof filename !== 'string' || typeof base64 !== 'string' || base64.length > Math.ceil(maxDelivery / 3) * 4) {
          throw new Error('Invalid attachment.');
        }
        const data = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
        checkDelivery(filename, data);
        const destination = await this.app.fileManager.getAvailablePathForAttachment(filename, active?.path);
        if (generation !== this.generation || this.modal) throw new Error('Attachment request expired.');
        return await this.reviewAttachment(destination, data, generation);
      }
      if (action === 'find') {
        const key = String(query ?? '').toLowerCase();
        return { ok: true, active: active && visible(active.path) ? active.path : null,
          paths: vault.getMarkdownFiles().filter(f => visible(f.path) && f.path.toLowerCase().includes(key))
            .slice(0, 40).map(f => f.path) };
      }
      const target = path || active?.path;
      if (typeof target !== 'string' || !visible(target)) throw new Error('Select a visible Markdown note.');
      const file = vault.getFileByPath(target);
      if (!file || file.path !== target) throw new Error('Device note not found.');
      const view = this.view(file);
      if (action === 'read') {
        const text = view ? view.editor.getValue() : await vault.read(file);
        if (generation !== this.generation) throw new Error('Cancelled');
        if (text.length > 60000) throw new Error('Note exceeds 60,000 characters.');
        this.snapshot = { file, text, revision: crypto.randomUUID() };
        return { ok: true, path: target, revision: this.snapshot.revision, text, selection: view?.editor.getSelection() };
      }
      const snapshot = this.snapshot;
      if (action !== 'replace' || !snapshot || snapshot.file !== file || revision !== snapshot.revision ||
          typeof before !== 'string' || typeof after !== 'string' || !after.trim() || after.length > 60000) {
        throw new Error('Read this note first and supply the returned revision and replacement.');
      }
      const offset = uniqueRange(snapshot.text, before);
      if ((view ? view.editor.getValue() : await vault.read(file)) !== snapshot.text) {
        throw new Error('Note changed. Read it again.');
      }
      if (generation !== this.generation || snapshot !== this.snapshot || this.modal) {
        throw new Error('Read the note again.');
      }
      this.snapshot = undefined;
      return await new Promise(resolve => {
        const modal = new Modal(this.app);
        this.modal = modal;
        let status = 'rejected';
        let feedback = '';
        let applying = false;
        let finished = false;
        const finish = (result: string) => {
          if (finished) return;
          finished = true;
          window.clearTimeout(timer);
          this.modal = undefined;
          if (result === 'revise') {
            resolve({
              ok: true, status: 'revise', saved: false, path: target, feedback,
              nextAction: 'Continue this turn. Call mobile_read for this path, then mobile_replace with the revised proposal based on the feedback. Wait for approval.',
            });
          } else {
            if (result === 'save_unconfirmed') {
              new Notice('Save unconfirmed. Check this note before retrying. The editor may contain changes.', 10000);
              resolve({ ok: false, status: result, path: target, error: 'Save uncertain. Do not retry. Ask the user to check the device.' });
            } else {
              if (result === 'applied') new Notice(`Saved on this device · ${target}`);
              if (result === 'changed') new Notice('Note changed. Read it again before editing.');
              resolve({ ok: result === 'applied', status: result, path: target });
            }
          }
        };
        const timer = window.setTimeout(() => { status = 'expired'; modal.close(); }, 240000);
        modal.onClose = () => { if (!applying) finish(status); };
        modal.onOpen = () => {
          modal.setTitle('Review on this device');
          const { input, feedback: comment, actions: buttons } = renderReviewFields(
            modal.contentEl, target, before, after,
          );
          buttons.createEl('button', { text: 'Reject' }).onclick = () => modal.close();
          buttons.createEl('button', { text: 'Request changes' }).onclick = () => {
            if (!comment.value.trim()) { comment.focus(); return; }
            status = 'revise';
            feedback = comment.value.trim();
            modal.close();
          };
          buttons.createEl('button', { text: 'Accept', cls: 'mod-cta' }).onclick = async () => {
            const replacement = input.value;
            if (applying || finished || !replacement.trim()) return;
            applying = true;
            buttons.querySelectorAll('button').forEach(button => { button.disabled = true; });
            const verify = (text: string) => {
              if (file.path !== target || vault.getFileByPath(target) !== file || text !== snapshot.text) {
                throw new Error('Changed note');
              }
            };
            let attempted = false;
            const expected = snapshot.text.slice(0, offset) + replacement + snapshot.text.slice(offset + before.length);
            try {
              const current = this.view(file);
              if (current) {
                verify(await vault.read(file));
                if (this.view(file) !== current || generation !== this.generation) throw new Error('Editor changed');
                const editor = current.editor;
                verify(editor.getValue());
                attempted = true;
                editor.replaceRange(replacement, editor.offsetToPos(offset), editor.offsetToPos(offset + before.length));
                await current.save();
              } else {
                if (view) throw new Error('Editor closed');
                await vault.process(file, text => {
                  verify(text);
                  if (this.view(file) || generation !== this.generation) throw new Error('Editor changed');
                  attempted = true;
                  return expected;
                });
              }
              const persisted = await vault.read(file);
              if (persisted !== expected || file.path !== target || vault.getFileByPath(target) !== file) {
                throw new Error('Write could not be verified');
              }
              status = 'applied';
            } catch {
              status = attempted ? 'save_unconfirmed' : 'changed';
            } finally {
              finish(status);
              modal.close();
            }
          };
        };
        modal.open();
      });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Device unavailable' };
    }
  }
}
