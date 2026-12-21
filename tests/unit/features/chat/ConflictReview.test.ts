/** @jest-environment jsdom */
import { compareVersions } from '@/features/chat/ConflictReview';

beforeAll(() => {
  Object.assign(HTMLElement.prototype, {
    createEl(this:HTMLElement, tag:string, options?:{text?:string;cls?:string}) {
      const element = document.createElement(tag);
      element.textContent = options?.text ?? '';
      element.className = options?.cls ?? '';
      this.append(element);
      return element;
    },
    createDiv(this:HTMLElement, options:{cls:string}) { return this.createEl('div',options); },
  });
});

it('identifies the two sources and highlights only their differences', () => {
  const root = document.createElement('div');
  compareVersions(root, 'same\nold', 'same\nnew', true);
  expect(root.textContent).toContain('Version 1 · Current note');
  expect(root.textContent).toContain('Version 2 · Agent draft');
  expect(Array.from(root.querySelectorAll('mark'), el=>el.textContent)).toEqual(['old','new']);
});
it('never presents the old base as current when the passage is missing', () => {
  const root = document.createElement('div');
  compareVersions(root, '<script>old</script>', '', false);
  expect(root.textContent).toContain('Original excerpt');
  expect(root.textContent).not.toContain('Current note');
  expect(root.querySelector('script')).toBeNull();
  expect(root.textContent).toContain('Delete this passage');
});
