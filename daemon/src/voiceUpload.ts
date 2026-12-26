import { createHash } from 'node:crypto';

import { maxAudioBytes, transcript } from '../../src/remote/voiceProtocol';
import { transcribePcm } from './dictation';

const retentionMs = 5 * 60 * 1000;
const maxBase64 = 512 * 1024;
type Result = { text: string };
type Job = {
  id: string;
  total: number;
  offset: number;
  pcm?: Buffer;
  result?: Promise<Result>;
  timer?: NodeJS.Timeout;
};

// Keep the last clip per paired client in RAM across socket changes. No file
// paths come from the device. Successful jobs release all audio immediately.
export class VoiceUploads {
  private jobs = new Map<string, Job>();

  constructor(private readonly recognize: (pcm: Buffer) => Promise<Result> = transcribePcm) {}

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
    if (job?.id !== id) {
      if (offset !== 0) throw new Error('Upload expired. Retry the saved recording.');
      if (job?.result && job.pcm) throw new Error('Mac is already transcribing. Try again shortly.');
      let size = total;
      for (const [owner, other] of this.jobs) {
        if (owner !== client && other.pcm) size += other.total;
      }
      if (size > maxAudioBytes) throw new Error('Mac audio buffer busy. Retry the saved recording.');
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
    if (!job || job.id !== (params as {id?: unknown} | null)?.id || job.offset !== job.total) {
      throw new Error('Incomplete audio. Retry the saved recording.');
    }
    if (job.result) return job.result;
    if (!job.pcm || createHash('sha256').update(job.pcm).digest('hex') !== job.id) {
      clearTimeout(job.timer);
      this.jobs.delete(client);
      throw new Error('Audio integrity check failed. Retry the saved recording.');
    }
    clearTimeout(job.timer);
    try {
      // Never cache empty or degenerate recognition as a successful retry.
      job.result = this.recognize(job.pcm).then(({text}) => ({text: transcript(text)}));
      const result = await job.result;
      job.pcm = undefined;
      return result;
    } catch (error) {
      job.result = undefined;
      throw error;
    } finally {
      this.expire(client, job);
    }
  }
}
