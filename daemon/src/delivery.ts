import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { join } from 'node:path';

import { checkDelivery, maxDelivery } from '../../src/remote/attachment';

export async function prepareDelivery(workspace: string, filename: unknown) {
  if (typeof filename !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_. -]{0,110}\.(png|jpe?g|webp|pdf)$/i.test(filename) ||
      await realpath(workspace) !== workspace) throw new Error('Use a simple filename at the workspace root.');
  const file = await open(join(workspace, filename), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxDelivery) throw new Error('Expected a standalone file up to 8 MiB.');
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error('File changed during transfer.');
    const data = bytes.subarray(0, offset);
    checkDelivery(filename, data);
    return { action: 'deliver', filename, base64: data.toString('base64') };
  } finally {
    await file.close();
  }
}
