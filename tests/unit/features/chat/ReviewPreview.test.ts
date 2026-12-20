/** @jest-environment jsdom */
import { showFeedback } from '@/features/chat/ReviewControls';
import { renderReviewFields } from '@/features/chat/SelectionReview';

function openReview(before: string, after: string, inline = false) {
  const content = document.createElement('div');
  if (inline) {
    content.classList.add('pocket-codex-inline-review');
    content.dataset.line = '70';
  }
  function section() {
    const el = document.createElement('div');
    content.append(el);
    return Object.assign(el, { createEl: createEl.bind(el), createSpan: createEl.bind(el, 'span') });
  }
  function createEl(this: HTMLElement, tag: string, opts?: { text: string }) {
    const node = document.createElement(tag);
    node.textContent = opts?.text ?? '';
    Object.assign(node, { createEl: createEl.bind(node) });
    this.append(node);
    return node;
  }
  Object.assign(content, { addClass: jest.fn(), createEl, createDiv: section });
  const { input, feedback } = renderReviewFields(content, 'Note.md', before, after);
  const preview = content.querySelector('div')!;
  const without = (tag: string) => Array.from(preview.querySelectorAll('span,ins,del'))
    .filter(node => node.localName !== tag).map(node => node.textContent).join('');
  return { input, preview, without, content, feedback };
}

test('manual edits preserve literal markup and whitespace', () => {
  const before = '树脂  10 g\n[[Ref]] <img>';
  const { input, preview, without } = openReview(before, before.replace('10', '20'));
  expect(preview.querySelector('img')).toBeNull();
  expect(without('ins')).toBe(before);
  expect(without('del')).toBe(input.value);
  input.value = '手动修改';
  input.dispatchEvent(new InputEvent('input'));
  expect(without('del')).toBe(input.value);
  expect(without('ins')).toBe(before);
});

test('revert one change in the draft without losing independent changes', () => {
  const { input, preview } = openReview('🧪甲加热后乙', '🧪丙加热后丁');
  const buttons = preview.querySelectorAll('button');
  expect(buttons).toHaveLength(2);
  buttons[1].click();
  expect(input.value).toBe('🧪丙加热后乙');
  preview.querySelector('button')!.click();
  expect(input.value).toBe('🧪甲加热后乙');
  expect(preview.querySelector('button')).toBeNull();
});

test.each([['', 'text'], ['text', ''], ['A'.repeat(32001), 'new']])(
  'revert a complete insertion, deletion or large rewrite %#', (before, after) => {
    const { input, preview } = openReview(before, after);
    preview.querySelector('button')!.click();
    expect(input.value).toBe(before);
  },
);

test('textarea line ending normalization does not add phantom changes', () => {
  const { preview } = openReview('a\r\nb', 'a\r\nb');
  expect(preview.querySelector('button')).toBeNull();
});

test('inline controls disclose the draft and feedback on demand and preserve literal text', () => {
  const { content, preview, input, feedback, without } = openReview('Rate = 10', 'Rate = 20', true);
  expect(input.hidden && feedback.hidden).toBe(true);
  expect(content.querySelector('small')?.textContent).toBe('Line 70');
  expect(preview.querySelector('ins mark')?.textContent).toBe('2');
  expect(without('del')).toBe('Rate = 20');
  content.querySelector<HTMLButtonElement>('header button:last-child')!.click();
  expect(input.hidden).toBe(false);
  const button = document.createElement('button');
  expect(showFeedback(feedback, button)).toBe(true);
  expect(input.hidden).toBe(true);
  expect(feedback.hidden).toBe(false);
  expect(showFeedback(feedback, button)).toBe(false);
});

test('inline navigation follows separate changed passages and updates after reverting', () => {
  const { content, preview } = openReview('A\nB\nC', 'X\nB\nZ', true);
  const label = content.querySelector('small')!;
  expect(label.textContent).toBe('L70 · 1 / 2');
  content.querySelectorAll<HTMLButtonElement>('header button')[1].dispatchEvent(new MouseEvent('click'));
  expect(label.textContent).toBe('L72 · 2 / 2');
  expect(content.dataset).toMatchObject({reviewLine:'72',reviewQuote:'Z'});
  expect(preview.querySelector('[aria-current]')?.textContent).toBe('C');
  preview.querySelector('button')!.click();
  expect(label.textContent).toBe('Line 72');
  expect(content.querySelector<HTMLButtonElement>('header button')!.hidden).toBe(true);
});

test('revert all and restore preserve the current draft including hand edits', () => {
  const { input, content } = openReview('Original', 'Proposal', true);
  const revert = Array.from(content.querySelectorAll<HTMLButtonElement>('header button')).find(b=>b.textContent==='Revert all')!;
  input.value = 'Revised by hand';
  input.dispatchEvent(new InputEvent('input'));
  revert.click();
  expect(input.value).toBe('Original');
  expect(revert.textContent).toBe('Restore draft');
  revert.click();
  expect(input.value).toBe('Revised by hand');
});
