import { deferredAction, ReviewGate, reviewPass, reviewPassage, splitReviews } from '@/remote/ReviewQueue';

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

test('sent feedback hides the active draft without resurfacing an older version',()=>{
  const base={action:'replace',path:'A.md',batch:false,uncertain:false,revisionGroup:'a'};
  const first={...base,id:'one',created:1};
  const second={...base,id:'two',created:2};
  const other={...base,id:'other',created:3,revisionGroup:'b'};
  const waiting=new Set(['two']);
  const items=[first,second,other];
  expect(splitReviews(items,new Set(),waiting)).toMatchObject({
    current:[other],earlier:[first],awaiting:[second],
  });
  expect(splitReviews(items).current).toEqual([second,other]);
  expect(splitReviews([other],new Set(),waiting).awaiting).toEqual([]);
});

test('one review pass wraps from the chosen row and skips removed items and new arrivals',()=>{
  const ids=['first','second','third','fourth'];
  const pass=reviewPass(ids,'second');
  expect(pass).toEqual(['second','third','fourth','first']);
  const remaining=['first','fourth','replacement'];
  expect(pass.slice(1).filter(id=>remaining.includes(id))).toEqual(['fourth','first']);
  expect(reviewPass(ids,'history')).toEqual(['history']);
});

test('opening the list interrupts a slow handoff without unlocking a later save',()=>{
  const gate=new ReviewGate();
  const first=gate.begin();
  expect(first).toBeDefined();
  expect(gate.pause()).toBe(false);
  expect(gate.begin()).toBeUndefined();
  first!.loading=true;
  expect(gate.pause()).toBe(true);
  const second=gate.begin()!;
  expect(gate.owns(first!)).toBe(false);
  gate.end(first!);
  expect(gate.owns(second)).toBe(true);
  expect(gate.pause()).toBe(false);
  gate.end(second);
  expect(gate.begin()).toBeDefined();
});

test('only retries acknowledgement after a confirmed Full save, never the mutation',()=>{
  const draft={id:'x',path:'a',uncertain:false,action:'deliver',batch:false,created:1,vaultGrant:'a'};
  expect(deferredAction(draft,'a',false,false)).toBe('apply');
  expect(deferredAction(draft,'a',true,false)).toBe('ack');
  expect(deferredAction(draft,'b',false,false)).toBe('manual');
  expect(deferredAction(draft,undefined,false,false)).toBe('manual');
  expect(deferredAction(draft,'a',false,true)).toBe('manual');
  expect(deferredAction({...draft,uncertain:true},'a',false,false)).toBe('manual');
  expect(deferredAction({...draft,vaultGrant:undefined},'a',false,false)).toBe('manual');
});

it('distinguishes unrelated changes, conflicts and unchecked sources',async()=>{
  const { reviewKind } = await import('@/remote/ReviewQueue');
  expect(reviewKind('intro\nblue','blue')).toBe('Proposed edit');
  expect(reviewKind('blue\nblue','blue')).toBe('Conflict');
  expect(reviewKind('intro\ngreen','blue')).toBe('Conflict');
  expect(reviewKind('intro\nblue now','blue')).toBe('Conflict');
  expect(reviewKind(undefined,'blue')).toBe('Needs checking');
});

it('offers the same direct actions in each row and in Accept all',async()=>{
  const { directReview } = await import('@/remote/ReviewQueue');
  const note={id:'a',action:'replace',path:'Homework.md',uncertain:false,created:1,batch:false};
  expect(directReview(note,'Proposed edit')).toBe(true);
  expect(directReview(note,'Conflict')).toBe(false);
  expect(directReview({...note,uncertain:true})).toBe(false);
  expect(directReview({...note,action:'deliver',path:'Notes/Exam.pdf',uncertain:true})).toBe(true);
  expect(directReview({...note,action:'deliver',path:'Exam.pdf',uncertain:true})).toBe(false);
  for (const action of ['move','trash','unknown']) expect(directReview({...note,action})).toBe(false);
});
