/** @jest-environment node */
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { TFile, Vault } from 'obsidian';
import { PDFDocument } from 'pdf-lib';

import { receiveRead } from '../../../daemon/src/receiveRead';
import { DeviceRead, parseRead } from '../../../src/remote/DeviceRead';

const dir=realpathSync(mkdtempSync(join(tmpdir(),'glovebox-read-')));
const clean=new Set<()=>Promise<void>>();
afterEach(async()=>{for (const fn of clean) await fn();clean.clear();});
afterAll(()=>rmSync(dir,{recursive:true,force:true}));

function fixture(bytes:Uint8Array,path='Slides.pdf') {
  const file={path,stat:{size:bytes.length,mtime:3}} as TFile;
  const vault={getFileByPath:()=>file,readBinary:async()=>bytes.buffer} as unknown as Vault;
  const device=new DeviceRead();
  const next=async (request:unknown)=>device.next(request);
  return {file,vault,device,next};
}

test('selected PDF pages arrive in request order, with original dimensions, and no edit token',async()=>{
  const pdf=await PDFDocument.create();
  for(let i=1;i<=34;i++) pdf.addPage([300+i,400]);
  const {file,vault,device,next}=fixture(await pdf.save());
  const begin=await device.start(vault,file,parseRead('Slides.pdf#page=34,30-31'));
  const result=await receiveRead(dir,begin,clean,next) as {filename:string;pages:number[]};
  expect(result.pages).toEqual([34,30,31]);
  expect(result).not.toHaveProperty('revision');
  const copy=await PDFDocument.load(readFileSync(join(dir,result.filename)));
  expect(copy.getPages().map(p=>p.getWidth())).toEqual([334,330,331]);
  await expect(device.start(vault,file,parseRead('Slides.pdf#page=35'))).rejects.toThrow(/34/);
});

test('large non-PDF reads and exact byte ranges survive multiple chunks',async()=>{
  const bytes=new Uint8Array(9*1024*1024+71).map((_,i)=>i%251);
  const {file,vault,device,next}=fixture(bytes,'Data.bin');
  for (const suffix of ['', '#bytes=19-1048611']) {
    const begin=await device.start(vault,file,parseRead(file.path+suffix));
    const result=await receiveRead(dir,begin,clean,next) as {filename:string};
    expect(readFileSync(join(dir,result.filename)).equals(suffix ? bytes.slice(19,1048612) : bytes)).toBe(true);
  }
});

test('detects interrupted and changed sources and removes partial files',async()=>{
  const {file,vault,device,next}=fixture(new Uint8Array(3000000),'Data.bin');
  for(const interrupt of [true,false]){
    const begin=await device.start(vault,file,parseRead(file.path));
    let calls=0;
    await expect(receiveRead(dir,begin,clean,async req=>{
      if(++calls===2){ if(interrupt)return null; file.stat.mtime++; }
      return next(req);
    })).rejects.toThrow();
    expect(readdirSync(dir)).toEqual([]);
  }
});
test.each(['a.pdf#page=0','a.pdf#page=4-2','a.pdf#page=1-5000','a.bin#bytes=6-2','../a.pdf#page=1'])('refuses %s',path=>{
  expect(()=>parseRead(path)).toThrow();
});

test('a turn ending during finalization cannot leak a temporary copy',async()=>{
  const {file,vault,device,next}=fixture(new Uint8Array(10),'data.txt');
  const begin=await device.start(vault,file,parseRead(file.path));
  await expect(receiveRead(dir,begin,clean,next,()=>false)).rejects.toThrow();
  expect(readdirSync(dir)).toEqual([]);
});

test('image previews are temporary files, never encoded into agent messages',async()=>{
  const {file,vault,device,next}=fixture(new Uint8Array(10),'test.pdf');
  const begin=await device.start(vault,file,parseRead(file.path));
  const pageViews=[{page:30,text:'Miller indices',imageUrl:'data:image/jpeg;base64,/9j/2Q=='}];
  const result=await receiveRead(dir,{...begin,pageViews},clean,next) as {pageViews:{preview:string}[]};
  expect(JSON.stringify(result)).not.toContain('base64');
  expect(readFileSync(join(dir,result.pageViews[0].preview)).toString('base64')).toBe('/9j/2Q==');
  for (const remove of clean) await remove();
  clean.clear();
  expect(readdirSync(dir)).toEqual([]);
});
