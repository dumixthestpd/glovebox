import { existsSync, linkSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { prepareDelivery, stageDeviceFile } from '../../../daemon/src/delivery';
import { writeAttachment } from '../../../src/remote/attachment';

it('sends only a small standalone export and verifies bytes on the device', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'glovebox-test-')));
  try {
    const bytes = Buffer.from('%PDF-1.4\n%%EOF');
    writeFileSync(join(dir, 'plot.pdf'), bytes);
    writeFileSync(join(dir, 'sheet.csv'), 'a,b');
    expect(await prepareDelivery(dir, 'sheet.csv')).toMatchObject({ filename: 'sheet.csv' });
    const request = await prepareDelivery(dir, 'plot.pdf');
    const cleanup = new Set<() => Promise<void>>();
    const staged = await stageDeviceFile(dir, {
      path: 'folder/report.pdf', revision: 'one', ok: true, base64: request.base64,
    }, cleanup) as { filename: string };
    expect(staged).not.toHaveProperty('base64');
    expect((await prepareDelivery(dir, staged.filename)).base64).toBe(request.base64);
    for (const remove of cleanup) await remove();
    expect(existsSync(join(dir, staged.filename))).toBe(false);
    const target = 'Files/plot 1.pdf';
    const createBinary = jest.fn(async () => ({ path: target }));
    const vault = {
      getAbstractFileByPath: () => null, createBinary,
      readBinary: async () => Uint8Array.from(bytes).buffer,
    };
    await writeAttachment(vault as never, target, bytes);
    expect(request).toMatchObject({ action: 'deliver', filename: 'plot.pdf', base64: bytes.toString('base64') });
    expect(createBinary).toHaveBeenCalledTimes(1);
    await expect(writeAttachment(vault as never, '../bad.pdf', bytes)).rejects.toThrow();
    await expect(writeAttachment({ ...vault, getAbstractFileByPath: () => ({}) } as never, target, bytes)).rejects.toThrow();
    expect(createBinary).toHaveBeenCalledTimes(1);
    await expect(writeAttachment({ ...vault, readBinary: async () => new ArrayBuffer(0) } as never, target, bytes)).rejects.toThrow();
    symlinkSync(join(dir, 'plot.pdf'), join(dir, 'link.pdf'));
    writeFileSync(join(dir, 'bad.png'), bytes);
    writeFileSync(join(dir, 'large.pdf'), Buffer.alloc(8 * 1024 * 1024 + 1));
    linkSync(join(dir, 'plot.pdf'), join(dir, 'hard.pdf'));
    for (const name of ['../plot.pdf', '/plot.pdf', 'link.pdf', 'hard.pdf', 'bad.png', '.env', 'large.pdf', 'note.md']) {
      await expect(prepareDelivery(dir, name)).rejects.toThrow();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('removes a small file if the turn ends during the write',async()=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'glovebox-ended-')));
  try {
    const {readdirSync}=await import('node:fs');
    await expect(stageDeviceFile(dir,{ok:true,path:'x.txt',base64:'YQ=='},new Set(),()=>false)).rejects.toThrow();
    expect(readdirSync(dir)).toEqual([]);
  } finally {rmSync(dir,{recursive:true,force:true});}
});
