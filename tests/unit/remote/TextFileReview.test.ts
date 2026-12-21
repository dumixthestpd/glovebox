import type { App } from 'obsidian';
import { MarkdownView } from 'obsidian';

import { MobileVault } from '@/remote/MobileVault';
import { mergeLineEndings } from "@/remote/TextFileReview";
import { makePatch, patchText } from '@/remote/textPatch';

jest.mock('@/features/chat/InlineReview',()=>({InlineReview:jest.requireMock('obsidian').Modal}));

function sample(path:string,initial:string,open=false) {
  const file={path,stat:{size:Buffer.byteLength(initial)}};
  let disk=initial,live=initial;
  const process=jest.fn(async (_:unknown,edit:(s:string)=>string)=>{disk=edit(disk);});
  const modifyBinary=jest.fn();
  const transaction=jest.fn(({changes}:{changes:Array<{from:number;to:number;text:string}>})=>{
    for(const c of [...changes].reverse()) live=live.slice(0,c.from)+c.text+live.slice(c.to);
  });
  const view=Object.assign(Object.create(MarkdownView.prototype),{
    file,getMode:()=>'source',editor:{getSelection:()=>'',getValue:()=>live,offsetToPos:(i:number)=>i,transaction},
    save:async()=>{disk=live;},
  });
  const app={workspace:{getLeavesOfType:()=>open?[{view}]:[],getActiveFile:()=>file},vault:{
    getFileByPath:()=>file,read:async()=>disk,readBinary:async()=>new TextEncoder().encode(disk).buffer,process,modifyBinary,
  }} as unknown as App;
  const save=async(base:string,proposed:string,patch=false)=>{
    const digest=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(base))).toString('hex');
    return new MobileVault(app).acceptPending({digest,uncertain:false,payload:{
      action:'edit_file',path:file.path,filename:file.path.split('/').pop(),...(patch?{patch:makePatch(base,proposed)}:{base64:Buffer.from(proposed).toString('base64')}),
    }},()=>true);
  };
  return {save,modifyBinary,process,transaction,read:()=>disk,app};
}

test.each(['txt','json','toml','js','ts','py','css','md','yaml','rs','java'])('legacy queued .%s uses a single editor transaction while open',async ext=>{
  const original='transcript line\n'.repeat(6000);
  const f=sample('Open.'+ext,original,true);
  const draft=original+'added';
  expect((await f.save(original,draft)).status).toBe('applied');
  expect((await f.save(original,draft)).status).toBe('already_saved');
  expect(f.read()).toBe(draft);
  expect(f.transaction).toHaveBeenCalledTimes(1);
  expect(f.transaction.mock.calls[0][0].changes).toEqual([{from:original.length,to:original.length,text:'added'}]);
  expect(f.modifyBinary).not.toHaveBeenCalled();
});
test.each([1,100000])('closed text uses process even for legacy pending data %s',async n=>{
  const original='transcript line\n'.repeat(n);
  const f=sample('Transcripts.txt',original);
  const draft=original+'added';
  expect((await f.save(original,draft)).status).toBe('applied');
  expect((await f.save(original,draft)).status).toBe('already_saved');
  expect(f.read()).toBe(draft);
  expect(f.process).toHaveBeenCalledTimes(1);
  expect(f.modifyBinary).not.toHaveBeenCalled();
});
test('never silently replaces intervening device edits',async()=>{
  const f=sample('Transcripts.txt','user additions');
  expect((await f.save('old','draft')).status).toBe('source_changed');
  expect(f.process).not.toHaveBeenCalled();
});
test('large text accepts a targeted mobile_replace',async()=>{
  const original='prefix\n'.repeat(10000)+'unique\n';
  const f=sample('Transcript.txt',original);
  const device=new MobileVault(f.app);
  const read=await device.call({action:'read',path:'Transcript.txt'}) as {revision:string};
  expect(await device.call({action:'replace',path:'Transcript.txt',revision:read.revision,before:'unique',after:'edited'},()=> 'full')).toMatchObject({status:'applied'});
  expect(f.read()).toEqual(original.replace('unique','edited'));
});
test('small patch preserves unrelated edits, BOM, CRLF and no final newline',()=>{
  const src='\ufeff'+('abc\r\n'.repeat(15000))+'end';
  const dst=src+' added';
  const patch=makePatch(src,dst);
  expect(JSON.stringify(patch).length).toBeLessThan(1024);
  expect(patchText(src,patch)).toBe(dst);
  expect(patchText('more\r\n'+src,patch)).toBe('more\r\n'+dst);
  expect(()=>patchText(src+' overlap',patch)).toThrow();
});

test('manual changes do not normalize mixed line endings in context',()=>{
  expect(mergeLineEndings('one\r\ntwo\nthree\r\nfour','one\n2\nthree\nfour')).toBe('one\r\n2\nthree\r\nfour');
});

test('text without a recognized extension is staged with text-patch capability',async()=>{
  const f=sample('Data/makefile.example','export A=1\n');
  const read=await new MobileVault(f.app).call({action:'read',path:'Data/makefile.example'});
  expect(read).toMatchObject({textPatches:true});
  const result=await f.save('export A=1\n','export A=2\n',true);
  expect(result.status).toBe('applied');
  expect(f.read()).toBe('export A=2\n');
  expect(f.modifyBinary).not.toHaveBeenCalled();
});
