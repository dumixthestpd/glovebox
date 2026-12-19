import { Notice, setIcon } from 'obsidian';

import { getRemoteClient } from './registration';
import { insertTranscript, transcriptPosition } from './transcript';

async function pcm(clip: Blob): Promise<string> {
  if (!clip.size || clip.size > 16 * 1024 * 1024) throw new Error('Choose a short recording under 16 MB.');
  const decoder = new OfflineAudioContext(1, 1, 16000);
  const audio = await decoder.decodeAudioData(await clip.arrayBuffer());
  if (audio.duration > 120) throw new Error('Choose up to two minutes of speech.');
  const samples = audio.getChannelData(0);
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

export function mountDictation(container: HTMLElement, input: HTMLTextAreaElement) {
  const workspace = container.querySelector('button.pocket-codex-host-choice');
  if (!workspace) return { cancel: () => {}, dispose: () => {} };
  const row = container.createDiv({ cls: 'glovebox-voice-row' });
  container.prepend(row);
  row.appendChild(workspace);
  const button = row.createEl('button', { attr: {type:'button'} });
  const cancel = row.createEl('button', { text: 'Cancel',attr:{type:'button'} });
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
  cancel.onclick = idle;
  const run = async (clip: Blob, id: number) => {
    if (id !== generation) return;
    button.disabled = true;
    button.setText('Transcribing…');
    try {
      const data = await pcm(clip);
      if (id !== generation) return;
      const result = await getRemoteClient().rpc<{text:string}>('voice.transcribe',{ data });
      if (id !== generation || !input.isConnected) return;
      if (!result.text) { new Notice('No speech detected.'); return; }
      insertTranscript(input, result.text, position);
      // Never move focus away from a password field or another editor.
    } catch (e) {
      if (id === generation) new Notice('Dictation failed. ' + String(e));
    } finally {
      if (id === generation) idle();
    }
  };
  picker.onchange = () => {
    const file = picker.files?.[0];
    picker.value = '';
    if (!file || active) return;
    active = idle;
    cancel.hidden = false;
    void run(file,generation);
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
      recording.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
      recording.onerror = () => { if (id === generation) { idle(); new Notice('Recording interrupted.'); } };
      recording.onstop = () => {
        if (id !== generation) return;
        window.clearInterval(interval);
        stream?.getTracks().forEach(track => track.stop());
        void run(new Blob(chunks, { type: recording.mimeType }), id);
      };
      recording.start();
      button.disabled = false;
      button.addClass('is-recording');
      button.setAttribute('aria-label','Stop and transcribe');
      const started = Date.now();
      const tick = () => {
        if (input.ownerDocument.hidden || !button.offsetWidth) { idle(); return; }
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
  const onHidden = () => { if (input.ownerDocument.hidden && stream) idle(); };
  input.ownerDocument.addEventListener('visibilitychange', onHidden);
  return {
    cancel: () => { if (active === idle) idle(); },
    dispose: () => {
      input.ownerDocument.removeEventListener('glovebox-before-authorization', beforeAccess);
      input.ownerDocument.removeEventListener('visibilitychange',onHidden);
      idle();
    },
  };
}
