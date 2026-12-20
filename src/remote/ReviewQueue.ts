import type { App } from 'obsidian';

import { visible } from './attachment';
import type { PendingSummary } from './pendingTypes';

export function splitReviews(items:PendingSummary[],open=new Set<string>()) {
  const newest = new Map<string,PendingSummary>();
  for (const item of items) {
    const group=item.revisionGroup;
    if (group && !item.uncertain && (newest.get(group)?.created ?? -1)<=item.created) newest.set(group,item);
  }
  const current:PendingSummary[]=[], earlier:PendingSummary[]=[];
  for (const item of items) {
    if (open.has(item.id)) continue;
    const group=item.revisionGroup;
    if (group && !item.uncertain && newest.get(group)!==item) earlier.push(item);
    else current.push(item);
  }
  return {current,earlier:earlier.sort((a,b)=>b.created-a.created)};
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
