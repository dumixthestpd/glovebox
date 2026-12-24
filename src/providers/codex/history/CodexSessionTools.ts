import * as fs from 'node:fs';
import * as path from 'node:path';

import { findCodexSessionFileAsync } from './CodexHistoryStore';

interface SessionTool {
  type?: unknown;
  name?: unknown;
  tools?: SessionTool[];
}

// Only the session header describes the tools registered at thread/start.
// Later transcript entries may contain user-supplied tool names.
export async function readSessionTools(codexHome: string, threadId: string): Promise<Set<string> | undefined> {
  const root = path.join(codexHome, 'sessions');
  try {
    const file = await findCodexSessionFileAsync(threadId, root, 1000);
    if (!file || await fs.promises.realpath(file) !== file) return;
    const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) return;
      const buffer = Buffer.alloc(128 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const end = buffer.subarray(0, bytesRead).indexOf(10);
      if (end < 0 && bytesRead === buffer.length) return;
      const record = JSON.parse(buffer.toString('utf8', 0, end < 0 ? bytesRead : end)) as {
        type?: unknown;
        payload?: { id?: unknown; dynamic_tools?: SessionTool[] };
      };
      const tools = record?.payload?.dynamic_tools;
      if (record?.type !== 'session_meta' || record.payload?.id !== threadId || !Array.isArray(tools)) return;
      const names = new Set<string>();
      for (const tool of tools) {
        if (typeof tool?.name !== 'string') return;
        if (tool.type === 'function') {
          names.add(tool.name);
        } else if (tool.type === 'namespace' && Array.isArray(tool.tools)) {
          for (const member of tool.tools) {
            if (member?.type !== 'function' || typeof member.name !== 'string') return;
            names.add(tool.name + '.' + member.name);
          }
        } else {
          return;
        }
      }
      return names;
    } finally {
      await handle.close();
    }
  } catch {
    // Missing, truncated or unreadable metadata cannot establish a limitation.
    return undefined;
  }
}
