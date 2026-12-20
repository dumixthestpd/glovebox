import { type App, Modal } from 'obsidian';

export type VaultMode = 'read' | 'write' | 'full';
export type VaultPermission = () => VaultMode;

const controls = new WeakMap<object,{mode:VaultMode}>();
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
  const control:{mode:VaultMode} = {mode:'write'};
  controls.set(owner,control);
  const button = row.createEl('button',{cls:'glovebox-vault-access',text:'Vault · Write',attr:{type:'button','aria-label':'Vault access for this chat'}});
  let modal:Modal|undefined;
  const set = (mode:VaultMode) => {
    control.mode=mode;
    button.textContent='Vault · '+mode[0].toUpperCase()+mode.slice(1);
    button.toggleClass?.('mod-warning',mode==='full');
    modal?.close();
    modal=undefined;
  };
  button.onclick=()=>{
    const dialog=modal=new Modal(app);
    dialog.setTitle('Vault access · ' + app.vault.getName());
    const root=dialog.contentEl;
    root.createEl('p',{text:'This chat only. Mac access and installation approvals stay separate. Saved proposals still need review.'});
    if (running()) root.createEl('p',{text:'You can lower access now. Wait for this turn to finish before increasing it. Queued changes still require review.'});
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
    reset:()=>set('write'),
    dispose:()=>{set('write');controls.delete(owner);button.remove();},
  };
}
