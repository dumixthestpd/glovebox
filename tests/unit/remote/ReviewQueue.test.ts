import { reviewPassage, splitReviews } from '@/remote/ReviewQueue';

test('preserves dependent files and uncertain edits while collapsing prior versions',()=>{
  const item={action:'replace',path:'Lesson.md',batch:false,uncertain:false};
  const edits=[1,2,3,4].map(n=>({...item,id:String(n),created:n,revisionGroup:'section'}));
  const all=[...edits,{...item,id:'figure',action:'deliver',created:3},{...item,id:'unknown',uncertain:true,created:5}];
  const result=splitReviews(all);
  expect(result.current.map(i=>i.id)).toEqual(['4','figure','unknown']);
  expect(result.earlier.map(i=>i.id)).toEqual(['3','2','1']);
  expect(splitReviews(all,new Set(['4'])).current.map(i=>i.id)).toEqual(['figure','unknown']);

});

test('rebases only an exact unique passage and locates changed sections without guessing',()=>{
  const before='## Cells\nblue';
  const text='Intro\n## Cells\nblue\n\n## Other\nabc';
  expect(reviewPassage(text,before)).toEqual({start:6,base:before,kind:'exact'});
  expect(reviewPassage(text.replace('blue','red'),before)).toEqual({start:6,base:'## Cells\nred',kind:'section'});
  expect(reviewPassage(text+'\n## Cells\nblue',before).kind).toBe('unlocated');
  expect(reviewPassage('## Other\nblue',before).kind).toBe('unlocated');
  expect(reviewPassage('blueberry','blue').kind).toBe('unlocated');
});
