import type { App } from 'obsidian';

import { acceptDelivery, deliveryTarget } from '@/remote/AcceptDelivery';

it.each(['pdf','default','exists','changed','read','wrong file','edit','uncertain','signature','unconfirmed'])(
  'accepts a new file directly with path and write checks: %s',async scenario=>{
    const bytes = new TextEncoder().encode('%PDF-test');
    const path = 'Notes/Lecture.pdf';
    const createBinary = jest.fn(async()=>({path}));
    const app = {
      workspace:{getActiveFile:()=>null},
      fileManager:{getAvailablePathForAttachment:async()=>path},
      vault:{createBinary,readBinary:async()=>scenario==='unconfirmed'?new ArrayBuffer(0):bytes.buffer,
        getFolderByPath:()=>({}),getAbstractFileByPath:()=>scenario==='exists'?{}:null},
    } as unknown as App;
    const name = scenario==='default'?'Lecture.pdf':path;
    const payload = {action:scenario==='edit'?'edit_file':'deliver',folder:scenario==='default'?undefined:'Notes',
      filename:scenario==='wrong file'?'Other.pdf':'Lecture.pdf',base64:btoa(scenario==='signature'?'invalid':'%PDF-test')};
    const target = await deliveryTarget(app,name);
    const result = acceptDelivery(app,name,scenario==='changed'?'Other.pdf':target,
      {payload,uncertain:scenario==='uncertain'},()=>scenario!=='read');
    const outcome = await result.catch(()=> 'blocked');
    const saved = ['pdf','default','uncertain','unconfirmed'].includes(scenario);
    expect(outcome).toBe(!saved?'blocked':scenario==='unconfirmed'?'save_unconfirmed':'applied');
    expect(createBinary.mock.calls).toEqual(saved?[[path,bytes.buffer]]:[]);
  });

it.each(['identical','different','replaced','revoked','unknown folder','directory'])(
  'checks an unconfirmed PDF before resolving the queue: %s',async scenario=>{
    const path = 'Notes/Guide.pdf';
    const bytes = new TextEncoder().encode('%PDF-guide');
    const file = {path,stat:{size:bytes.length,mtime:42}};
    let allowed = true;
    let current = file;
    const createBinary = jest.fn();
    const readBinary = jest.fn(async()=>{
      if (scenario==='revoked') allowed = false;
      if (scenario==='replaced') current = {...file};
      return scenario==='different' ? new TextEncoder().encode('%PDF-other').buffer : bytes.buffer;
    });
    const app = {vault:{createBinary,readBinary,getFolderByPath:()=>({}),
      getFileByPath:()=>scenario==='directory'?null:current,getAbstractFileByPath:()=>current},
      workspace:{getActiveFile:()=>null},fileManager:{getAvailablePathForAttachment:async()=>path},
    } as unknown as App;
    const payload = {action:'deliver',filename:'Guide.pdf',folder:scenario==='unknown folder'?undefined:'Notes',base64:btoa('%PDF-guide')};
    const outcome = await acceptDelivery(app,payload.folder?path:payload.filename,path,
      {payload,uncertain:true},()=>allowed).catch(()=> 'blocked');
    expect(outcome).toBe(scenario==='identical'?'already_saved':'blocked');
    expect(createBinary).not.toHaveBeenCalled();
    expect(readBinary).toHaveBeenCalledTimes(['unknown folder','directory'].includes(scenario)?0:1);
  });
