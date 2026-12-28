import { type App, Modal } from 'obsidian';

export type VaultMode = 'read' | 'write' | 'full';
export type VaultPermission = () => VaultMode;

type ChatControl = {mode:VaultMode;grant?:string;askBeforeAdding?:boolean};
const controls = new WeakMap<object,ChatControl>();
export function askBeforeAdding(owner:object) { return controls.get(owner)?.askBeforeAdding===true; }
export function toggleContentQuestions(owner:object) {
  const control=controls.get(owner);
  if (control) control.askBeforeAdding=!control.askBeforeAdding;
}
// Intentionally memory-only. Re-enabling Full, changing chats or reloading cannot revive old grants.
export function vaultGrant(owner:object) { return controls.get(owner)?.grant; }
export function vaultMode(owner:object) { return controls.get(owner)?.mode ?? 'write'; }

export function bindVaultAccess(owner:object,runtime:object) {
  const control = controls.get(owner);
  if (control) controls.set(runtime,control);
}

const options = [
  ['read','Read','Find and read files. Block edits, new files, moves and trash.'],
  ['write','Write','Review each change before saving, including moves and trash.'],
  ['full','Full','Automatically save edits, create files and folders, move files and send files to Vault trash. Sync may propagate changes to other devices.'],
] as const;

export function mountVaultAccess(app:App,row:HTMLElement,owner:object,running:()=>boolean) {
  const control:ChatControl = {mode:'write'};
  controls.set(owner,control);
  const button = row.createEl('button',{cls:'glovebox-vault-access',text:'Vault · Write',attr:{type:'button','aria-label':'Vault access for this chat'}});
  let modal:Modal|undefined;
  const set = (mode:VaultMode) => {
    control.grant=mode==='full' ? crypto.randomUUID() : undefined;
    control.mode=mode;
    row.ownerDocument?.defaultView?.dispatchEvent(new Event('glovebox-vault-mode'));
    button.textContent='Vault · '+mode[0].toUpperCase()+mode.slice(1);
    button.toggleClass?.('mod-warning',mode==='full');
    modal?.close();
    modal=undefined;
  };
  button.onclick=()=>{
    const dialog=modal=new Modal(app);
    dialog.setTitle('Vault access · ' + app.vault.getName());
    const root=dialog.contentEl;
    root.createEl('p',{text:'This chat only. Mac access and installation approvals stay separate. Full also syncs new changes on reconnect while this grant stays active. Older drafts stay manual.'});
    if (running()) root.createEl('p',{text:'You can lower access now. Wait for this turn to finish before increasing it. Lowering access cancels automatic sync for outstanding changes.'});
    const higher = (mode:VaultMode) => options.findIndex(row=>row[0]===mode) > options.findIndex(row=>row[0]===control.mode);
    for (const [mode,name,description] of options) {
      const line=root.createDiv({cls:'glovebox-review-entry'});
      const info=line.createDiv();
      info.createEl('strong',{text:name});
      info.createEl('small',{text:description});
      const current=control.mode===mode;
      const action=line.createEl('button',{text:current?'Selected':'Use '+name,cls:mode==='full'?'mod-warning':''});
      action.disabled=current || (running() && higher(mode));
      action.onclick=()=>{ if (!running() || !higher(mode)) set(mode); };
    }
    dialog.open();
  };
  return {
    reset:()=>{control.askBeforeAdding=false;set('write');},
    dispose:()=>{set('write');controls.delete(owner);button.remove();},
  };
}
