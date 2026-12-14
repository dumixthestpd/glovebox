import { applySelection, parseProposal, reviewPrompt } from '../../../../src/features/chat/SelectionReview';

const snapshot = { path: 'Research/test.md', original: 'old', start: 4, end: 7, bufferText: 'old old' };
const reply = 'Evidence on p. 3.\n<proposal-abc>\nnew **text**\nnext\n</proposal-abc>';
describe('Selection review', () => {
  it('accepts exactly one multiline proposal bound to the request', () => {
    expect(parseProposal(reply, 'abc')).toBe('new **text**\nnext');
    for (const value of [reply + reply, '', '<proposal-abc> </proposal-abc>', reply.slice(0,-1)]) {
      expect(parseProposal(value, 'abc')).toBeNull();
    }
    expect(parseProposal(reply, 'other')).toBeNull();
  });
  it('rejects stale buffers and switched notes, targets the original range only', () => {
    const write = jest.fn();
    expect(applySelection(snapshot, 'other', snapshot.bufferText, 'new', write)).toBe(false);
    expect(applySelection(snapshot, snapshot.path, 'new old', 'new', write)).toBe(false);
    expect(write).not.toHaveBeenCalled();
    expect(applySelection(snapshot, snapshot.path, snapshot.bufferText, 'new', write)).toBe(true);
    expect(write).toHaveBeenCalledWith('new', 4, 7);
  });
  it('sends only the selection and keeps instructions apart from note content', () => {
    const prompt = reviewPrompt(snapshot, 'abc');
    expect(prompt).toContain('<proposal-abc>');
    expect(prompt).toContain('old');
    expect(prompt).not.toContain('old old');
  });
});
