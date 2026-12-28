import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, open, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { maxAudioBytes } from '../../src/remote/voiceProtocol';

const ffmpeg = ['/opt/homebrew/bin/ffmpeg','/usr/local/bin/ffmpeg','/usr/bin/ffmpeg'].find(path => existsSync(path));
export const mediaSupported = !!ffmpeg;

function demuxer(bytes: Buffer) {
  if (bytes.toString('ascii',4,8)==='ftyp') return 'mov';
  if (bytes.subarray(0,4).toString('hex')==='1a45dfa3') return 'matroska';
  if (bytes.toString('ascii',0,4)==='OggS') return 'ogg';
  throw new Error('Unsupported recording container.');
}

// Give FFmpeg a seekable descriptor for MP4 files with trailing metadata.
// Unlink the private file before writing any audio. No URL or path comes from the client.
let decoding = false;
export async function decodeVoice(bytes: Buffer): Promise<Buffer> {
  if (decoding) throw new Error('Mac audio decoder busy. Retry shortly.');
  decoding = true;
  try { return await decodeFile(bytes); }
  finally { decoding = false; }
}

async function decodeFile(bytes: Buffer): Promise<Buffer> {
  const format = demuxer(bytes);
  if (!ffmpeg) throw new Error('Missing Mac audio decoder.');
  const dir = await mkdtemp(join(tmpdir(),'glovebox-audio-'));
  const path = join(dir,'input');
  const file = await open(path,'wx+',0o600).catch(async error=>{
    await rmdir(dir);
    throw error;
  });
  try {
    await unlink(path);
    await rmdir(dir);
    const {bytesWritten} = await file.write(bytes,0,bytes.length,0);
    if (bytesWritten !== bytes.length) throw new Error('Cannot prepare the complete recording.');
    return await new Promise<Buffer>((resolve,reject)=>{
      const child = spawn(ffmpeg,[
        '-nostdin','-hide_banner','-v','error','-xerror','-threads','1',
        '-protocol_whitelist','fd','-f',format,
        ...(format==='mov' ? ['-enable_drefs','0','-use_absolute_path','0'] : []),
        '-fd','0','-i','fd:','-map','0:a:0','-vn','-sn','-dn',
        '-ac','1','-ar','16000','-f','s16le','pipe:1',
      ],{stdio:[file.fd,'pipe','ignore'],timeout:Math.min(90000,30000+Math.ceil(bytes.length/2048)),killSignal:'SIGKILL',env:{PATH:'/usr/bin:/bin'}});
      const pieces:Buffer[]=[];
      let size=0;
      child.stdout!.on('data',(chunk:Buffer)=>{
        size+=chunk.length;
        if (size>maxAudioBytes) child.kill('SIGKILL');
        else pieces.push(chunk);
      });
      child.once('error',()=>reject(new Error('Cannot start the Mac audio decoder.')));
      child.once('close',code=>{
        if (size>maxAudioBytes) reject(new Error('Decoded recording exceeds the Mac audio limit.'));
        else if (code!==0 || size<3200 || size%2) reject(new Error('Mac could not decode the complete recording.'));
        else resolve(Buffer.concat(pieces,size));
      });
    });
  } finally { await file.close(); }
}
