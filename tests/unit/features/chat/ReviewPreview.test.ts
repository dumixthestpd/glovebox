/** @jest-environment jsdom */
import { renderReviewFields } from '@/features/chat/SelectionReview';

import { fineDiff } from '../../../../vendor/agent-change-review/fineDiff';

test('the review follows manual edits and preserves literal markup and whitespace', () => {
  const content = document.createElement('div');
  const preview = document.createElement('div');
  const createEl = (tag: string, opts?: { text: string }) => {
    const node = document.createElement(tag);
    node.textContent = opts?.text ?? '';
    return node;
  };
  Object.assign(preview, { createEl: (tag: string, opts: { text: string }) => preview.append(createEl(tag, opts)) });
  Object.assign(content, { addClass: jest.fn(), createEl, createDiv: () => preview });
  const before = '树脂  10 g\n[[Ref]] <img>';
  const { input } = renderReviewFields(content, 'Note.md', before, before.replace('10', '20'));
  const without = (tag: string) => Array.from(preview.querySelectorAll(':scope > :not(' + tag + ')'))
    .map(node => node.textContent).join('');
  expect(preview.querySelector('img')).toBeNull();
  expect(without('ins')).toBe(before);
  expect(without('del')).toBe(input.value);
  input.value = '手动修改';
  input.dispatchEvent(new InputEvent('input'));
  expect(without('del')).toBe(input.value);
  expect(without('ins')).toBe(before);
});

test('long edits fall back to complete blocks', () => {
  const text = 'A'.repeat(32001);
  expect(fineDiff(text, text + 'B')).toEqual([
    { kind: 'delete', text }, { kind: 'insert', text: text + 'B' },
  ]);
});
