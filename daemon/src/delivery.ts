import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { checkDelivery, extension, maxDelivery, simpleFilename } from '../../src/remote/attachment';

export async function prepareDelivery(workspace: string, filename: unknown) {
  if (!simpleFilename(filename) ||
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

export async function stageDeviceFile(workspace: string, result: unknown, cleanup: Set<() => Promise<void>>) {
  if (!result || typeof result !== 'object' || !('base64' in result)) return result;
  const { base64, ...metadata } = result as { base64: unknown; path?: string; revision?: string; ok?: boolean };
  if (!metadata.ok || typeof metadata.path !== 'string' || typeof base64 !== 'string' ||
      base64.length > Math.ceil(maxDelivery / 3) * 4 || await realpath(workspace) !== workspace) {
    throw new Error('Device file unavailable.');
  }
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length > maxDelivery || bytes.toString('base64') !== base64) throw new Error('Invalid device file.');
  const suffix = extension(metadata.path);
  const filename = 'source-' + randomUUID() + (/^[a-z0-9_-]{1,24}$/.test(suffix) ? '.' + suffix : '');
  const target = join(workspace, filename);
  await writeFile(target, bytes, { flag: 'wx', mode: 0o600 });
  cleanup.add(async () => {
    if (await realpath(workspace) === workspace) await unlink(target);
  });
  return { ...metadata, filename, size: bytes.length };
}
