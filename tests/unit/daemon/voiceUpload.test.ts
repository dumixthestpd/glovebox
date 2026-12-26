/** @jest-environment node */
import { createHash, webcrypto } from 'node:crypto';

import { VoiceUploads } from '../../../daemon/src/voiceUpload';
import { maxAudioBytes, voiceTimeoutMs } from '../../../src/remote/voiceProtocol';
import { sendRecording } from '../../../src/remote/voiceRecording';

if (!globalThis.crypto?.subtle) Object.defineProperty(globalThis, 'crypto', { value: webcrypto });

function fixture() {
  const recognize = jest.fn(async (pcm: Buffer) => ({ text: 'one continuous sentence' }));
  const server = new VoiceUploads(recognize);
  const rpc = async <T>(method: string, payload: unknown) =>
    (method === 'voice.upload' ? server.upload('ipad',payload) : await server.finish('ipad',payload)) as T;
  return { server, recognize, rpc };
}

const nothing = () => {};

test.each([45, 120, 125, 300])('%i seconds go through a single model call with every sample in order', async seconds => {
  const { rpc, recognize } = fixture();
  const samples = new Float32Array(seconds * 16000);
  samples[0] = -1;
  const probe = Math.min(samples.length / 2, 120 * 16000);
  samples[probe] = 0.5;
  samples[samples.length - 1] = 1;
  const labels: string[] = [];
  expect(await sendRecording(samples, {rpc}, nothing, label => labels.push(label))).toBe('one continuous sentence');
  expect(recognize).toHaveBeenCalledTimes(1);
  const pcm = recognize.mock.calls[0][0];
  expect(pcm.length).toBe(samples.length * 2);
  expect(pcm.readInt16LE(0)).toBe(-32768);
  expect(pcm.readInt16LE(probe * 2)).toBe(16384);
  expect(pcm.readInt16LE(pcm.length - 2)).toBe(32767);
  expect(labels.filter(x => x.startsWith('Transcribing'))).toEqual(['Transcribing…']);
});

test('lost acknowledgements during upload and after inference never duplicate audio or recognition', async () => {
  const { rpc, recognize } = fixture();
  const failed = new Set<string>();
  const retry = async <T>(method: string, payload: unknown) => {
    const result = await rpc<T>(method,payload);
    if (!failed.has(method)) {
      failed.add(method);
      throw new Error('Connection to the Glovebox daemon was lost');
    }
    return result;
  };
  expect(await sendRecording(new Float32Array(125 * 16000), {rpc:retry}, nothing, nothing)).toBe('one continuous sentence');
  expect(failed.size).toBe(2);
  expect(recognize).toHaveBeenCalledTimes(1);
});

test('a cancelled upload never starts inference and Retry resumes at the acknowledged byte', async () => {
  const { rpc, recognize } = fixture();
  const samples = new Float32Array(20 * 16000);
  let cancelled = false;
  const offsets: number[] = [];
  const send = async <T>(method: string, payload: unknown) => {
    const result = await rpc<T>(method,payload);
    if (method === 'voice.upload') {
      offsets.push((payload as {offset:number}).offset);
      cancelled = true;
    }
    return result;
  };
  await expect(sendRecording(samples,{rpc:send},()=>{ if (cancelled) throw new Error('cancelled'); },nothing)).rejects.toThrow('cancelled');
  expect(recognize).not.toHaveBeenCalled();
  await sendRecording(samples,{rpc:send},nothing,nothing);
  expect(offsets[0]).toBe(0);
  expect(offsets[1]).toBe(0);
  expect(offsets[2]).toBeGreaterThan(0);
  expect(recognize).toHaveBeenCalledTimes(1);
});

function block(bytes:Buffer) {
  return {id:createHash('sha256').update(bytes).digest('hex'),total:bytes.length,offset:0,data:bytes.toString('base64')};
}

test('rejects missing, misordered, corrupt and foreign audio before starting the model', async () => {
  const { server, recognize } = fixture();
  const part = block(Buffer.alloc(32000));
  expect(()=>server.upload('a',{...part,total:2**32})).toThrow();
  expect(()=>server.upload('a',{...part,offset:2})).toThrow();
  server.upload('a',{...part,data:Buffer.alloc(16000).toString('base64')});
  await expect(server.finish('a',{id:part.id})).rejects.toThrow();
  server.upload('a',{...part,offset:16000,data:Buffer.alloc(16000,1).toString('base64')});
  await expect(server.finish('a',{id:part.id})).rejects.toThrow();
  server.upload('a',part);
  await expect(server.finish('b',{id:part.id})).rejects.toThrow();
  expect(recognize).not.toHaveBeenCalled();
});

test('a running job is shared across reconnects and failed jobs can be retried', async () => {
  const { server, recognize } = fixture();
  const part = block(Buffer.alloc(32000));
  server.upload('a',part);
  recognize.mockRejectedValueOnce(new Error('busy'));
  await expect(server.finish('a',part)).rejects.toThrow('busy');
  const a = server.finish('a',part);
  const b = server.finish('a',part);
  expect(await a).toEqual(await b);
  expect(recognize).toHaveBeenCalledTimes(2);
});

test.each(['O O O O', '   '])('a bad transcript %j is never cached as a completed job', async text => {
  const {rpc, recognize} = fixture();
  recognize.mockResolvedValueOnce({text});
  const audio = new Float32Array(16000);
  await expect(sendRecording(audio,{rpc},nothing,nothing)).rejects.toThrow();
  await expect(sendRecording(audio,{rpc},nothing,nothing)).resolves.toBe('one continuous sentence');
  expect(recognize).toHaveBeenCalledTimes(2);
});

test('a provider timeout requires explicit Retry and does not run the model repeatedly', async () => {
  const {rpc, recognize} = fixture();
  recognize.mockRejectedValueOnce(new Error('Mac transcription interrupted or timed out.'));
  await expect(sendRecording(new Float32Array(16000),{rpc},nothing,nothing)).rejects.toThrow('interrupted');
  expect(recognize).toHaveBeenCalledTimes(1);
});

test('an older gateway gets one inline short recording but never multiple utterances', async () => {
  const calls:string[] = [];
  const rpc = async <T>(method:string) => {
    calls.push(method);
    if (method === 'voice.upload') throw new Error('Unknown RPC method: voice.upload');
    return {text:'legacy transcript'} as T;
  };
  await expect(sendRecording(new Float32Array(16000),{rpc},nothing,nothing)).resolves.toBe('legacy transcript');
  await expect(sendRecording(new Float32Array(121 * 16000),{rpc},nothing,nothing)).rejects.toThrow('Update the Mac');
  expect(calls).toEqual(['voice.upload','voice.transcribe','voice.upload']);
});

test('a stalled acknowledgement stops the upload before inference', async () => {
  const rpc = jest.fn().mockResolvedValue({offset:0});
  await expect(sendRecording(new Float32Array(16000),{rpc},nothing,nothing)).rejects.toThrow('acknowledgement');
  expect(rpc).toHaveBeenCalledTimes(1);
});

test('uncompleted uploads expire after five minutes, and one device cannot evict another', async () => {
  jest.useFakeTimers();
  try {
    const {server} = fixture();
    const a = block(Buffer.alloc(32000));
    const b = block(Buffer.alloc(32000,1));
    server.upload('ipad',a);
    server.upload('phone',b);
    server.upload('phone',a);
    await expect(server.finish('phone',b)).rejects.toThrow('Incomplete');
    await expect(server.finish('ipad',a)).resolves.toBeDefined();
    jest.advanceTimersByTime(300001);
    await expect(server.finish('phone',a)).rejects.toThrow('Incomplete');
    await expect(server.finish('ipad',a)).rejects.toThrow('Incomplete');
  } finally {
    jest.useRealTimers();
  }
});

test('recognition time scales with decoded audio length within the host watchdog bounds', () => {
  expect(voiceTimeoutMs(undefined)).toBe(90000);
  expect(voiceTimeoutMs(300 * 32000)).toBe(90000);
  expect(voiceTimeoutMs(1200 * 32000)).toBe(240000);
  expect(voiceTimeoutMs(maxAudioBytes * 2)).toBe(740000);
});
