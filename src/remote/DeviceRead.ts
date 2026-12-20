import type { TFile, Vault } from 'obsidian';
import { PDFDocument } from 'pdf-lib';

import { visible } from './attachment';
import { inspectPages, type PageView } from './filePreview';

const maxBuffer = 64 * 1024 * 1024;
const chunkSize = 1024 * 1024;

export function parseRead(spec:string) {
  const match = /#(page|bytes)=(.*)$/i.exec(spec);
  const path = match ? spec.slice(0,match.index) : spec;
  if (!visible(path)) throw new Error('Choose a visible Vault path.');
  const pages:number[] = [];
  let range:{start:number;end:number}|undefined;
  if (match?.[1].toLowerCase() === 'page') {
    if (!/\.pdf$/i.test(path)) throw new Error('Only PDFs support page numbers.');
    for (const part of match[2].split(',')) {
      const span = /^(\d{1,7})(?:-(\d{1,7}))?$/.exec(part.trim());
      const first = Number(span?.[1]), last = Number(span?.[2] ?? first);
      if (!first || last < first || last-first+1+pages.length > 16) throw new Error('Request 1–16 PDF pages, starting at page 1.');
      for (let i=first;i<=last;i++) pages.push(i);
    }
  } else if (match) {
    const span = /^(\d{1,15})-(\d{1,15})$/.exec(match[2]);
    if (!span || Number(span[1]) > Number(span[2])) throw new Error('Use #bytes=0-1023 with inclusive bounds.');
    range = {start:Number(span[1]),end:Number(span[2])};
  }
  return {path,pages,range};
}

// Some mobile WebViews expose a local range reader. Never fetch remote resources.
async function localRange(vault:Vault,file:TFile,first:number,last:number,size:number) {
  if (!vault.getResourcePath || typeof fetch !== 'function') return;
  const url = vault.getResourcePath(file);
  if (!/^(?:capacitor|https?):\/\/localhost\//.test(url)) return;
  const response = await fetch(url,{headers:{Range:'bytes='+first+'-'+last},redirect:'error',cache:'no-store'});
  if (response.status !== 206 || response.headers.get('Content-Range') !== 'bytes '+first+'-'+last+'/'+size) {
    await response.body?.cancel();
    return;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length !== last-first+1) throw new Error('Incomplete local read.');
  return bytes;
}

export class DeviceRead {
  private timer?:number;
  private active?:{id:string; offset:number; size:number; read:(offset:number,length:number)=>Promise<Uint8Array>};
  private generation = 0;

  cancel() {
    this.generation++;
    this.active = undefined;
    if (this.timer !== undefined) globalThis.clearTimeout(this.timer);
    this.timer = undefined;
  }

  private expire() {
    if (this.timer !== undefined) globalThis.clearTimeout(this.timer);
    this.timer = globalThis.setTimeout(()=>this.cancel(),60000) as unknown as number;
  }

  async start(vault:Vault,file:TFile,{path,pages,range}:ReturnType<typeof parseRead>) {
    this.cancel();
    const generation = this.generation;
    const {size,mtime} = file.stat;
    const check = () => {
      if (generation !== this.generation || file.path !== path || vault.getFileByPath(path) !== file ||
          file.stat.size !== size || file.stat.mtime !== mtime) throw new Error('File changed or transfer cancelled. Read again.');
    };
    check();
    if (range && range.end >= size) throw new Error('Byte range outside this file ('+size+' bytes).');
    let length = range ? range.end-range.start+1 : size;
    let buffer:Uint8Array | undefined;
    let totalPages:number | undefined;
    let pageViews:PageView[] | undefined;
    const load = async () => {
      if (size > maxBuffer) throw new Error('This device requires a full local read for this file. The local buffer limit is 64 MiB.');
      const bytes = new Uint8Array(await vault.readBinary(file));
      check();
      if (bytes.length !== size) throw new Error('File changed. Read again.');
      return bytes;
    };
    if (pages.length) {
      const source = await PDFDocument.load(await load(),{updateMetadata:false});
      totalPages = source.getPageCount();
      if (pages.some(page=>page>totalPages!)) throw new Error('This PDF has '+totalPages+' pages.');
      const output = await PDFDocument.create();
      const selected = await output.copyPages(source,pages.map(p=>p-1));
      for (const page of selected) output.addPage(page);
      buffer = await output.save();
      length = buffer.length;
      check();
      pageViews = await inspectPages(buffer,pages).catch(()=>[]);
      check();
    }
    if (!length || length > 256*1024*1024) throw new Error('Request a nonempty range up to 256 MiB.');
    const id = crypto.randomUUID();
    const read = async (offset:number,count:number) => {
      check();
      const first = (range?.start ?? 0)+offset;
      if (!buffer) {
        const part = await localRange(vault,file,first,first+count-1,size).catch(()=>undefined);
        check();
        if (part) return part;
        if (offset) throw new Error('Local range read interrupted. Read again.');
        buffer = await load();
      }
      check();
      return buffer.subarray(first,first+count);
    };
    this.active = {id,offset:0,size:length,read};
    this.expire();
    return {ok:true,transfer:id,size:length,sourceSize:size,path,readOnly:true,
      ...(range ? {range} : {}),...(pages.length ? {pages,totalPages,pageViews} : {})};
  }

  async next(request:unknown) {
    const {transfer,offset} = request as {transfer:string;offset:number};
    const active = this.active;
    if (!active || active.id !== transfer || offset !== active.offset) throw new Error('Expired or out-of-order read.');
    try {
      const count = Math.min(chunkSize,active.size-offset);
      const bytes = await active.read(offset,count);
      if (active !== this.active || offset !== active.offset || bytes.length !== count) throw new Error('Incomplete device read.');
      const parts:string[] = [];
      for(let i=0;i<count;i+=16384) parts.push(String.fromCharCode(...bytes.subarray(i,i+16384)));
      const base64 = btoa(parts.join(''));
      active.offset += count;
      if (active.offset===active.size) this.cancel();
      else this.expire();
      return {ok:true,transfer,offset,base64};
    } catch (error) {
      if (active===this.active) this.cancel();
      throw error;
    }
  }
}
