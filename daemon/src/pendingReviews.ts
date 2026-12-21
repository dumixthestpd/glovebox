import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { extension } from '../../src/remote/attachment';
import type { FeedbackInput, FeedbackRecord, PendingItem, PendingSummary } from '../../src/remote/pendingTypes';
import type { ReviewPart } from '../../src/remote/ReviewTransfer';
import { decodeText, makePatch } from '../../src/remote/textPatch';
import { privateDir } from './mobileWorkspace';

const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const validId = /^[a-f0-9-]{36}$/;
const headerLimit = 8192;
const maxItem = 12 * 1024 * 1024;

// Only an active turn in this daemon can own a processing record.
const processing = new Set<string>();

class MissingReview extends Error {
  constructor() { super('This draft is no longer pending. Refresh to see current proposals.'); }
}

export class PendingReviews {
  private missingTarget=false;
  private readonly folder: string;
  private readonly sources = new Map<string,{path:string; digest:string;text?:string;textPatches?:boolean}>();
  private liveRevision?:string;
  private patchSource?:{path:string;revision:string;data:Buffer};

  supportsPatch(revision:unknown) {
    return typeof revision==='string' && this.sources.get(revision)?.textPatches===true;
  }

  releaseText() { this.patchSource=undefined; }

  textPatch(path:string,revision:unknown,proposed:{filename:string;base64:string}) {
    const source=this.patchSource;
    if (!source || source.path!==path || source.revision!==revision || extension(proposed.filename)!==extension(path)) {
      throw new Error('Read this file again on the current device before sending a text patch.');
    }
    const bytes=Buffer.from(proposed.base64,'base64');
    const patch=makePatch(decodeText(source.data),decodeText(bytes));
    return {filename:proposed.filename,patch,resultDigest:hash(bytes)};
  }

  private revision?:{id:string;path:string;digest?:string;before:unknown;action:unknown};

  reset() {
    this.missingTarget=false;
    this.revision = undefined;
    this.sources.clear();
    this.releaseText();
    this.detached();
  }

  detached() { this.liveRevision = undefined; }

  shouldQueueSource(request:{path?:unknown; revision?:unknown}) {
    return typeof request.revision === 'string' && request.revision !== this.liveRevision &&
      this.sources.get(request.revision)?.path === request.path && typeof request.path === 'string';
  }

  constructor(project: string, client: string, vault: string) {
    this.folder = privateDir(privateDir(project, 'reviews'), hash(JSON.stringify([client,vault])));
  }

  remember(raw: unknown) {
    const read = raw as {ok?:boolean; path:string; revision:string; text?:string; base64?:string; textPatches?:boolean} | null;
    if (!read?.ok || !read.path || !read.revision) return;
    const data = read.text ?? (read.base64 !== undefined ? Buffer.from(read.base64,'base64') : undefined);
    if (data === undefined) return;
    this.liveRevision = read.revision;
    if (read.textPatches===true) {
      this.patchSource={path:read.path,revision:read.revision,data:typeof data==='string'?Buffer.from(data):data};
    }
    this.sources.set(read.revision,{path:read.path,digest:hash(data),textPatches:read.textPatches,text:read.path===this.revision?.path ? read.text : undefined});
  }

  private file(id: string) {
    if (typeof id !== 'string' || !validId.test(id)) throw new Error('Invalid review.');
    return join(this.folder, id);
  }

  private withFile<T>(id:string, archived:boolean, run:(fd:number,size:number)=>T):T {
    let fd:number;
    try {
      fd=openSync(this.file(id)+(archived?'.archived':''), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code==='ENOENT') throw new MissingReview();
      throw error;
    }
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1 || info.size > maxItem) throw new Error('Invalid review file.');
      return run(fd,info.size);
    } finally { closeSync(fd); }
  }

  private read(id:string, full:boolean, archived=false) {
    return this.withFile(id,archived,fd=>{
      if (full) return readFileSync(fd,'utf8');
      const header = Buffer.alloc(headerLimit);
      const count = readSync(fd,header,0,headerLimit,0);
      return header.toString('utf8',0,count);
    });
  }

  part(id:string, offset:number):PendingItem | ReviewPart {
    const limit=192*1024;
    if (!Number.isSafeInteger(offset) || offset<0 || offset%limit) throw new Error('Invalid review offset.');
    return this.withFile(id,false,(fd,size)=>{
      const header=Buffer.alloc(headerLimit);
      const count=readSync(fd,header,0,header.length,0);
      const start=header.subarray(0,count).indexOf(10)+1;
      const total=size-start;
      if (!start || offset>=total) throw new Error('Invalid review block.');
      if (!offset) {
        const data=readFileSync(fd).subarray(start);
        if (data.length<=limit) return JSON.parse(data.toString('utf8')) as PendingItem;
        return {offset,total,sha256:hash(data),part:data.subarray(0,limit).toString('base64')};
      }
      const bytes=Buffer.alloc(Math.min(total-offset,limit));
      if (readSync(fd,bytes,0,bytes.length,start+offset)!==bytes.length) throw new Error('Incomplete review.');
      return {offset,total,part:bytes.toString('base64')};
    });
  }

  private summaries(archived:boolean): PendingSummary[] {
    return readdirSync(this.folder).filter(name => archived
      ? name.endsWith('.archived') && validId.test(name.slice(0,-9)) : validId.test(name))
      .map(name => {
      const id = archived ? name.slice(0,-9) : name;
      const [header] = this.read(id,false,archived).split('\n',1);
      const item = { ...JSON.parse(header), id } as PendingSummary;
      if (item.feedback?.state==='processing' && !processing.has(this.file(id))) item.feedback.state='attention';
      if (item.action==='replace' && !item.uncertain) {
        const {digest,payload}=this.get(id,archived);
        if (digest && typeof payload.before==='string' && (payload.before || digest===hash(''))) {
          item.revisionGroup=hash(JSON.stringify([item.path,digest,payload.before]));
          item.sourceDigest=digest;
          item.heading=/^#{1,6}[ \t]+([^\r\n]{1,120})(?:\r?\n|$)/.exec(payload.before)?.[1].trim();
        }
      }
      return item;
    }).sort((a,b) => a.created - b.created);
  }

  list(): PendingSummary[] { return this.summaries(false); }

  get(id:string, archived=false): PendingItem {
    const data = this.read(id,true,archived);
    return JSON.parse(data.slice(data.indexOf('\n')+1));
  }

  // Keep the comment and its original proposal in one atomic file. A restart, archive or
  // completed replacement cannot leave a separate work item pointing at the wrong draft.
  private writeFeedback(id:string, feedback?:FeedbackRecord) {
    const file=this.file(id);
    const data=this.read(id,true);
    const header=JSON.parse(data.slice(0,data.indexOf('\n'))) as PendingSummary;
    const item=this.get(id);
    if (feedback) {
      const {key,chat,comment,created,state}=feedback;
      header.feedback={key,chat,comment:comment.slice(0,200),created,state};
      // Once the user requests changes the original must never auto-apply.
      delete header.vaultGrant;
      delete item.vaultGrant;
    } else delete header.feedback;
    item.feedback=feedback;
    const line=JSON.stringify(header);
    const updated=line+'\n'+JSON.stringify(item);
    if (Buffer.byteLength(line)>=headerLimit || Buffer.byteLength(updated)>maxItem) throw new Error('Feedback is too large.');
    const temp=file+'.'+randomUUID()+'.tmp';
    try {
      writeFileSync(temp,updated,{flag:'wx',mode:0o600});
      renameSync(temp,file);
    } finally {
      try { unlinkSync(temp); } catch { /* renamed or not created */ }
    }
  }

  submitFeedback(id:string,input:FeedbackInput) {
    if (!input || typeof input.key!=='string' || !validId.test(input.key) ||
        typeof input.chat!=='string' || !input.chat || input.chat.length>256 ||
        typeof input.comment!=='string' || !input.comment.trim() || input.comment.length>16000 ||
        typeof input.context!=='string' || input.context.length>64000) throw new Error('Invalid review feedback.');
    const item=this.get(id);
    if (item.uncertain) throw new Error('Check the previous save first.');
    const previous=item.feedback;
    if (previous) {
      if (previous.key===input.key && previous.chat===input.chat && previous.comment===input.comment &&
          previous.context===input.context) return;
      throw new Error('Feedback already exists. Check Awaiting revision.');
    }
    const {key,chat,comment,context}=input;
    this.writeFeedback(id,{key,chat,comment,context,created:Date.now(),state:'queued'});
  }

  startFeedback(id:string,key:string,chat:string) {
    const feedback=this.get(id).feedback;
    if (!feedback || feedback.key!==key || feedback.chat!==chat || feedback.state!=='queued') {
      throw new Error('This feedback has already started or was withdrawn.');
    }
    this.writeFeedback(id,{...feedback,state:'processing'});
    processing.add(this.file(id));
  }

  endFeedback(id:string,key:string) {
    processing.delete(this.file(id));
    try {
      const feedback=this.get(id).feedback;
      if (feedback?.key===key && feedback.state==='processing') this.writeFeedback(id,{...feedback,state:'attention'});
    } catch (error) { if (!(error instanceof MissingReview)) throw error; }
  }

  clearFeedback(id:string,key:string) {
    const feedback=this.get(id).feedback;
    if (!feedback || feedback.key!==key || processing.has(this.file(id))) throw new Error('Feedback changed or in progress.');
    this.writeFeedback(id);
  }

  remove(id:string) {
    try { unlinkSync(this.file(id)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code!=='ENOENT') throw error; }
  }

  dismiss(id:string,applied:boolean) {
    if (applied) {
      try { this.archiveSiblings(id); }
      catch (error) { if (!(error instanceof MissingReview)) throw error; }
    }
    this.remove(id);
  }

  private move(id:string, archive:boolean) {
    this.read(id,false,!archive);
    const active=this.file(id), saved=active+'.archived';
    // A destination must never be overwritten.
    if (readdirSync(this.folder).includes(archive ? id+'.archived' : id)) throw new Error('Review already exists.');
    // Restoring a draft must never re-submit its former feedback.
    if (archive) {
      const feedback=this.get(id).feedback;
      if (feedback) this.writeFeedback(id,{...feedback,state:'attention'});
    }
    renameSync(archive?active:saved,archive?saved:active);
  }

  manage(args:{operation?:string;id?:string;after?:string},readOnly:boolean) {
    const {operation,id,after}=args;
    if (operation==='list' || operation==='archived') {
      const items=this.summaries(operation==='archived');
      for (const item of items) delete item.vaultGrant;
      return {ok:true,items};
    }
    if (!id) throw new Error('Specify a review ID.');
    if (operation==='inspect') {
      let item:PendingItem;
      try { item=this.get(id); } catch { item=this.get(id,true); }
      const {action,path,before,after:replacement,destination,keep,filename,folder}=item.payload;
      return {ok:true,id,feedback:item.feedback,uncertain:item.uncertain,action,path,before,after:replacement,destination,keep,filename,folder};
    }
    if (readOnly) throw new Error('Vault access is read only.');
    if (this.missingTarget) throw new Error('The old draft is gone. Leave other reviews alone and propose a new change against the current note.');
    if (operation==='archive' || operation==='restore') {
      this.move(id,operation==='archive');
      return {ok:true,id};
    }
    if (operation==='revise') {
      const item=this.get(id);
      if (item.uncertain || item.payload.action!=='replace' || !item.digest ||
          typeof after!=='string' || !after || after.length>60000) throw new Error('Cannot revise this proposal.');
      const {payload}=item;
      if (typeof payload.revision!=='string') throw new Error('Missing source revision.');
      const previous=this.sources.get(payload.revision);
      if (this.revision?.path===payload.path && (this.revision!.id!==id ||
          !Array.from(this.sources.values()).some(r=>r.path===payload.path && r.digest===item.digest))) {
        throw new Error('Read the current note with mobile_read. For a changed source, merge into the current passage with mobile_replace.');
      }
      if (typeof payload.before==='string' && after.startsWith(payload.before+' → ')) {
        throw new Error('Supply only the final replacement text in after, without the old text or arrow.');
      }
      this.sources.set(payload.revision,{path:String(payload.path),digest:item.digest});
      try {
        const result=this.add({...payload,after});
        try { this.archiveSiblings(id,result.id); this.move(id,true); } catch (error) { this.remove(result.id); throw error; }
        if (this.revision?.id===id) this.revision=undefined;
        return result;
      } finally {
        if (previous) this.sources.set(payload.revision,previous);
        else this.sources.delete(payload.revision);
      }
    }
    throw new Error('Unknown review operation.');
  }

  beginRevision(id?:string) {
    this.revision=undefined;
    this.missingTarget=false;
    if (!id) return;
    let item:PendingItem;
    try { item=this.get(id); }
    catch (error) {
      if (!(error instanceof MissingReview)) throw error;
      this.missingTarget=true;
      return 'missing';
    }
    if (item.uncertain) throw new Error('Check the previous save first.');
    this.revision={id,path:String(item.payload.path ?? ''),digest:item.digest,
      before:item.payload.before,action:item.payload.action};
  }

  finishRevision(payload:Record<string,unknown>,newId?:string):boolean {
    const source=this.revision;
    if (source?.action==='deliver' && payload.action==='deliver' && newId && newId!==source.id) {
      const original=this.get(source.id);
      const next=this.get(newId);
      if (next.uncertain || next.payload.action!=='deliver' || next.payload.filename!==original.payload.filename ||
          next.payload.folder!==original.payload.folder || next.payload.base64===original.payload.base64) return false;
      this.move(source.id,true);
      this.revision=undefined;
      return true;
    }
    if (!source || source.action!=='replace' || payload.action!==source.action ||
      payload.path!==source.path || newId===source.id) return false;
    const read=typeof payload.revision==='string' && this.sources.get(payload.revision);
    const before=payload.before;
    if (!read || read.path!==source.path || read.text===undefined || typeof before!=='string' ||
        (!before && read.text!=='') || read.text.indexOf(before)<0 || read.text.indexOf(before)!==read.text.lastIndexOf(before)) return false;
    // A different edit to the same file cannot retire this request.
    if (typeof source.before!=='string' || (!source.before && before) || !(before.includes(source.before) || source.before.includes(before) ||
        (source.digest!==read.digest && !read.text.includes(source.before)))) return false;
    if (newId) {
      const replacement=this.get(newId);
      if (replacement.uncertain || !replacement.digest || replacement.payload.path!==source.path ||
        replacement.payload.action!==source.action) return false;
    }
    this.archiveSiblings(source.id,newId);
    this.move(source.id,true);
    this.revision=undefined;
    return true;
  }

  archiveSiblings(id:string,except?:string) {
    const source=this.get(id);
    if (source.uncertain || source.payload.action!=='replace' || !source.digest) return;
    for (const entry of this.list()) {
      if (entry.id===id || entry.id===except || entry.uncertain || entry.feedback) continue;
      const item=this.get(entry.id);
      if (item.digest===source.digest && item.payload.action===source.payload.action &&
        item.payload.path===source.payload.path && item.payload.before===source.payload.before) this.move(entry.id,true);
    }
  }

  add(payload: Record<string, unknown>, uncertain = false, grant?:string) {
    const vaultGrant=uncertain ? undefined : grant;
    const action = String(payload.action);
    if (!['mkdir','deliver','replace','edit_file','move','trash'].includes(action)) throw new Error('Unsupported review.');
    const path = action === 'deliver' ? [payload.folder, payload.filename].filter(Boolean).join('/') : payload.path;
    if (typeof path !== 'string' || !path) throw new Error('Specify the Vault path.');
    let digest: string | undefined;
    if (action !== 'mkdir' && action !== 'deliver') {
      const source = typeof payload.revision === 'string' && this.sources.get(payload.revision);
      if (!source || source.path !== path) {
        throw new Error('Read the exact source on this device before queuing a change.');
      }
      digest = source.digest;
    }
    const id = randomUUID();
    const header = JSON.stringify({ id, action, path, uncertain, vaultGrant, created:Date.now(),
      batch: !uncertain && action === 'deliver' && !!payload.folder &&
        typeof payload.base64 === 'string' && payload.base64.length <= 350000 &&
        isUtf8(Buffer.from(payload.base64,'base64')) && /\.(md|txt)$/i.test(path) });
    const data = header + '\n' + JSON.stringify({ payload, digest, uncertain, vaultGrant });
    const files = readdirSync(this.folder).filter(name => validId.test(name) ||
      (name.endsWith('.archived') && validId.test(name.slice(0,-9))));
    let size = files.reduce((sum,name) => sum + lstatSync(join(this.folder,name)).size,0);
    const history=files.filter(name=>name.endsWith('.archived')).map(name=>{
      const stat=lstatSync(join(this.folder,name));
      return {name,size:stat.size,time:stat.ctimeMs};
    }).sort((a,b)=>a.time-b.time);
    const full=(count:number)=>count>=256 || size+Buffer.byteLength(data)>128*1024*1024;
    const count=files.length-history.length;
    if (count>=256 || size-history.reduce((n,item)=>n+item.size,0)+Buffer.byteLength(data)>128*1024*1024 ||
        Buffer.byteLength(data) > maxItem || Buffer.byteLength(header) >= headerLimit) {
      throw new Error('Review queue limit reached. Review pending items before sending more.');
    }
    const temp = this.file(id) + '.tmp';
    writeFileSync(temp,data,{flag:'wx',mode:0o600});
    while (history.length && full(count+history.length)) {
      const oldest=history.shift()!;
      unlinkSync(join(this.folder,oldest.name));
      size-=oldest.size;
    }
    renameSync(temp,this.file(id));
    return { ok:true, status:'queued', saved:false, id, path,
      ...(vaultGrant ? {automatic:true} : {}),
      message:vaultGrant ? 'Waiting for device sync under the current Full grant. Not saved yet. Do not resubmit.' : 'Submission succeeded. The proposal is stored on the Mac until device review. It has not been applied. Continue independent work. Do not resubmit.' };
  }
}
