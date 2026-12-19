import { type App, Modal, Notice } from 'obsidian';

export type Clip = {
  id:string;
  created:number;
  bytes:ArrayBuffer;
  type:string;
  parts:string[];
  completed?:number;
};

export function clipStore(app:App) {
  const key = 'glovebox.voiceStorageId';
  let namespace = app.loadLocalStorage(key) as string | null;
  if (!namespace) {
    namespace = crypto.randomUUID();
    app.saveLocalStorage(key,namespace);
  }
  const name = 'glovebox-voice-' + namespace;
  async function transaction<T>(mode:IDBTransactionMode, request:(s:IDBObjectStore)=>IDBRequest<T>) {
    const db = await new Promise<IDBDatabase>((resolve,reject)=>{
      const req = indexedDB.open(name,1);
      req.onupgradeneeded = () => req.result.createObjectStore('clips',{keyPath:'id'});
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      return await new Promise<T>((resolve,reject)=>{
        const tx = db.transaction('clips',mode);
        const req = request(tx.objectStore('clips'));
        tx.oncomplete = () => resolve(req.result);
        tx.onabort = () => reject(tx.error);
      });
    } finally { db.close(); }
  }
  const remove = (id:string) => transaction('readwrite',s=>s.delete(id));
  const put = (clip:Clip) => transaction('readwrite',s=>s.put(clip));
  async function list() {
    const ids = await transaction('readonly',s=>s.getAllKeys());
    const items:Omit<Clip,'bytes'>[] = [];
    for (const id of ids) {
      const c = await transaction('readonly',s=>s.get(id)) as Clip | undefined;
      if (!c) continue;
      if (c.completed && Date.now()-c.completed > 86400000) await remove(c.id);
      else items.push({id:c.id,created:c.created,parts:c.parts,type:c.type,completed:c.completed});
    }
    return items.sort((a,b)=>b.created-a.created);
  }
  const get = async (id:string):Promise<Clip> => {
    const c = await transaction('readonly',s=>s.get(id)) as Clip | undefined;
    if (!c) throw new Error('Recording no longer available.');
    return c;
  };
  return {list,get,put,remove};
}

export function showClips(app:App,store:ReturnType<typeof clipStore>, retry:(clip:Clip)=>void, busy:()=>boolean) {
  const modal = new Modal(app);
  modal.setTitle('Voice clips · this device');
  const root = modal.contentEl;
  root.createEl('p',{text:'Unfinished clips stay here until deleted. Completed clips are cleared on the next visit after 24 hours. Retry inserts into this draft.'});
  let audio:HTMLAudioElement|undefined;
  let url:string|undefined;
  const stop = () => {
    audio?.pause();
    audio?.remove();
    if (url) URL.revokeObjectURL(url);
    url = undefined;
  };
  modal.onClose = stop;
  modal.open();
  const fail = (e:unknown) => new Notice(String(e));
  void store.list().then(items=>{
    if (!items.length) root.createEl('p',{text:'No saved clips.'});
    for (const item of items) {
      const line = root.createDiv({cls:'glovebox-review-entry'});
      const info = line.createDiv();
      info.createEl('strong',{text:new Date(item.created).toLocaleString()});
      info.createEl('small',{text:item.completed ? 'Transcribed' : 'Unfinished'});
      if (item.parts.length) info.createEl('p',{text:item.parts.join(' ')});
      line.createEl('button',{text:'Play'}).onclick = () => void store.get(item.id).then(c=>{
        if (!line.isConnected) return;
        stop();
        audio = info.createEl('audio');
        audio.controls = true;
        url = URL.createObjectURL(new Blob([c.bytes],{type:c.type}));
        audio.src = url;
        return audio.play();
      }).catch(fail);
      line.createEl('button',{text:item.completed ? 'Insert again' : 'Retry'}).onclick = () => void store.get(item.id).then(c=>{
        if (!line.isConnected || busy()) return;
        modal.close();
        retry(c);
      }).catch(fail);
      const del = line.createEl('button',{text:'Delete'});
      del.onclick = () => {
        if (del.textContent === 'Delete') { del.textContent = 'Confirm delete'; return; }
        if (busy()) return;
        stop();
        void store.remove(item.id).then(()=>line.remove()).catch(fail);
      };
    }
  }).catch(fail);
}
