import { type App, Modal, Notice, setIcon } from 'obsidian';

import { liveReviews, watchReviews } from '../features/chat/LiveReviews';
import { revisionInstructions, revisionIntro } from '../utils/reviewQuote';
import { checkDelivery, visible, writeAttachment } from './attachment';
import { MobileVault } from './MobileVault';
import { deferReviewKey, type PendingItem, type PendingSummary, revisionContext } from './pendingTypes';
import { getRemoteClient } from './registration';
import { splitReviews, staleGroups } from './ReviewQueue';
import type { VaultPermission } from './VaultAccess';

const busy = new WeakSet<App>();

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
  chat?: { id:()=>string | null | undefined; send:(content:string,id:string)=>boolean }) {
  const doc = row.ownerDocument;
  const client = getRemoteClient();
  const vaultName = app.vault.getName();
  const button = row.createEl('button', {cls:'glovebox-reviews', attr:{type:'button','aria-label':'Pending Vault reviews'}});
  setIcon(button,'list-checks');
  const badge=button.createSpan();
  let stale=new Set<string>();
  const groups=()=>splitReviews(queued,new Set(liveReviews(app).flatMap(edit=>edit.pendingId?[edit.pendingId]:[])));
  let disposed = false;
  let request = 0;
  let queued: PendingSummary[] = [];
  let render: (()=>void) | undefined;
  let close: (()=>void) | undefined;
  let status = 'Loading saved proposals…';
  const count = () => {
    const live = liveReviews(app).length;
    const total = live + groups().current.length;
    badge.textContent = total ? String(total) : '';
    button.classList.toggle('is-empty',!total);
  };
  const changed = () => { count(); render?.(); };
  const unwatch = watchReviews(app,changed);
  count();
  const list = async () => {
    const key = ++request;
    const items = await client.rpc<PendingSummary[]>('review.list', {vaultName});
    if (disposed || key!==request) return items;
    const checked=await staleGroups(app,items);
    if (!disposed && key === request) {
      const redraw = status || JSON.stringify(items) !== JSON.stringify(queued) ||
        checked.size!==stale.size || [...checked].some(group=>!stale.has(group));
      stale=checked;
      queued = items;
      status = '';
      if (redraw) changed();
    }
    return items;
  };
  const refresh = () => {
    if (disposed || doc?.hidden || (!render && client.getState() !== 'connected')) return;
    void list().catch(() => {
      if (disposed) return;
      status = 'Could not refresh saved proposals. Check the Mac connection.';
      changed();
    });
  };
  const get = (id:string) => client.rpc<PendingItem>('review.get',{vaultName,id});
  const remove = async (id:string,applied=false) => {
    await client.rpc('review.remove',{vaultName,id,applied});
    ++request;
    app.saveLocalStorage('glovebox.revision.' + id, null);
    queued = queued.filter(item => item.id !== id);
    changed();
    doc.defaultView?.dispatchEvent(new Event('glovebox-reviews'));
  };
  const exclusive = async (run: () => Promise<void>) => {
    if (busy.has(app)) { new Notice('Finish the current review first.'); return; }
    busy.add(app);
    try { await run(); } catch (error) { message(error); }
    finally { busy.delete(app); count(); }
  };

  const open = () => {
    if (disposed || render) return;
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
    actions.createEl('button',{text:'Refresh'}).onclick = refresh;
    let expanded=false;
    const history=actions.createEl('button',{text:'Earlier versions'});
    history.onclick=()=>{expanded=!expanded;render?.();};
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
      const {current,earlier}=groups();
      history.hidden=!earlier.length;
      history.textContent=(expanded?'Hide earlier drafts':'Earlier drafts')+' ('+earlier.length+')';
      const items=expanded ? [...current,...earlier] : current;
      const edits = liveReviews(app);
      const previous = rows.scrollTop;
      rows.empty();
      summary.textContent = status || (edits.length || current.length
        ? edits.length + ' live · ' + current.length + ' pending' : 'No pending changes.');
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
          outdated ? 'Source changed' : prior ? 'Earlier version' : revised ? 'Revision requested' :
          item.revisionGroup && earlier.some(old=>old.revisionGroup===item.revisionGroup) ? 'Latest version' : '';
        const title=name.createEl('strong',{text:item.path.split('/').pop()});
        title.title=item.path;
        const action=item.action==='mkdir'?'Create folder':item.action==='deliver'?'Add file':item.action==='replace'?'Edit':item.action;
        name.createEl('small',{text:[state,action,new Date(item.created).toLocaleString()].filter(Boolean).join(' · ')});
        if (item.path.includes('/')) name.createEl('small',{text:item.path.slice(0,item.path.lastIndexOf('/'))});
        const buttons = line.createSpan({cls:'pocket-codex-review-buttons'});
        if (outdated) buttons.createEl('button',{text:'View draft'}).onclick=()=>void exclusive(async()=>{
          const data=await get(item.id);
          if (!line.isConnected || typeof data.payload.after!=='string') return;
          const old=line.querySelector('pre');
          if (old) old.remove();
          else line.createEl('pre',{text:data.payload.after});
        });
        if (!alreadySaved && mode()!=='read') buttons.createEl('button',{text:outdated?'Resolve in chat':'Review'}).onclick = () => void exclusive(async () => {
          if (mode()==='read') throw new Error('Switch to Write to review saved proposals.');
          const chatId = chat?.id();
          const data = await get(item.id);
          if (!line.isConnected || app.vault.getName() !== vaultName) return;
          const receipt = 'glovebox.saved.' + item.id;
          if (app.loadLocalStorage(receipt) === true) {
            throw new Error('Already saved on this device. Check the Vault and discard the proposal.');
          }
          modal.close();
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
            return chat.send([
              revisionIntro, revisionInstructions,
              context, 'My feedback:', feedback,
            ].join('\n'),item.id);
          });
          if (outdated && revise) {
            revise('Resolve this conflict now. Read the current note, preserve newer edits and submit a fresh proposal. If the changes overlap ambiguously ask me before replacing them.',String(data.payload.after ?? ''));
            return;
          }
          const result = await new MobileVault(app).reviewPending(data,item.id,mode,revise);
          if (result.status === 'discard') { await remove(item.id); return; }
          if (result.status === 'revise') {
            app.saveLocalStorage('glovebox.revision.' + item.id, true);
            new Notice('Revision requested. The replacement will retire this draft.');
            return;
          }
          if (result.status === 'applied' || result.status === 'exists') {
            if (item.revisionGroup) stale.add(item.revisionGroup);
            app.saveLocalStorage(receipt, true);
            await remove(item.id,true);
            app.saveLocalStorage(receipt, null);
          }
          else if (result.error) throw new Error(result.error);
          else new Notice('Proposal kept for later review.');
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
      rows.scrollTop = previous;
    };
    close = () => modal.close();
    modal.onClose = () => { close = undefined; render = undefined; };
    modal.open();
    render();
    refresh();
  };
  button.onclick = open;
  const unsubscribe = client.onConnectionChange(state => { if (state === 'connected') refresh(); });
  doc?.addEventListener('visibilitychange',refresh);
  doc?.defaultView?.addEventListener?.('glovebox-reviews',refresh);
  refresh();
  return () => {
    disposed = true;
    close?.();
    unwatch();
    unsubscribe();
    doc?.removeEventListener('visibilitychange', refresh);
    doc?.defaultView?.removeEventListener?.('glovebox-reviews', refresh);
    button.remove();
  };
}
