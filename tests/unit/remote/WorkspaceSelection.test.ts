import { WorkspaceSelection } from '@/remote/WorkspaceSelection';

it('keeps draft settings on first save and restores each session separately', () => {
  const values = new Map();
  const storage = { loadLocalStorage: (key: string) => values.get(key),
    saveLocalStorage: (key: string, value: unknown) => { values.set(key, value); } };
  const a = new WorkspaceSelection(storage, null);
  a.save({ workspacePath: '/Courses', contextPaths: ['/Research'] });
  a.bindDraft('a');
  const b = new WorkspaceSelection(storage, 'b');
  expect(b.value.workspacePath).toBeUndefined();
  b.save({ workspacePath: '/Data', contextPaths: [] });
  b.restore('a');
  expect(b.value).toEqual(a.value);
  b.restore(null);
  expect(b.value.contextPaths).toEqual([]);
  b.restore('b');
  expect(b.value.workspacePath).toBe('/Data');
});
