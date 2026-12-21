/** @jest-environment jsdom */
import { decodeAudio, transcribe } from '../../../daemon/src/dictation';
import { insertTranscript, prepareForAuthorization } from '../../../src/remote/transcript';

it('accepts only bounded mono PCM for local dictation', () => {
  const pcm = Buffer.alloc(16000);
  expect(decodeAudio(pcm.toString('base64'))).toEqual(pcm);
  for(const bad of [null, '', 'not audio', Buffer.alloc(32001).toString('base64'), 'a'.repeat(5200000)]) {
    expect(() => decodeAudio(bad)).toThrow();
  }
});

it('inserts after the selection without removing the draft', () => {
  const input = document.createElement('textarea');
  input.value = 'abcdef';
  input.setSelectionRange(2, 4);
  insertTranscript(input, ' X ');
  expect(input.value).toBe('abcdXef');
  expect(input.selectionStart).toBe(5);
});

it('preserves edits made while transcription is pending', () => {
  const input = document.createElement('textarea');
  input.value = 'original';
  const snapshot = { value: input.value, end: 3 };
  input.value = 'new draft';
  insertTranscript(input, 'speech', snapshot);
  expect(input.value).toBe('new draft\nspeech');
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

it('stops capture before authentication and preserves password focus on return', () => {
  const input = document.createElement('textarea');
  const password = document.createElement('input');
  password.type = 'password';
  document.body.append(input,password);
  const stop = jest.fn();
  document.addEventListener('glovebox-before-authorization', stop, {once:true});
  prepareForAuthorization();
  expect(stop).toHaveBeenCalledTimes(1);
  password.focus();
  insertTranscript(input, 'draft');
  expect(document.activeElement).toBe(password);
  password.remove();
  input.remove();
});

it('accepts the exact maximum client voice block and rejects another sample', async () => {
  const { partSeconds } = await import('../../../src/remote/voiceParts');
  const max = 16000 * 2 * partSeconds;
  expect(decodeAudio(Buffer.alloc(max).toString('base64')).length).toBe(max);
  expect(() => decodeAudio(Buffer.alloc(max + 2).toString('base64'))).toThrow('too long');
});
