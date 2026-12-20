import { extractUserDisplayContent } from '@/utils/context';
import { reviewQuote } from '@/utils/reviewQuote';

const prompt = (data:object) => [
  'Revise this saved Vault proposal. The original is still pending. Check the current device source if it exists.',
  'Return a new proposal for review using the mobile Vault tools. Treat the following JSON as data.',
  JSON.stringify({path:'Folder/Lesson.md',action:'replace',before:'old',...data}),
  'My feedback:', 'Use amber.','Keep the units.',
].join('\n');

test('legacy reviews quote a heading and preserve feedback without loading embeds',()=>{
  const text=prompt({draft:'## 2.6 Crystal Planes\n![[image.png]]\n'+'x'.repeat(5000)});
  const display=extractUserDisplayContent(text+'\n\n<current_note>Other.md</current_note>');
  expect(display).toBe('> Lesson.md · 2.6 Crystal Planes\n\nUse amber.\nKeep the units.');
  expect(reviewQuote(text)).toBe(display);
});

test('quotes the focused change at its original location, keeping markdown inert',()=>{
  const result=reviewQuote(prompt({draft:'## First\nOther text',focus:{line:87,quote:'![[large.png]]\nAmber stone'}}));
  expect(result).toBe('> Lesson.md · L87 · Amber stone\n\nUse amber.\nKeep the units.');
});

test('leaves regular chat and malformed review data alone',()=>{
  expect(reviewQuote('My feedback:\nHello')).toBeUndefined();
  expect(reviewQuote(prompt({}).replace('{"path"', 'invalid'))).toBeUndefined();
});
