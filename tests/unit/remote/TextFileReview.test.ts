import type { App } from 'obsidian';

import { MobileVault } from '@/remote/MobileVault';
import { textChanges } from '@/remote/TextFileReview';

jest.mock('@/features/chat/InlineReview',()=>({InlineReview:jest.requireMock('obsidian').Modal}));

test('shows only changed ranges beyond the first 4 KB, and merges exact bytes',()=>{
  const prefix='中文\r\n'.repeat(8000);
  const current=prefix+'old\r\nuntouched\r\nlast\r\n';
  const draft=prefix+'new\r\nuntouched\r\nlast\r\nextra';
  const diff=textChanges(current,draft);
  expect(diff.hunks.map(h=>h.line)).toEqual([8001,8004]);
  expect(diff.merge(new Set([0]))).toBe(current+'extra');
  expect(diff.merge(new Set())).toBe(draft);
  expect(diff.merge(new Set([0,1]))).toBe(current);
});
test('bounds a rewrite and keeps a complete final line with no trailing newline',()=>{
  const a='head\n'+'old\n'.repeat(2000)+'tail';
  const b='head\n'+'new\n'.repeat(2000)+'tail';
  const diff=textChanges(a,b);
  expect(diff.merge(new Set())).toBe(b);
  expect(diff.merge(new Set([0]))).toBe(a);
});

function sample(initial:string) {
  const file={path:'Transcripts.txt',stat:{size:Buffer.byteLength(initial)}};
  let disk=initial;
  const modifyBinary=jest.fn(async (_:unknown,data:ArrayBuffer)=>{disk=Buffer.from(data).toString();});
  const app={workspace:{getLeavesOfType:()=>[],getActiveFile:()=>file},vault:{
    getFileByPath:()=>file,read:async()=>disk,readBinary:async()=>new TextEncoder().encode(disk).buffer,modifyBinary,
  }} as unknown as App;
  const save=async(base:string,proposed:string)=>{
    const digest=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(base))).toString('hex');
    return new MobileVault(app).acceptPending({digest,uncertain:false,payload:{
      action:'edit_file',path:file.path,filename:file.path,base64:Buffer.from(proposed).toString('base64'),
    }},()=>true);
  };
  return {save,modifyBinary,read:()=>disk};
}
test.each([1,100000])('direct accept saves once, including a retry after lost acknowledgement (%s)',async n=>{
  const original='transcript line\n'.repeat(n);
  const f=sample(original);
  const draft=original+'added';
  expect((await f.save(original,draft)).status).toBe('applied');
  expect((await f.save(original,draft)).status).toBe('already_saved');
  expect(f.read()).toBe(draft);
  expect(f.modifyBinary).toHaveBeenCalledTimes(1);
});
test('never silently replaces intervening device edits',async()=>{
  const f=sample('user additions');
  expect((await f.save('old','draft')).status).toBe('source_changed');
  expect(f.modifyBinary).not.toHaveBeenCalled();
});
