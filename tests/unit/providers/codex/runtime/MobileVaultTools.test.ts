import { CodexDynamicToolRegistry } from '@/providers/codex/runtime/CodexDynamicToolRegistry';
import { registerMobileTools } from '@/providers/codex/runtime/MobileVaultTools';

it('supports destination paths with the filename-only tool of an older thread', async () => {
  const registry = new CodexDynamicToolRegistry();
  const call = jest.fn().mockResolvedValue({ ok: true });
  registerMobileTools(registry, call, true, true);
  expect(registry.isIncludedInThreadStart(null, 'mobile_mkdir')).toBe(true);
  const deliver = (filename: string) => registry.execute({
    threadId: 'old', turnId: 'turn', callId: 'call', tool: 'mobile_deliver', arguments: { filename },
  });
  await deliver('notes/Course/Transcription/');
  expect(call).toHaveBeenCalledWith({ action: 'mkdir', path: 'notes/Course/Transcription' });
  await deliver('notes/Course/Transcription/Lecture.md');
  expect(call).toHaveBeenCalledWith({ action: 'deliver', filename: 'Lecture.md', folder: 'notes/Course/Transcription' });
  for (const path of ['../folder/', '/a.md', 'course/.obsidian/a.md', 'course//x.md']) {
    expect((await deliver(path)).success).toBe(false);
  }
  expect(call).toHaveBeenCalledTimes(2);
});

it('never offers folder creation to older clients', () => {
  const registry = new CodexDynamicToolRegistry();
  registerMobileTools(registry, jest.fn(), true);
  expect(registry.isIncludedInThreadStart(null, 'mobile_mkdir')).toBe(false);
});
