import { fullAccessPrompt } from '@/remote/FullAccess';

test('full access requires an explicit prefix', () => {
  expect(fullAccessPrompt('@full inspect project')).toBe(true);
  expect(fullAccessPrompt('please use @full')).toBe(false);
  expect(fullAccessPrompt('@full')).toBe(false);
});
