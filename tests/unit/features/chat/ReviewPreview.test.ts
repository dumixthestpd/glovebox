/** @jest-environment jsdom */
import { renderReviewFields } from '@/features/chat/SelectionReview';

function openReview(before: string, after: string) {
  const content = document.createElement('div');
  function section() {
    const el = document.createElement('div');
    content.append(el);
    return Object.assign(el, { createEl: createEl.bind(el), createSpan: createEl.bind(el, 'span') });
  }
  function createEl(this: HTMLElement, tag: string, opts?: { text: string }) {
    const node = document.createElement(tag);
    node.textContent = opts?.text ?? '';
    this.append(node);
    return node;
  }
  Object.assign(content, { addClass: jest.fn(), createEl, createDiv: section });
  const { input } = renderReviewFields(content, 'Note.md', before, after);
  const preview = content.querySelector('div')!;
  const without = (tag: string) => Array.from(preview.querySelectorAll('span,ins,del'))
    .filter(node => node.localName !== tag).map(node => node.textContent).join('');
  return { input, preview, without };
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
