import { StateEffect, StateField } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, WidgetType } from '@codemirror/view';
import { type App, MarkdownView, Notice, Platform } from 'obsidian';

import { getEditorView } from '../../utils/editor';
import { registerReview, reviewBounds } from './LiveReviews';

class ReviewWidget extends WidgetType {
  constructor(readonly element: HTMLElement) { super(); }
  toDOM() { return this.element; }
}

const show = StateEffect.define<DecorationSet>();
const field = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(show)) return effect.value;
    return tr.docChanged && !tr.startState.doc.eq(tr.newDoc) ? Decoration.none : value;
  },
  provide: f => EditorView.decorations.from(f),
});

export function changedOffset(before: string, after: string): number {
  let i = 0;
  while (i < before.length && before[i] === after[i]) i++;
  return i;
}

export function shouldDockReview(line: string, savedId?: string): boolean {
  return !!savedId || /^\s*(?:>|!\[\[)/.test(line);
}

const owners = new WeakMap<EditorView, InlineReview>();

export class InlineReview {
  contentEl!: HTMLElement;
  private cm?: EditorView;
  private closed = false;
  private restore = false;
  private watch?: number;
  private unregister?: () => void;

  constructor(private app: App, private path: string, private text: string,
    private start: number, private before: string, private after: string,
    private origin?: MarkdownView, private pendingId?: string, private unlocated = false) {}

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
    const expected = this.text.replace(/\r\n/g, '\n');
    for (let i = 0; i < 20 && !this.closed; i++) {
      const candidate = leaf.view;
      if (candidate instanceof MarkdownView && candidate.file === file &&
        candidate.editor.getValue() === expected && getEditorView(candidate.editor)?.dom.isConnected) break;
      await new Promise(resolve => window.setTimeout(resolve, 50));
    }
    if (this.closed) return;
    const view = leaf.view;
    if (!(view instanceof MarkdownView) || view.file !== file || view.editor.getValue() !== expected) {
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
    const pos = this.unlocated ? cm.state.selection.main.head : this.start + changedOffset(this.before, this.after);
    const line = cm.state.doc.lineAt(this.text.slice(0, pos).replace(/\r\n/g, '\n').length);
    if (this.unlocated) this.contentEl.dataset.unlocated='true';
    this.contentEl.dataset.line = String(line.number);
    this.contentEl.dataset.startLine = String(this.text.slice(0, this.start).split('\n').length);
    this.onOpen();
    if (this.closed) return;
    if (!cm.state.field(field, false)) cm.dispatch({ effects: StateEffect.appendConfig.of(field) });
    const highlight = Decoration.line({ class: 'pocket-codex-review-line' }).range(line.from);
    let docked = false;
    let marks = Decoration.set([
      highlight,
      Decoration.widget({ widget: new ReviewWidget(this.contentEl), block: true, side: 1 }).range(line.to),
    ], true);
    // Live Preview can replace an entire callout, including a block widget inside it.
    const dock = () => {
      if (docked || this.closed) return;
      docked = true;
      marks = Decoration.set(this.unlocated ? [] : [highlight]);
      cm.dispatch({ effects: show.of(marks) });
      this.contentEl.classList.add('pocket-codex-docked-review');
      cm.dom.appendChild(this.contentEl);
    };
    const viewport = cm.dom.ownerDocument.defaultView?.visualViewport;
    const bounds = () => {
      const box = (docked ? cm.dom : cm.scrollDOM).getBoundingClientRect();
      const win = cm.dom.ownerDocument.defaultView ?? window;
      const inset = parseFloat(win.getComputedStyle(cm.dom).getPropertyValue('--safe-area-inset-bottom')) || 0;
      return reviewBounds(box.top,box.bottom,viewport?.offsetTop ?? 0,viewport?.height ?? win.innerHeight,
        win.innerHeight - inset);
    };
    let lastHeight = 0;
    let lastFocus: Element | null = null;
    let alignUntil = 0;
    const align = () => {
      if (this.closed || !cm.scrollDOM.clientHeight) return;
      const {height,top} = bounds();
      const focus = cm.dom.ownerDocument.activeElement;
      const editing = focus?.tagName === 'TEXTAREA' && this.contentEl.contains(focus);
      const resized = height !== lastHeight;
      if (resized) this.contentEl.style.setProperty('--review-available',height + 'px');
      if (docked) {
        const inset = Math.max(0, cm.dom.getBoundingClientRect().bottom - top - height);
        this.contentEl.style.bottom = inset + 'px';
      } else if (resized || (editing && focus !== lastFocus) || Date.now() < alignUntil) {
        const panel = this.contentEl.getBoundingClientRect();
        if (panel.height && (panel.bottom > top + height + 1 || panel.top < top - 1)) {
          cm.scrollDOM.scrollTop += panel.top - top;
        }
      }
      lastHeight = height;
      lastFocus = focus;
    };
    const jump = () => {
      // The widget follows the end of the line. A single wrapped paragraph can be several screens tall.
      alignUntil = Date.now()+900;
      cm.dispatch({ effects: EditorView.scrollIntoView(line.to,{y:'start',yMargin:6}) });
      window.requestAnimationFrame(align);
    };
    if (shouldDockReview(line.text, this.pendingId)) dock();
    else cm.dispatch({ effects: show.of(marks) });
    this.unregister = registerReview(this.app,{path:this.path,pendingId:this.pendingId,reveal:async()=>{
      if (this.closed || view.file !== file) throw new Error('This review has ended.');
      await workspace.revealLeaf(leaf);
      if (this.closed) return;
      if (Platform.isMobile && !workspace.rightSplit.collapsed) {
        this.restore = true;
        workspace.rightSplit.collapse();
      }
      dock();
      jump();
    }});
    jump();
    this.watch = window.setInterval(() => {
      if (!cm.dom.isConnected || view.file !== file || file.path !== this.path ||
        getEditorView(view.editor) !== cm || cm.state.field(field, false) !== marks) {
        this.close();
        return;
      }
      if (!docked && Date.now() >= alignUntil && !this.contentEl.getClientRects().length) dock();
      align();
    }, 200);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.unregister?.();
    window.clearInterval(this.watch);
    const cm = this.cm;
    try {
      if (cm && owners.get(cm) === this) {
        owners.delete(cm);
        if (cm.dom.isConnected) cm.dispatch({ effects: show.of(Decoration.none) });
      }
    } finally {
      this.contentEl?.remove();
      this.onClose();
      if (this.restore) this.app.workspace.rightSplit.expand();
    }
  }
}
