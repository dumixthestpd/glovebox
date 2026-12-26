import type { PendingItem } from './pendingTypes';

export type ReviewPart = {part:string;offset:number;total:number;sha256?:string};
const maxBytes = 12 * 1024 * 1024;

// Only retry reads and operations that safely acknowledge duplicate requests.
export async function retryTransfer<T>(send:()=>Promise<T>):Promise<T> {
  for (let attempt=0; ;attempt++) {
    try { return await send(); }
    catch (error) {
      // A provider failure or an exhausted connection budget requires a manual retry.
      if (attempt>=2 || !/connection .*lost|disconnected|remote call .*timed out/i.test(String(error))) throw error;
    }
  }
}

export async function fetchReview(read:(offset:number)=>Promise<PendingItem | ReviewPart>,
  progress?:(received:number,total:number)=>void,cache?:{sha256?:string;item?:PendingItem}):Promise<PendingItem> {
  let offset=0;
  let bytes:Uint8Array<ArrayBuffer> | undefined;
  let hash:string | undefined;
  for (;;) {
    const block=await retryTransfer(()=>read(offset));
    if (!('part' in block)) {
      if (!offset) return block;
      throw new Error('The pending review changed during download.');
    }
    if (block.offset!==offset || !Number.isSafeInteger(block.total) || block.total<=0 ||
        block.total>maxBytes || (bytes && bytes.length!==block.total) ||
        !block.part || block.part.length>262144) throw new Error('Invalid review block.');
    if (!bytes) {
      hash=block.sha256;
      if (!hash || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('Missing review digest.');
      // A new first block verifies that this review still exists and has not changed.
      if (cache?.sha256===hash && cache.item) return cache.item;
      bytes=new Uint8Array(block.total);
    }
    const part=atob(block.part);
    if (!part.length || offset+part.length>bytes.length) throw new Error('Incomplete review block.');
    for (let i=0;i<part.length;i++) bytes[offset++]=part.charCodeAt(i);
    progress?.(offset,bytes.length);
    if (offset===bytes.length) {
      const digest=await crypto.subtle.digest('SHA-256',bytes);
      if (Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,'0')).join('')!==hash) {
        throw new Error('Review integrity check failed. Refresh and try again.');
      }
      const item=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)) as PendingItem;
      if (cache) { cache.sha256=hash;cache.item=item; }
      return item;
    }
  }
}
