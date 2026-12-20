import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { PendingItem, PendingSummary } from '../../src/remote/pendingTypes';
import { privateDir } from './mobileWorkspace';

const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const validId = /^[a-f0-9-]{36}$/;
const headerLimit = 8192;
const maxItem = 12 * 1024 * 1024;

export class PendingReviews {
  private readonly folder: string;
  private readonly sources = new Map<string,{path:string; digest:string}>();
  private liveRevision?:string;

  reset() {
    this.sources.clear();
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
    const read = raw as {ok?:boolean; path:string; revision:string; text?:string; base64?:string} | null;
    if (!read?.ok || !read.path || !read.revision) return;
    const data = read.text ?? (read.base64 !== undefined ? Buffer.from(read.base64,'base64') : undefined);
    if (data === undefined) return;
    this.liveRevision = read.revision;
    this.sources.set(read.revision,{path:read.path,digest:hash(data)});
  }

  private file(id: string) {
    if (typeof id !== 'string' || !validId.test(id)) throw new Error('Invalid review.');
    return join(this.folder, id);
  }

  private read(id:string, full:boolean) {
    const fd = openSync(this.file(id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1 || info.size > maxItem) throw new Error('Invalid review file.');
      if (full) return readFileSync(fd,'utf8');
      const header = Buffer.alloc(headerLimit);
      const count = readSync(fd,header,0,headerLimit,0);
      return header.toString('utf8',0,count);
    } finally { closeSync(fd); }
  }

  list(): PendingSummary[] {
    return readdirSync(this.folder).filter(id => validId.test(id)).map(id => {
      const [header] = this.read(id,false).split('\n',1);
      return { ...JSON.parse(header), id } as PendingSummary;
    }).sort((a,b) => a.created - b.created);
  }

  get(id:string): PendingItem {
    const data = this.read(id,true);
    return JSON.parse(data.slice(data.indexOf('\n')+1));
  }

  remove(id:string) { unlinkSync(this.file(id)); }

  add(payload: Record<string, unknown>, uncertain = false) {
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
    const header = JSON.stringify({ id, action, path, uncertain, created:Date.now(),
      batch: !uncertain && action === 'deliver' && !!payload.folder &&
        typeof payload.base64 === 'string' && payload.base64.length <= 350000 &&
        isUtf8(Buffer.from(payload.base64,'base64')) && /\.(md|txt)$/i.test(path) });
    const data = header + '\n' + JSON.stringify({ payload, digest, uncertain });
    const files = readdirSync(this.folder).filter(name => validId.test(name));
    const size = files.reduce((sum,name) => sum + lstatSync(this.file(name)).size,0);
    if (files.length >= 256 || size + Buffer.byteLength(data) > 128 * 1024 * 1024 ||
        Buffer.byteLength(data) > maxItem || Buffer.byteLength(header) >= headerLimit) {
      throw new Error('Review queue limit reached. Review pending items before sending more.');
    }
    const temp = this.file(id) + '.tmp';
    writeFileSync(temp,data,{flag:'wx',mode:0o600});
    renameSync(temp,this.file(id));
    return { ok:true, status:'queued', saved:false, id, path,
      message:'Submission succeeded. The proposal is stored on the Mac until device review. It has not been applied. Continue independent work. Do not resubmit.' };
  }
}
