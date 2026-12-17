import { fullAccessPrompt } from '@/remote/FullAccess';

test('full access requires an explicit prefix', () => {
  expect(fullAccessPrompt('@full inspect project')).toBe(true);
  expect(fullAccessPrompt('please use @full')).toBe(false);
  expect(fullAccessPrompt('@full')).toBe(false);
});

import { describeAction } from '@/remote/AccessActions';
test('password confirmation shows the exact permission scope', () => {
  expect(describeAction({kind: 'session', runtimeId: 'a', sessionId: null, vaultName: 'Lab'})).toMatch(/Lab.*until/i);
  expect(describeAction({kind: 'folders', vaultName: 'Lab', mode:'link'})).toMatch(/read.only/i);
  expect(describeAction({kind: 'folders', vaultName: 'Lab', mode:'work'})).toMatch(/write/i);
});
