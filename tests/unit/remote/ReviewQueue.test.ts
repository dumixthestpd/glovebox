import { splitReviews } from '@/remote/ReviewQueue';

test('preserves dependent files and uncertain edits while collapsing prior versions',()=>{
  const item={action:'replace',path:'Lesson.md',batch:false,uncertain:false};
  const edits=[1,2,3,4].map(n=>({...item,id:String(n),created:n,revisionGroup:'section'}));
  const all=[...edits,{...item,id:'figure',action:'deliver',created:3},{...item,id:'unknown',uncertain:true,created:5}];
  const result=splitReviews(all);
  expect(result.current.map(i=>i.id)).toEqual(['4','figure','unknown']);
  expect(result.earlier.map(i=>i.id)).toEqual(['3','2','1']);
  expect(splitReviews(all,new Set(['4'])).current.map(i=>i.id)).toEqual(['figure','unknown']);

});
