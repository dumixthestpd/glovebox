import { Menu, setIcon } from 'obsidian';

import { askBeforeAdding, toggleContentQuestions } from './VaultAccess';

type Bounds = Pick<DOMRect,'top'|'bottom'|'left'|'right'>;

export function menuPlacement(button:Omit<Bounds,'left'>, width:number, height:number, pane:Bounds) {
  const gap=6, inset=8;
  const above=button.top-gap-pane.top-inset;
  const below=pane.bottom-inset-button.bottom-gap;
  const up=above>=height || above>=below;
  const maxHeight=Math.max(1,up?above:below);
  const maxWidth=Math.max(1,pane.right-pane.left-2*inset);
  const x=Math.max(pane.left+inset,Math.min(button.right,pane.right-inset)-Math.min(maxWidth,width));
  const y=up ? button.top-gap-Math.min(height,maxHeight) : button.bottom+gap;
  return {x,y,maxHeight,maxWidth};
}

function anchorMenu(menu:Menu, button:HTMLElement, label:HTMLElement) {
  const doc=button.ownerDocument;
  const win=doc.defaultView;
  const box=button.getBoundingClientRect();
  menu.showAtPosition({x:box.right,y:box.top,left:true},doc);
  if (!win) return;
  const viewport=win.visualViewport;
  const pane=button.closest<HTMLElement>('.workspace-leaf') ?? doc.documentElement;
  const position=()=>{
    const panel=label.closest<HTMLElement>('.menu');
    if (!panel || !panel.isConnected) return;
    const b=button.getBoundingClientRect();
    const p=pane.getBoundingClientRect();
    const top=viewport?.offsetTop ?? 0, left=viewport?.offsetLeft ?? 0;
    const bounds={top:Math.max(top,p.top),left:Math.max(left,p.left),
      bottom:Math.min(top+(viewport?.height ?? win.innerHeight),p.bottom),
      right:Math.min(left+(viewport?.width ?? win.innerWidth),p.right)};
    const placement=menuPlacement(b,panel.offsetWidth,panel.scrollHeight+panel.offsetHeight-panel.clientHeight,bounds);
    panel.setCssProps({left:placement.x+'px',top:placement.y+'px',right:'auto',bottom:'auto',
      'max-height':placement.maxHeight+'px','max-width':placement.maxWidth+'px','overflow-y':'auto'});
  };
  position();
  const frame=win.requestAnimationFrame(position);
  const observer=new ResizeObserver(position);
  observer.observe(button);
  observer.observe(pane);
  if (label.parentElement) observer.observe(label.parentElement);
  viewport?.addEventListener('resize',position);
  viewport?.addEventListener('scroll',position);
  menu.onHide(()=>{
    win.cancelAnimationFrame(frame);
    observer.disconnect();
    viewport?.removeEventListener('resize',position);
    viewport?.removeEventListener('scroll',position);
  });
}

export function compactComposer(row:HTMLElement,tray:HTMLElement,owner?:object) {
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
    // A title node identifies only this menu, even when another pane has a menu open.
    const fragment=row.ownerDocument.defaultView?.createFragment() ?? createFragment();
    const label=fragment.createSpan();
    const entry=(selector:string,icon:string,title?:string)=>{
      const target=row.querySelector<HTMLButtonElement>(selector);
      if (!target || target.hidden) return;
      const text=title ?? (target.textContent ?? '').trim();
      const first=!label.textContent;
      if (first) label.textContent=text;
      menu!.addItem(item=>item.setTitle(first?fragment:text).setIcon(icon)
        .setDisabled(target.disabled).onClick(()=>target.click()));
    };
    entry('.glovebox-reviews','list-checks','Vault reviews');
    entry('.glovebox-last-clip','audio-lines','Latest recording');
    if (owner) menu.addItem(item=>item.setTitle('Ask before adding').setIcon('message-circle-question')
      .setChecked(askBeforeAdding(owner)).onClick(()=>toggleContentQuestions(owner)));
    menu.addSeparator();
    entry('.pocket-codex-host-choice','folder-open');
    entry('.glovebox-vault-access','shield');
    entry('.pocket-codex-access-toggle','lock',row.querySelector('.pocket-codex-access-toggle')?.getAttribute('aria-pressed')==='true' ?
      'Return to workspace permissions' : 'Unlock full Mac access');
    entry('.pocket-codex-access-extend','timer-reset','Extend access');
    entry('.pocket-codex-access-time-button','clock','Change access time');
    anchorMenu(menu,more,label);
  };
  return ()=>{menu?.hide();more.onclick=null;};
}
