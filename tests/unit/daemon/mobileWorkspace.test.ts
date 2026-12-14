import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mobileScope, mobileWorkspace } from '../../../daemon/src/mobileWorkspace';

it('separates code from notes and other devices and refuses a redirected workspace', () => {
  const home = mkdtempSync(join(tmpdir(), 'pocket-workspace-'));
  try {
    const vault = join(home, 'notes');
    mkdirSync(vault);
    const first = mobileWorkspace(vault, '../phone', home);
    expect(first).toBe(mobileWorkspace(vault, '../phone', home));
    expect(first).not.toBe(mobileWorkspace(vault, 'tablet', home));
    expect(() => mobileWorkspace(home, 'tablet', home)).toThrow('overlaps');
    rmSync(first, { recursive: true });
    symlinkSync(vault, first);
    expect(() => mobileWorkspace(vault, '../phone', home)).toThrow('redirected');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it('groups code and session data by device vault and rejects path components', () => {
  const home = mkdtempSync(join(tmpdir(), 'glovebox-scope-'));
  try {
    const vault = join(home, 'Research');
    mkdirSync(vault);
    const first = mobileWorkspace(vault, 'phone', home);
    expect(first).toContain('/Glovebox/Research/workspace/');
    const next = mobileWorkspace(vault, 'phone', home, 'Lab notes');
    expect(next).toContain('/Glovebox/Lab notes/workspace/');
    expect(next).not.toBe(first);
    const scope = mobileScope(vault, 'phone', home, 'Lab notes');
    expect(realpathSync(join(scope.codexHome, 'sessions'))).toBe(scope.sessions);
    expect(scope.sessions).toContain('/Glovebox/Lab notes/sessions/');
    expect(scope.codexHome).not.toBe(mobileScope(vault, 'phone', home).codexHome);
    expect(scope.sessions).not.toBe(mobileScope(vault, 'tablet', home, 'Lab notes').sessions);
    for (const bad of ['../other', '.', 'a/b', 'a\\b', '.codex', '', 'a\n']) {
      expect(() => mobileWorkspace(vault, 'phone', home, bad)).toThrow();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
