import { type App, Modal, Notice } from 'obsidian';

import { liveReviews, watchReviews } from '../features/chat/LiveReviews';
import { checkDelivery, visible, writeAttachment } from './attachment';
import { MobileVault } from './MobileVault';
import { deferReviewKey, type PendingItem, type PendingSummary } from './pendingTypes';
import { getRemoteClient } from './registration';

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

export function mountPendingReviews(app: App, row: HTMLElement) {
  const doc = row.ownerDocument;
  const client = getRemoteClient();
  const vaultName = app.vault.getName();
  const button = row.createEl('button', {text:'Review', attr:{type:'button','aria-label':'Pending Vault reviews'}});
  let disposed = false;
  let request = 0;
  let queued = 0;
  let reviewingSaved = false;
  const count = () => {
    const live = liveReviews(app).length;
    const total = live + queued - (reviewingSaved && live && queued ? 1 : 0);
    button.textContent = total ? 'Review ' + total : 'Review';
  };
  const unwatch = watchReviews(app,count);
  count();
  const list = async () => {
    const key = ++request;
    const items = await client.rpc<PendingSummary[]>('review.list', {vaultName});
    if (!disposed && key === request) { queued = items.length; count(); }
    return items;
  };
  const refresh = () => {
    if (!disposed && client.getState() === 'connected' && !doc?.hidden) {
      void list().catch(() => undefined);
    }
  };
  const get = (id:string) => client.rpc<PendingItem>('review.get',{vaultName,id});
  const remove = async (id:string) => {
    await client.rpc('review.remove',{vaultName,id});
    doc.defaultView?.dispatchEvent(new Event('glovebox-reviews'));
  };
  const exclusive = async (run: () => Promise<void>) => {
    if (busy.has(app)) { new Notice('Finish the current review first.'); return; }
    busy.add(app);
    try { await run(); } catch (error) { message(error); }
    finally { busy.delete(app); count(); }
  };

  const open = async () => {
    const items = await list();
    if (disposed) return;
    const modal = new Modal(app);
    modal.setTitle('Pending reviews · ' + vaultName);
    const root = modal.contentEl;
    root.addClass('glovebox-review-queue');
    const label = root.createEl('label');
    const toggle = label.createEl('input',{type:'checkbox'});
    toggle.checked = app.loadLocalStorage(deferReviewKey) === true;
    toggle.onchange = () => app.saveLocalStorage(deferReviewKey, toggle.checked);
    label.createSpan({text:' Queue proposals from future messages for later review'});
    root.createEl('p',{text:'Proposals stay on this Mac until saved or discarded. Each existing file is checked again before review.'});
    if (!items.length) root.createEl('p',{text:'No pending changes.'});
    const selected = new Map<string, PendingSummary>();
    const preview = root.createEl('button',{text:'Preview selected', cls:'mod-cta'});
    preview.disabled = true;
    preview.hidden = !items.some(item => item.batch);
    preview.onclick = () => void exclusive(async () => {
      const group = [...selected.values()];
      if (!group.length) return;
      const batch = new Modal(app);
      batch.setTitle('Review new files · ' + vaultName);
      batch.contentEl.addClass('glovebox-review-queue');
      const files: (PendingSummary & ReturnType<typeof batchText>)[] = [];
      for (const summary of group) {
        const file = batchText(await get(summary.id), summary.path);
        files.push({ ...file, ...summary });
        batch.contentEl.createEl('h4',{text:summary.path});
        batch.contentEl.createEl('pre',{text:file.text});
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
            await writeAttachment(app.vault,file.path,file.bytes);
            saved++;
            await remove(file.id);
          }
        } finally {
          batch.close();
          new Notice('Saved ' + saved + ' of ' + files.length + (saved === files.length ? ' files.' : ' files. Check the Vault before retrying.'));
          refresh();
        }
      });
      modal.close();
      batch.open();
    });
    for (const item of items) {
      const line = root.createDiv({cls:'glovebox-review-entry'});
      if (item.batch) {
        const check = line.createEl('input',{type:'checkbox',attr:{'aria-label':'Select ' + item.path}});
        check.onchange = () => {
          if (check.checked) selected.set(item.id,item);
          else selected.delete(item.id);
          preview.disabled = !selected.size;
          preview.textContent = 'Preview selected (' + selected.size + ')';
        };
      }
      const name = line.createDiv();
      name.createEl('strong',{text:item.path});
      name.createEl('small',{text:(item.uncertain ? 'Check previous save · ' : '') + item.action + ' · ' + new Date(item.created).toLocaleString()});
      line.createEl('button',{text:'Review'}).onclick = () => void exclusive(async () => {
        const data = await get(item.id);
        if (!line.isConnected || app.vault.getName() !== vaultName) return;
        const receipt = 'glovebox.saved.' + item.id;
        if (app.loadLocalStorage(receipt) === true) {
          throw new Error('Already saved on this device. Check the Vault and discard the proposal.');
        }
        modal.close();
        reviewingSaved = true;
        const result = await new MobileVault(app).reviewPending(data).finally(()=>{ reviewingSaved = false; });
        if (result.status === 'applied' || result.status === 'exists') {
          app.saveLocalStorage(receipt, true);
          await remove(item.id);
          app.saveLocalStorage(receipt, null);
        }
        else if (result.error) throw new Error(result.error);
        else new Notice('Proposal kept for later review.');
      });
      const discard = line.createEl('button',{text:'Discard'});
      discard.onclick = () => {
        if (discard.textContent === 'Discard') { discard.textContent = 'Confirm discard'; return; }
        void exclusive(async () => {
          await remove(item.id);
          app.saveLocalStorage('glovebox.saved.' + item.id, null);
          selected.delete(item.id);
          preview.disabled = !selected.size;
          line.remove();
        });
      };
    }
    modal.open();
  };
  button.onclick = () => {
    const edits = liveReviews(app);
    if (!edits.length) { void exclusive(open); return; }
    const modal = new Modal(app);
    modal.setTitle('Waiting for you · ' + vaultName);
    const root = modal.contentEl;
    root.addClass('glovebox-review-queue');
    for (const edit of edits) {
      const line = root.createDiv({cls:'glovebox-review-entry'});
      line.createDiv({text:edit.path});
      line.createEl('button',{text:'Open edit',cls:'mod-cta'}).onclick = () => {
        modal.close();
        void edit.reveal().catch(message);
      };
    }
    if (!busy.has(app)) {
      root.createEl('button',{text:'Saved for later'}).onclick = () => {
        modal.close();
        void exclusive(open);
      };
    }
    modal.open();
  };
  const unsubscribe = client.onConnectionChange(state => { if (state === 'connected') refresh(); });
  doc?.addEventListener('visibilitychange',refresh);
  doc?.defaultView?.addEventListener?.('glovebox-reviews',refresh);
  refresh();
  return () => {
    disposed = true;
    unwatch();
    unsubscribe();
    doc?.removeEventListener('visibilitychange', refresh);
    doc?.defaultView?.removeEventListener?.('glovebox-reviews', refresh);
    button.remove();
  };
}
