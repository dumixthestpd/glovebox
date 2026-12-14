import type { MarkdownView } from 'obsidian';

import { captureSelection, finishReview, prepareReview } from '@/features/chat/SelectionReview';
import type { ChatState } from '@/features/chat/state/ChatState';

const mockButtons: Record<string, { onclick?: () => void }> = {};
const mockInputs: Array<{ value: string }> = [];

jest.mock('@/features/chat/InlineReview', () => ({ InlineReview: jest.requireMock('obsidian').Modal }));

jest.mock('obsidian', () => ({
  Notice: jest.fn(),
  Modal: class {
    contentEl = {
      addClass: jest.fn(),
      createEl: (tag: string) => {
        const field = { value: '' };
        if (tag === 'textarea') mockInputs.push(field);
        return field;
      },
      createDiv: () => ({ createSpan: jest.fn(),
        createEl: (_tag: string, options: { text: string }) => (mockButtons[options.text] = {}),
      }),
    };
    open() { (this as unknown as { onOpen(): void }).onOpen(); }
    close() {}
    setTitle() {}
  },
}));

function fixture() {
  const state = {} as ChatState;
  const editor = {
    getSelection: () => 'old', getValue: () => 'old old',
    getCursor: (side: string) => side === 'from' ? 4 : 7,
    posToOffset: (offset: number) => offset, offsetToPos: (offset: number) => offset,
    replaceRange: jest.fn(),
  };
  const view = { file: { path: 'note.md' }, editor, containerEl: { isConnected: true } } as unknown as MarkdownView;
  const snapshot = captureSelection(view)!;
  const drafts: string[] = [];
  prepareReview(state, { view, snapshot, active: () => true, append: text => !!drafts.push(text) });
  const prompt = drafts[0];
  const tag = prompt.match(/<proposal-[^>]+>/)![0];
  finishReview(state, prompt, 'Evidence\n' + tag + '\nnew\n' + tag.replace('<', '</'));
  return { editor, drafts };
}

describe('Review in the active chat', () => {
  beforeEach(() => { mockInputs.length = 0; });
  it('only replaces the original range after approval', () => {
    const { editor } = fixture();
    expect(editor.replaceRange).not.toHaveBeenCalled();
    mockInputs[0].value = 'revised';
    mockButtons.Accept.onclick!();
    expect(editor.replaceRange).toHaveBeenCalledWith('revised', 4, 7);
  });
  it('allows rejection and sends feedback to the same composer', () => {
    const { editor, drafts } = fixture();
    mockInputs[1].value = 'Give a page number';
    mockButtons['Request changes'].onclick!();
    expect(drafts[1]).toContain('Give a page number');
    expect(editor.replaceRange).not.toHaveBeenCalled();
  });
  it('does not write on rejection or a concurrent edit', () => {
    const { editor } = fixture();
    mockButtons.Reject.onclick!();
    editor.getValue = () => 'edited';
    mockButtons.Accept.onclick!();
    expect(editor.replaceRange).not.toHaveBeenCalled();
  });
});
