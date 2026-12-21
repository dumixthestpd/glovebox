import { diffLines } from 'diff';

type Hunk = { line:number; draftLine:number; old:string; next:string; start:number; end:number };

// Keep byte-equivalent line endings when combining independent changes.
export function textChanges(current:string, draft:string) {
  const changes=diffLines(current,draft,{timeout:120,maxEditLength:1800});
  const hunks:Hunk[]=[];
  let line=1, draftLine=1, start=0;
  const count=(s:string)=>s.split('\n').length-1;
  if (!changes) {
    // A radically rewritten document can exceed the diff budget. Trim only
    // identical complete lines, keeping the middle as a single explicit choice.
    const a=current.split('\n'), b=draft.split('\n');
    let prefix=0, suffix=0;
    while(prefix+1<Math.min(a.length,b.length) && a[prefix]===b[prefix]) prefix++;
    while(suffix+prefix+1<Math.min(a.length,b.length) && a[a.length-1-suffix]===b[b.length-1-suffix]) suffix++;
    start=a.slice(0,prefix).join('\n').length+(prefix?1:0);
    const tail=suffix?a.slice(-suffix).join('\n').length:0;
    hunks.push({line:prefix+1,draftLine:prefix+1,start,end:current.length-tail,
      old:current.slice(start,current.length-tail),next:draft.slice(start,draft.length-tail)});
  } else {
    let active:Hunk|undefined;
    for (const part of changes) {
      if (!part.added && !part.removed) active=undefined;
      else {
        if (!active) {
          active={line,draftLine,start,end:start,old:'',next:''};
          hunks.push(active);
        }
        if (part.added) active.next+=part.value;
        else { active.old+=part.value; active.end+=part.value.length; }
      }
      const lines=count(part.value);
      if (!part.added) {line+=lines;start+=part.value.length;}
      if (!part.removed) draftLine+=lines;
    }
  }
  return {hunks,merge(this:void,keep:Set<number>) {
    const pieces:string[]=[];
    let offset=0;
    hunks.forEach((h,i)=>{
      pieces.push(current.slice(offset,h.start),keep.has(i)?h.old:h.next);
      offset=h.end;
    });
    return pieces.join('')+current.slice(offset);
  }};
}

export function showTextChanges(root:HTMLElement,current:string,draft:string,changed:boolean) {
  const {hunks,merge}=textChanges(current,draft);
  const keep=new Set<number>();
  const panel=root.createDiv({cls:'glovebox-text-changes'});
  if (!hunks.length) { panel.createEl('p',{text:'Already identical'}); return ()=>current; }
  panel.createEl('small',{text:changed
    ? 'The file changed after the agent read it. Compare this device with the draft before saving.'
    : 'Choose which changes to save. Unchanged sections are collapsed.'});
  const nav=panel.createDiv({cls:'glovebox-change-nav'});
  const prev=nav.createEl('button',{text:'Previous'});
  const label=nav.createEl('strong');
  const next=nav.createEl('button',{text:'Next'});
  const toggle=nav.createEl('button');
  const summary=panel.createEl('small');
  const body=panel.createDiv({cls:'glovebox-change-body'});
  let index=0;
  const render=()=>{
    const h=hunks[index];
    label.textContent=(index+1)+' / '+hunks.length;
    prev.disabled=index===0;
    next.disabled=index===hunks.length-1;
    toggle.textContent=keep.has(index)?'Use draft here':'Keep current here';
    summary.textContent=(hunks.length-keep.size)+' of '+hunks.length+' selected · '+(keep.has(index)?'Keeping current':'Using draft');
    body.empty();
    const block=(title:string,value:string,cls:string)=>{
      const section=body.createDiv({cls});
      section.createEl('strong',{text:title});
      const pre=section.createEl('pre');
      let offset=0;
      const more=section.createEl('button',{text:'Show more'});
      const append=()=>{
        pre.textContent+=value.slice(offset,offset+12000);
        offset+=12000;
        more.hidden=offset>=value.length;
      };
      more.onclick=append;
      append();
    };
    const before=current.slice(Math.max(0,h.start-200),h.start).trimEnd().split('\n').pop();
    const after=current.slice(h.end,h.end+200).split('\n',1)[0];
    if (before) body.createEl('small',{text:'… '+before});
    if (h.old) block('− Current · line '+h.line,h.old,'glovebox-change-old');
    if (h.next) block('+ Draft · line '+h.draftLine,h.next,'glovebox-change-new');
    if (after) body.createEl('small',{text:after+' …'});
    body.scrollTop=0;
  };
  prev.onclick=()=>{index--;render();};
  next.onclick=()=>{index++;render();};
  toggle.onclick=()=>{if (keep.has(index)) keep.delete(index);else keep.add(index);render();};
  render();
  return ()=>merge(keep);
}
