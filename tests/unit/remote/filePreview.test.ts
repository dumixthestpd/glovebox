import { differenceSummary } from '@/remote/filePreview';

it('describes changed bytes, additions and truncation at the first difference', () => {
  expect(differenceSummary(Uint8Array.of(1, 2), Uint8Array.of(1, 3, 4))).toContain('0x1 · 02 → 03 04');
  expect(differenceSummary(Uint8Array.of(1, 2), Uint8Array.of(1))).toContain('0x1 · 02 → EOF');
  expect(differenceSummary(Uint8Array.of(1), Uint8Array.of(1))).toBe('Identical bytes');
});
