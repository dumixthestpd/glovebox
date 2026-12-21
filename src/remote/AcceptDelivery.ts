import type { App } from 'obsidian';

import { checkDelivery, extension, maxDelivery, sameBytes, simpleFilename, visible, writeAttachment } from './attachment';
import type { PendingItem } from './pendingTypes';

export async function deliveryTarget(app:App, path:string) {
  if (!visible(path)) throw new Error('Invalid destination.');
  const filename = path.split('/').pop();
  if (!simpleFilename(filename)) throw new Error('Invalid filename.');
  const folder = path.includes('/') ? path.slice(0,path.lastIndexOf('/')) : '';
  if (folder && !app.vault.getFolderByPath(folder)) throw new Error('Destination folder unavailable.');
  const target = folder ? path : await app.fileManager.getAvailablePathForAttachment(filename,app.workspace.getActiveFile()?.path);
  if (!visible(target) || extension(target)!==extension(filename)) throw new Error('Invalid destination.');
  return target;
}

export async function acceptDelivery(app:App, path:string, target:string, item:PendingItem, allowed:()=>boolean, beforeWrite?:()=>void) {
  const {action,filename,folder,base64} = item.payload;
  if ((item.uncertain && !folder) || item.feedback || action!=='deliver' || !simpleFilename(filename) ||
      (folder!==undefined && (typeof folder!=='string' || !visible(folder))) ||
      (folder ? folder+'/'+filename : filename)!==path ||
      typeof base64!=='string' || base64.length > Math.ceil(maxDelivery / 3)*4) {
    throw new Error('This file needs review.');
  }
  const bytes = Uint8Array.from(atob(base64), c=>c.charCodeAt(0));
  checkDelivery(filename,bytes);
  if (!allowed() || await deliveryTarget(app,path)!==target || !allowed()) {
    throw new Error('Access or destination changed. Check the file in Vault reviews.');
  }
  const existing = app.vault.getAbstractFileByPath(target);
  if (existing) {
    const file = folder && app.vault.getFileByPath(target);
    if (!file || file !== existing || file.stat.size !== bytes.length) {
      throw new Error('Destination already occupied. Nothing was overwritten.');
    }
    const modified = file.stat.mtime;
    const saved = await app.vault.readBinary(file);
    if (!allowed() || file.path !== target || app.vault.getFileByPath(target) !== file ||
        file.stat.mtime !== modified || !sameBytes(saved,bytes)) {
      throw new Error('Cannot confirm an identical copy. Nothing was overwritten.');
    }
    return 'already_saved';
  }
  beforeWrite?.();
  try {
    await writeAttachment(app.vault,target,bytes);
    return 'applied';
  } catch {
    return 'save_unconfirmed';
  }
}
