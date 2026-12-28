import { type App, MarkdownView, Modal, Notice, type TFile } from 'obsidian';

import { InlineReview } from '../features/chat/InlineReview';
import { showFeedback } from '../features/chat/ReviewControls';
import { renderReviewActions, renderReviewFields } from '../features/chat/SelectionReview';
import { ConfirmModal } from '../shared/modals/ConfirmModal';
import { excerpt, type ReviewFocus } from '../utils/reviewQuote';
import { checkDelivery, extension, maxDelivery, sameBytes, visible, writeAttachment } from './attachment';
import { DeviceRead, parseRead } from './DeviceRead';
import { differenceSummary, pdfPreview } from './filePreview';
import type { PendingItem } from './pendingTypes';
import { reviewPassage } from './ReviewQueue';
import { svgPreview } from './SvgPreview';
import { editorText, showTextChanges, textEdits, TextReviewPane } from './TextFileReview';
import { decodeText, isText, patchText } from './textPatch';
import type { VaultPermission } from './VaultAccess';

type Snapshot = { file: TFile; path: string; revision: string } & ({ text: string } | { bytes: Uint8Array; textPatches?:boolean });

type Review = {
  permission: VaultPermission;
  replacement?: string;
  resolving?: boolean;
  fileChanges?: boolean;
  retarget?: (selection: {start:number; base:string}, draft:string) => void;
  inline?: InlineReview | TextReviewPane;
  operation?: 'move' | 'trash' | 'mkdir';
  target: string;
  generation: number;
  next: string;
  render: (content: HTMLElement) => ReturnType<typeof renderReviewActions> & { input?: HTMLTextAreaElement };
  apply: (value: string, started: () => void) => Promise<void>;
};

function encode(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 16384) parts.push(String.fromCharCode(...bytes.subarray(i, i + 16384)));
  return btoa(parts.join(''));
}

async function fingerprint(bytes: Uint8Array): Promise<string> {
  if (!crypto.subtle) return bytes.length.toLocaleString() + ' bytes';
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(bytes)));
  return bytes.length.toLocaleString() + ' bytes · SHA-256 ' +
    Array.from(hash.slice(0, 8), b => b.toString(16).padStart(2, '0')).join('') + '…';
}

export function uniqueRange(text: string, before: string): number {
  // Only a completely empty snapshot has exactly one possible insertion point.
  if (text === '' && before === '') return 0;
  const offset = text.indexOf(before);
  if (!before || offset < 0 || text.indexOf(before, offset + 1) !== -1) {
    throw new Error('Choose one unique nonempty passage from a fresh read.');
  }
  return offset;
}

export class MobileVault {
  private readonly transfer = new DeviceRead();
  private snapshot?: Snapshot;
  private modal?: Modal | InlineReview | TextReviewPane;
  private generation = 0;
  private canDefer = false;
  private reviewingPending = false;
  private reviewReason = '';

  private pendingId?: string;

  private changedTextFile = false;
  private revise?: (feedback:string, draft?:string, focus?:ReviewFocus)=>boolean;

  // One explicit list action. This does not change the agent's Vault permission.
  async acceptPending(item:PendingItem, allowed:()=>boolean) {
    if (!allowed() || item.feedback || item.uncertain ||
        !['replace','edit_file','mkdir'].includes(String(item.payload.action))) return {ok:false,status:'blocked'};
    try {
      return await this.reviewPending(item,undefined,()=>allowed()?'full':'read',undefined,true);
    } catch (e) { return {ok:false,status:'unavailable',error:e instanceof Error ? e.message : 'File unavailable.'}; }
  }

  async applyDeferred(item:PendingItem, current:()=>string|undefined) {
    const grant=item.vaultGrant;
    if (!grant || grant!==current() || item.uncertain) return {ok:false,status:'blocked'};
    try {
      return await this.reviewPending(item,undefined,()=>grant===current()?'full':'read',undefined,true);
    } catch (e) { return {ok:false,status:'unavailable',error:e instanceof Error ? e.message : 'File unavailable.'}; }
  }

  async reviewPending(item: PendingItem, id?:string, permission:VaultPermission=()=> 'write',
    revise?: (feedback:string, draft?:string, focus?:ReviewFocus)=>boolean,automatic=false) {
    this.pendingId = id;
    const {payload, digest, uncertain} = item;
    const action = String(payload.action);
    if (!['mkdir','deliver','replace','edit_file','move','trash'].includes(action)) throw new Error('Invalid proposal.');
    if (uncertain && action === 'deliver' && !payload.folder) {
      throw new Error('Previous delivery unconfirmed. Check your attachment folder before requesting another copy.');
    }
    let revision: string | undefined;
    this.changedTextFile=false;
    if (!['deliver','mkdir'].includes(action)) {
      const read = await this.call({action:'read',path:payload.path}) as {ok:boolean};
      const snapshot = this.textSnapshot();
      if (!read.ok || !snapshot || !digest || !crypto.subtle) throw new Error(('error' in read && typeof read.error==='string' && read.error) || 'Cannot verify the original file.');
      const wholeText=action==='edit_file' && 'text' in snapshot;
      const data = 'bytes' in snapshot ? snapshot.bytes : new TextEncoder().encode(snapshot.text);
      const hash = await crypto.subtle.digest('SHA-256', Uint8Array.from(data));
      const currentHash=Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2,'0')).join('');
      const mismatch=currentHash!==digest;
      if (wholeText) {
        if (payload.resultDigest===currentHash ||
            (typeof payload.base64==='string' && ('base64' in read ? read.base64 : encode(data))===payload.base64)) {
          if (editorText(await this.app.vault.read(snapshot.file))!==editorText(snapshot.text)) throw new Error('Save your current edits before confirming this file.');
          return {ok:true,status:'already_saved'};
        }
        if (mismatch && automatic) return {ok:false,status:'source_changed',error:'Text changed on this device. Compare the versions.'};
        this.changedTextFile=mismatch;
      } else if (mismatch) {
        if ((!id && !automatic) || uncertain || action!=='replace' || !('text' in snapshot) ||
            typeof payload.before!=='string' || typeof payload.after!=='string') {
          if (automatic) return {ok:false,status:'conflict'};
          throw new Error('The file changed since the proposal. Keep both versions and request a fresh edit.');
        }
        const {text,path,file}=snapshot;
        const passage=reviewPassage(text,payload.before);
        if (passage.kind!=='exact') {
          if (automatic) return {ok:false,status:'conflict'};
          if (!/\.md$/i.test(path)) throw new Error('The original passage is missing or repeated. Request a fresh edit.');
          const located=passage.kind==='section';
          const draft=payload.after;
          const original = payload.before;
          const reason = draft && text.includes(draft) ? 'Draft text already appears in this note. Check it before discarding this draft.'
            : located ? 'Section changed since the draft.'
            : !original || !text.includes(original) ? 'Original passage no longer found.'
            : text.indexOf(original) !== text.lastIndexOf(original) ? 'Original passage occurs more than once.'
            : 'The surrounding line changed.';
          this.revise=revise;
          this.reviewingPending=true;
          const generation = this.generation;
          let selected: {start:number; base:string; draft:string} | undefined;
          try {
            const result = await this.review({
              permission, target:path, generation, next:'Read the current source before revising.',
              inline:new InlineReview(this.app,path,text,passage.start,passage.base,draft,this.view(file),id,!located),
              render:content=>renderReviewFields(content,path,original,draft,
                reason + ' Select the text to replace in the note, then tap Use selection to preview.', 'unlocated'),
              retarget:(range, value)=>{ selected = {...range, draft:value}; },
              apply:async()=>{ throw new Error('Choose a passage first.'); },
            }) as {ok:boolean;status?:string;error?:string};
            if (!selected || result.status !== 'retarget') return result;
            if (generation !== this.generation || this.snapshot !== snapshot) return {ok:false,status:'changed'};
            this.reviewReason = 'Check the selected range. Merge lets you edit a copy of the draft before saving.';
            return await this.execute({action, path, revision:snapshot.revision, before:selected.base, after:selected.draft},
              permission, selected.start) as {ok:boolean;status?:string;error?:string};
          } finally { this.reviewReason=''; this.reviewingPending=false; this.revise=undefined; this.pendingId=undefined; }
        }
        this.reviewReason='Note updated · This passage still matches. Review against the current note.';
      }
      revision = snapshot.revision;
    }
    this.revise = revise;
    this.reviewingPending = !automatic;
    try {
      return await this.call({...payload, revision, canDefer:false},permission) as {ok:boolean; status?:string; error?:string};
    } finally { this.changedTextFile=false; this.reviewReason=''; this.reviewingPending = false; this.revise = undefined; this.pendingId = undefined; }
  }

  constructor(private app: App, private beforeAutomaticWrite?: (path:string)=>void) {}

  get vaultName(): string { return this.app.vault.getName(); }

  cancel(): void {
    this.transfer.cancel();
    this.generation++;
    this.modal?.close();
    this.snapshot = undefined;
  }

  private async review({ inline, operation, target, generation, next, render, apply, permission, replacement, retarget, resolving, fileChanges }: Review): Promise<unknown> {
    if (this.modal || this.generation !== generation) throw new Error('Review expired.');
    if (permission() === 'read') return {ok:false,status:'read_only',error:'This chat has read-only Vault access.'};
    if (!retarget && !this.reviewingPending && permission() === 'full') {
      let attempted = false;
      try {
        await apply(replacement ?? '', () => {
          if (generation !== this.generation || permission() !== 'full') throw new Error('Vault access changed.');
          this.beforeAutomaticWrite?.(target);
          attempted = true;
        });
        return {ok:true, status:'applied', path:target};
      } catch (error) {
        return {ok:false,status:attempted?'save_unconfirmed':'changed',path:target,
          error:attempted?'Check the Vault before retrying.':String(error)};
      }
    }
    return new Promise(resolve => {
      const modal = inline ?? new Modal(this.app);
      this.modal = modal;
      let applying = false;
      let finished = false;
      let feedback = '';
      let rejected = false;
      const finish = (status: string) => {
        if (finished) return;
        finished = true;
        window.clearTimeout(timer);
        this.modal = undefined;
        if (status === 'revise') {
          resolve({ ok: true, status, saved: false, path: target, feedback, nextAction: next });
          return;
        }
        if (status === 'applied') {
          const label = operation === 'trash' ? 'Moved to Vault trash' : operation === 'move' ? 'Moved' : 'Saved on this device';
          new Notice(`${label} · ${target}`);
          if (typeof window!=='undefined') window.dispatchEvent?.(new Event('glovebox-reviews'));
        }
        if (status === 'read_only') new Notice('Read only. Switch to Write before approving this change.');
        if (status === 'changed') new Notice('File changed or unavailable. Read it again before editing.');
        if (status === 'save_unconfirmed') new Notice(operation === 'trash'
          ? `Removal unconfirmed. Check the original, any retained copy and .trash before retrying · ${target}`
          : `Save unconfirmed. Check ${target} before retrying.`, 10000);
        resolve({ ok: status === 'applied', status, path: target });
      };
      const later = () => {
        if (applying || finished) return;
        finish(this.canDefer ? 'defer' : 'rejected');
        modal.close();
      };
      const timer = this.reviewingPending ? undefined : window.setTimeout(later, 240000);
      modal.onClose = () => {
        if (applying || finished) return;
        const deferred = inline && this.canDefer && !rejected && generation === this.generation;
        finish(feedback ? 'revise' : deferred ? 'defer' : 'rejected');
      };
      modal.onOpen = () => {
        const accept = fileChanges ? (extension(target)==='svg'?'Save proposed SVG':'Save changes') : resolving ? 'Use version 2' : operation === 'mkdir' ? 'Create folder' : operation === 'trash' ? 'Move to trash' : operation === 'move' ? 'Move file' : 'Accept';
        modal.setTitle(fileChanges ? (extension(target)==='svg'?'Compare drawings':'Compare text versions') : resolving || retarget ? 'Resolve conflict' : operation ? accept : 'Review edit');
        const { input, feedback: comment, actions } = render(modal.contentEl);
        actions.createEl('button', { text: this.reviewingPending ? 'Keep for later' : 'Reject' }).onclick = () => { rejected = true; modal.close(); };
        const request = actions.createEl('button', { text: 'Request changes' });
        if (this.reviewingPending) {
          const discard = actions.createEl('button', {text:resolving ? 'Keep version 1' : retarget ? 'Keep current note' : 'Discard draft'});
          const confirm = resolving || retarget ? 'Confirm discard draft' : 'Confirm discard';
          discard.onclick = () => {
            if (applying || finished) return;
            if (discard.textContent !== confirm) {
              discard.textContent = confirm;
              return;
            }
            finish('discard');
            modal.close();
          };
        }
        if (this.reviewingPending && !this.revise) {
          request.hidden = comment.hidden = true;
          request.remove?.();
        } else if (!this.reviewingPending && this.canDefer) {
          actions.createEl('button', {text:'Later'}).onclick = later;
        }
        request.onclick = () => {
          if (applying || finished) return;
          if (resolving && input && !input.hidden) { new Notice('Finish or cancel the merge first.'); return; }
          if (this.revise && !inline && !fileChanges && request.textContent !== 'Submit feedback') {
            request.textContent = 'Submit feedback';
            comment.focus();
            return;
          }
          if (showFeedback(comment, request)) {
            if (this.revise) request.textContent = 'Submit feedback';
            return;
          }
          if (!comment.value.trim()) { comment.focus(); return; }
          if (this.revise) {
            const data = inline?.contentEl.dataset;
            const line = Number(data?.reviewLine);
            const focus = line > 0 ? {line,quote:excerpt(data?.reviewQuote ?? '')} : undefined;
            if (!this.revise(comment.value.trim(), input?.value, focus)) return;
          }
          feedback = comment.value.trim();
          modal.close();
        };
        if (retarget) {
          actions.createEl('button', {text:'Use selection', cls:'mod-cta'}).onclick = () => {
            if (applying || finished || generation !== this.generation) return;
            if (comment.value.trim()) { new Notice('Submit or clear your feedback first.'); return; }
            const range = inline?.selectedPassage();
            if (!range) { new Notice('Select one passage in the unchanged note and try again.'); return; }
            retarget(range, input?.value ?? '');
            finish('retarget');
            modal.close();
          };
          return;
        }
        const merge = resolving && input ? actions.createEl('button',{text:'Merge'}) : undefined;
        const save = actions.createEl('button', { text: accept, cls: operation === 'trash' ? 'mod-warning' : 'mod-cta' });
        if (merge && input) {
          input.hidden = true;
          const draft = input.value;
          let merged = draft;
          merge.onclick = () => {
            if (applying || finished) return;
            if (comment.value.trim()) { new Notice('Submit or clear your feedback first.'); return; }
            actions.querySelector?.<HTMLButtonElement>('.pocket-codex-feedback-cancel')?.click();
            if (!input.hidden) merged = input.value;
            input.hidden = !input.hidden;
            input.value = input.hidden ? draft : merged;
            merge.textContent = input.hidden ? 'Merge' : 'Back to versions';
            save.textContent = input.hidden ? accept : 'Save merge';
            request.hidden = !input.hidden || !this.revise;
            if (!input.hidden) input.focus?.({preventScroll:true});
          };
        }
        save.onclick = async () => {
          if (applying || finished || generation !== this.generation) return;
          applying = true;
          if (input) input.disabled = true;
          comment.disabled = true;
          actions.querySelectorAll('button').forEach(button => { button.disabled = true; });
          let attempted = false;
          try {
            await apply(input?.value ?? '', () => {
              if (permission() === 'read' || generation !== this.generation) throw new Error('Vault access changed.');
              attempted = true;
            });
            finish('applied');
          } catch {
            finish(attempted ? 'save_unconfirmed' : permission() === 'read' ? 'read_only' : 'changed');
          } finally {
            modal.close();
          }
        };
      };
      try { modal.open(); } catch (e) { new Notice(e instanceof Error ? e.message : 'Could not display review.'); finish('rejected'); modal.close(); }
    });
  }

  private textSnapshot() {
    const prior=this.snapshot;
    if (prior && 'bytes' in prior && prior.textPatches) {
      this.snapshot={file:prior.file,path:prior.path,revision:prior.revision,text:decodeText(prior.bytes)};
    }
    return this.snapshot;
  }

  private async reviewText(file:TFile, target:string, source:string, draft:string, generation:number, permission:VaultPermission) {
    const {vault}=this.app;
    const view=this.view(file);
    const current=()=>this.generation===generation && file.path===target && vault.getFileByPath(target)===file;
    if (!current() || new TextEncoder().encode(draft).length>maxDelivery) throw new Error('Invalid text edit or file too large.');
    const inline=view?.contentEl?.isConnected && view.leaf ? new TextReviewPane(this.app,view,target,this.pendingId) : undefined;
    let comparison:ReturnType<typeof showTextChanges>|undefined;
    try {
      return await this.review({
        permission,target,generation,inline,fileChanges:true,
        next:'Read again with mobile_read and patch the specific lines using mobile_replace.',
        render: content=>{
          content.addClass('pocket-codex-file-review');
          content.createEl('strong',{text:target});
          comparison=showTextChanges(content,source,draft,this.changedTextFile,extension(target)==='svg');
          const controls=renderReviewActions(content);
          controls.feedback.hidden=true;
          return controls;
        },
        apply:async(_,started)=>{
          const output=comparison?.value() ?? draft;
          if (new TextEncoder().encode(output).length>maxDelivery || output.includes('\0')) throw new Error('Invalid text edit.');
          const open=this.view(file);
          let expected=output;
          if (open) {
            const disk=await vault.read(file);
            const from=editorText(source);
            const editor=open.editor;
            if (!current() || this.view(file)!==open || editor.getValue()!==from || editorText(disk)!==from) {
              throw new Error('File changed during comparison.');
            }
            expected=editorText(output);
            const changes=textEdits(from,expected).map(c=>({
              from:editor.offsetToPos(c.from),to:editor.offsetToPos(c.to),text:c.text,
            }));
            if (!changes.length) return;
            started();
            editor.transaction({changes});
            await open.save();
          } else {
            await vault.process(file,live=>{
              if (!current() || this.view(file) || live!==source) throw new Error('File changed during comparison.');
              if (live===output) return live;
              started();
              return output;
            });
          }
          const saved=await vault.read(file);
          if (!current() || (open?editorText(saved):saved)!==expected) throw new Error('Save unconfirmed.');
        },
      });
    } finally { comparison?.destroy(); }
  }

  private async fileReview(raw: Record<string, unknown>, generation: number, permission: VaultPermission) {
    const { filename, base64, action, path, revision } = raw;
    if (action==='edit_file' && typeof path==='string' && (isText(path) || (this.snapshot && ('text' in this.snapshot || this.snapshot.textPatches)))) {
      const prior=this.textSnapshot();
      if (!prior || !('text' in prior) || prior.path!==path || prior.revision!==revision ||
          typeof filename!=='string' || extension(filename)!==extension(path) || !visible(filename) || filename.includes('/')) {
        throw new Error('Read the exact file again before editing.');
      }
      let draft:string;
      if (raw.patch && typeof raw.patch==='object') {
        draft=patchText(prior.text,raw.patch as Parameters<typeof patchText>[1]);
      } else {
        if (typeof base64!=='string' || base64.length>Math.ceil(maxDelivery/3)*4) throw new Error('Invalid text proposal.');
        draft=decodeText(Uint8Array.from(atob(base64),c=>c.charCodeAt(0)));
      }
      this.snapshot=undefined;
      return this.reviewText(prior.file,path,prior.text,draft,generation,permission);
    }
    if (typeof filename !== 'string' || typeof base64 !== 'string' || base64.length > Math.ceil(maxDelivery / 3) * 4) {
      throw new Error('Invalid file.');
    }
    const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
    checkDelivery(filename, bytes);
    const { vault, workspace, fileManager } = this.app;
    const prior = action === 'edit_file' ? this.snapshot : undefined;
    if (action === 'edit_file' && prior && this.view(prior.file)) {
      throw new Error('The long note was read successfully. Close its editor before replacing the entire file.');
    }
    if (action === 'edit_file' && (!prior || prior.path !== path || prior.revision !== revision ||
        !('bytes' in prior) || prior.file.path !== path || vault.getFileByPath(prior.path) !== prior.file)) {
      throw new Error('Use mobile_read first. For text use mobile_replace.');
    }
    const folder = raw.folder;
    if (folder !== undefined && (prior || typeof folder !== 'string' || !visible(folder) || !vault.getFolderByPath(folder))) {
      throw new Error('Choose an existing visible Vault folder.');
    }
    const target = prior?.path ?? (folder ? folder + '/' + filename
      : await fileManager.getAvailablePathForAttachment(filename, workspace.getActiveFile()?.path));
    if (folder && vault.getAbstractFileByPath(target)) throw new Error('Destination already exists.');
    if (!visible(target) || extension(target) !== extension(filename)) throw new Error('Invalid destination or file type.');
    const previous = prior && 'bytes' in prior ? prior.bytes : undefined;
    const before = previous && await fingerprint(previous);
    const after = await fingerprint(bytes);
    if (prior && this.snapshot !== prior) throw new Error('Read the file again.');
    if (prior) this.snapshot = undefined;
    const previews: Array<() => void> = [];
    try {
      return await this.review({
        permission, target, generation,
        next: prior ? 'Read again with mobile_read, revise the export and call mobile_edit_file.' : 'Revise the export and call mobile_deliver again.',
        render: content => {
          content.createEl('p', { text: (prior ? 'Replace · ' : 'Create · ') + target });
          content.addClass?.('pocket-codex-file-review');
          const show = (label: string, data: Uint8Array, summary: string) => {
            content.createEl('small', { text: label + ' · ' + summary });
            const ext = extension(target);
            if (['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext)) {
              const src = URL.createObjectURL(new Blob([Uint8Array.from(data)], { type: 'image/' + (ext === 'jpg' ? 'jpeg' : ext) }));
              previews.push(() => URL.revokeObjectURL(src));
              content.createEl('img', { cls: 'pocket-codex-attachment-preview', attr: { src, alt: label, width: '100%' } });
            } else if (ext === 'svg') {
              const source=new TextDecoder().decode(data);
              const figure=svgPreview(content,label+' drawing',source);
              previews.push(()=>figure.destroy());
              const details=content.createEl('details');
              details.createEl('summary',{text:'Source'});
              details.ontoggle=()=>{
                if (details.open && !details.querySelector('pre')) details.createEl('pre',{text:source});
              };
            } else if (ext === 'pdf') {
              previews.push(pdfPreview(content, data));
            } else if (isText(target)) {
              content.createEl('pre', { text: new TextDecoder().decode(data.subarray(0, 4096)) + (data.length > 4096 ? '…' : '') });
            }
          };
          if (previous && before) show('Original', previous, before);
          show('Proposed', bytes, after);
          if (previous) content.createEl('small', { text: differenceSummary(previous, bytes) });
          return renderReviewActions(content);
        },
        apply: async (_, started) => {
          if (!prior || !previous) {
            if (vault.getAbstractFileByPath(target)) throw new Error('Destination exists');
            started();
            await writeAttachment(vault, target, bytes);
            return;
          }
          const output=bytes;
          const current = await vault.readBinary(prior.file);
          if (generation !== this.generation || prior.file.path !== target || vault.getFileByPath(target) !== prior.file ||
              !sameBytes(current, previous) || this.view(prior.file)) throw new Error('File changed.');
          if (sameBytes(current,output)) return;
          started();
          await vault.modifyBinary(prior.file, Uint8Array.from(output).buffer);
          if (!sameBytes(await vault.readBinary(prior.file), output) || vault.getFileByPath(target) !== prior.file) {
            throw new Error('Save uncertain.');
          }
        },
      });
    } finally {
      for (const dispose of previews) dispose();
    }
  }

  private view(file: TFile): MarkdownView | undefined {
    const workspace=this.app.workspace;
    const markdown=workspace.getLeavesOfType('markdown').map(leaf=>leaf.view)
      .find((view):view is MarkdownView=>view instanceof MarkdownView && view.file===file && view.getMode()==='source');
    if (markdown) return markdown;
    let source:MarkdownView|undefined;
    workspace.iterateAllLeaves?.(leaf=>{
      const candidate=leaf.view as MarkdownView;
      if (source || leaf.view instanceof MarkdownView || candidate.file!==file) return;
      if (typeof candidate.editor?.getValue==='function' && typeof candidate.editor.transaction==='function' &&
          typeof candidate.editor.offsetToPos==='function' && typeof candidate.save==='function') source=candidate;
    });
    return source;
  }

  private async organize(action: 'move' | 'trash', raw: Record<string, unknown>, generation: number, permission: VaultPermission) {
    const { vault, fileManager } = this.app;
    const { path, revision, destination, keep } = raw;
    const prior = this.snapshot;
    if (!prior || prior.path !== path || prior.revision !== revision) {
      throw new Error('Use mobile_read on the exact source file immediately before this action.');
    }
    const source = prior.path;
    const file = prior.file;
    const moving = action === 'move';
    const other = moving ? destination : keep;
    if ((moving || other !== undefined) &&
        (typeof other !== 'string' || !visible(other) || other === source || extension(other) !== extension(source))) {
      throw new Error('Use a different visible Vault path with the same file extension.');
    }
    const target = typeof other === 'string' ? other : undefined;
    const retained = !moving && target ? vault.getFileByPath(target) : null;
    if (!moving && target && (!retained || retained === file || retained.path !== target)) {
      throw new Error('The retained copy must be a different existing file.');
    }
    const checkDestination = () => {
      if (!moving || !target) return;
      const parent = target.slice(0, Math.max(0, target.lastIndexOf('/')));
      if (vault.getAbstractFileByPath(target) || (parent && !vault.getFolderByPath(parent))) {
        throw new Error('Choose a free path in an existing Vault folder. Nothing was overwritten.');
      }
    };
    const expected = 'text' in prior ? new TextEncoder().encode(prior.text) : prior.bytes;
    const verify = async () => {
      checkDestination();
      const files: [TFile, string][] = [[file, source]];
      if (retained && target) files.push([retained, target]);
      for (const [item, name] of files) {
        if (item.path !== name || item.stat.size > maxDelivery || vault.getFileByPath(name) !== item ||
            !sameBytes(await vault.readBinary(item), expected)) {
          throw new Error('File changed or copies differ. Compare again before continuing.');
        }
      }
      this.app.workspace.iterateAllLeaves(leaf => {
        const view = leaf.view;
        if (!('file' in view) || !files.some(([item]) => view.file === item)) return;
        if (!(view instanceof MarkdownView) || (view.getMode() === 'source' &&
            (!('text' in prior) || view.editor.getValue() !== prior.text.replace(/\r\n/g, '\n')))) {
          throw new Error('Save and close open editors before organizing this file.');
        }
      });
      if (files.some(([item, name]) => item.path !== name || vault.getFileByPath(name) !== item)) {
        throw new Error('File moved. Review again.');
      }
      checkDestination();
      if (generation !== this.generation) throw new Error('Cancelled');
    };
    await verify();
    if (this.snapshot !== prior || this.modal) throw new Error('Read the file again.');
    this.snapshot = undefined;
    return this.review({
      permission, operation: action, generation, target: moving ? target! : source,
      next: 'Read the source again and revise the proposal using the feedback.',
      render: content => {
        content.createEl('p', { text: 'Vault · ' + vault.getName() });
        content.createEl('p', { text: (moving ? 'From · ' : 'Move to .trash · ') + source });
        if (target) content.createEl('p', { text: (moving ? 'To · ' : 'Keep identical copy · ') + target });
        content.createEl('p', { text: moving ? 'Obsidian may update links according to your settings.'
          : 'Links to this path may break. Sync may remove this file on other devices.' });
        return renderReviewActions(content);
      },
      apply: async (_, started) => {
        await verify();
        if (generation !== this.generation) throw new Error('Cancelled');
        started();
        if (moving) {
          await fileManager.renameFile(file, target!);
        } else {
          // Always use the recoverable Vault trash shown in the review, even on devices set to permanent deletion.
          // eslint-disable-next-line obsidianmd/prefer-file-manager-trash-file
          await vault.trash(file, false);
          if (retained && !sameBytes(await vault.readBinary(retained), expected)) throw new Error('Retained copy changed.');
        }
        if (vault.getAbstractFileByPath(source) ||
            (target && vault.getFileByPath(target) !== (moving ? file : retained))) {
          throw new Error('Operation unconfirmed.');
        }
      },
    });
  }

  private async createFolder(path: unknown, generation: number, permission: VaultPermission) {
    const { vault } = this.app;
    if (typeof path !== 'string' || !visible(path) || path.split('/').some(part => part.trim() !== part)) {
      throw new Error('Use a visible Vault-relative folder path.');
    }
    if (vault.getFolderByPath(path)) return { ok: true, status: 'exists', path };
    const parent = path.slice(0, Math.max(0, path.lastIndexOf('/')));
    const folder = () => parent ? vault.getFolderByPath(parent) : vault.getRoot();
    const original = folder();
    const available = () => original && original === folder() && !vault.getAbstractFileByPath(path);
    if (!available()) throw new Error('Check the parent directory and choose an unused folder name.');
    return this.review({
      permission, operation: 'mkdir', target: path, generation,
      next: 'Check the requested destination and propose the revised folder.',
      render: content => {
        content.createEl('p', { text: 'Vault · ' + vault.getName() });
        content.createEl('p', { text: 'Create folder · ' + path });
        return renderReviewActions(content);
      },
      apply: async (_, started) => {
        if (!available()) throw new Error('Destination changed.');
        started();
        const created = await vault.createFolder(path);
        if (created.path !== path || vault.getFolderByPath(path) !== created) throw new Error('Creation unconfirmed.');
      },
    });
  }

  async call(raw: unknown, permission:VaultPermission = ()=>'write'): Promise<unknown> {
    return this.execute(raw, permission);
  }

  private async execute(raw: unknown, permission: VaultPermission, selectedStart?: number): Promise<unknown> {
    try {
      const generation = this.generation;
      const { action, path, revision, before, after, query } = raw as Record<string, unknown>;
      const { vault, workspace } = this.app;
      if (permission() === 'read' && ['mkdir','deliver','move','trash','replace','edit_file'].includes(String(action))) {
        return {ok:false,status:'read_only',error:'This chat has read-only Vault access. Do not retry or write to a synced copy.'};
      }
      if (this.modal) throw new Error('Finish the existing proposal first.');
      this.canDefer = (raw as Record<string, unknown>).canDefer === true;
      if (this.canDefer && !this.reviewingPending && typeof document !== 'undefined' && document.hidden &&
          ['mkdir','deliver','move','trash','replace','edit_file'].includes(String(action))) return {status:'defer'};
      if (action === 'mkdir') return await this.createFolder(path, generation, permission);
      if (action === 'move' || action === 'trash') {
        return await this.organize(action, raw as Record<string, unknown>, generation, permission);
      }
      if (action === 'confirm_mcp') {
        const { summary } = raw as { summary?: unknown };
        if (typeof summary !== 'string' || !summary.trim()) return { confirmed: false };
        return await new Promise(resolve => {
          const modal = new ConfirmModal(this.app, summary, approved => {
            window.clearTimeout(timer);
            this.modal = undefined;
            resolve({ confirmed: approved && generation === this.generation });
          }, 'Confirm installation');
          const timer = window.setTimeout(() => modal.close(), 240000);
          this.modal = modal;
          try { modal.open(); } catch { modal.close(); }
        });
      }
      if (action === 'read_part') return await this.transfer.next(raw);
      const active = workspace.getActiveFile();
      if (action === 'deliver' || action === 'edit_file') {
        return await this.fileReview(raw as Record<string, unknown>, generation, permission);
      }
      if (action === 'find') {
        const key = String(query ?? '').toLowerCase();
        return { ok: true, active: active && visible(active.path) ? active.path : null,
          folders: vault.getAllFolders?.().filter(f => visible(f.path) && f.path.toLowerCase().includes(key))
            .slice(0, 40).map(f => f.path),
          paths: vault.getFiles().filter(f => visible(f.path) && f.path.toLowerCase().includes(key))
            .slice(0, 40).map(f => f.path) };
      }
      const source = path || active?.path;
      const partial = action === 'read' && typeof path === 'string' && /#(?:page|bytes)=/i.test(path)
        ? parseRead(path) : undefined;
      const target = partial?.path ?? source;
      if (typeof target !== 'string' || !visible(target)) throw new Error('Select a visible Vault file.');
      const file = vault.getFileByPath(target);
      if (!file || file.path !== target) throw new Error('Device file not found.');
      const view = this.view(file);
      if (action === 'read') {
        if (partial || file.stat?.size > maxDelivery) {
          if (!(raw as {chunked?:boolean}).chunked) throw new Error('Update the Mac daemon for page and large file reads.');
          if (view && isText(target) && view.editor.getValue() !== await vault.read(file)) {
            throw new Error('Save the open note before reading a partial copy.');
          }
          if (generation !== this.generation) throw new Error('Cancelled');
          return await this.transfer.start(vault,file,partial ?? {path:target,pages:[],range:undefined});
        }
        const text = view ? view.editor.getValue() :
          isText(target) && !(file.stat?.size > 240000) ? await vault.read(file) : undefined;
        if (generation !== this.generation || this.modal) throw new Error('Cancelled');
        if (text === undefined || text.length > 60000) {
          const bytes = view && text !== undefined ? new TextEncoder().encode(text) :
            new Uint8Array(await vault.readBinary(file));
          if (bytes.length > maxDelivery || this.generation !== generation || this.modal) throw new Error('File unavailable.');
          let textPatches=isText(target);
          if (!textPatches && !/\.(pdf|png|jpe?g|webp|gif|zip|docx|xlsx|pptx|mp[34]|wav|m4a|bin)$/i.test(target)) {
            try { decodeText(bytes); textPatches=true; } catch { /* Binary attachment. */ }
          }
          this.snapshot = { file, path: target, revision: crypto.randomUUID(), bytes, textPatches };
          return { ok: true, path: target, revision: this.snapshot.revision, base64: encode(bytes), ...(textPatches?{textPatches:true}:{}) };
        }
        this.snapshot = { file, path: target, text, revision: crypto.randomUUID() };
        return { ok: true, path: target, revision: this.snapshot.revision, text, textPatches:true, selection: view?.editor.getSelection?.() };
      }
      const snapshot = this.textSnapshot();
      if (action !== 'replace' || !snapshot || !('text' in snapshot) || snapshot.path !== target || snapshot.file !== file || revision !== snapshot.revision ||
          typeof before !== 'string' || typeof after !== 'string' || after.length > 60000) {
        throw new Error('Read this note first and supply the returned revision and replacement.');
      }
      const offset = selectedStart ?? uniqueRange(snapshot.text, before);
      if (selectedStart !== undefined && (!before.trim() || offset < 0 || !snapshot.text.startsWith(before, offset))) {
        throw new Error('Note changed. Select the passage again.');
      }
      if (view ? view.editor.getValue() !== editorText(snapshot.text) : await vault.read(file) !== snapshot.text) {
        throw new Error('Note changed. Read it again.');
      }
      if (generation !== this.generation || snapshot !== this.snapshot || this.modal) {
        throw new Error('Read the note again.');
      }
      this.snapshot = undefined;
      if (!/\.md$/i.test(target) || (selectedStart===undefined && view?.contentEl?.isConnected && view.leaf)) {
        const draft=snapshot.text.slice(0,offset)+after+snapshot.text.slice(offset+before.length);
        return this.reviewText(file,target,snapshot.text,draft,generation,permission);
      }
      return await this.review({
        permission, replacement:after, target, generation, resolving:selectedStart !== undefined,
        next: 'Continue this turn. Call mobile_read for this path, then mobile_replace with the revised proposal based on the feedback.',
        inline: /\.md$/i.test(target)
          ? new InlineReview(this.app, target, snapshot.text, offset, before, after, view, this.pendingId) : undefined,
        render: content => renderReviewFields(content, target, before, after, this.reviewReason, selectedStart !== undefined ? 'selected' : undefined),
        apply: async (replacement, started) => {
          const verify = (text: string, baseline = snapshot.text) => {
            if (generation !== this.generation || file.path !== target || vault.getFileByPath(target) !== file || text !== baseline) {
              throw new Error('Changed file');
            }
          };
          let expected = snapshot.text.slice(0, offset) + replacement + snapshot.text.slice(offset + before.length);
          const current = this.view(file);
          if (current) {
            verify(await vault.read(file));
            if (this.view(file) !== current) throw new Error('Editor changed');
            const editor = current.editor;
            verify(editor.getValue(), editorText(snapshot.text));
            const start = editorText(snapshot.text.slice(0, offset)).length;
            expected = editorText(expected);
            started();
            editor.replaceRange(editorText(replacement), editor.offsetToPos(start), editor.offsetToPos(start + editorText(before).length));
            await current.save();
          } else {
            if (view) throw new Error('Editor closed');
            await vault.process(file, text => {
              verify(text);
              if (this.view(file)) throw new Error('Editor opened');
              started();
              return expected;
            });
          }
          if (await vault.read(file) !== expected || file.path !== target || vault.getFileByPath(target) !== file) {
            throw new Error('Save uncertain.');
          }
        },
      });
    } catch (error) {
      const reason=error instanceof Error ? error.message : 'Device unavailable';
      if (/^(Note changed|Read the note again|Choose one unique nonempty passage)/.test(reason)) {
        return {ok:false,status:'conflict',saved:false,error:reason,
          nextAction:'Call mobile_read now, preserve current edits and use mobile_replace on a unique passage. Ask about ambiguous overlaps.'};
      }
      return {ok:false,error:reason};
    }
  }
}
