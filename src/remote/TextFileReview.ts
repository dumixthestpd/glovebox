import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { diff, getChunks, goToNextChunk, goToPreviousChunk, unifiedMergeView } from '@codemirror/merge';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap, lineNumbers } from '@codemirror/view';
import type { App, MarkdownView } from 'obsidian';

import { registerReview } from '../features/chat/LiveReviews';
import { svgPreview } from './SvgPreview';

export const editorText=(s:string)=>s.replace(/\r\n/g,'\n');

export function textEdits(before:string,after:string) {
  return diff(before,after,{scanLimit:1500,timeout:150}).map(c=>({
    from:c.fromA,to:c.toA,text:after.slice(c.fromB,c.toB),
  }));
}

// CodeMirror positions use LF offsets. Splice only changed ranges into the
// original so unrelated lines keep their exact CRLF or LF separators.
export function mergeLineEndings(source:string,value:string) {
  if (!source.includes('\r\n')) return value;
  const normalized=editorText(source);
  let raw=0,pos=0;
  const advance=(end:number)=>{
    while (pos<end) {
      if (source[raw]==='\r' && source[raw+1]==='\n') raw++;
      raw++;pos++;
    }
    return raw;
  };
  const parts:string[]=[];
  const newline=source.indexOf('\n')===source.indexOf('\r\n')+1?'\r\n':'\n';
  for (const edit of textEdits(normalized,value)) {
    const start=raw;
    parts.push(source.slice(start,advance(edit.from)),edit.text.replace(/\n/g,newline));
    advance(edit.to);
  }
  return parts.join('')+source.slice(raw);
}

// Mount the isolated merge editor over the existing source pane. The real
// editor stays untouched until Save and receives one undoable transaction.
export class TextReviewPane {
  contentEl!:HTMLElement;
  private unregister?:()=>void;
  private closed=false;
  private watch?:number;
  constructor(private app:App, private view:MarkdownView, private path:string, private id?:string){}
  onOpen():void {}
  onClose():void {}
  setTitle(title:string) { this.contentEl.setAttribute('aria-label',title); }
  selectedPassage():undefined {return undefined;}
  open() {
    this.contentEl=this.view.contentEl.createDiv({cls:'pocket-codex-merge-pane'});
    const reveal=async()=>{await this.app.workspace.revealLeaf(this.view.leaf);};
    this.unregister=registerReview(this.app,{path:this.path,pendingId:this.id,reveal});
    this.watch=window.setInterval(()=>{
      if (!this.contentEl.isConnected || this.view.file?.path!==this.path) this.close();
    },500);
    this.onOpen();
    void reveal().catch(()=>this.close());
  }
  close(){
    if (this.closed) return;
    this.closed=true;
    window.clearInterval(this.watch);
    this.unregister?.();
    this.contentEl?.remove();
    this.onClose();
  }
}

export function showTextChanges(root:HTMLElement,current:string,draft:string,changed:boolean,svg=false) {
  const nav=root.createDiv({cls:'pocket-codex-merge-nav'});
  const label=nav.createEl('small');
  const previous=nav.createEl('button',{text:'Previous'});
  const next=nav.createEl('button',{text:'Next'});
  const original=editorText(current);
  const proposed=editorText(draft);
  const editor=root.createDiv({cls:'pocket-codex-merge-editor'});
  const view=new EditorView({
    parent:editor,
    state:EditorState.create({doc:proposed,extensions:[
      lineNumbers(), EditorView.lineWrapping, history(), keymap.of([...historyKeymap,...defaultKeymap]),
      EditorView.contentAttributes.of({'aria-label':'Proposed changes'}),
      unifiedMergeView({
        original, collapseUnchanged:{margin:3,minSize:5},
        diffConfig:{scanLimit:1500,timeout:180},
        mergeControls:(type,action)=>{
          const button=createEl('button');
          button.textContent=type==='accept'?'Accept':'Revert';
          button.onclick=action;
          return button;
        },
      }),
    ]}),
  });
  label.textContent=changed?'Device file changed · Check before saving':'Review changes';
  previous.onclick=()=>goToPreviousChunk(view);
  next.onclick=()=>goToNextChunk(view);
  const first=getChunks(view.state)?.chunks[0];
  if (first) view.dispatch({selection:{anchor:first.fromB},effects:EditorView.scrollIntoView(first.fromB,{y:'center'})});
  else previous.disabled=next.disabled=true;
  let preview:ReturnType<typeof svgPreview>|undefined;
  if (svg) {
    const tabs=root.createDiv({cls:'pocket-codex-svg-tabs'});
    nav.before(tabs);
    const drawing=root.createDiv();
    editor.before(drawing);
    const status=drawing.createEl('small');
    preview=svgPreview(drawing,'Proposed drawing',draft);
    const image=drawing.querySelector('img')!;
    const buttons=['Current','Proposed','Source changes'].map(text=>tabs.createEl('button',{text}));
    const select=(index:number)=>{
      buttons.forEach((button,i)=>button.setAttribute('aria-pressed',String(i===index)));
      editor.hidden=nav.hidden=index!==2;
      drawing.hidden=index===2;
      if (index===2) { view.requestMeasure(); return; }
      image.alt=index?'Proposed drawing':'Current drawing';
      status.textContent=changed?'Conflict · The device file has changed. Check both versions before saving.':
        index?'Proposed drawing':'Current drawing on this device';
      preview?.update(index ? view.state.doc.toString() : current);
    };
    buttons.forEach((button,i)=>{ button.onclick=()=>select(i); });
    select(1);
  }
  return {
    destroy:()=>{preview?.destroy();view.destroy();},
    value:()=>{
      const value=view.state.doc.toString();
      if (value===original) return current;
      if (value===proposed) return draft;
      return mergeLineEndings(current,value);
    },
  };
}
