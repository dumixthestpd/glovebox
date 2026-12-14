import { type App, MarkdownView, Modal, Notice, type TFile } from 'obsidian';

import { InlineReview } from '../features/chat/InlineReview';
import { showFeedback } from '../features/chat/ReviewControls';
import { renderReviewActions, renderReviewFields } from '../features/chat/SelectionReview';
import { ConfirmModal } from '../shared/modals/ConfirmModal';
import { checkDelivery, extension, maxDelivery, sameBytes, visible, writeAttachment } from './attachment';
import { differenceSummary, pdfPreview } from './filePreview';

type Snapshot = { file: TFile; path: string; revision: string } & ({ text: string } | { bytes: Uint8Array });

type Review = {
  inline?: InlineReview;
  target: string;
  generation: number;
  next: string;
  render: (content: HTMLElement) => ReturnType<typeof renderReviewActions> & { input?: HTMLTextAreaElement };
  apply: (value: string, started: () => void) => Promise<void>;
};

function encode(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 16384) parts.push(String.fromCharCode(...bytes.subarray(i, i + 16384)));
  return btoa(parts.join(''));
}

function isText(path: string) {
  return /\.(md|txt|canvas|base|json|jsonl|yaml|yml|csv|tsv|xml|html?|css|js|ts|py|tex|bib|svg|toml|ini|log|rst|org|mdx|sql|sh|excalidraw)$/i.test(path);
}

async function fingerprint(bytes: Uint8Array): Promise<string> {
  if (!crypto.subtle) return bytes.length.toLocaleString() + ' bytes';
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(bytes)));
  return bytes.length.toLocaleString() + ' bytes · SHA-256 ' +
    Array.from(hash.slice(0, 8), b => b.toString(16).padStart(2, '0')).join('') + '…';
}

export function uniqueRange(text: string, before: string): number {
  const offset = text.indexOf(before);
  if (!before || offset < 0 || text.indexOf(before, offset + 1) !== -1) {
    throw new Error('Choose one unique nonempty passage from a fresh read.');
  }
  return offset;
}

export class MobileVault {
  private snapshot?: Snapshot;
  private modal?: Modal | InlineReview;
  private generation = 0;

  constructor(private app: App) {}

  get vaultName(): string { return this.app.vault.getName(); }

  cancel(): void {
    this.generation++;
    this.modal?.close();
    this.snapshot = undefined;
  }

  private review({ inline, target, generation, next, render, apply }: Review): Promise<unknown> {
    if (this.modal || this.generation !== generation) throw new Error('Review expired.');
    return new Promise(resolve => {
      const modal = inline ?? new Modal(this.app);
      this.modal = modal;
      let applying = false;
      let finished = false;
      let feedback = '';
      const finish = (status: string) => {
        if (finished) return;
        finished = true;
        window.clearTimeout(timer);
        this.modal = undefined;
        if (status === 'revise') {
          resolve({ ok: true, status, saved: false, path: target, feedback, nextAction: next });
          return;
        }
        if (status === 'applied') new Notice(`Saved on this device · ${target}`);
        if (status === 'changed') new Notice('File changed or unavailable. Read it again before editing.');
        if (status === 'save_unconfirmed') new Notice(`Save unconfirmed. Check ${target} before retrying.`, 10000);
        resolve({ ok: status === 'applied', status, path: target });
      };
      const timer = window.setTimeout(() => { if (!applying) modal.close(); }, 240000);
      modal.onClose = () => { if (!applying) finish(feedback ? 'revise' : 'rejected'); };
      modal.onOpen = () => {
        modal.setTitle('Review edit');
        const { input, feedback: comment, actions } = render(modal.contentEl);
        actions.createEl('button', { text: 'Reject' }).onclick = () => modal.close();
        const request = actions.createEl('button', { text: 'Request changes' });
        request.onclick = () => {
          if (showFeedback(comment, request)) return;
          if (!comment.value.trim()) { comment.focus(); return; }
          feedback = comment.value.trim();
          modal.close();
        };
        actions.createEl('button', { text: 'Accept', cls: 'mod-cta' }).onclick = async () => {
          if (applying || finished || generation !== this.generation) return;
          applying = true;
          if (input) input.disabled = true;
          comment.disabled = true;
          actions.querySelectorAll('button').forEach(button => { button.disabled = true; });
          let attempted = false;
          try {
            await apply(input?.value ?? '', () => { attempted = true; });
            finish('applied');
          } catch {
            finish(attempted ? 'save_unconfirmed' : 'changed');
          } finally {
            modal.close();
          }
        };
      };
      try { modal.open(); } catch { finish('rejected'); modal.close(); }
    });
  }

  private async fileReview(raw: Record<string, unknown>, generation: number) {
    const { filename, base64, action, path, revision } = raw;
    if (typeof filename !== 'string' || typeof base64 !== 'string' || base64.length > Math.ceil(maxDelivery / 3) * 4) {
      throw new Error('Invalid file.');
    }
    const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
    checkDelivery(filename, bytes);
    const { vault, workspace, fileManager } = this.app;
    const prior = action === 'edit_file' ? this.snapshot : undefined;
    if (action === 'edit_file' && (!prior || prior.path !== path || prior.revision !== revision ||
        !('bytes' in prior) || prior.file.path !== path || vault.getFileByPath(prior.path) !== prior.file)) {
      throw new Error('Use mobile_read first. For text use mobile_replace.');
    }
    const target = prior?.path ?? await fileManager.getAvailablePathForAttachment(filename, workspace.getActiveFile()?.path);
    if (!visible(target) || extension(target) !== extension(filename)) throw new Error('Invalid destination or file type.');
    const previous = prior && 'bytes' in prior ? prior.bytes : undefined;
    const before = previous && await fingerprint(previous);
    const after = await fingerprint(bytes);
    if (prior && this.snapshot !== prior) throw new Error('Read the file again.');
    if (prior) this.snapshot = undefined;
    const previews: Array<() => void> = [];
    try {
      return await this.review({
        target, generation,
        next: prior ? 'Read again with mobile_read, revise the export and call mobile_edit_file.' : 'Revise the export and call mobile_deliver again.',
        render: content => {
          content.createEl('p', { text: (prior ? 'Replace · ' : 'Create · ') + target });
          content.addClass?.('pocket-codex-file-review');
          const show = (label: string, data: Uint8Array, summary: string) => {
            content.createEl('small', { text: label + ' · ' + summary });
            const ext = extension(target);
            if (['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext)) {
              const src = URL.createObjectURL(new Blob([Uint8Array.from(data)], { type: 'image/' + (ext === 'jpg' ? 'jpeg' : ext) }));
              previews.push(() => URL.revokeObjectURL(src));
              content.createEl('img', { cls: 'pocket-codex-attachment-preview', attr: { src, alt: label, width: '100%' } });
            } else if (ext === 'pdf') {
              previews.push(pdfPreview(content, data));
            } else if (isText(target)) {
              content.createEl('pre', { text: new TextDecoder().decode(data.subarray(0, 4096)) + (data.length > 4096 ? '…' : '') });
            }
          };
          if (previous && before) show('Original', previous, before);
          show('Proposed', bytes, after);
          if (previous) content.createEl('small', { text: differenceSummary(previous, bytes) });
          return renderReviewActions(content);
        },
        apply: async (_, started) => {
          if (!prior || !previous) {
            if (vault.getAbstractFileByPath(target)) throw new Error('Destination exists');
            started();
            await writeAttachment(vault, target, bytes);
            return;
          }
          const current = await vault.readBinary(prior.file);
          if (generation !== this.generation || prior.file.path !== target || vault.getFileByPath(target) !== prior.file ||
              !sameBytes(current, previous) || this.view(prior.file)) throw new Error('File changed.');
          started();
          await vault.modifyBinary(prior.file, Uint8Array.from(bytes).buffer);
          if (!sameBytes(await vault.readBinary(prior.file), bytes) || vault.getFileByPath(target) !== prior.file) {
            throw new Error('Save uncertain.');
          }
        },
      });
    } finally {
      for (const dispose of previews) dispose();
    }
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
      if (action === 'confirm_mcp') {
        const { summary } = raw as { summary?: unknown };
        if (typeof summary !== 'string' || !summary.trim()) return { confirmed: false };
        return await new Promise(resolve => {
          const modal = new ConfirmModal(this.app, summary, approved => {
            window.clearTimeout(timer);
            this.modal = undefined;
            resolve({ confirmed: approved && generation === this.generation });
          }, 'Confirm installation');
          const timer = window.setTimeout(() => modal.close(), 240000);
          this.modal = modal;
          try { modal.open(); } catch { modal.close(); }
        });
      }
      const active = workspace.getActiveFile();
      if (action === 'deliver' || action === 'edit_file') {
        return await this.fileReview(raw as Record<string, unknown>, generation);
      }
      if (action === 'find') {
        const key = String(query ?? '').toLowerCase();
        return { ok: true, active: active && visible(active.path) ? active.path : null,
          paths: vault.getFiles().filter(f => visible(f.path) && f.path.toLowerCase().includes(key))
            .slice(0, 40).map(f => f.path) };
      }
      const target = path || active?.path;
      if (typeof target !== 'string' || !visible(target)) throw new Error('Select a visible Vault file.');
      const file = vault.getFileByPath(target);
      if (!file || file.path !== target) throw new Error('Device file not found.');
      const view = this.view(file);
      if (action === 'read') {
        if (file.stat?.size > maxDelivery) throw new Error('File exceeds 8 MiB.');
        const text = view ? view.editor.getValue() :
          isText(target) && !(file.stat?.size > 240000) ? await vault.read(file) : undefined;
        if (generation !== this.generation || this.modal) throw new Error('Cancelled');
        if (text === undefined || text.length > 60000) {
          if (view) throw new Error('Close this long note before requesting a whole-file edit.');
          const bytes = new Uint8Array(await vault.readBinary(file));
          if (bytes.length > maxDelivery || this.generation !== generation || this.modal) throw new Error('File unavailable.');
          this.snapshot = { file, path: target, revision: crypto.randomUUID(), bytes };
          return { ok: true, path: target, revision: this.snapshot.revision, base64: encode(bytes) };
        }
        this.snapshot = { file, path: target, text, revision: crypto.randomUUID() };
        return { ok: true, path: target, revision: this.snapshot.revision, text, selection: view?.editor.getSelection() };
      }
      const snapshot = this.snapshot;
      if (action !== 'replace' || !snapshot || !('text' in snapshot) || snapshot.path !== target || snapshot.file !== file || revision !== snapshot.revision ||
          typeof before !== 'string' || typeof after !== 'string' || after.length > 60000) {
        throw new Error('Read this note first and supply the returned revision and replacement.');
      }
      const offset = uniqueRange(snapshot.text, before);
      const editorText = (value: string) => value.replace(/\r\n/g, '\n');
      if (view ? view.editor.getValue() !== editorText(snapshot.text) : await vault.read(file) !== snapshot.text) {
        throw new Error('Note changed. Read it again.');
      }
      if (generation !== this.generation || snapshot !== this.snapshot || this.modal) {
        throw new Error('Read the note again.');
      }
      this.snapshot = undefined;
      return await this.review({
        target, generation,
        next: 'Continue this turn. Call mobile_read for this path, then mobile_replace with the revised proposal based on the feedback.',
        inline: /\.md$/i.test(target)
          ? new InlineReview(this.app, target, snapshot.text, offset, before, after, view) : undefined,
        render: content => renderReviewFields(content, target, before, after),
        apply: async (replacement, started) => {
          const verify = (text: string, baseline = snapshot.text) => {
            if (generation !== this.generation || file.path !== target || vault.getFileByPath(target) !== file || text !== baseline) {
              throw new Error('Changed file');
            }
          };
          let expected = snapshot.text.slice(0, offset) + replacement + snapshot.text.slice(offset + before.length);
          const current = this.view(file);
          if (current) {
            verify(await vault.read(file));
            if (this.view(file) !== current) throw new Error('Editor changed');
            const editor = current.editor;
            verify(editor.getValue(), editorText(snapshot.text));
            const start = editorText(snapshot.text.slice(0, offset)).length;
            expected = editorText(expected);
            started();
            editor.replaceRange(editorText(replacement), editor.offsetToPos(start), editor.offsetToPos(start + editorText(before).length));
            await current.save();
          } else {
            if (view) throw new Error('Editor closed');
            await vault.process(file, text => {
              verify(text);
              if (this.view(file)) throw new Error('Editor opened');
              started();
              return expected;
            });
          }
          if (await vault.read(file) !== expected || file.path !== target || vault.getFileByPath(target) !== file) {
            throw new Error('Save uncertain.');
          }
        },
      });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Device unavailable' };
    }
  }
}
