/** @jest-environment node */
import 'fake-indexeddb/auto';

import type { App } from 'obsidian';

import { type Clip,clipStore } from '@/remote/VoiceClips';

const clip=(id:string,created:number):Clip=>({id,created,bytes:new ArrayBuffer(3),parts:[],type:'audio/webm'});

test('opening an old clip database prunes older completed and unfinished recordings',async()=>{
  const namespace=crypto.randomUUID();
  const app={loadLocalStorage:()=>namespace} as unknown as App;
  await new Promise<void>(resolve=>{
    const req=indexedDB.open('glovebox-voice-'+namespace,1);
    req.onupgradeneeded=()=>{
      const s=req.result.createObjectStore('clips',{keyPath:'id'});
      s.put(clip('unfinished',4));
      s.put({...clip('saved',5),completed:Date.now()});
      s.put(clip('recent',6));
    };
    req.onsuccess=()=>{req.result.close();resolve();};
  });
  const store=clipStore(app);
  expect((await store.list()).map(c=>c.id)).toEqual(['recent']);
  await expect(store.get('unfinished')).rejects.toThrow();
  await store.put(clip('latest',9));
  await store.put({...clip('recent',6),parts:['late callback']});
  await expect(store.get('recent')).rejects.toThrow();
  expect((await store.get('latest')).created).toBe(9);
  await store.put({...clip('latest',9),parts:['ready']});
  expect((await store.list())[0].parts).toEqual(['ready']);
  await store.remove('latest');
  expect(await store.list()).toEqual([]);
});

test('recovers long dictation in order and resumes without duplicating the audio',async()=>{
  const ns=crypto.randomUUID();
  const app={loadLocalStorage:()=>ns} as unknown as App;
  const store=clipStore(app);
  const meta={id:'mic',created:2,type:'audio/webm'};
  for(let i=0;i<35;i++) await store.append(meta,i,Uint8Array.of(i).buffer);
  const recovered=await clipStore(app).get('mic');
  expect(Array.from(new Uint8Array(recovered.bytes))).toEqual(Array.from({length:35},(_,i)=>i));
  recovered.parts.push('some words');
  await store.put(recovered);
  expect((await store.get('mic')).bytes.byteLength).toBe(35);
  expect((await store.list())[0].parts).toEqual(['some words']);
  await store.put(clip('newer',3));
  await expect(store.get('mic')).rejects.toThrow();
  await store.remove('newer');
  expect(await store.list()).toEqual([]);
});
