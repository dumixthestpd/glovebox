import { createHash } from 'node:crypto';

import { maxAudioBytes, transcript } from '../../src/remote/voiceProtocol';
import { decodeVoice, mediaSupported } from './decodeVoice';
import { transcribePcm } from './dictation';

const retentionMs = 5 * 60 * 1000;
const maxBase64 = 512 * 1024;
type Result = { text: string };
type Job = {
  id: string;
  total: number;
  offset: number;
  pcm?: Buffer;
  media?: boolean;
  parts?: Buffer[];
  digest?: string;
  result?: Promise<Result>;
  timer?: NodeJS.Timeout;
};

// Keep the last clip per paired client in RAM across socket changes. No file
// paths come from the device. Successful jobs release all audio immediately.
export class VoiceUploads {
  private jobs = new Map<string, Job>();

  constructor(
    private readonly recognize: (pcm: Buffer) => Promise<Result> = transcribePcm,
    private readonly decode: (bytes: Buffer) => Promise<Buffer> = decodeVoice,
  ) {}

  private checkSpace(client:string, size:number) {
    for (const [owner, other] of this.jobs) {
      if (owner !== client && (other.pcm || other.parts)) size += other.total;
    }
    if (size > maxAudioBytes) throw new Error('Mac audio buffer busy. Retry the saved recording.');
  }

  // The final byte count and checksum are only known after MediaRecorder stops.
  media(client: string, params: unknown) {
    const {id, offset, data} = (params ?? {}) as Record<string,unknown>;
    if (!client || typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,96}$/.test(id)) {
      throw new Error('Invalid recording identifier.');
    }
    if (!mediaSupported && this.decode===decodeVoice) throw new Error('Missing Mac audio decoder.');
    let job=this.jobs.get(client);
    if (offset===undefined && data===undefined) return {offset:job?.media && job.id===id ? job.offset : 0};
    if (typeof offset!=='number' || !Number.isSafeInteger(offset) || offset<0 ||
        typeof data!=='string' || !data || data.length>65536) throw new Error('Invalid audio block.');
    const bytes=Buffer.from(data,'base64');
    if (bytes.toString('base64')!==data || offset+bytes.length>maxAudioBytes) throw new Error('Invalid audio block.');
    if (!job?.media || job.id!==id) {
      if (offset!==0) throw new Error('Upload expired. Retry the saved recording.');
      if (job?.result && (job.pcm || job.parts)) throw new Error('Mac is already transcribing. Try again shortly.');
      clearTimeout(job?.timer);
      job={id,media:true,parts:[],offset:0,total:0};
      this.jobs.set(client,job);
      this.expire(client,job);
    }
    if (offset>job.offset) throw new Error('Unexpected audio offset.');
    if (offset===job.offset) {
      if (!job.parts || job.digest || job.parts.length>=8192) throw new Error('Recording already finalized or too large.');
      this.checkSpace(client,job.offset+bytes.length);
      job.parts.push(bytes);
      job.offset += bytes.length;
      job.total = job.offset;
    }
    if (!job.result) this.expire(client,job);
    return {offset:job.offset};
  }

  private expire(client: string, job: Job) {
    clearTimeout(job.timer);
    job.timer = setTimeout(() => {
      if (this.jobs.get(client) === job) this.jobs.delete(client);
    }, retentionMs);
    job.timer.unref();
  }

  upload(client: string, params: unknown) {
    const { id, total, offset, data } = (params ?? {}) as Record<string, unknown>;
    if (!client || typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id) ||
        typeof total !== 'number' || !Number.isSafeInteger(total) || total < 3200 || total % 2 ||
        typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset % 2 ||
        typeof data !== 'string' || !data || data.length > maxBase64) throw new Error('Invalid audio upload.');
    if (total > maxAudioBytes) throw new Error('Recording exceeds the Mac audio buffer limit.');
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length % 2 || bytes.toString('base64') !== data || offset + bytes.length > total) {
      throw new Error('Invalid audio block.');
    }
    let job = this.jobs.get(client);
    if (job?.media || job?.id !== id) {
      if (offset !== 0) throw new Error('Upload expired. Retry the saved recording.');
      if (job?.result && (job.pcm || job.parts)) throw new Error('Mac is already transcribing. Try again shortly.');
      this.checkSpace(client,total);
      clearTimeout(job?.timer);
      job = { id, total, offset: 0, pcm: Buffer.alloc(total) };
      this.jobs.set(client, job);
    }
    if (total !== job.total || offset > job.offset) throw new Error('Unexpected audio offset.');
    if (offset === job.offset && job.pcm) {
      bytes.copy(job.pcm, offset);
      job.offset += bytes.length;
    }
    // A duplicate packet can mean its acknowledgement was lost. Reply with
    // the first missing byte even when a retry starts again at offset zero.
    if (!job.result) this.expire(client, job);
    return { offset: job.offset };
  }

  async finish(client: string, params: unknown): Promise<Result> {
    const job = this.jobs.get(client);
    const {id,media,total,sha256}=(params??{}) as Record<string,unknown>;
    if (!job || job.id!==id || !!job.media!==(media===true) || job.offset!==job.total ||
        (job.media && (total!==job.offset || typeof sha256!=='string' || !/^[0-9a-f]{64}$/.test(sha256)))) {
      throw new Error('Incomplete audio. Retry the saved recording.');
    }
    const digest=job.media ? sha256 as string : job.id;
    if (job.digest && job.digest!==digest) throw new Error('Recording has changed.');
    if (job.result) return job.result;
    const bytes=job.parts ? Buffer.concat(job.parts,job.offset) : job.pcm;
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== digest) {
      clearTimeout(job.timer);
      this.jobs.delete(client);
      throw new Error('Audio integrity check failed. Retry the saved recording.');
    }
    clearTimeout(job.timer);
    try {
      // Never cache empty or degenerate recognition as a successful retry.
      job.digest=digest;
      const inference=job.media ? this.decode(bytes).then(pcm=>this.recognize(pcm)) : this.recognize(bytes);
      job.result = inference.then(({text}) => ({text: transcript(text)}));
      const result = await job.result;
      job.pcm = undefined;
      job.parts = undefined;
      return result;
    } catch (error) {
      job.result = undefined;
      throw error;
    } finally {
      this.expire(client, job);
    }
  }
}
