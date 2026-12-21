/** @jest-environment node */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PendingReviews } from '../../../daemon/src/pendingReviews';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'review-')));
afterAll(() => rmSync(dir, { recursive:true, force:true }));

test('proposals survive a restart and are isolated by device and vault', () => {
  const queue = new PendingReviews(dir,'device','vault');
  const payload = {action:'deliver',filename:'a.md',folder:'Course',base64:'YWJj'};
  const result = queue.add(payload);
  expect(result).toMatchObject({status:'queued', saved:false});
  const again = new PendingReviews(dir,'device','vault');
  expect(again.list()).toHaveLength(1);
  expect(again.get(result.id).payload).toEqual(payload);
  expect(new PendingReviews(dir,'other','vault').list()).toHaveLength(0);
  expect(new PendingReviews(dir,'device','other').list()).toHaveLength(0);
  expect(() => again.get('../project.json')).toThrow();
  again.remove(result.id);
  expect(queue.list()).toHaveLength(0);
});

test('an existing note requires a matching read and keeps its exact base digest', () => {
  const queue = new PendingReviews(dir,'device','vault');
  const edit = {action:'replace',path:'a.md',revision:'r',before:'x',after:'y'};
  expect(() => queue.add(edit)).toThrow();
  queue.remember({ok:true, path:'a.md', revision:'r',text:'abc'});
  expect(() => queue.add({...edit, revision:'other'})).toThrow();
  const result = queue.add(edit);
  expect(queue.get(result.id).digest).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  expect(() => queue.add({action:'install_mcp'})).toThrow();
});

test('batch preview only offers small UTF-8 deliveries with a confirmed handoff', () => {
  const queue = new PendingReviews(dir,'size','vault');
  const file = {action:'deliver',filename:'x.txt',folder:'Course',base64:'YQ=='};
  queue.add(file);
  queue.add(file,true);
  queue.add({...file,base64:'/w=='});
  queue.add({...file,base64:'YQAA'.repeat(87501)});
  expect(queue.list().filter(item => item.batch)).toHaveLength(1);
});

test('a failed PDF read and a later read cannot erase a prepared offline change',()=>{
  const q = new PendingReviews(dir,'offline','vault');
  const edit = {action:'replace',path:'A.md',revision:'one',before:'abc',after:'new'};
  q.remember({ok:true,path:'A.md',revision:'one',text:'abc'});
  q.remember({ok:false,error:'Missing PDF'});
  const first = q.add(edit);
  q.remember({ok:true,path:'B.md',revision:'two',text:'other'});
  expect(q.shouldQueueSource(edit)).toBe(true);
  expect(q.get(q.add(edit).id).digest).toBe(q.get(first.id).digest);
  expect(()=>q.add({...edit,path:'B.md'})).toThrow();
  q.reset();
  expect(()=>q.add(edit)).toThrow();
});

test('reconnection drops only the live snapshot and preserves verified queue records',()=>{
  const q=new PendingReviews(dir,'reconnect','vault');
  const edit={action:'replace',path:'A.md',revision:'r'};
  q.remember({...edit,ok:true,text:'abc'});
  expect(q.shouldQueueSource(edit)).toBe(false);
  q.detached();
  expect(q.shouldQueueSource(edit)).toBe(true);
  expect(q.add(edit)).toMatchObject({ok:true,saved:false,status:'queued'});
});

test('groups revisions only for the same exact note, snapshot and passage',()=>{
  const queue=new PendingReviews(dir,'group','vault');
  const edit={action:'replace',path:'A.md',revision:'r',before:'abc',after:'one'};
  queue.remember({...edit,ok:true,text:'abc xyz'});
  const first=queue.add(edit);
  queue.add({...edit,after:'two'});
  queue.add({...edit,before:'xyz'});
  queue.add({...edit,after:'maybe'},true);
  queue.remember({...edit,revision:'r2',ok:true,text:'abc xyz later'});
  queue.add({...edit,revision:'r2'});
  const items=queue.list();
  const group=items.find(i=>i.id===first.id)?.revisionGroup;
  expect(group).toBeTruthy();
  expect(items.filter(i=>i.revisionGroup===group)).toHaveLength(2);
  expect(items.find(i=>i.uncertain)?.revisionGroup).toBeUndefined();
});

test('archives, restores and revises scoped drafts',()=>{
  const q=new PendingReviews(dir,'manage','vault');
  q.remember({ok:true,path:'a.md',revision:'r',text:'abc'});
  const a=q.add({action:'replace',path:'a.md',revision:'r',before:'abc',after:'one'});
  expect(()=>q.manage({operation:'archive',id:a.id},true)).toThrow();
  q.manage({operation:'revise',id:a.id,after:'two'},false);
  expect(q.list()).toHaveLength(1);
  expect(q.manage({operation:'archived'},false)).toMatchObject({ok:true});
  q.manage({operation:'restore',id:a.id},false);
  expect(q.list()).toHaveLength(2);
});

test('feedback retires only the linked passage after a successful submission',()=>{
  const q=new PendingReviews(dir,'feedback','vault');
  const edit={action:'replace',path:'A.md',revision:'r',before:'blue',after:'green'};
  q.remember({...edit,ok:true,text:'blue rock'});
  const old=q.add(edit);
  q.beginRevision(old.id);
  q.remember({...edit,ok:true,text:'blue rock'});
  const other={...edit,before:'rock',after:'stone'};
  expect(q.finishRevision(other,q.add(other).id)).toBe(false);
  const next={...edit,after:'amber'};
  expect(q.finishRevision(next,q.add(next,true).id)).toBe(false);
  expect(q.finishRevision(next,q.add(next).id)).toBe(true);
  expect(q.get(old.id,true).payload.after).toBe('green');
  expect(q.list()).toHaveLength(3);
});

test('oldest archives can expire at capacity without losing active reviews',()=>{
  const q=new PendingReviews(dir,'bounded','vault');
  const old=q.add({action:'mkdir',path:'a'});
  q.manage({operation:'archive',id:old.id},false);
  for(let n=0;n<256;n++) q.add({action:'mkdir',path:'item'+n});
  expect(q.list()).toHaveLength(256);
  expect(()=>q.add({action:'mkdir',path:'over'})).toThrow();
});

test('an archived revision target gives a recoverable error without exposing the Mac path',()=>{
  const q=new PendingReviews(dir,'stale','vault');
  const id=q.add({action:'mkdir',path:'folder'}).id;
  q.manage({operation:'archive',id},false);
  expect(q.beginRevision(id)).toBe('missing');
  expect(()=>q.get(id)).toThrow(/no longer pending/i);
  expect(()=>q.dismiss(id,true)).not.toThrow();
  expect(()=>q.beginRevision('../bad')).toThrow('Invalid review');
  expect(q.list()).toEqual([]);
  q.manage({operation:'restore',id},false);
  expect(()=>q.beginRevision(id)).not.toThrow();
});

test('only a trusted Full turn can label a deferred change, never an uncertain delivery',()=>{
  const queue=new PendingReviews(dir,'tablet','grant');
  const payload={action:'deliver',filename:'a.md',folder:'Notes',base64:'YQ==',vaultGrant:'forged'};
  const manual=queue.add(payload);
  const auto=queue.add(payload,false,'grant-a');
  const uncertain=queue.add(payload,true,'grant-a');
  expect(queue.list().filter(x=>x.vaultGrant).map(x=>x.id)).toEqual([auto.id]);
  expect(queue.get(auto.id).vaultGrant).toBe('grant-a');
  expect(queue.get(manual.id).vaultGrant).toBeUndefined();
  expect(queue.get(uncertain.id).vaultGrant).toBeUndefined();
  expect(JSON.stringify(queue.manage({operation:'list'},false))).not.toContain('grant-a');
});

test('groups alternative initial drafts for the same empty note',()=>{
  const q=new PendingReviews(dir,'empty-note','course');
  q.remember({ok:true,path:'Chapter.md',revision:'rev',text:''});
  for (const after of ['first','second']) q.add({action:'replace',path:'Chapter.md',revision:'rev',before:'',after});
  const items=q.list();
  expect(items[0].revisionGroup).toBeTruthy();
  expect(items[1].revisionGroup).toBe(items[0].revisionGroup);
});

describe('durable review feedback',()=>{
  const input={key:'1a7d6809-7033-4726-91c3-d8385ef7ebf7',chat:'course',comment:'Explain why',context:'{"path":"A.md"}'};
  const setup=(device:string)=>{
    const q=new PendingReviews(dir,device,'Course');
    q.remember({ok:true,path:'A.md',revision:'r',text:'abc'});
    const {id}=q.add({action:'replace',path:'A.md',revision:'r',before:'abc',after:'def'});
    return {q,id};
  };
  it('accepts several comments while another revision runs and deduplicates delivery',()=>{
    const {q,id}=setup('inbox');
    const other=q.add({action:'deliver',filename:'b.md',folder:'Notes',base64:'YQ=='});
    q.submitFeedback(id,input);
    const reader=new PendingReviews(dir,'inbox','Course');
    reader.submitFeedback(id,input);
    expect(reader.list().find(i=>i.id===id)?.feedback?.state).toBe('queued');
    reader.startFeedback(id,input.key,input.chat);
    const second={...input,key:'1a7d6809-7033-4726-91c3-d8385ef7ebf8',comment:'Use units'};
    q.submitFeedback(other.id,second);
    expect(q.list().map(i=>i.feedback?.state).sort()).toEqual(['processing','queued']);
    expect(q.manage({operation:'inspect',id},false)).toMatchObject({feedback:{comment:'Explain why'}});
    expect(()=>q.startFeedback(id,input.key,input.chat)).toThrow();
    expect(()=>q.startFeedback(other.id,second.key,'wrong')).toThrow();
    expect(()=>q.submitFeedback(id,second)).toThrow();
    reader.endFeedback(id,input.key);
    expect(q.get(id).feedback?.state).toBe('attention');
    expect(q.get(other.id).feedback?.state).toBe('queued');
    expect(()=>q.clearFeedback(id,second.key)).toThrow();
    q.clearFeedback(id,input.key);
    expect(q.get(id).feedback).toBeUndefined();
  });
  it('keeps a proposal and its feedback together until a replacement is saved',()=>{
    const {q,id}=setup('feedback-replace');
    q.submitFeedback(id,input);
    q.beginRevision(id);
    q.startFeedback(id,input.key,input.chat);
    q.remember({ok:true,path:'A.md',revision:'new',text:'abc'});
    const edit={action:'replace',path:'A.md',revision:'new',before:'abc',after:'better'};
    const next=q.add(edit);
    expect(q.finishRevision(edit,next.id)).toBe(true);
    q.endFeedback(id,input.key);
    expect(q.list().map(row=>row.id)).toEqual([next.id]);
    expect(q.get(next.id).feedback).toBeUndefined();
    expect(()=>q.submitFeedback(id,input)).toThrow();
  });
});

test('requesting changes cancels automatic sync and restoring an archived draft cannot replay old feedback',()=>{
  const q=new PendingReviews(dir,'feedback-restore','vault');
  const {id}=q.add({action:'deliver',filename:'a.md',folder:'Notes',base64:'YQ=='},false,'full');
  q.submitFeedback(id,{key:'1a7d6809-7033-4726-91c3-d8385ef7ebf8',chat:'a',comment:'Revise',context:'{}'});
  expect(q.get(id).vaultGrant).toBeUndefined();
  q.manage({operation:'archive',id},false);
  q.manage({operation:'restore',id},false);
  expect(q.list()[0].feedback?.state).toBe('attention');
});

test('a revised attachment for the same destination retires its feedback without approving the file',()=>{
  const q=new PendingReviews(dir,'feedback-attachment','vault');
  const file={action:'deliver',filename:'figure.svg',folder:'Notes',base64:'YQ=='};
  const {id}=q.add(file);
  q.beginRevision(id);
  const revised={...file,base64:'Yg=='};
  const other={...revised,folder:'Other'};
  expect(q.finishRevision(other,q.add(other).id)).toBe(false);
  const replacement=q.add(revised);
  expect(q.finishRevision(revised,replacement.id)).toBe(true);
  expect(q.list().map(i=>i.id)).toContain(replacement.id);
  expect(q.list().map(i=>i.id)).not.toContain(id);
});
