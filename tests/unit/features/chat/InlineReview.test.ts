import type { WorkspaceLeaf } from 'obsidian';

import { changedOffset, reviewHeight, reviewLeaf, selectedRange, shouldDockReview } from '@/features/chat/InlineReview';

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

describe('split review tab selection',()=>{
  const tab=(file:string,mode:string,visible:boolean)=>({
    getViewState:()=>({type:'markdown',state:{file,mode}}),
    view:{containerEl:{getClientRects:()=>visible?[{}]:[]}},
  }) as unknown as WorkspaceLeaf;
  const left=tab('Notes/Lesson.md','preview',true);
  const background=tab('Notes/Lesson.md','source',false);
  const other=tab('Other/Lesson.md','source',true);
  it('prefers the visible reading pane over a hidden editor or another same-named file',()=>{
    expect(reviewLeaf([other,background,left],'Notes/Lesson.md',background)).toBe(left);
  });
  it('reuses a hidden tab before creating one and ignores different files',()=>{
    expect(reviewLeaf([other,background],'Notes/Lesson.md')).toBe(background);
    expect(reviewLeaf([other],'Notes/Lesson.md')).toBeUndefined();
  });
});

it('sizes the panel to its content and constrains manual height to the visible viewport',()=>{
  expect(reviewHeight(800,176,135)).toBe(176);
  expect(reviewHeight(800,1800,135)).toBe(640);
  expect(reviewHeight(800,1800,135,215)).toBe(215);
  expect(reviewHeight(300,1800,145,680)).toBe(300);
  expect(reviewHeight(800,1800,145,10)).toBe(145);
});

it('maps a single live editor selection back to the exact saved passage', () => {
  const text = '📎\r\nblue\r\nblue';
  expect(selectedRange(text, '📎\nblue\nblue', [{from:8,to:12}])).toEqual({start:10,base:'blue'});
  expect(selectedRange(text, 'changed', [{from:1,to:3}])).toBeUndefined();
  expect(selectedRange(text, '📎\nblue\nblue', [{from:3,to:3}])).toBeUndefined();
  expect(selectedRange(text, '📎\nblue\nblue', [{from:3,to:7},{from:8,to:12}])).toBeUndefined();
});
