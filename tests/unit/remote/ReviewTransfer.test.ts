import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PendingReviews } from '../../../daemon/src/pendingReviews';
import { fetchReview, retryTransfer } from '../../../src/remote/ReviewTransfer';

const dir = realpathSync(mkdtempSync(join(tmpdir(),'review-transfer-')));
afterAll(()=>rmSync(dir,{recursive:true,force:true}));
const queue=new PendingReviews(dir,'device','vault');
const payload={action:'deliver',folder:'Notes',filename:'Guide.pdf',base64:Buffer.alloc(1977856,97).toString('base64')};
const {id}=queue.add(payload,true);

test('resumes a dropped PDF transfer from the failed offset and verifies every byte',async()=>{
  const offsets:number[]=[];
  const data=await fetchReview(async offset=>{
    offsets.push(offset);
    if(offsets.length===2) throw new Error('Connection to the Glovebox daemon was lost');
    const block=queue.part(id,offset);
    expect(JSON.stringify(block).length).toBeLessThan(300000);
    return block;
  });
  expect(offsets[1]).toBeGreaterThan(0);
  expect(offsets[2]).toBe(offsets[1]);
  expect(offsets.filter(n=>!n)).toHaveLength(1);
  expect(data).toEqual(queue.get(id));
});
test('rejects incomplete, corrupt and cross-device requests',async()=>{
  expect(()=>queue.part(id,-1)).toThrow();
  expect(()=>new PendingReviews(dir,'other','vault').part(id,0)).toThrow();
  await expect(fetchReview(async offset=>{
    const block=queue.part(id,offset);
    if ('part' in block && offset) block.part='AAAA'+block.part.slice(4);
    return block;
  })).rejects.toThrow(/integrity/i);
});
test('old daemons and small text reviews work without a transfer wrapper',async()=>{
  const old=queue.get(id);
  expect(await fetchReview(async()=>old)).toBe(old);
  const small=queue.add({...payload,base64:'YQ=='});
  expect(queue.part(small.id,0)).toEqual(queue.get(small.id));
});
test('bounds transport retries, and never retries a rejected request',async()=>{
  const rpc=jest.fn().mockRejectedValue(new Error('Mac disconnected before sending the request.'));
  await expect(retryTransfer(rpc)).rejects.toThrow();
  expect(rpc).toHaveBeenCalledTimes(3);
  const denied=jest.fn().mockRejectedValue(new Error('no longer pending'));
  await expect(retryTransfer(denied)).rejects.toThrow();
  expect(denied).toHaveBeenCalledTimes(1);
});

test('reopens a verified proposal without transferring every block again, and expires on digest changes',async()=>{
  const cache:{sha256?:string;item?:ReturnType<typeof queue.get>}={};
  const offsets:number[]=[];
  const load=()=>fetchReview(async offset=>{offsets.push(offset);return queue.part(id,offset);},undefined,cache);
  const first=await load();
  expect(offsets.length).toBeGreaterThan(1);
  offsets.length=0;
  expect(await load()).toEqual(first);
  expect(offsets).toEqual([0]);
  cache.sha256='different';
  offsets.length=0;
  expect(await load()).toEqual(first);
  expect(offsets.length).toBeGreaterThan(1);
});

test('new clients receive a small patch against the original immutable text, never a staged file replacement',()=>{
  const path='Course/Transcripts.txt';
  const base='sample\n'.repeat(12000)+'old line\n';
  const filename='new.txt';
  const read={ok:true,path,revision:'transcript',base64:Buffer.from(base).toString('base64'),textPatches:true};
  queue.remember(read);
  read.base64='';
  const proposed=Buffer.from(base+'new line\n').toString('base64');
  const edit=queue.textPatch(path,'transcript',{filename,base64:proposed});
  expect(edit).toHaveProperty('patch');
  expect(edit).not.toHaveProperty('base64');
  expect(JSON.stringify(edit).length).toBeLessThan(1024);
  expect(()=>queue.textPatch(path,'transcript',{filename:'new.js',base64:proposed})).toThrow();
  queue.reset();
  expect(()=>queue.textPatch(path,'transcript',{filename,base64:proposed})).toThrow();
});

test('text patch support depends on the device that supplied this revision',()=>{
  queue.remember({ok:true,path:'A.txt',revision:'old',text:'one'});
  queue.remember({ok:true,path:'B.txt',revision:'new',text:'two',textPatches:true});
  expect(queue.supportsPatch('old')).toBe(false);
  expect(queue.supportsPatch('new')).toBe(true);
  queue.reset();
  expect(queue.supportsPatch('new')).toBe(false);
});
