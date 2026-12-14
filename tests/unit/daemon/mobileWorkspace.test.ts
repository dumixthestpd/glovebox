import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mobileWorkspace } from '../../../daemon/src/mobileWorkspace';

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
