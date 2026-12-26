/** @jest-environment jsdom */
import { looping } from '../../../src/remote/voiceProtocol';
import { recordingLabel } from '../../../src/remote/voiceRecording';

test('detects repeated output instead of pasting it', () => {
  for (const s of ['O O O O','o, O. O o', 'OOOOOOOOOO', '嗯嗯嗯嗯嗯嗯嗯', 'test test test test test test']) expect(looping(s)).toBe(true);
  expect(looping('One, two, O O, then continue.')).toBe(false);
});

test('dictation timer runs past two minutes', () => {
  expect(recordingLabel(125)).toBe('Stop 2:05');
});
