import type { App } from 'obsidian';
import { MarkdownView } from 'obsidian';

import { hideSelectionHighlight, showSelectionHighlight } from '../../../shared/components/SelectionHighlight';
import { type EditorSelectionContext, getEditorView } from '../../../utils/editor';
import type { StoredSelection } from '../state/types';
import type { ComposerContextTray } from '../ui/ComposerContextTray';

const SELECTION_POLL_INTERVAL = 250;
const INPUT_HANDOFF_GRACE_MS = 1500;
const HIGHLIGHT_KEY = 'pocket-codex-selection';

type CustomHighlightRegistry = {
  delete: (name: string) => boolean;
  set: (name: string, highlight: unknown) => void;
};
type CustomHighlightConstructor = new (...ranges: Range[]) => unknown;
type FocusScopeInput = HTMLElement | HTMLElement[];

export class SelectionController {
  private app: App;
  private contextTray: ComposerContextTray;
  private inputEl: HTMLElement;
  private focusScopeEls: HTMLElement[];
  private onVisibilityChange: (() => void) | null;
  private storedSelection: StoredSelection | null = null;
  private inputHandoffGraceUntil: number | null = null;
  private pollInterval: number | null = null;
  private previewMarks: HTMLElement[] = [];
  private sourceView?: MarkdownView;
  private inChatPane = false;
  // Capture before a tap on the Obsidian tab header can collapse the DOM range.
  private readonly captureBeforeSwitch = (event: PointerEvent) => {
    const source = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (source && event.target && !source.containerEl.contains(event.target as Node)) {
      this.focusScopePointerDownHandler();
    }
  };
  private readonly focusScopePointerDownHandler = () => {
    if (this.app.workspace.getActiveViewOfType(MarkdownView)) this.poll();
    if (!this.storedSelection) return;
    this.inputHandoffGraceUntil = Date.now() + INPUT_HANDOFF_GRACE_MS;
  };
  private readonly focusScopeFocusInHandler = (event: FocusEvent) => {
    const relatedTarget = event.relatedTarget as Node | null;
    if (relatedTarget && this.isNodeWithinFocusScopes(relatedTarget)) return;
    this.showHighlight();
  };

  constructor(
    app: App,
    contextTray: ComposerContextTray,
    inputEl: HTMLElement,
    onVisibilityChange?: () => void,
    focusScopeEl?: FocusScopeInput
  ) {
    this.app = app;
    this.contextTray = contextTray;
    this.inputEl = inputEl;
    this.focusScopeEls = this.normalizeFocusScopes(focusScopeEl);
    this.onVisibilityChange = onVisibilityChange ?? null;
  }

  start(): void {
    if (this.pollInterval) return;
    this.inputEl.ownerDocument?.addEventListener?.('pointerdown', this.captureBeforeSwitch, true);
    this.inputEl.addEventListener('pointerdown', this.focusScopePointerDownHandler);
    for (const focusScopeEl of this.focusScopeEls) {
      if (focusScopeEl !== this.inputEl) {
        focusScopeEl.addEventListener('pointerdown', this.focusScopePointerDownHandler);
      }
      focusScopeEl.addEventListener('focusin', this.focusScopeFocusInHandler);
    }
    this.pollInterval = window.setInterval(() => this.poll(), SELECTION_POLL_INTERVAL);
  }

  stop(): void {
    if (this.pollInterval) {
      window.clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
    this.inputEl.ownerDocument?.removeEventListener?.('pointerdown', this.captureBeforeSwitch, true);
    this.inputEl.removeEventListener('pointerdown', this.focusScopePointerDownHandler);
    for (const focusScopeEl of this.focusScopeEls) {
      if (focusScopeEl !== this.inputEl) {
        focusScopeEl.removeEventListener('pointerdown', this.focusScopePointerDownHandler);
      }
      focusScopeEl.removeEventListener('focusin', this.focusScopeFocusInHandler);
    }
    this.clear();
  }

  dispose(): void {
    this.stop();
  }

  // ============================================
  // Selection Polling
  // ============================================

  private poll(): void {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view) {
      // Tapping an Obsidian tab header activates the leaf without focusing any input.
      if (this.storedSelection && this.app.workspace.activeLeaf?.view.containerEl.contains(this.inputEl)) {
        if (!this.isCurrentSelection()) { this.clear(); return; }
        if (!this.inChatPane) {
          this.inChatPane = true;
          this.showHighlight();
        }
        this.inputHandoffGraceUntil = null;
        return;
      }
      this.inChatPane = false;
      this.clearWhenMarkdownContextIsUnavailable();
      return;
    }

    this.inChatPane = false;
    if (this.sourceView && this.sourceView !== view) this.clear();
    this.sourceView = view;
    // Reading/preview mode has no usable CM6 selection — use DOM selection instead
    if (view.getMode() === 'preview') {
      this.pollReadingMode(view);
      return;
    }

    const editor = view.editor;
    const editorView = getEditorView(editor);
    if (!editorView) {
      this.clearWhenMarkdownContextIsUnavailable();
      return;
    }

    const selectedText = editor.getSelection();

    if (selectedText.trim()) {
      this.inputHandoffGraceUntil = null;
      const fromPos = editor.getCursor('from');
      const toPos = editor.getCursor('to');
      const from = editor.posToOffset(fromPos);
      const to = editor.posToOffset(toPos);
      const startLine = fromPos.line + 1; // 1-indexed for display

      const notePath = view.file?.path || 'unknown';
      const lineCount = selectedText.split(/\r?\n/).length;

      const s = this.storedSelection;
      const sameRange = s
        && s.editorView === editorView
        && s.from === from
        && s.to === to
        && s.notePath === notePath;
      const unchanged = sameRange
        && s.selectedText === selectedText
        && s.lineCount === lineCount
        && s.startLine === startLine;

      if (!unchanged) {
        if (s && !sameRange) {
          this.clearHighlight();
        }
        this.storedSelection = { notePath, selectedText, lineCount, startLine, from, to, editorView };
        this.updateIndicator();
      }
    } else {
      this.handleDeselection();
    }
  }

  private pollReadingMode(view: MarkdownView): void {
    const containerEl = view.containerEl;
    if (!containerEl) {
      this.clearWhenMarkdownContextIsUnavailable();
      return;
    }

    const selection = this.getDocumentSelection(containerEl.ownerDocument);
    const selectedText = selection?.toString() ?? '';

    if (selectedText.trim()) {
      const anchorNode = selection?.anchorNode;
      const focusNode = selection?.focusNode;
      if (
        (!anchorNode || !containerEl.contains(anchorNode))
        && (!focusNode || !containerEl.contains(focusNode))
      ) {
        this.handleDeselection();
        return;
      }

      this.inputHandoffGraceUntil = null;
      const notePath = view.file?.path || 'unknown';
      const lineCount = selectedText.split(/\r?\n/).length;
      const domRanges = this.cloneDOMRanges(selection);

      const unchanged = this.storedSelection
        && this.storedSelection.editorView === undefined
        && this.storedSelection.notePath === notePath
        && this.storedSelection.selectedText === selectedText
        && this.storedSelection.lineCount === lineCount
        && this.rangeListsMatch(this.storedSelection.domRanges, domRanges);

      if (!unchanged) {
        this.clearHighlight();
        this.storedSelection = { notePath, selectedText, lineCount, domRanges };
        this.updateIndicator();
      }
    } else {
      this.handleDeselection();
    }
  }

  private get cssHighlights(): CustomHighlightRegistry | null {
    const css = typeof CSS === 'undefined'
      ? null
      : CSS as unknown as { highlights?: CustomHighlightRegistry };
    return css?.highlights ?? null;
  }

  private get highlightConstructor(): CustomHighlightConstructor | null {
    const ownerWindow = this.inputEl.ownerDocument.defaultView as unknown as {
      Highlight?: CustomHighlightConstructor;
    } | null;
    const rendererWindow = typeof window === 'undefined'
      ? null
      : window as unknown as { Highlight?: CustomHighlightConstructor };
    return ownerWindow?.Highlight ?? rendererWindow?.Highlight ?? null;
  }

  private rangesMatch(a: Range, b: Range): boolean {
    return a.startContainer === b.startContainer
      && a.startOffset === b.startOffset
      && a.endContainer === b.endContainer
      && a.endOffset === b.endOffset;
  }

  private rangeListsMatch(left: Range[] | undefined, right: Range[]): boolean {
    return left !== undefined
      && left.length === right.length
      && left.every((range, index) => this.rangesMatch(range, right[index]));
  }

  private selectionMatchesRanges(selection: Selection | null, ranges: Range[]): boolean {
    if (!selection || selection.rangeCount !== ranges.length) return false;
    for (let i = 0; i < ranges.length; i++) {
      if (!this.rangesMatch(selection.getRangeAt(i), ranges[i])) {
        return false;
      }
    }
    return true;
  }

  private cloneDOMRanges(selection: Selection | null): Range[] {
    if (!selection) return [];
    const ranges: Range[] = [];
    for (let i = 0; i < selection.rangeCount; i++) {
      ranges.push(selection.getRangeAt(i).cloneRange());
    }
    return ranges;
  }

  private getDocumentSelection(ownerDocument?: Document | null): Selection | null {
    if (ownerDocument && typeof ownerDocument.getSelection === 'function') {
      return ownerDocument.getSelection();
    }

    const fallbackDocument = this.inputEl.ownerDocument;
    if (fallbackDocument && typeof fallbackDocument.getSelection === 'function') {
      return fallbackDocument.getSelection();
    }

    return null;
  }

  private getActiveElement(ownerDocument?: Document | null): Element | null {
    return ownerDocument?.activeElement ?? this.inputEl.ownerDocument?.activeElement ?? null;
  }

  private normalizeFocusScopes(focusScopeEl?: FocusScopeInput): HTMLElement[] {
    const focusScopes = Array.isArray(focusScopeEl)
      ? focusScopeEl
      : [focusScopeEl ?? this.inputEl];
    return Array.from(new Set(focusScopes.filter(Boolean)));
  }

  private getFocusScopeOwnerDocument(): Document | null {
    return this.focusScopeEls[0]?.ownerDocument ?? this.inputEl.ownerDocument ?? null;
  }

  private isNodeWithinFocusScopes(node: Node): boolean {
    return this.focusScopeEls.some((focusScopeEl) =>
      node === focusScopeEl || focusScopeEl.contains(node)
    );
  }

  private isFocusWithinChatSidebar(): boolean {
    const activeElement = this.getActiveElement(this.getFocusScopeOwnerDocument()) as Node | null;
    return activeElement !== null && this.isNodeWithinFocusScopes(activeElement);
  }

  private isNativeEditorSelectionVisible(sel: StoredSelection): boolean {
    if (!sel.editorView || sel.from === undefined || sel.to === undefined) {
      return false;
    }

    const activeElement = this.getActiveElement(sel.editorView.dom.ownerDocument) as Node | null;
    if (activeElement === null || !sel.editorView.dom.contains(activeElement)) {
      return false;
    }

    const cmSel = sel.editorView.state.selection.main;
    return cmSel.from === sel.from && cmSel.to === sel.to;
  }

  private isNativePreviewSelectionVisible(ranges: Range[]): boolean {
    if (this.inChatPane || this.isFocusWithinChatSidebar()) {
      return false;
    }

    return this.selectionMatchesRanges(this.getDocumentSelection(this.getFocusScopeOwnerDocument()), ranges);
  }

  private clearWhenMarkdownContextIsUnavailable(): void {
    if (!this.storedSelection) return;
    if (this.isFocusWithinChatSidebar()) {
      this.inputHandoffGraceUntil = null;
      return;
    }
    if (this.inputHandoffGraceUntil !== null && Date.now() <= this.inputHandoffGraceUntil) {
      return;
    }

    this.inputHandoffGraceUntil = null;
    this.clearHighlight();
    this.storedSelection = null;
    this.updateIndicator();
  }

  private handleDeselection(): void {
    if (!this.storedSelection) return;
    if (this.isFocusWithinChatSidebar()) {
      this.inputHandoffGraceUntil = null;
      return;
    }

    if (this.inputHandoffGraceUntil !== null && Date.now() <= this.inputHandoffGraceUntil) {
      return;
    }

    this.inputHandoffGraceUntil = null;
    this.clearHighlight();
    this.storedSelection = null;
    this.updateIndicator();
  }

  // ============================================
  // Highlight Management
  // ============================================

  showHighlight(): void {
    const sel = this.storedSelection;
    if (!sel) return;

    // Edit mode: prefer native CM6 unfocused selection (.cm-selectionBackground)
    if (sel.editorView && sel.from !== undefined && sel.to !== undefined) {
      if (this.isNativeEditorSelectionVisible(sel)) {
        // Native is showing — clear any stale mock
        hideSelectionHighlight(sel.editorView);
        return;
      }
      // Native selection not visible (e.g., input has focus) — show mock
      showSelectionHighlight(sel.editorView, sel.from, sel.to);
      return;
    }

    // Preview mode: prefer native DOM selection (::selection)
    if (sel.domRanges?.length) {
      if (this.isNativePreviewSelectionVisible(sel.domRanges)) {
        // Native is showing — clear any stale mock
        this.cssHighlights?.delete(HIGHLIGHT_KEY);
        return;
      }
      // Native selection not visible (e.g., input has focus) — show mock
      const validRanges = sel.domRanges.filter(r => r.startContainer.isConnected);
      const HighlightCtor = this.highlightConstructor;
      if (validRanges.length && HighlightCtor && this.cssHighlights) {
        this.cssHighlights.set(HIGHLIGHT_KEY, new HighlightCtor(...validRanges));
      } else if (validRanges.length && this.sourceView) {
        // Older WebViews have no CSS Highlight registry. Leave rendered text untouched.
        const pane = this.sourceView.containerEl?.querySelector?.<HTMLElement>('.markdown-preview-view');
        if (!pane) return;
        this.clearPreviewMarks();
        const box = pane.getBoundingClientRect();
        for (const range of validRanges) {
          for (const rect of Array.from(range.getClientRects())) {
            if (!rect.width || !rect.height) continue;
            const mark = pane.createDiv({ cls: 'pocket-codex-reading-mark', attr: { 'aria-hidden': 'true' } });
            mark.setCssProps({
              left: (rect.left - box.left + pane.scrollLeft) + 'px',
              top: (rect.top - box.top + pane.scrollTop) + 'px',
              width: rect.width + 'px', height: rect.height + 'px',
            });
            this.previewMarks.push(mark);
          }
        }
      }
    }
  }

  private clearPreviewMarks(): void {
    for (const mark of this.previewMarks) mark.remove();
    this.previewMarks = [];
  }

  private clearHighlight(): void {
    this.clearPreviewMarks();
    if (this.storedSelection?.editorView) {
      hideSelectionHighlight(this.storedSelection.editorView);
    }
    this.cssHighlights?.delete(HIGHLIGHT_KEY);
  }

  // ============================================
  // Indicator
  // ============================================

  private updateIndicator(): void {
    if (this.storedSelection) {
      const lineText = this.storedSelection.lineCount === 1 ? 'line' : 'lines';
      const label = `${this.storedSelection.lineCount} ${lineText} selected`;
      this.contextTray.setItems('editor-selection', [{
        id: 'editor-selection',
        kind: 'selection',
        label,
        icon: 'text-select',
        ariaLabel: label,
        onRemove: () => this.clear(),
      }]);
    } else {
      this.contextTray.clearItems('editor-selection');
    }
    this.updateContextRowVisibility();
  }

  updateContextRowVisibility(): void {
    this.onVisibilityChange?.();
  }

  // ============================================
  // Context Access
  // ============================================

  private isCurrentSelection(): boolean {
    const s = this.storedSelection;
    if (!s) return false;
    if (this.sourceView && (this.sourceView.file?.path !== s.notePath ||
        this.sourceView.containerEl?.isConnected === false)) return false;
    const doc = s.editorView?.state.doc;
    if (doc && s.from !== undefined && s.to !== undefined) {
      return s.to <= doc.length && doc.sliceString(s.from, s.to) === s.selectedText;
    }
    return true;
  }

  getContext(): EditorSelectionContext | null {
    if (this.storedSelection && !this.isCurrentSelection()) this.clear();
    if (!this.storedSelection) return null;
    return {
      notePath: this.storedSelection.notePath,
      mode: 'selection',
      selectedText: this.storedSelection.selectedText,
      lineCount: this.storedSelection.lineCount,
      ...(this.storedSelection.startLine !== undefined && { startLine: this.storedSelection.startLine }),
    };
  }

  hasSelection(): boolean {
    return this.storedSelection !== null;
  }

  // ============================================
  // Clear
  // ============================================

  clear(): void {
    this.inChatPane = false;
    this.sourceView = undefined;
    this.inputHandoffGraceUntil = null;
    this.clearHighlight();
    this.storedSelection = null;
    this.updateIndicator();
  }
}
