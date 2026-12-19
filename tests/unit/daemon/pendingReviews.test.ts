/** @jest-environment node */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PendingReviews } from '../../../daemon/src/pendingReviews';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'review-')));
afterAll(() => rmSync(dir, { recursive:true, force:true }));

test('proposals survive a restart and are isolated by device and vault', () => {
  const queue = new PendingReviews(dir,'device','vault');
  const payload = {action:'deliver',filename:'a.md',folder:'Course',base64:'YWJj'};
  const result = queue.add(payload);
  expect(result).toMatchObject({status:'queued', saved:false});
  const again = new PendingReviews(dir,'device','vault');
  expect(again.list()).toHaveLength(1);
  expect(again.get(result.id).payload).toEqual(payload);
  expect(new PendingReviews(dir,'other','vault').list()).toHaveLength(0);
  expect(new PendingReviews(dir,'device','other').list()).toHaveLength(0);
  expect(() => again.get('../project.json')).toThrow();
  again.remove(result.id);
  expect(queue.list()).toHaveLength(0);
});

test('an existing note requires a matching read and keeps its exact base digest', () => {
  const queue = new PendingReviews(dir,'device','vault');
  const edit = {action:'replace',path:'a.md',revision:'r',before:'x',after:'y'};
  expect(() => queue.add(edit)).toThrow();
  queue.remember({ok:true, path:'a.md', revision:'r',text:'abc'});
  expect(() => queue.add({...edit, revision:'other'})).toThrow();
  const result = queue.add(edit);
  expect(queue.get(result.id).digest).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  expect(() => queue.add({action:'install_mcp'})).toThrow();
});

test('batch preview only offers small UTF-8 deliveries with a confirmed handoff', () => {
  const queue = new PendingReviews(dir,'size','vault');
  const file = {action:'deliver',filename:'x.txt',folder:'Course',base64:'YQ=='};
  queue.add(file);
  queue.add(file,true);
  queue.add({...file,base64:'/w=='});
  queue.add({...file,base64:'YQAA'.repeat(87501)});
  expect(queue.list().filter(item => item.batch)).toHaveLength(1);
});
