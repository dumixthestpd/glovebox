import { changedOffset, shouldDockReview } from '@/features/chat/InlineReview';

describe('inline review anchor', () => {
  it('skips unchanged lines in a whole-note replacement', () => {
    const prefix = 'Heading 📎\n'.repeat(69);
    expect(changedOffset(prefix + 'old', prefix + 'new')).toBe(prefix.length);
  });

  it('anchors insertions and deletions at the first affected character', () => {
    expect(changedOffset('note', 'note!')).toBe(4);
    expect(changedOffset('note!', 'note')).toBe(4);
    expect(changedOffset('note', '')).toBe(0);
  });
});

test('saved reviews and Live Preview embeds stay outside virtualized lines', () => {
  expect(shouldDockReview('> [!PDF|] [[Lesson.pdf]]')).toBe(true);
  expect(shouldDockReview('  ![[figure.png]]')).toBe(true);
  expect(shouldDockReview('Paragraph', 'saved')).toBe(true);
  expect(shouldDockReview('Paragraph')).toBe(false);
});
