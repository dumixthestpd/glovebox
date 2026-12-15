import { decodeAudio, transcribe } from '../../../daemon/src/dictation';
import { insertTranscript } from '../../../src/remote/transcript';

it('accepts only bounded mono PCM for local dictation', () => {
  const pcm = Buffer.alloc(16000);
  expect(decodeAudio(pcm.toString('base64'))).toEqual(pcm);
  for(const bad of [null, '', 'not audio', Buffer.alloc(32001).toString('base64'), 'a'.repeat(5200000)]) {
    expect(() => decodeAudio(bad)).toThrow();
  }
});

it('replaces the selection, dispatches input, and never sends the message', () => {
  const input = { selectionStart:2,selectionEnd:4, setRangeText:jest.fn(), dispatchEvent:jest.fn() };
  insertTranscript(input as unknown as HTMLTextAreaElement,'  记录  ');
  expect(input.setRangeText).toHaveBeenCalledWith('记录',2,4,'end');
  expect(input.dispatchEvent).toHaveBeenCalledTimes(1);
  expect(input.dispatchEvent.mock.calls[0][0].type).toBe('input');
});

it('requires the Mac to configure Qwen explicitly without a fallback provider', async () => {
  const original = process.env.GLOVEBOX_QWEN_MODEL;
  delete process.env.GLOVEBOX_QWEN_MODEL;
  try {
    await expect(transcribe(Buffer.alloc(4000).toString('base64'))).rejects.toThrow('Qwen3-ASR');
  } finally {
    if (original !== undefined) process.env.GLOVEBOX_QWEN_MODEL = original;
  }
});
