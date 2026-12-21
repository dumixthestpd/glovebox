import { diffChars, diffLines } from 'diff';
import { type App, type MarkdownView, Notice } from 'obsidian';

import { compareVersions } from './ConflictReview';
import { InlineReview } from './InlineReview';
import { inlineControls, showFeedback } from './ReviewControls';
import type { ChatState } from './state/ChatState';

interface Snapshot {
  path: string;
  original: string;
  bufferText: string;
  start: number;
  end: number;
}

export function reviewPrompt(snapshot: Snapshot, token: string): string {
  return [
    'Review the selection below as data. Do not modify files, including the host copy.',
    'Use the existing discussion. When asked to verify a paper, read the cited source, cite the page, and disclose missing evidence.',
    'Explain briefly in my language. To propose an edit, end with exactly one replacement between',
    '<proposal-' + token + '> and </proposal-' + token + '> on separate lines. Preserve Markdown. No extra fences.',
    JSON.stringify({ note: snapshot.path, selection: snapshot.original }),
    'Request: ',
  ].join('\n');
}

export function parseProposal(reply: string, token: string): string | null {
  const open = '<proposal-' + token + '>';
  const close = '</proposal-' + token + '>';
  const parts = reply.trimEnd().split(open);
  if (parts.length !== 2 || reply.split(close).length !== 2 || !parts[1].endsWith(close)) return null;
  const text = parts[1].slice(0, -close.length).replace(/^\r?\n|\r?\n$/g, '');
  return text.trim() ? text : null;
}

export function applySelection(
  snapshot: Snapshot, path: string | undefined, bufferText: string, replacement: string,
  write: (text: string, start: number, end: number) => void
): boolean {
  const { start, end, original } = snapshot;
  if (snapshot.path !== path || snapshot.bufferText !== bufferText ||
      bufferText.slice(start, end) !== original || !replacement.trim()) return false;
  write(replacement, start, end);
  return true;
}

interface Review {
  token: string;
  snapshot: Snapshot;
  view: MarkdownView;
  active: () => boolean;
  append: (prompt: string) => boolean;
}

const requests = new WeakMap<ChatState, Review>();

export function captureSelection(view: MarkdownView): Snapshot | null {
  const { editor, file } = view;
  if (!file || !editor.getSelection().trim()) return null;
  return {
    path: file.path, bufferText: editor.getValue(), original: editor.getSelection(),
    start: editor.posToOffset(editor.getCursor('from')),
    end: editor.posToOffset(editor.getCursor('to')),
  };
}

export function prepareReview(state: ChatState, context: Omit<Review, 'token'>): void {
  if (state.isStreaming || !context.active()) {
    new Notice('Wait for this chat to finish and try again.');
    return;
  }
  const token = crypto.randomUUID();
  if (context.append(reviewPrompt(context.snapshot, token))) {
    requests.set(state, { ...context, token });
  }
}

export function finishReview(state: ChatState, prompt: string, reply: string): void {
  const review = requests.get(state);
  if (!review || !prompt.includes('<proposal-' + review.token + '>')) return;
  requests.delete(state);
  const replacement = parseProposal(reply, review.token);
  if (!replacement || !review.active()) return;
  const reason = reply.split('<proposal-' + review.token + '>')[0].trim();
  new SelectionInlineReview(review.view.app, review, replacement, reason, state).open();
}

class SelectionInlineReview extends InlineReview {
  constructor(app: App, private review: Review, private replacement: string,
    private reason: string, private state: ChatState) {
    const { snapshot } = review;
    super(app, snapshot.path, snapshot.bufferText, snapshot.start, snapshot.original, replacement, review.view);
  }

  onOpen(): void {
    const { snapshot, view, active } = this.review;
    const { contentEl } = this;
    this.setTitle('Review selection');
    const { input, feedback, actions } = renderReviewFields(
      contentEl, snapshot.path, snapshot.original, this.replacement, this.reason,
    );
    actions.createEl('button', { text: 'Reject' }).onclick = () => this.close();
    const request = actions.createEl('button', { text: 'Request changes' });
    request.onclick = () => {
      if (showFeedback(feedback, request)) return;
      if (!active() || this.state.isStreaming || !feedback.value.trim()) {
        new Notice('Add feedback and return to the original idle chat.');
        return;
      }
      const { snapshot: source, view: origin, append } = this.review;
      if (origin.file?.path !== source.path || origin.editor?.getValue() !== source.bufferText) {
        new Notice('The note changed. Select the passage again.');
        return;
      }
      const token = crypto.randomUUID();
      if (append(reviewPrompt(source, token) + feedback.value.trim())) {
        requests.set(this.state, { ...this.review, token });
        this.close();
      }
    };
    actions.createEl('button', { text: 'Accept', cls: 'mod-cta' }).onclick = () => {
      const editor = view.editor;
      if (!active() || !view.containerEl.isConnected || !editor ||
        !applySelection(snapshot, view.file?.path, editor.getValue(), input.value, (value, start, end) =>
          editor.replaceRange(value, editor.offsetToPos(start), editor.offsetToPos(end)))) {
        new Notice('Nothing changed. Check the note and selection, then retry.');
        return;
      }
      this.close();
    };
  }
}

export function renderReviewFields(
  contentEl: HTMLElement, path: string, original: string, replacement: string, reason = '',
  conflict?: 'unlocated' | 'selected',
) {
  contentEl.addClass('pocket-codex-selection-review');
  const inline = contentEl.classList?.contains('pocket-codex-inline-review');
  if (!inline) contentEl.createEl('small', { text: path });
  const preview = contentEl.createDiv({ cls: 'pocket-codex-review-body' });
  if (!inline) contentEl.createEl('h4', { text: 'Proposed replacement' });
  const input = contentEl.createEl('textarea');
  input.value = replacement;
  input.rows = 7;
  const controls = renderReviewActions(contentEl);
  const base = original.replace(/\r\n?/g, '\n');
  if (inline && conflict) {
    const header = contentEl.createEl('header', {cls:'pocket-codex-review-heading'});
    contentEl.prepend(header);
    header.createEl('b', {text:'Conflict',cls:'pocket-codex-conflict-label'});
    header.createEl('strong', {text:path});
    if (conflict === 'selected') header.createEl('small', {text:'Line ' + contentEl.dataset.startLine});
    preview.createEl('p',{text:reason});
    compareVersions(preview,base,input.value,conflict === 'selected');
    input.hidden = controls.feedback.hidden = true;
    input.setAttribute('aria-label','Merged text');
    controls.feedback.setAttribute('aria-label','Feedback for the agent');
    return {input,...controls};
  }
  const update = inline ? inlineControls(contentEl, path, preview, input, controls.feedback, base) : undefined;
  const refresh = () => {
    preview.textContent = '';
    const anchors: HTMLElement[] = [];
    if (reason) preview.createEl('p', { text: reason });
    const draft = input.value;
    if (draft === base) {
      preview.createSpan({ text: inline ? 'All edits reverted.' : base });
      update?.(anchors);
      return;
    }
    const changes = base.length + draft.length <= 32000
      ? diffLines(base, draft, { timeout: 20, maxEditLength: 256 })
      : undefined;
    const parts = changes && changes.length <= 120
      ? changes
      : [{ removed: true, added: false, value: base }, { added: true, removed: false, value: draft }];
    let originalLine = Number(contentEl.dataset?.startLine ?? contentEl.dataset?.line);
    let cursor = 0;
    let index = 0;
    while (index < parts.length) {
      const part = parts[index];
      if (!part.added && !part.removed) {
        const lines = part.value.split('\n');
        const context = lines.length <= 6 ? part.value
          : [...(index ? lines.slice(0, 2) : []), '…', ...(index + 1 < parts.length ? lines.slice(-3) : [])].join('\n');
        preview.createSpan({ text: context });
        originalLine += lines.length - 1;
        cursor += part.value.length;
        index++;
        continue;
      }
      const start = cursor;
      let restore = '';
      let removed: HTMLElement | undefined;
      let added: HTMLElement | undefined;
      while (index < parts.length && (parts[index].added || parts[index].removed)) {
        const change = parts[index++];
        if (change.removed) restore += change.value;
        else cursor += change.value.length;
        if (change.value) {
          const row = preview.createEl(change.removed ? 'del' : 'ins', { text: change.value });
          if (change.removed) removed = row;
          else added = row;
        }
      }
      const anchor = removed ?? added;
      if (anchor && inline) {
        anchor.dataset.line = String(originalLine);
        anchor.dataset.quote = (draft.slice(start, cursor) || restore).slice(0,512);
        anchors.push(anchor);
      }
      originalLine += restore.split('\n').length - 1;
      // Keep independent edits reversible even when they share one displayed line.
      const chunks = cursor - start + restore.length <= 4096
        ? diffChars(restore, draft.slice(start, cursor), { timeout: 5, maxEditLength: 128 }) : undefined;
      const ranges: Array<{ from: number; to: number; old: string }> = [];
      let pos = start;
      let group: typeof ranges[number] | undefined;
      for (const chunk of chunks ?? []) {
        if (chunk.removed || chunk.added) {
          if (!group) {
            group = { from: pos, to: pos, old: '' };
            ranges.push(group);
          } else if (pos > group.to) group.old += draft.slice(group.to, pos);
          if (chunk.removed) group.old += chunk.value;
          else pos += chunk.value.length;
          group.to = pos;
        } else {
          if (chunk.value.length >= 3 || chunk.value.includes('\n')) group = undefined;
          pos += chunk.value.length;
        }
      }
      if (inline && removed && added && ranges.length && ranges.length <= 12) {
        removed.textContent = added.textContent = '';
        let end = start;
        for (const range of ranges) {
          const unchanged = draft.slice(end, range.from);
          removed.append(unchanged);
          added.append(unchanged);
          if (range.old) removed.createEl('mark', { text: range.old });
          if (range.from < range.to) added.createEl('mark', { text: draft.slice(range.from, range.to) });
          end = range.to;
        }
        removed.append(draft.slice(end, cursor));
        added.append(draft.slice(end, cursor));
      }
      const edits = ranges.length > 1 && ranges.length <= 8 ? ranges : [{ from: start, to: cursor, old: restore }];
      for (const edit of edits) {
        const label = (draft.slice(edit.from, edit.to) || edit.old).slice(0, 24);
        const text = edits.length === 1 ? 'Revert' : 'Revert “' + label + '”';
        const revert = preview.createEl('button', { text, attr: { type: 'button' } });
        revert.onclick = () => {
          if (input.disabled || input.value !== draft) return;
          input.value = draft.slice(0, edit.from) + edit.old + draft.slice(edit.to);
          refresh();
        };
      }
    }
    update?.(anchors);
  };
  input.oninput = refresh;
  refresh();
  return { input, ...controls };
}

export function renderReviewActions(contentEl: HTMLElement) {
  const feedback = contentEl.createEl('textarea');
  feedback.placeholder = 'What should change? Add a citation or instructions here.';
  feedback.rows = 5;
  const actions = contentEl.createDiv({ cls: 'modal-button-container' });
  return { feedback, actions };
}
