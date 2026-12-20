import type { App } from 'obsidian';

import { visible } from './attachment';
import type { PendingSummary } from './pendingTypes';

// Freeze this pass so replacements and newly arrived proposals wait for the next one.
export function reviewPass(ids:string[],first:string) {
  const start=ids.indexOf(first);
  return start<0 ? [first] : [...ids.slice(start),...ids.slice(0,start)];
}

export function splitReviews(items:PendingSummary[],open=new Set<string>(),sent=new Set<string>()) {
  const newest = new Map<string,PendingSummary>();
  for (const item of items) {
    const group=item.revisionGroup;
    if (group && !item.uncertain && (newest.get(group)?.created ?? -1)<=item.created) newest.set(group,item);
  }
  const current:PendingSummary[]=[], earlier:PendingSummary[]=[], awaiting:PendingSummary[]=[];
  for (const item of items) {
    if (open.has(item.id)) continue;
    if (sent.has(item.id)) { awaiting.push(item); continue; }
    const group=item.revisionGroup;
    if (group && !item.uncertain && newest.get(group)!==item) earlier.push(item);
    else current.push(item);
  }
  return {current,awaiting,earlier:earlier.sort((a,b)=>b.created-a.created)};
}

// A changed base requires a fresh proposal. Never send local note contents to the queue.
export async function staleGroups(app:App,items:PendingSummary[]) {
  const stale=new Set<string>();
  const hashes=new Map<string,string>();
  for (const {path,sourceDigest,revisionGroup,uncertain} of items) {
    if (!revisionGroup || !sourceDigest || uncertain || !visible(path)) continue;
    try {
      const file=app.vault.getFileByPath(path);
      if (!file || file.stat.size>240000) continue;
      if (!hashes.has(path)) {
        const bytes=new TextEncoder().encode(await app.vault.read(file));
        const digest=await crypto.subtle.digest('SHA-256',bytes);
        hashes.set(path,Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join(''));
      }
      if (hashes.get(path)!==sourceDigest) stale.add(revisionGroup);
    } catch { /* Keep unverifiable items visible. Approval always checks the live source. */ }
  }
  return stale;
}

// Only a verbatim, line-bounded match can be reviewed for saving on a new snapshot.
export function reviewPassage(text:string,before:string) {
  const start=text.indexOf(before);
  const end=start+before.length;
  if (before && start>=0 && start===text.lastIndexOf(before) &&
    (!start || text[start-1]==='\n') && (end===text.length || before.endsWith('\n') || /^\r?\n/.test(text.slice(end)))) {
    return {kind:'exact',start,base:before};
  }
  const heading=before.split(/\r?\n/,1)[0].trim();
  const level=/^(#{1,6})\s/.exec(heading)?.[1].length;
  if (level) {
    const headings=Array.from(text.matchAll(/^#{1,6}[ \t]+.*$/gm));
    const matches=headings.filter(h=>h[0].trim()===heading);
    if (matches.length===1) {
      const offset=matches[0].index;
      const next=headings.find(h=>h.index>offset && !h[0].startsWith('#'.repeat(level+1)));
      return {kind:'section',start:offset,base:text.slice(offset,next?.index).trimEnd()};
    }
  }
  return {kind:'unlocated',start:0,base:before};
}

// Only a read between reviews can be preempted. A late read cannot release a new owner's lock.
export class ReviewGate {
  current?: {loading:boolean; label:string};

  begin():ReviewGate['current'] {
    if (this.current) return;
    return this.current={loading:false,label:'Review in progress'};
  }

  owns(task:NonNullable<ReviewGate['current']>) { return this.current===task; }

  end(task:NonNullable<ReviewGate['current']>) {
    if (this.owns(task)) this.current=undefined;
  }

  pause() {
    if (!this.current?.loading) return false;
    this.current=undefined;
    return true;
  }
}

export function deferredAction(item:PendingSummary, grant:string|undefined, saved:boolean, conflict:boolean) {
  if (!grant || item.vaultGrant!==grant || item.uncertain || conflict) return 'manual';
  return saved ? 'ack' : 'apply';
}
