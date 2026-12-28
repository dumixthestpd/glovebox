import { CodexDynamicToolRegistry } from '@/providers/codex/runtime/CodexDynamicToolRegistry';
import { contentQuestions, folderInstructions, mobileInstructions, registerMobileTools } from '@/providers/codex/runtime/MobileVaultTools';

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

it('reaches the scoped review queue from both new and existing mobile threads',async()=>{
  const registry=new CodexDynamicToolRegistry();
  const call=jest.fn().mockResolvedValue({ok:true});
  registerMobileTools(registry,call,true,true);
  expect(registry.isIncludedInThreadStart(null,'mobile_review')).toBe(true);
  const invoke=(tool:string,args:Record<string,string>)=>registry.execute({
    threadId:'a',turnId:'b',callId:'c',tool,arguments:args,
  });
  await invoke('mobile_find',{query:'@reviews'});
  expect(call).toHaveBeenCalledWith(expect.objectContaining({action:'review',operation:'list'}));
  await invoke('mobile_replace',{path:'.glovebox/reviews',revision:'one',before:'archive',after:''});
  expect(call).toHaveBeenLastCalledWith(expect.objectContaining({action:'review',operation:'archive',id:'one'}));
});

it('distinguishes automatic sync and supports initializing empty notes',()=>{
  expect(folderInstructions).toContain('automatic:true');
  expect(mobileInstructions).toContain('empty string');
});

it('guides native clarification and independent Vault edits', () => {
  expect(mobileInstructions).toContain('request_user_input');
  expect(mobileInstructions).toContain('one coherent change');
  expect(mobileInstructions).toContain('fresh revision');
  expect(mobileInstructions).toContain('unrelated sections');
});

it('gives resumed mobile chats a scope decision without turning the answer into a write grant',()=>{
  expect(contentQuestions(false)).toMatch(/reference sheet/);
  expect(contentQuestions(true)).toMatch(/request_user_input/);
  expect(contentQuestions(true)).toMatch(/before drafting/i);
  expect(contentQuestions(true)).toMatch(/unanswered/i);
  expect(contentQuestions(true)).toMatch(/permission/i);
});
