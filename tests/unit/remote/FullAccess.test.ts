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

import { accessDeadline } from '@/remote/AccessActions';

test('accepts explicit zero and future timestamps, rejects ambiguous or unsafe deadlines', () => {
  expect(accessDeadline({scope:'turn', minutes:0})).toBe(Infinity);
  expect(accessDeadline({scope:'chat', minutes:1}, 100)).toBe(60100);
  expect(accessDeadline({scope:'turn', until:500}, 100)).toBe(500);
  for (const bad of [{minutes:-1}, {minutes:null}, {minutes:NaN}, {minutes:0.5}, {minutes:1,until:120}, {until:0}, {}, {minutes:1e100}]) {
    expect(() => accessDeadline({scope:'turn', ...bad} as never, 100)).toThrow();
  }
});
