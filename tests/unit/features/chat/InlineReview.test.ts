import { changedOffset } from '@/features/chat/InlineReview';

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
