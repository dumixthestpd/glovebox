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
  // A single read/write transaction also migrates older per-Vault databases.
  async function latest(clip?:Clip) {
    let chosen:Omit<Clip,'bytes'> | undefined;
    await transaction('readwrite',s=>{
      if (clip) s.put(clip);
      const cursor=s.openCursor();
      cursor.onsuccess=()=>{
        const row=cursor.result;
        if (!row) return;
        const entry=row.value as Clip;
        if (!chosen || entry.created>chosen.created ||
            (entry.created===chosen.created && (entry.id===clip?.id || chosen.id!==clip?.id))) {
          if (chosen) s.delete(chosen.id);
          chosen={id:entry.id,created:entry.created,parts:entry.parts,type:entry.type,completed:entry.completed};
        } else row.delete();
        row.continue();
      };
      return cursor;
    });
    return chosen ? [chosen] : [];
  }
  const put = async (clip:Clip) => { await latest(clip); };
  const list = () => latest();
  const get = async (id:string):Promise<Clip> => {
    const c = await transaction('readonly',s=>s.get(id)) as Clip | undefined;
    if (!c) throw new Error('Recording no longer available.');
    return c;
  };
  return {list,get,put,remove};
}

export function showClips(app:App,store:ReturnType<typeof clipStore>, retry:(clip:Clip)=>void, busy:()=>boolean) {
  const modal = new Modal(app);
  modal.setTitle('Latest recording');
  const root = modal.contentEl;
  root.createEl('p',{text:'Only your latest recording in this Vault is kept on this device. Recording again replaces it.'});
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
    if (!items.length) root.createEl('p',{text:'No recording saved.'});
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
