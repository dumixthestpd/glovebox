/** @jest-environment node */
import { createHash, webcrypto } from 'node:crypto';

import { VoiceUploads } from '../../../daemon/src/voiceUpload';
import { streamRecording, submitClip } from '../../../src/remote/voiceRecording';

if (!globalThis.crypto?.subtle) Object.defineProperty(globalThis, 'crypto', {value:webcrypto});

const id = '4a2cdb58-acfb-4a64-aad0-1bb7f6c6aa12';
const source = new Uint8Array(235341).map((_,i) => i % 251);
const digest = createHash('sha256').update(source).digest('hex');
const noop = () => {};
function fixture() {
  const decode = jest.fn(async (bytes: Buffer) => Buffer.concat([bytes,Buffer.alloc(1)]));
  const recognize = jest.fn(async (_pcm: Buffer) => ({text:'whole speech'}));
  const server = new VoiceUploads(recognize,decode);
  const blocks: number[] = [];
  const rpc = async <T>(method: string, params: unknown) => {
    const data = (params as {data?:string}).data;
    if (data) blocks.push(Buffer.from(data,'base64').length);
    if (method === 'voice.media') return server.media('device',params) as T;
    if (method === 'voice.transcribe') return await server.finish('device',params) as T;
    throw new Error('Unexpected RPC '+method);
  };
  return {decode,recognize,server,blocks,rpc};
}

test('checkpoints transfer during capture, with recognition gated on Stop and the complete digest', async () => {
  const {rpc,server,decode,recognize,blocks} = fixture();
  const stream = streamRecording(id,{rpc},noop);
  await stream.append(source.slice(0,21541));
  await stream.append(source.slice(21541,114557));
  expect(server.media('device',{id}).offset).toBe(114557);
  expect(decode).not.toHaveBeenCalled();
  expect(recognize).not.toHaveBeenCalled();
  const labels:string[] = [];
  await expect(stream.finish(source,label=>labels.push(label))).resolves.toBe('whole speech');
  expect(Math.max(...blocks)).toBeLessThanOrEqual(48*1024);
  expect(blocks.reduce((a,b)=>a+b,0)).toBe(source.length);
  expect(decode).toHaveBeenCalledTimes(1);
  expect(decode.mock.calls[0][0].equals(Buffer.from(source))).toBe(true);
  expect(recognize).toHaveBeenCalledTimes(1);
  expect(labels.filter(label=>label.startsWith('Transcribing'))).toEqual(['Transcribing…']);
});

test('retry after a lost packet ack and lost transcript does not append twice or run inference twice', async () => {
  const {rpc,recognize,decode} = fixture();
  const drops = new Set<string>();
  const flaky = async <T>(method:string, params:unknown) => {
    const result=await rpc<T>(method,params);
    if (((params as {data?:string}).data || method==='voice.transcribe') && !drops.has(method)) {
      drops.add(method);
      throw new Error('Connection to the Glovebox daemon was lost');
    }
    return result;
  };
  const stream=streamRecording(id,{rpc:flaky},noop);
  await expect(stream.finish(source,noop)).resolves.toBe('whole speech');
  await expect(streamRecording(id,{rpc},noop).finish(source,noop)).resolves.toBe('whole speech');
  expect(drops.size).toBe(2);
  expect(recognize).toHaveBeenCalledTimes(1);
  expect(decode).toHaveBeenCalledTimes(1);
});

test('an offline capture catches up from the saved recording even if the gateway restarted', async () => {
  const {rpc,recognize}=fixture();
  let offline=true;
  const stream=streamRecording(id,{rpc:async <T>(m:string,p:unknown)=>{
    if (offline) throw new Error('Cannot reach the Mac after 3 retries');
    return rpc<T>(m,p);
  }},noop);
  await stream.append(source.slice(0,15553));
  offline=false;
  expect(recognize).not.toHaveBeenCalled();
  await expect(stream.finish(source,noop)).resolves.toBe('whole speech');
  expect(recognize).toHaveBeenCalledTimes(1);
});

test('wrong digest, foreign client, missing bytes and gaps cannot trigger decoding', async () => {
  const {server,decode}=fixture();
  const packet={id,offset:0,data:Buffer.from([1,2,3]).toString('base64')};
  server.media('device',packet);
  const final={id,media:true,total:3,sha256:digest};
  expect(()=>server.media('device',{...packet,offset:5})).toThrow();
  await expect(server.finish('other',final)).rejects.toThrow();
  await expect(server.finish('device',{...final,total:4})).rejects.toThrow();
  await expect(server.finish('device',final)).rejects.toThrow(/integrity/i);
  expect(decode).not.toHaveBeenCalled();
});

test('an older saved iPad recording with a missing MIME type transfers its original bytes',async()=>{
  const {rpc,decode}=fixture();
  const bytes = source.slice();
  bytes.set([102,116,121,112],4);
  const clip={id,bytes:bytes.buffer,type:''};
  await expect(submitClip(clip,{rpc},noop,noop)).resolves.toBe('whole speech');
  expect(decode.mock.calls[0][0].equals(Buffer.from(bytes))).toBe(true);
});

test('the recording resumes automatically after the Mac loses a partial upload',async()=>{
  const first=fixture();
  const second=fixture();
  let uploaded=0;
  const rpc=async<T>(m:string,p:unknown)=>{
    const server=uploaded ? second : first;
    if ((p as {data?:string}).data) uploaded++;
    return server.rpc<T>(m,p);
  };
  await expect(streamRecording(id,{rpc},noop).finish(source,noop)).resolves.toBe('whole speech');
  expect(first.recognize).not.toHaveBeenCalled();
  expect(second.recognize).toHaveBeenCalledTimes(1);
  expect(second.decode.mock.calls[0][0].equals(Buffer.from(source))).toBe(true);
});

test('an interrupted final decode shares the same job while a second client waits',async()=>{
  const {server,decode,recognize}=fixture();
  const data=Buffer.alloc(32001);
  const payload={id,media:true,sha256:createHash('sha256').update(data).digest('hex'),total:data.length};
  server.media('device',{id,offset:0,data:data.toString('base64')});
  const first=server.finish('device',payload);
  const second=server.finish('device',payload);
  expect(await first).toEqual(await second);
  expect(decode).toHaveBeenCalledTimes(1);
  expect(recognize).toHaveBeenCalledTimes(1);
});

test('a decoder timeout never forces a large second upload or runs inference on a partial clip',async()=>{
  const {rpc,recognize,decode}=fixture();
  const bytes=source.slice();
  decode.mockRejectedValueOnce(new Error('Mac could not decode the complete recording.'));
  await expect(submitClip({id,bytes:bytes.buffer,type:'audio/mp4'},{rpc},noop,noop)).rejects.toThrow('Mac could not decode');
  expect(recognize).not.toHaveBeenCalled();
});
