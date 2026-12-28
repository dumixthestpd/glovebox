import type { RemoteClient } from './RemoteClient';
import { retryTransfer } from './ReviewTransfer';
import { maxAudioBytes, transcript } from './voiceProtocol';

const blockBytes = 48 * 1024;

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

async function checksum(bytes: Uint8Array<ArrayBuffer>) {
  const digest = await crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2,'0')).join('');
}

// Capture is saved independently of the network. A failed early upload is
// recovered by querying the Mac's contiguous offset after Stop or Retry.
export function streamRecording(id: string, client: Pick<RemoteClient,'rpc'>, check:()=>void) {
  let pending = Promise.resolve();
  let offset = 0;
  let paused = false;
  let stopped = false;
  const send = async (bytes: Uint8Array, start: number) => {
    const data=encode(bytes.subarray(0,blockBytes));
    const reply=await retryTransfer(()=>{
      check();
      return client.rpc<{offset:number}>('voice.media',{id,offset:start,data});
    });
    if (!Number.isSafeInteger(reply.offset) || reply.offset<=start || reply.offset>start+bytes.length) {
      throw new Error('Invalid audio upload acknowledgement.');
    }
    return reply.offset;
  };
  return {
    append(bytes:Uint8Array) {
      pending=pending.then(async()=>{
        let sent=0;
        while (!paused && !stopped && sent<bytes.length) {
          const next=await send(bytes.subarray(sent),offset);
          sent+=next-offset;
          offset=next;
        }
      }).catch(()=>{paused=true;});
      return pending;
    },
    async finish(bytes:Uint8Array<ArrayBuffer>, progress:(label:string)=>void) {
      stopped=true;
      await pending;
      check();
      if (!bytes.length || bytes.length>maxAudioBytes) throw new Error('Invalid recording size.');
      const total=bytes.length;
      const sha256=await checksum(bytes);
      const status=await retryTransfer(()=>{
        check();
        return client.rpc<{offset:number}>('voice.media',{id});
      });
      offset=status.offset;
      if (!Number.isSafeInteger(offset) || offset<0 || offset>total) throw new Error('Invalid audio upload acknowledgement.');
      let restored = false;
      while (offset<total) {
        check();
        progress('Uploading '+Math.floor(offset / total * 100)+'%');
        try {
          offset=await send(bytes.subarray(offset),offset);
        } catch (error) {
          // One host restart during upload is safe to recover before inference.
          if (restored || !offset || !String(error).includes('Upload expired.')) throw error;
          restored=true;
          offset=0;
        }
      }
      check();
      progress('Transcribing…');
      const result=await retryTransfer(()=>{
        check();
        return client.rpc<{text:string}>('voice.transcribe',{id,media:true,total,sha256});
      });
      return transcript(result.text);
    },
  };
}

export async function submitClip(
  clip:{id:string;bytes:ArrayBuffer;type:string},
  client: Pick<RemoteClient,'rpc'>,
  check:()=>void,
  progress:(label:string)=>void,
  stream?:ReturnType<typeof streamRecording>,
) {
  const bytes=new Uint8Array(clip.bytes);
  const signature = String.fromCharCode(...bytes.subarray(0,8));
  const known = signature.slice(4)==='ftyp' || signature.startsWith('OggS') || signature.startsWith('\x1a\x45\xdf\xa3');
  if (stream || known || /^(audio|video)\/(mp4|x-m4a|m4a|webm|ogg)/i.test(clip.type)) {
    try {
      return await (stream??streamRecording(clip.id,client,check)).finish(bytes,progress);
    } catch (error) {
      if (!/Unknown RPC method: voice.media|Missing Mac audio decoder|Unsupported recording container/.test(String(error))) throw error;
    }
  }
  check();
  const samples=await decodeRecording(new Blob([clip.bytes],{type:clip.type}));
  check();
  return sendRecording(samples,client,check,progress);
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
  const id = await checksum(bytes);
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
