import { revisionContext } from '@/remote/pendingTypes';

test('keeps the actual destination and backup instructions',()=>{
  const payload = {action:'move',destination:'New.md',keep:'Backup.md',revision:'private-token'};
  expect(JSON.parse(revisionContext('Old.md',{payload,uncertain:false}))).toEqual({
    path:'Old.md',action:'move',destination:'New.md',keep:'Backup.md',
  });
});

test('sends text drafts as text and omits binary content',()=>{
  const payload = {action:'deliver',base64:btoa('sample')};
  expect(JSON.parse(revisionContext('Lesson.md',{payload,uncertain:false})).draft).toBe('sample');
  const binary = revisionContext('Lesson.pdf',{payload,uncertain:false});
  expect(binary).not.toContain(payload.base64);
  expect(binary).toContain('omitted');
});
