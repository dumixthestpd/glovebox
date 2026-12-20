import { Menu, setIcon } from 'obsidian';

export function compactComposer(row:HTMLElement,tray:HTMLElement) {
  if (!tray.parentElement || !row.classList.contains('glovebox-voice-row')) return ()=>{};
  const head=tray.parentElement.createDiv({cls:'glovebox-composer-head'});
  tray.before(head);
  head.append(tray,row);
  const more=row.createEl('button',{cls:'glovebox-more',attr:{type:'button','aria-label':'More actions','aria-haspopup':'menu'}});
  setIcon(more,'ellipsis');
  let menu:Menu|undefined;
  more.onclick=()=>{
    menu?.hide();
    menu=new Menu();
    const entry=(selector:string,icon:string,title?:string)=>{
      const target=row.querySelector<HTMLButtonElement>(selector);
      if (!target || target.hidden) return;
      menu!.addItem(item=>item.setTitle(title ?? (target.textContent ?? '').trim()).setIcon(icon)
        .setDisabled(target.disabled).onClick(()=>target.click()));
    };
    entry('.glovebox-reviews','list-checks','Vault reviews');
    entry('.glovebox-last-clip','audio-lines','Latest recording');
    menu.addSeparator();
    entry('.pocket-codex-host-choice','folder-open');
    entry('.glovebox-vault-access','shield');
    entry('.pocket-codex-access-toggle','lock',row.querySelector('.pocket-codex-access-toggle')?.getAttribute('aria-pressed')==='true' ?
      'Return to workspace permissions' : 'Unlock full Mac access');
    entry('.pocket-codex-access-extend','timer-reset','Extend access');
    entry('.pocket-codex-access-time-button','clock','Change access time');
    const box=more.getBoundingClientRect();
    menu.showAtPosition({x:box.left,y:Math.max(12,box.top-330)},row.ownerDocument);
  };
  return ()=>{menu?.hide();more.onclick=null;};
}
