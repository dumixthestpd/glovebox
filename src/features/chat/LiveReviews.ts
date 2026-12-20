import type { App } from 'obsidian';

interface WaitingEdit {
  path: string;
  pendingId?: string;
  reveal: () => Promise<void>;
}

const waiting = new WeakMap<App,Set<WaitingEdit>>();
const listeners = new WeakMap<App,Set<()=>void>>();

export function liveReviews(app:App) {
  return Array.from(waiting.get(app) ?? []);
}

export function remainingReviews<T extends {id:string}>(app:App,items:readonly T[]) {
  const open = new Set(liveReviews(app).map(edit=>edit.pendingId));
  return items.filter(item=>!open.has(item.id));
}

export function watchReviews(app:App, listener:()=>void) {
  const set = listeners.get(app) ?? new Set<()=>void>();
  listeners.set(app,set);
  set.add(listener);
  return () => { set.delete(listener); };
}

export function registerReview(app:App, edit:WaitingEdit) {
  const set = waiting.get(app) ?? new Set<WaitingEdit>();
  waiting.set(app,set);
  set.add(edit);
  const notify = () => listeners.get(app)?.forEach(fn=>fn());
  notify();
  return () => { if (set.delete(edit)) notify(); };
}

export function reviewBounds(editorTop:number,editorBottom:number,offset:number,visibleHeight:number,safeBottom = Infinity) {
  const top = Math.max(editorTop,offset) + 6;
  return {top,height:Math.max(1,Math.floor(Math.min(editorBottom,offset+visibleHeight,safeBottom)-top-6))};
}
