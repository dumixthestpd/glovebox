import type { RemoteClient } from './RemoteClient';
import { retryTransfer } from './ReviewTransfer';
import { maxAudioBytes, transcript } from './voiceProtocol';

const blockBytes = 384 * 1024;

function pcm16(samples: Float32Array) {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(i * 2, Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32768))), true);
  }
  return bytes;
}

function encode(bytes: Uint8Array) {
  let raw = '';
  for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(raw);
}

export async function sendRecording(
  samples: Float32Array,
  client: Pick<RemoteClient, 'rpc'>,
  check: () => void,
  progress: (label: string) => void,
): Promise<string> {
  if (samples.length < 1600) throw new Error('Recording too short.');
  if (samples.length * 2 > maxAudioBytes) throw new Error('Recording exceeds the 128 MiB decoded audio limit.');
  const bytes = pcm16(samples);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const id = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2,'0')).join('');
  const total = bytes.length;
  let offset = 0;
  while (offset < total) {
    check();
    progress('Uploading ' + Math.floor(offset / total * 100) + '%');
    const data = encode(bytes.subarray(offset, offset + blockBytes));
    let received: { offset: number };
    try {
      received = await retryTransfer(() => {
        check();
        return client.rpc<{offset:number}>('voice.upload', { id, total, offset, data });
      });
    } catch (error) {
      if (offset !== 0 || !String(error).includes('Unknown RPC method: voice.upload')) throw error;
      // Compatibility with older gateways. Never split a long recording into multiple recognitions.
      if (samples.length > 120 * 16000) throw new Error('Update the Mac gateway for longer recordings.', {cause:error});
      check();
      progress('Transcribing…');
      return transcript((await client.rpc<{text:string}>('voice.transcribe', { data: encode(bytes) })).text);
    }
    if (!Number.isSafeInteger(received.offset) || received.offset <= offset ||
        received.offset > total || received.offset % 2) throw new Error('Invalid audio upload acknowledgement.');
    offset = received.offset;
  }
  check();
  progress('Transcribing…');
  const result = await retryTransfer(() => {
    check();
    return client.rpc<{text:string}>('voice.transcribe', { id, total });
  });
  return transcript(result.text);
}

export function recordingLabel(seconds:number) {
  return 'Stop ' + Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2,'0');
}

export async function decodeRecording(clip: Blob) {
  if (!clip.size) throw new Error('The recording is empty.');
  const decoder = new OfflineAudioContext(1, 1, 16000);
  const audio = await decoder.decodeAudioData(await clip.arrayBuffer());
  return audio.getChannelData(0);
}
