// Keep the editor and feedback controls out of the reading path until requested.
export function inlineControls(root: HTMLElement, path: string, preview: HTMLElement,
  input: HTMLTextAreaElement, feedback: HTMLTextAreaElement, original: string) {
  const header = root.createEl('header', { cls: 'pocket-codex-review-heading' });
  root.prepend(header);
  header.createEl('b', {text:'Proposed edit',cls:'pocket-codex-edit-label'});
  const name = header.createEl('strong', { text: path });
  name.title = path;
  const position = header.createEl('small');
  const previous = header.createEl('button', { text: '↑', attr: { 'aria-label': 'Previous change' } });
  const next = header.createEl('button', { text: '↓', attr: { 'aria-label': 'Next change' } });
  const revert = header.createEl('button', { text: 'Revert all' });
  let previousDraft: string | undefined;
  revert.onclick = () => {
    if (input.disabled) return;
    const restoring = previousDraft !== undefined && input.value === original;
    const draft = input.value;
    input.value = restoring ? previousDraft! : original;
    previousDraft = restoring ? undefined : draft;
    input.dispatchEvent(new Event('input'));
  };
  const edit = header.createEl('button', { text: 'Edit draft' });
  input.setAttribute('aria-label', 'Proposed replacement');
  feedback.setAttribute('aria-label', 'Feedback for the agent');
  feedback.placeholder = 'Describe the revision you want…';
  input.hidden = feedback.hidden = true;
  let current = 0;
  let groups: HTMLElement[] = [];
  const navigate = (index: number, scroll: boolean) => {
    groups[current]?.removeAttribute('aria-current');
    current = index;
    const line = groups[index]?.dataset.line ?? root.dataset.line;
    root.dataset.reviewLine = root.dataset.unlocated ? '' : line ?? '';
    root.dataset.reviewQuote = groups[index]?.dataset.quote ?? '';
    if (groups.length > 1) groups[index].setAttribute('aria-current', 'true');
    position.textContent = groups.length > 1 ? 'L' + line + ' · ' + (index + 1) + ' / ' + groups.length
      : groups.length ? 'Line ' + line : 'No changes';
    if (root.dataset.unlocated) position.textContent='Original draft';
    previous.hidden = next.hidden = groups.length < 2;
    if (scroll && groups[index]) {
      const target = groups[index];
      preview.scrollTop += target.getBoundingClientRect().top - preview.getBoundingClientRect().top;
    }
  };
  previous.onclick = () => navigate((current + groups.length - 1) % groups.length, true);
  next.onclick = () => navigate((current + 1) % groups.length, true);
  edit.onclick = () => {
    input.hidden = !input.hidden;
    edit.textContent = input.hidden ? 'Edit draft' : 'Done';
    edit.setAttribute('aria-expanded', String(!input.hidden));
    if (!input.hidden) {
      root.querySelector<HTMLButtonElement>('.pocket-codex-feedback-cancel')?.click();
      input.focus({ preventScroll: true });
    }
  };
  return (anchors: HTMLElement[]) => {
    if (input.value !== original) previousDraft = undefined;
    revert.textContent = previousDraft === undefined ? 'Revert all' : 'Restore draft';
    revert.disabled = input.value === original && previousDraft === undefined;
    groups = anchors;
    navigate(Math.min(current, Math.max(0, groups.length - 1)), groups.length > 1);
  };
}

export function showFeedback(feedback: HTMLTextAreaElement, button: HTMLButtonElement) {
  if (!feedback.hidden) return false;
  const root = feedback.closest('.pocket-codex-inline-review');
  const input = root?.querySelector('textarea');
  if (input && !input.hidden) root?.querySelector<HTMLButtonElement>('header button:last-child')?.click();
  feedback.hidden = false;
  feedback.focus({ preventScroll: true });
  const accept = button.parentElement?.querySelector<HTMLButtonElement>('.mod-cta');
  if (button.parentElement) {
    const cancel = button.parentElement.createEl('button', {
      text: 'Cancel', cls: 'pocket-codex-feedback-cancel',
    });
    if (accept) accept.hidden = true;
    cancel.onclick = () => {
      if (accept) accept.hidden = false;
      feedback.hidden = true;
      button.textContent = 'Request changes';
      cancel.remove();
    };
  }
  button.textContent = 'Send feedback';
  return true;
}
