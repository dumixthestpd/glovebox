import { StateEffect, StateField } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, WidgetType } from '@codemirror/view';
import { type App, MarkdownView, Notice, Platform } from 'obsidian';

import { getEditorView } from '../../utils/editor';

class ReviewWidget extends WidgetType {
  constructor(readonly element: HTMLElement) { super(); }
  toDOM() { return this.element; }
}

const show = StateEffect.define<DecorationSet>();
const field = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(show)) return effect.value;
    return tr.docChanged ? Decoration.none : value;
  },
  provide: f => EditorView.decorations.from(f),
});

export function changedOffset(before: string, after: string): number {
  let i = 0;
  while (i < before.length && before[i] === after[i]) i++;
  return i;
}

const owners = new WeakMap<EditorView, InlineReview>();

export class InlineReview {
  contentEl!: HTMLElement;
  private cm?: EditorView;
  private closed = false;
  private restore = false;
  private watch?: number;

  constructor(private app: App, private path: string, private text: string,
    private start: number, private before: string, private after: string,
    private origin?: MarkdownView) {}

  onOpen(): void {}
  onClose(): void {}
  setTitle(title: string) { this.contentEl.setAttribute('aria-label', title); }

  open() {
    void this.mount().catch(() => {
      if (!this.closed) new Notice('Cannot show this edit. Reopen the note and retry.');
      this.close();
    });
  }

  private async mount() {
    const { workspace, vault } = this.app;
    const file = vault.getFileByPath(this.path);
    if (!file) throw new Error('Missing note');
    const existing = this.origin?.leaf ?? workspace.getLeavesOfType('markdown')
      .find(l => l.view instanceof MarkdownView && l.view.file === file && l.view.getMode() === 'source');
    const leaf = existing ?? workspace.getLeaf('tab');
    if (!existing) await leaf.openFile(file, { active: true, state: { mode: 'source' } });
    if (this.closed) return;
    await workspace.revealLeaf(leaf);
    if (this.closed) return;
    const view = leaf.view;
    if (!(view instanceof MarkdownView) || view.file !== file || view.editor.getValue() !== this.text) {
      throw new Error('Stale editor');
    }
    const cm = getEditorView(view.editor);
    if (!cm || owners.has(cm)) throw new Error('Editor unavailable');
    this.cm = cm;
    owners.set(cm, this);
    this.restore = Platform.isMobile && !workspace.rightSplit.collapsed;
    if (this.restore) workspace.rightSplit.collapse();
    this.contentEl = createDiv({ cls: 'pocket-codex-inline-review' });
    this.contentEl.contentEditable = 'false';
    this.onOpen();
    if (this.closed) return;
    const pos = this.start + changedOffset(this.before, this.after);
    const line = cm.state.doc.lineAt(this.text.slice(0, pos).replace(/\r\n/g, '\n').length);
    if (!cm.state.field(field, false)) cm.dispatch({ effects: StateEffect.appendConfig.of(field) });
    const marks = Decoration.set([
      Decoration.line({ class: 'pocket-codex-review-line' }).range(line.from),
      Decoration.widget({ widget: new ReviewWidget(this.contentEl), block: true, side: 1 }).range(line.to),
    ], true);
    cm.dispatch({ effects: [show.of(marks), EditorView.scrollIntoView(line.from, { y: 'start', yMargin: 55 })] });
    this.watch = window.setInterval(() => {
      if (!cm.dom.isConnected || view.file !== file || file.path !== this.path ||
        getEditorView(view.editor) !== cm || cm.state.field(field, false) !== marks) this.close();
    }, 350);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    window.clearInterval(this.watch);
    const cm = this.cm;
    try {
      if (cm && owners.get(cm) === this) {
        owners.delete(cm);
        if (cm.dom.isConnected) cm.dispatch({ effects: show.of(Decoration.none) });
      }
    } finally {
      this.onClose();
      if (this.restore) this.app.workspace.rightSplit.expand();
    }
  }
}
