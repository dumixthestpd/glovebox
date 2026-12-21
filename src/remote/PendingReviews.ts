import { type App, Modal, Notice, setIcon } from 'obsidian';

import { liveReviews, watchReviews } from '../features/chat/LiveReviews';
import { revisionInstructions, revisionIntro } from '../utils/reviewQuote';
import { checkDelivery, visible, writeAttachment } from './attachment';
import { MobileVault } from './MobileVault';
import { deferReviewKey, type PendingItem, type PendingSummary, revisionContext } from './pendingTypes';
import { getRemoteClient } from './registration';
import { deferredAction, ReviewGate, reviewPass, splitReviews, staleGroups } from './ReviewQueue';
import type { VaultPermission } from './VaultAccess';

const gates = new WeakMap<App,ReviewGate>();
type Task = NonNullable<ReviewGate['current']>;

function message(error: unknown) {
  new Notice(error instanceof Error ? error.message : 'Review unavailable.', 8000);
}

export function batchText(item: PendingItem, expected: string) {
  const { action, filename, folder, base64 } = item.payload;
  if (item.uncertain || action !== 'deliver' || typeof filename !== 'string' || typeof folder !== 'string' ||
      !visible(folder) || folder + '/' + filename !== expected || !/\.(md|txt)$/i.test(expected) ||
      typeof base64 !== 'string' || base64.length > 350000) throw new Error('Review this item separately.');
  const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
  checkDelivery(filename, bytes);
  return { bytes, text:new TextDecoder('utf-8', { fatal:true }).decode(bytes), folder };
}

export function mountPendingReviews(app: App, row: HTMLElement, mode:VaultPermission = ()=>'write',
  chat?: { grant?:()=>string|undefined; id:()=>string | null | undefined; send:(content:string,id:string)=>boolean }) {
  const doc = row.ownerDocument;
  const client = getRemoteClient();
  const gate=gates.get(app) ?? new ReviewGate();
  gates.set(app,gate);
  const signal=()=>doc.defaultView?.dispatchEvent(new Event('glovebox-review-progress'));
  const progress=(task:Task,label:string,loading=false)=>{
    task.label=label;
    task.loading=loading;
    signal();
  };
  const vaultName = app.vault.getName();
  const button = row.createEl('button', {cls:'glovebox-reviews', attr:{type:'button','aria-label':'Pending Vault reviews'}});
  setIcon(button,'list-checks');
  const badge=button.createSpan();
  let stale=new Set<string>();
  const groups=()=>splitReviews(queued,
    new Set(liveReviews(app).flatMap(edit=>edit.pendingId?[edit.pendingId]:[])),
    new Set(queued.filter(item=>app.loadLocalStorage('glovebox.revision.'+item.id)===true).map(item=>item.id)));
  const setAwaiting=(id:string,value:boolean)=>{
    app.saveLocalStorage('glovebox.revision.'+id,value || null);
    doc.defaultView?.dispatchEvent(new Event('glovebox-revision-state'));
  };
  let disposed = false;
  let request = 0;
  let queued: PendingSummary[] = [];
  let render: (()=>void) | undefined;
  let close: (()=>void) | undefined;
  let status = 'Loading saved proposals…';
  const count = () => {
    const live = liveReviews(app).length;
    const {current,awaiting}=groups();
    const syncing=current.filter(eligible).length;
    const total = live + current.length - syncing;
    badge.textContent = total ? String(total) : '';
    button.classList.toggle('is-empty',!total && !syncing && !awaiting.length);
    button.setAttribute('aria-label',total+' pending Vault reviews, '+syncing+' waiting for sync, '+awaiting.length+' awaiting revision');
  };
  const changed = () => { count(); render?.(); };
  const unwatch = watchReviews(app,()=>{changed(); sync();});
  const grant=()=>!disposed && mode()==='full' && app.vault.getName()===vaultName ? chat?.grant?.() : undefined;
  const conflict=(id:string)=>app.loadLocalStorage('glovebox.conflict.'+id) as string|null;
  const pendingAction=(item:PendingSummary)=>deferredAction(item,grant(),
    app.loadLocalStorage('glovebox.saved.'+item.id)===true,!!conflict(item.id));
  const eligible=(item:PendingSummary)=>pendingAction(item)!=='manual';
  const active=()=>!doc.hidden && client.getState()==='connected' ? grant() : undefined;
  count();
  const list = async () => {
    const key = ++request;
    const items = await client.rpc<PendingSummary[]>('review.list', {vaultName});
    if (disposed || key!==request) return items;
    const checked=await staleGroups(app,items);
    if (!disposed && key === request) {
      const ids=new Set(items.map(i=>i.id));
      for (const row of queued) if (!ids.has(row.id)) app.saveLocalStorage('glovebox.revision.'+row.id,null);
      const redraw = status || JSON.stringify(items) !== JSON.stringify(queued) ||
        checked.size!==stale.size || [...checked].some(group=>!stale.has(group));
      stale=checked;
      queued = items;
      status = '';
      if (redraw) changed();
      sync();
    }
    return items;
  };
  let retry:number|undefined;
  let attempts=0;
  const retryLater=()=>{
    if (!active() || retry!==undefined || attempts>=3) return;
    retry=window.setTimeout(()=>{ retry=undefined;refresh(); },800*2**attempts++);
  };
  const refresh = () => {
    if (disposed || doc?.hidden || (!render && client.getState() !== 'connected')) return;
    void list().catch(() => {
      if (disposed) return;
      status = 'Could not refresh saved proposals. Check the Mac connection.';
      retryLater();
      changed();
    });
  };
  const get = (id:string) => client.rpc<PendingItem>('review.get',{vaultName,id});
  const remove = async (id:string,applied=false) => {
    await client.rpc('review.remove',{vaultName,id,applied});
    ++request;
    app.saveLocalStorage('glovebox.revision.' + id, null);
    app.saveLocalStorage('glovebox.conflict.'+id,null);
    queued = queued.filter(item => item.id !== id);
    changed();
    doc.defaultView?.dispatchEvent(new Event('glovebox-reviews'));
  };
  const exclusive = async (run: (task:Task) => Promise<void>) => {
    const task=gate.begin();
    if (!task) { new Notice(gate.current?.label ?? 'Updating reviews…'); return; }
    signal();
    try { await run(task); } catch (error) {
      if (gate.owns(task)) { message(error); refresh(); }
    } finally { gate.end(task); signal(); count(); }
  };

  // Serialize local writes with manual reviews. Acknowledgement loss never replays a save.
  let waiting=false;
  const sync=()=>{
    const token=active();
    if (!token || !groups().current.some(eligible)) return;
    if (gate.current || liveReviews(app).length) { waiting=true; return; }
    waiting=false;
    const task=gate.begin()!;
    const drain=async()=>{
      for (const item of groups().current.filter(eligible)) {
        if (active()!==token || !eligible(item)) break;
        const receipt='glovebox.saved.'+item.id;
        if (pendingAction(item)==='ack') {
          progress(task,'Confirming save · '+item.path);
          await remove(item.id,true);
          app.saveLocalStorage(receipt,null);
          continue;
        }
        progress(task,'Syncing · '+item.path);
        const data=await get(item.id);
        if (active()!==token || data.vaultGrant!==token || !eligible(item)) break;
        const result=await new MobileVault(app).applyDeferred(data,active);
        if (result.status==='applied') {
          app.saveLocalStorage(receipt,true);
          await remove(item.id,true);
          app.saveLocalStorage(receipt,null);
        } else if (result.status==='save_unconfirmed' || active()===token) {
          app.saveLocalStorage('glovebox.conflict.'+item.id,result.status==='save_unconfirmed'?'Check previous save':'Conflict');
          new Notice('Check Vault reviews · '+item.path);
          changed();
        } else break;
      }
    };
    void drain().then(()=>{attempts=0;}).catch(()=>{
      retryLater();
      waiting=false;
      status='Sync interrupted. Refresh Vault reviews to retry.';
    }).finally(()=>{gate.end(task);signal();changed();});
  };
  const resume=()=>{ if (waiting && !gate.current) { waiting=false; sync(); } };
  const modeChanged=()=>{changed();refresh();};

  const reviewOne = async (task:Task,item:PendingSummary,data:PendingItem,chatId?:string|null) => {
    const receipt = 'glovebox.saved.' + item.id;
    const revise:Parameters<MobileVault['reviewPending']>[3] = chat && ((feedback,draft,focus)=>{
      if (disposed || chat.id() !== chatId || mode() !== 'write' || app.vault.getName() !== vaultName) {
        new Notice('Return to the chat that opened this review and select Vault · Write before sending.');
        return false;
      }
      if (client.getState() !== 'connected') {
        new Notice('Reconnect to the Mac, then send the feedback again.');
        return false;
      }
      let context: string;
      try { context = revisionContext(item.path,data,draft,focus); }
      catch { new Notice('Unable to decode the draft. Check the original file.'); return false; }
      if (context.length > 64000) {
        new Notice('The draft is too long to send. Request a smaller edit from chat.');
        return false;
      }
      const sent=chat.send([
        revisionIntro, revisionInstructions,
        context, 'My feedback:', feedback,
      ].join('\n'),item.id);
      if (sent) setAwaiting(item.id,true);
      return sent;
    });
    const result = await new MobileVault(app).reviewPending(data,item.id,mode,revise);
    if (result.status === 'discard') { progress(task,'Removing draft…'); await remove(item.id); return true; }
    if (result.status === 'revise') {
      new Notice('Revision requested.');
      return true;
    }
    if (result.status === 'applied' || result.status === 'exists') {
      if (item.revisionGroup) stale.add(item.revisionGroup);
      app.saveLocalStorage(receipt, true);
      progress(task,'Saved locally · updating the Mac queue…');
      await remove(item.id,true);
      app.saveLocalStorage(receipt, null);
      return true;
    }
    if (result.error) throw new Error(result.error);
    new Notice('Proposal kept for later review.');
    return false;
  };

  const open = () => {
    if (disposed || render) return;
    if (gate.pause()) signal();
    const modal = new Modal(app);
    modal.setTitle('Vault reviews · ' + vaultName);
    modal.modalEl.addClass('pocket-codex-review-list');
    const root = modal.contentEl;
    root.addClass('glovebox-review-queue');
    const label = root.createEl('label');
    const toggle = label.createEl('input',{type:'checkbox'});
    toggle.checked = app.loadLocalStorage(deferReviewKey) === true;
    toggle.onchange = () => app.saveLocalStorage(deferReviewKey, toggle.checked);
    label.createSpan({text:' Queue future Write proposals for later review'});
    if (mode()==='read') root.createEl('p',{text:'Read only. Switch to Write to approve saved changes.'});
    const actions = root.createDiv({cls:'pocket-codex-review-tools'});
    const summary = actions.createDiv();
    const indicator=actions.createDiv({attr:{role:'status'}});
    const pause=actions.createEl('button',{text:'Cancel loading'});
    pause.onclick=()=>{ if (gate.pause()) signal(); };
    const syncProgress=()=>{
      pause.hidden=!gate.current?.loading;
      indicator.textContent=gate.current?.label ?? '';
      indicator.hidden=!gate.current;
      root.querySelectorAll<HTMLButtonElement>('.pocket-codex-review-buttons button').forEach(b=>{b.disabled=!!gate.current;});
    };
    doc.defaultView?.addEventListener('glovebox-review-progress',syncProgress);
    actions.createEl('button',{text:'Refresh'}).onclick = refresh;
    let expanded=false;
    const history=actions.createEl('button',{text:'Earlier versions'});
    history.onclick=()=>{expanded=!expanded;render?.();};
    let showAwaiting=false;
    const awaitingButton=actions.createEl('button',{text:'Awaiting revision'});
    awaitingButton.onclick=()=>{showAwaiting=!showAwaiting;render?.();};
    const rows = root.createDiv({cls:'pocket-codex-review-rows'});
    const selected = new Map<string, PendingSummary>();
    const preview = actions.createEl('button',{text:'Preview selected', cls:'mod-cta'});
    preview.disabled = true;
    const update = () => {
      preview.disabled = !selected.size;
      preview.textContent = selected.size ? 'Preview selected (' + selected.size + ')' : 'Preview selected';
    };
    preview.onclick = () => void exclusive(async () => {
      if (mode()==='read') throw new Error('Switch to Write to save changes.');
      const group = [...selected.values()];
      if (!group.length) return;
      const batch = new Modal(app);
      batch.setTitle('Review new files · ' + vaultName);
      batch.modalEl.addClass('pocket-codex-review-list');
      batch.contentEl.addClass('glovebox-review-queue');
      const pages = batch.contentEl.createDiv({cls:'pocket-codex-review-rows'});
      const files: (PendingSummary & ReturnType<typeof batchText>)[] = [];
      for (const summary of group) {
        const file = batchText(await get(summary.id), summary.path);
        files.push({ ...file, ...summary });
        pages.createEl('h4',{text:summary.path});
        pages.createEl('pre',{text:file.text});
      }
      const accept = batch.contentEl.createEl('button',{text:'Save ' + files.length + ' new files', cls:'mod-cta'});
      accept.onclick = () => void exclusive(async () => {
        accept.disabled = true;
        let saved = 0;
        try {
          for (const file of files) {
            if (!accept.isConnected || app.vault.getName() !== vaultName) break;
            if (!app.vault.getFolderByPath(file.folder)) throw new Error('Review the destination folder first.');
            const current = batchText(await get(file.id),file.path);
            if (current.text !== file.text || !accept.isConnected) throw new Error('Review changed or closed.');
            if (mode()==='read') throw new Error('Vault is read only.');
            await writeAttachment(app.vault,file.path,file.bytes);
            saved++;
            app.saveLocalStorage('glovebox.saved.' + file.id,true);
            await remove(file.id);
            app.saveLocalStorage('glovebox.saved.' + file.id,null);
          }
        } finally {
          batch.close();
          new Notice('Saved ' + saved + ' of ' + files.length + (saved === files.length ? ' files.' : ' files. Check the Vault before retrying.'));
          refresh();
        }
      });
      if (!root.isConnected) return;
      modal.close();
      batch.open();
    });
    render = () => {
      const {current,earlier,awaiting}=groups();
      awaitingButton.hidden=!awaiting.length;
      awaitingButton.textContent=(showAwaiting?'Hide awaiting':'Awaiting revision')+' ('+awaiting.length+')';
      history.hidden=!earlier.length;
      history.textContent=(expanded?'Hide earlier drafts':'Earlier drafts')+' ('+earlier.length+')';
      const items=[...current,...(expanded?earlier:[]),...(showAwaiting?awaiting:[])];
      const edits = liveReviews(app);
      const previous = rows.scrollTop;
      rows.empty();
      const syncing=current.filter(eligible).length;
      summary.textContent = status || (edits.length || current.length
        ? edits.length + ' live · ' + (current.length-syncing) + ' pending' + (syncing ? ' · '+syncing+' waiting for sync' : '') : awaiting.length ? 'No action needed.' : 'No pending changes.');
      for (const edit of edits) {
        const line = rows.createDiv({cls:'glovebox-review-entry'});
        const name = line.createDiv();
        name.createEl('strong',{text:edit.path});
        name.createEl('small',{text:'Open in editor'});
        line.createEl('button',{text:'Open edit',cls:'mod-cta'}).onclick = () => {
          modal.close();
          void edit.reveal().catch(message);
        };
      }
      for (const id of selected.keys()) if (!items.some(item=>item.id===id)) selected.delete(id);
      preview.hidden = mode()==='read' || !items.some(item=>item.batch && !app.loadLocalStorage('glovebox.saved.' + item.id));
      update();
      for (const item of items) {
        const line = rows.createDiv({cls:'glovebox-review-entry'});
        const alreadySaved = app.loadLocalStorage('glovebox.saved.' + item.id) === true;
        const revised = app.loadLocalStorage('glovebox.revision.' + item.id) === true;
        if (item.batch && !revised && !alreadySaved && mode()!=='read') {
          const check = line.createEl('input',{type:'checkbox',attr:{'aria-label':'Select ' + item.path}});
          check.checked = selected.has(item.id);
          check.onchange = () => {
            if (check.checked) selected.set(item.id,item);
            else selected.delete(item.id);
            update();
          };
        }
        const name = line.createDiv();
        const outdated=!!item.revisionGroup && stale.has(item.revisionGroup);
        const prior=earlier.includes(item);
        if (prior) line.addClass('glovebox-earlier');
        const state=alreadySaved ? 'Saved locally' : item.uncertain ? 'Check previous save' :
          revised ? 'Awaiting revision' : conflict(item.id) || (prior ? 'Earlier version' :
          eligible(item) ? 'Waiting for device' : outdated ? 'Note updated' : item.vaultGrant ? 'Awaiting approval' :
          item.revisionGroup && earlier.some(old=>old.revisionGroup===item.revisionGroup) ? 'Latest version' : 'Awaiting approval');
        const title=name.createEl('strong',{text:item.heading ?? item.path.split('/').pop()});
        title.title=item.path;
        const action=item.action==='mkdir'?'Create folder':item.action==='deliver'?'Add file':item.action==='replace'?'Edit':item.action;
        name.createEl('small',{text:[state,action,new Date(item.created).toLocaleString()].filter(Boolean).join(' · ')});
        if (item.path.includes('/')) name.createEl('small',{text:item.heading ? item.path : item.path.slice(0,item.path.lastIndexOf('/'))});
        const buttons = line.createSpan({cls:'pocket-codex-review-buttons'});
        if (revised) {
          if (mode()!=='read') buttons.createEl('button',{text:'Return to pending'}).onclick=()=>setAwaiting(item.id,false);
          continue;
        }
        if (!alreadySaved && mode()!=='read') buttons.createEl('button',{text:outdated?'Review inline':'Review'}).onclick = () => void exclusive(async task => {
          const chatId=chat?.id();
          const pass=reviewPass(current.map(entry=>entry.id),item.id);
          let first=true;
          for (const id of pass) {
            const allowed=()=>gate.owns(task) && !disposed && !doc.hidden && app.vault.getName()===vaultName &&
              chat?.id()===chatId && mode()!=='read' && (first ? root.isConnected : !render);
            if (!allowed()) return;
            if (app.loadLocalStorage('glovebox.saved.'+id)) continue;
            const label=first?'Opening review…':'Opening next review…';
            progress(task,label,true);
            let notice:Notice|undefined;
            const hide=()=>{ if (!gate.owns(task)) notice?.hide(); };
            doc.defaultView?.addEventListener('glovebox-review-progress',hide);
            const timer=window.setTimeout(()=>{
              if (!first && gate.owns(task)) notice=new Notice(label+' Open Vault reviews to pause.',0);
            },350);
            let next=item;
            let data:PendingItem;
            try {
              if (first) data=await get(id);
              else {
                // Fetch together. Staleness badges and note hashing belong to the list UI.
                const [fresh,payload]=await Promise.all([client.rpc<PendingSummary[]>('review.list',{vaultName}),get(id)]);
                if (!allowed() || liveReviews(app).length) return;
                const candidate=splitReviews(fresh).current.find(entry=>entry.id===id);
                if (!candidate || app.loadLocalStorage('glovebox.revision.'+id)) continue;
                next=candidate;
                data=payload;
              }
            } catch (error) {
              if (!first && error instanceof Error && /no longer pending/.test(error.message)) continue;
              throw error;
            } finally {
              doc.defaultView?.removeEventListener('glovebox-review-progress',hide);
              window.clearTimeout(timer);
              notice?.hide();
            }
            if (!allowed()) return;
            progress(task,'Reviewing '+next.path+' · use Open edit to return to an inline review');
            if (first) modal.close();
            if (!await reviewOne(task,next,data,chatId)) return;
            first=false;
          }
        });
        if (mode()==='read') continue;
        const discard = buttons.createEl('button',{text:alreadySaved ? 'Clear' : 'Discard'});
        discard.onclick = () => {
          if (mode()==='read') return;
          if (discard.textContent === 'Discard') { discard.textContent = 'Confirm'; discard.addClass('mod-warning'); return; }
          void exclusive(async () => {
            await remove(item.id);
            app.saveLocalStorage('glovebox.saved.' + item.id, null);
            selected.delete(item.id);
            update();
          });
        };
      }
      syncProgress();
      rows.scrollTop = previous;
    };
    close = () => modal.close();
    modal.onClose = () => { doc.defaultView?.removeEventListener('glovebox-review-progress',syncProgress); close = undefined; render = undefined; };
    modal.open();
    render();
    refresh();
  };
  button.onclick = open;
  const unsubscribe = client.onConnectionChange(state => { if (state === 'connected') { attempts=0; refresh(); } });
  doc?.defaultView?.addEventListener?.('glovebox-review-progress',resume);
  doc?.defaultView?.addEventListener?.('glovebox-vault-mode',modeChanged);
  doc?.defaultView?.addEventListener?.('glovebox-revision-state',changed);
  doc?.addEventListener('visibilitychange',refresh);
  doc?.defaultView?.addEventListener?.('glovebox-reviews',refresh);
  refresh();
  return () => {
    disposed = true;
    if (retry!==undefined) window.clearTimeout(retry);
    close?.();
    unwatch();
    unsubscribe();
    doc?.defaultView?.removeEventListener?.('glovebox-review-progress',resume);
    doc?.defaultView?.removeEventListener?.('glovebox-vault-mode',modeChanged);
    doc?.defaultView?.removeEventListener?.('glovebox-revision-state',changed);
    doc?.removeEventListener('visibilitychange', refresh);
    doc?.defaultView?.removeEventListener?.('glovebox-reviews', refresh);
    button.remove();
  };
}
