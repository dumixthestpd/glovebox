import { WorkspaceSelection } from '@/remote/WorkspaceSelection';

function fixture(name: string) {
  const values = new Map<string, unknown>();
  const app = {
    vault: { getName: () => name },
    loadLocalStorage: (key: string) => values.get(key),
    saveLocalStorage: (key: string, value: unknown) => { values.set(key, value); },
  };
  return { app, values };
}

it('shares one selection across current and future tabs in a Vault and isolates other Vaults', () => {
  const { app, values } = fixture('Course');
  const first = WorkspaceSelection.forVault(app);
  const other = WorkspaceSelection.forVault(fixture('Research').app);
  const second = WorkspaceSelection.forVault(app);
  const render = jest.fn();
  const unsubscribe = second.subscribe(render);
  const selection = { workspacePath: '/Slides', contextPaths: ['/Research'] };
  first.save(selection);
  expect(second.value).toEqual(selection);
  expect(render).toHaveBeenCalledTimes(2);
  expect(other.value).toEqual({ contextPaths: [] });
  expect(WorkspaceSelection.forVault({ ...app }).value).toEqual(selection);
  unsubscribe();
  second.save({ contextPaths: [] });
  expect(first.value.workspacePath).toBeUndefined();
  expect(render).toHaveBeenCalledTimes(2);
  expect(values.size).toBe(1);
});

it('never promotes an old chat write target to the whole Vault', () => {
  const { app, values } = fixture('Lab');
  values.set('glovebox.workspace.chat1', { workspacePath: '/Old', contextPaths: [] });
  expect(WorkspaceSelection.forVault(app).value.workspacePath).toBeUndefined();
});
