import { type App, Notice, setIcon } from 'obsidian';

import { getRemoteClient } from './registration';
import { insertTranscript, transcriptPosition } from './transcript';
import { type Clip, clipStore, showClips } from './VoiceClips';
import { recordingLabel, streamRecording, submitClip } from './voiceRecording';

let active: (() => void) | undefined;

export function mountDictation(container: HTMLElement, input: HTMLTextAreaElement, app: App) {
  const workspace = container.querySelector('button.pocket-codex-host-choice');
  if (!workspace) return { cancel: () => {}, dispose: () => {} };
  const row = container.createDiv({ cls: 'glovebox-voice-row' });
  container.prepend(row);
  row.appendChild(workspace);
  const button = row.createEl('button', { cls:'glovebox-mic', attr: {type:'button'} });
  const cancel = row.createEl('button', { text: 'Cancel',attr:{type:'button'} });
  const clips = row.createEl('button',{cls:'glovebox-last-clip',text:'Latest recording',attr:{type:'button'}});
  const store = clipStore(app);
  const picker = row.createEl('input', {attr:{type:'file',accept:'audio/*'}});
  picker.hidden = true;
  let stream: MediaStream | undefined;
  let recorder: MediaRecorder | undefined;
  let interval: number | undefined;
  let generation = 0;
  let useFile = false;
  let position = transcriptPosition(input);
  function idle() {
    generation++;
    if (active === idle) active = undefined;
    window.clearInterval(interval);
    recorder = undefined;
    stream?.getTracks().forEach(track => track.stop());
    stream = undefined;
    cancel.hidden = true;
    button.disabled = false;
    button.removeClass('is-recording');
    button.empty();
    setIcon(button, useFile ? 'audio-lines' : 'mic');
    button.createSpan({ text: useFile ? 'Audio' : 'Voice' });
    button.setAttribute('aria-label',useFile ? 'Choose audio to transcribe on Mac' : 'Dictate on Mac');
  }
  idle();
  cancel.onclick = () => {
    if (recorder?.state === 'recording') recorder.stop();
    idle();
    new Notice('Stopped. Check More → Latest recording.');
  };
  let fallback:Clip|undefined;
  const run = async (clip: Clip, id: number, upload?:ReturnType<typeof streamRecording>) => {
    if (id !== generation) return;
    button.disabled = true;
    button.setText('Preparing…');
    const check = () => {
      if (id !== generation || !input.isConnected) throw new Error('Draft changed.');
    };
    try {
      if (clip.completed && clip.parts.length) {
        check();
        insertTranscript(input,clip.parts.join(' '),position);
        return;
      }
      const text = await submitClip(clip,getRemoteClient(),check,label=>button.setText(label),upload);
      check();
      clip.parts = [text];
      clip.completed = Date.now();
      await store.put(clip);
      check();
      insertTranscript(input,text,position);
    } catch (e) {
      if (id === generation) new Notice(String(e) + ' · Open More → Latest recording to retry.',10000);
    } finally {
      if (id === generation) idle();
    }
  };
  const save = async (blob:Blob,id:number,created:number,key:string,upload?:ReturnType<typeof streamRecording>) => {
    if (!blob.size) { if (id === generation) { idle(); new Notice('Microphone returned no audio.'); } return; }
    const clip:Clip = {id:key,created,bytes:await blob.arrayBuffer(),type:blob.type,parts:[]};
    try {
      await store.put(clip);
      fallback = undefined;
      if (id === generation) await run(clip,id,upload);
    } catch {
      fallback = clip;
      if (id === generation) idle();
      new Notice('Device storage failed. Open More → Latest recording to retry saving before closing this chat.',12000);
    }
  };
  clips.onclick = async () => {
    if (active) { new Notice('Stop the current dictation first.'); return; }
    if (fallback) {
      try { await store.put(fallback); fallback = undefined; }
      catch { new Notice('Free device storage and open Latest recording again.'); return; }
    }
    showClips(app,store,clip=>{
      position = transcriptPosition(input);
      active = idle;
      cancel.hidden = false;
      void run(clip,generation);
    },()=>!!active || !input.isConnected);
  };
  void store.list().catch(()=>new Notice('Voice storage unavailable on this device.'));
  picker.onchange = () => {
    const file = picker.files?.[0];
    picker.value = '';
    if (!file || active) return;
    active = idle;
    cancel.hidden = false;
    if (file.size > 16*1024*1024) { idle(); new Notice('Choose audio under 16 MB.'); return; }
    void save(file,generation,Date.now(),crypto.randomUUID());
  };
  const stop = () => {
    if (recorder?.state !== 'recording') return;
    button.disabled = true;
    window.clearInterval(interval);
    recorder.stop();
    stream?.getTracks().forEach(track => track.stop());
  };
  button.onclick = async () => {
    if (recorder?.state === 'recording') { stop(); return; }
    if (fallback) { new Notice('Open More → Latest recording to save your previous recording first.'); return; }
    if (active) { new Notice('Finish the other recording first.'); return; }
    position = transcriptPosition(input);
    if (useFile) { picker.click(); return; }
    const id = generation;
    active = idle;
    cancel.hidden = false;
    button.disabled = true;
    button.setText('Starting…');
    try {
      const media = await navigator.mediaDevices.getUserMedia({audio:true});
      if (id !== generation) { media.getTracks().forEach(track => track.stop()); return; }
      stream = media;
      const chunks: Blob[] = [];
      try { recorder = new MediaRecorder(stream,{audioBitsPerSecond:40000}); }
      catch { recorder = new MediaRecorder(stream); }
      const recording = recorder;
      const created = Date.now();
      const key = crypto.randomUUID();
      const upload = streamRecording(key,getRemoteClient(),()=>{
        if (id !== generation || !input.isConnected) throw new Error('Draft changed.');
      });
      let writes = Promise.resolve();
      let failed = false;
      recording.ondataavailable = event => {
        if (!event.data.size) return;
        chunks.push(event.data);
        const index=chunks.length-1;
        writes = writes.then(async()=>{
          if (failed) return;
          const data = await event.data.arrayBuffer();
          await store.append({id:key,created,type:recording.mimeType},index,data);
          if (id===generation) void upload.append(new Uint8Array(data));
        }).catch(()=>{
          failed=true;
          new Notice('Recording checkpoint failed. Keep this chat open.');
        });
      };
      recording.onerror = () => { if (id === generation) { idle(); new Notice('Recording interrupted.'); } };
      recording.onstop = () => {
        if (id === generation) {
          window.clearInterval(interval);
          media.getTracks().forEach(track => track.stop());
        }
        void writes.then(async()=>{
          const blob=new Blob(chunks,{type:recording.mimeType});
          if (failed || !blob.size) return save(blob,id,created,key,upload);
          if (id===generation) await run({id:key,created,bytes:await blob.arrayBuffer(),
            type:blob.type,parts:[],chunkCount:chunks.length},id,upload);
        }).catch(()=>{
          if (id!==generation) return;
          idle();
          new Notice('Unable to prepare the recording. Check More → Latest recording for saved audio.',10000);
        });
      };
      recording.start(4000);
      button.disabled = false;
      button.addClass('is-recording');
      button.setAttribute('aria-label','Stop and transcribe');
      const started = Date.now();
      const tick = () => {
        if (input.ownerDocument.hidden || !button.offsetWidth) { stop(); return; }
        const seconds = Math.floor((Date.now() - started) / 1000);
        button.setText(recordingLabel(seconds));
      };
      interval = window.setInterval(tick, 400);
      tick();
    } catch {
      if (id === generation) {
        useFile = true;
        idle();
        new Notice('Microphone unavailable. Allow microphone access and reopen the chat, or select an audio file.');
      }
    }
  };
  const beforeAccess = () => {
    if (active !== idle) return;
    if (recorder?.state === 'recording') stop();
    else if (!recorder && button.textContent === 'Starting…') idle();
  };
  input.ownerDocument.addEventListener('glovebox-before-authorization', beforeAccess);
  const onHidden = () => { if (input.ownerDocument.hidden && stream) stop(); };
  input.ownerDocument.addEventListener('visibilitychange', onHidden);
  return {
    cancel: () => { if (active === idle) { stop(); idle(); } },
    dispose: () => {
      stop();
      input.ownerDocument.removeEventListener('glovebox-before-authorization', beforeAccess);
      input.ownerDocument.removeEventListener('visibilitychange',onHidden);
      idle();
    },
  };
}
