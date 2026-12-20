import { type App, Notice, setIcon } from 'obsidian';

import { getRemoteClient } from './registration';
import { insertTranscript, transcriptPosition } from './transcript';
import { type Clip, clipStore, showClips } from './VoiceClips';
import { audioParts, recognizeParts } from './voiceParts';

async function decode(clip: Blob) {
  if (!clip.size || clip.size > 16 * 1024 * 1024) throw new Error('Choose a short recording under 16 MB.');
  const decoder = new OfflineAudioContext(1, 1, 16000);
  const audio = await decoder.decodeAudioData(await clip.arrayBuffer());
  if (audio.duration > 120) throw new Error('Choose up to two minutes of speech.');
  return audioParts(audio.getChannelData(0));
}

function pcm(samples:Float32Array) {
  const bytes = new Uint8Array(samples.length * 2);
  const data = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; ++i) {
    data.setInt16(2 * i, Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32768))), true);
  }
  let raw = '';
  for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(raw);
}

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
  const run = async (clip: Clip, id: number) => {
    if (id !== generation) return;
    button.disabled = true;
    button.setText('Transcribing…');
    const check = () => {
      if (id !== generation || !input.isConnected) throw new Error('Draft changed.');
    };
    try {
      const parts = await decode(new Blob([clip.bytes],{type:clip.type}));
      check();
      const text = await recognizeParts(parts,clip.parts,async (part,index)=>{
        check();
        button.setText('Transcribing ' + (index+1) + '/' + parts.length);
        const result = await getRemoteClient().rpc<{text:string}>('voice.transcribe',{data:pcm(part)});
        check();
        return result.text;
      },async()=>{ await store.put(clip); });
      check();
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
  const save = async (blob:Blob,id:number,created:number,key:string) => {
    if (!blob.size) { if (id === generation) { idle(); new Notice('Microphone returned no audio.'); } return; }
    const clip:Clip = {id:key,created,bytes:await blob.arrayBuffer(),type:blob.type,parts:[]};
    try {
      await store.put(clip);
      fallback = undefined;
      if (id === generation) await run(clip,id);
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
      const recording = recorder = new MediaRecorder(stream);
      const created = Date.now();
      const key = crypto.randomUUID();
      let writes = Promise.resolve();
      recording.ondataavailable = event => {
        if (!event.data.size) return;
        chunks.push(event.data);
        if (recording.state === 'inactive') return;
        const snapshot = new Blob(chunks,{type:recording.mimeType});
        writes = writes.then(async()=>{
          await store.put({id:key,created,bytes:await snapshot.arrayBuffer(),type:snapshot.type,parts:[]});
        }).catch(()=>{ new Notice('Recording checkpoint failed. Keep this chat open.'); });
      };
      recording.onerror = () => { if (id === generation) { idle(); new Notice('Recording interrupted.'); } };
      recording.onstop = () => {
        if (id === generation) {
          window.clearInterval(interval);
          media.getTracks().forEach(track => track.stop());
        }
        void writes.then(()=>save(new Blob(chunks,{type:recording.mimeType}),id,created,key));
      };
      recording.start(4000);
      button.disabled = false;
      button.addClass('is-recording');
      button.setAttribute('aria-label','Stop and transcribe');
      const started = Date.now();
      const tick = () => {
        if (input.ownerDocument.hidden || !button.offsetWidth) { stop(); return; }
        const seconds = Math.floor((Date.now() - started) / 1000);
        if (seconds >= 115) { stop(); return; }
        button.setText('Stop ' + Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2,'0'));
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
