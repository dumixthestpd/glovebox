/** @jest-environment jsdom */
import { audioParts, looping, recognizeParts } from '../../../src/remote/voiceParts';

test('detects repeated output instead of pasting it', () => {
  for (const s of ['O O O O','o, O. O o', 'OOOOOOOOOO', '嗯嗯嗯嗯嗯嗯嗯', 'test test test test test test']) expect(looping(s)).toBe(true);
  expect(looping('One, two, O O, then continue.')).toBe(false);
});
test.each([15, 45, 61, 120])('%i seconds is one complete transcription request', async seconds => {
  const audio = new Float32Array(16000 * seconds).fill(.5);
  const send = jest.fn().mockResolvedValue('whole recording');
  await recognizeParts(audioParts(audio), [], send, async()=>{});
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toBe(audio);
});
test('old partial transcripts cannot skip the first new, larger request', async () => {
  const { resumeTranscript } = await import('@/remote/voiceParts');
  expect(resumeTranscript({parts:['old fragment']})).toEqual([]);
  expect(resumeTranscript({parts:['old complete'],completed:123})).toEqual(['old complete']);
  expect(resumeTranscript({parts:['new block'],partSeconds:120})).toEqual(['new block']);
});
test('retry resumes at the failed part, keeps successful words and rejects loops', async () => {
  const saved:string[]=[];
  const parts=[new Float32Array(16000).fill(.2),new Float32Array(16000).fill(.4)];
  const send=jest.fn().mockResolvedValueOnce('first').mockRejectedValueOnce(new Error('offline'));
  const save=async()=>{};
  await expect(recognizeParts(parts,saved,send,save)).rejects.toThrow('offline');
  expect(saved).toEqual(['first']);
  send.mockResolvedValueOnce('O O O O');
  await expect(recognizeParts(parts,saved,send,save)).rejects.toThrow(/repet/i);
  expect(saved).toEqual(['first']);
  send.mockResolvedValueOnce('last');
  expect(await recognizeParts(parts,saved,send,save)).toBe('first last');
  expect(send).toHaveBeenCalledTimes(4);
});

test('dictation runs past the old timer and keeps every sample beyond the Mac request limit',async()=>{
  const {decodeRecording,recordingLabel}=await import('@/remote/voiceParts');
  expect(recordingLabel(125)).toBe('Stop 2:05');
  const samples=new Float32Array(125*16000);
  const parts=await decodeRecording(new Blob(['mic']),async()=>samples);
  expect(parts.reduce((n,p)=>n+p.length,0)).toBe(samples.length);
  expect(parts).toHaveLength(2);
  expect(parts.every(p=>p.length<=120*16000 && p.length>=16000)).toBe(true);
  expect(parts[1].byteOffset).toBe(parts[0].byteLength);
});
