import type { App } from 'obsidian';

import { MobileVault, uniqueRange } from '@/remote/MobileVault';

jest.mock('obsidian', () => ({
  ...jest.requireActual('obsidian'),
  Modal: class {
    open() { return; }
  },
}));

describe('mobile vault targeting', () => {
  it('requires an exact unique passage, including overlapping occurrences', () => {
    expect(uniqueRange('一段材料', '材料')).toBe(2);
    for (const part of ['', 'xx', 'aa']) expect(() => uniqueRange('aaa', part)).toThrow();
  });

  it('rejects paths outside visible Markdown files before resolving a file', async () => {
    const getFileByPath = jest.fn();
    const device = new MobileVault({
      workspace: { getActiveFile: () => null },
      vault: { getFileByPath },
    } as unknown as App);
    for (const path of ['../note.md', '/note.md', '.obsidian/test.md', 'a/.hidden.md', 'a/../b.md', 'data.json']) {
      await expect(device.call({ action: 'read', path })).resolves.toMatchObject({ ok: false });
    }
    expect(getFileByPath).not.toHaveBeenCalled();
  });

  it('rejects a stale or cancelled revision and a different note', async () => {
    const file = { path: 'A.md' };
    const second = { path: 'B.md' };
    let text = 'abc';
    const process = jest.fn();
    const device = new MobileVault({
      workspace: { getActiveFile: () => file, getLeavesOfType: () => [] },
      vault: { getFileByPath: (path: string) => path === file.path ? file : second, read: async () => text, process },
    } as unknown as App);
    const result = await device.call({ action: 'read' }) as { revision: string };
    expect(result.revision).toBeTruthy();
    const request = { action: 'replace', before: 'abc', after: 'new', revision: result.revision };
    await expect(device.call({ ...request, path: second.path })).resolves.toMatchObject({ ok: false });
    text = 'changed';
    await expect(device.call(request)).resolves.toMatchObject({ ok: false });
    device.cancel();
    text = 'abc';
    await expect(device.call(request)).resolves.toMatchObject({ ok: false });
    expect(process).not.toHaveBeenCalled();
  });
});

it('returns a successful revision request with a next action and no write', async () => {
  const { Modal } = await import('obsidian');
  const file = { path: 'Sample.md' };
  const process = jest.fn();
  const device = new MobileVault({
    workspace: { getActiveFile: () => file, getLeavesOfType: () => [] },
    vault: { getFileByPath: () => file, read: async () => 'blue stone', process },
  } as unknown as App);
  const read = await device.call({ action: 'read' }) as { revision: string };
  const buttons: Record<string, { onclick?: () => void }> = {};
  const inputs: Array<{ value: string }> = [];
  const open = jest.spyOn(Modal.prototype, 'open').mockImplementation(function (this: InstanceType<typeof Modal>) {
    const fields = {
      addClass: jest.fn(),
      createEl(tag: string) {
        const input = { value: '' };
        if (tag === 'textarea') inputs.push(input);
        return input;
      },
      createDiv: () => ({
        createEl: (_: string, args: { text: string }) => (buttons[args.text] = {}),
      }),
    };
    Object.assign(this, { contentEl: fields, setTitle: jest.fn(), close: () => this.onClose() });
    this.onOpen();
    inputs[1].value = 'Use amber';
    buttons['Request changes'].onclick!();
  });
  try {
    const result = await device.call({
      action: 'replace', path: file.path, revision: read.revision, before: 'blue', after: 'green',
    });
    expect(result).toMatchObject({
      ok: true, status: 'revise', saved: false, path: file.path, feedback: 'Use amber',
      nextAction: expect.stringMatching(/mobile_read.*mobile_replace/),
    });
    expect(process).not.toHaveBeenCalled();
  } finally {
    open.mockRestore();
  }
});

it.each(['disk changed', 'save failed', 'disk mismatch', 'verified'])('checks local persistence when %s', async scenario => {
  const { MarkdownView, Modal } = await import('obsidian');
  const file = { path: 'Sample.md' };
  let disk = 'blue';
  let editorText = disk;
  const replaceRange = jest.fn((value: string) => { editorText = value; });
  const view = Object.assign(Object.create(MarkdownView.prototype), {
    file, getMode: () => 'source',
    editor: { getSelection: () => '', getValue: () => editorText, offsetToPos: (i: number) => i, replaceRange },
    save: async () => {
      if (scenario === 'save failed') throw new Error('failed');
      if (scenario === 'verified') disk = editorText;
    },
  });
  const device = new MobileVault({
    workspace: { getActiveFile: () => file, getLeavesOfType: () => [{ view }] },
    vault: { getFileByPath: () => file, read: async () => disk },
  } as unknown as App);
  const read = await device.call({ action: 'read' }) as { revision: string };
  const buttons: Record<string, { onclick?: () => void }> = {};
  const open = jest.spyOn(Modal.prototype, 'open').mockImplementation(function (this: InstanceType<typeof Modal>) {
    Object.assign(this, {
      contentEl: {
        addClass: jest.fn(), createEl: () => ({}),
        createDiv: () => ({
          createEl: (_: string, args: { text: string }) => (buttons[args.text] = {}),
          querySelectorAll: () => [],
        }),
      }, setTitle: jest.fn(), close: () => this.onClose(),
    });
    this.onOpen();
    if (scenario === 'disk changed') disk = 'another device';
    buttons.Accept.onclick!();
  });
  try {
    const result = await device.call({ action: 'replace', revision: read.revision, before: 'blue', after: 'green' });
    const status = scenario === 'verified' ? 'applied' : scenario === 'disk changed' ? 'changed' : 'save_unconfirmed';
    expect(result).toMatchObject({ status, ok: status === 'applied' });
    expect(replaceRange).toHaveBeenCalledTimes(scenario === 'disk changed' ? 0 : 1);
  } finally {
    open.mockRestore();
  }
});

it.each(['Save attachment', 'Reject'])('requires review to deliver a PDF: %s', async decision => {
  const { Modal } = await import('obsidian');
  const path = 'Figures/result 1.pdf';
  const bytes = Buffer.from('%PDF-1.7\n%%EOF');
  const createBinary = jest.fn(async () => ({ path }));
  const device = new MobileVault({
    workspace: { getActiveFile: () => null },
    vault: { getAbstractFileByPath: () => null, createBinary, readBinary: async () => bytes },
    fileManager: { getAvailablePathForAttachment: async () => path },
  } as unknown as App);
  const buttons: Record<string, { onclick?: () => void }> = {};
  const open = jest.spyOn(Modal.prototype, 'open').mockImplementation(function (this: InstanceType<typeof Modal>) {
    Object.assign(this, {
      contentEl: {
        createEl: () => ({}),
        createDiv: () => ({ createEl: (_: string, args: { text: string }) => (buttons[args.text] = {}) }),
      }, setTitle: jest.fn(), close: () => this.onClose(),
    });
    this.onOpen();
    expect(createBinary).not.toHaveBeenCalled();
    buttons[decision].onclick!();
  });
  try {
    const res = await device.call({ action: 'deliver', filename: 'result.pdf', base64: bytes.toString('base64') });
    expect(res).toMatchObject({ ok: decision !== 'Reject', status: decision === 'Reject' ? 'rejected' : 'applied' });
    expect(createBinary).toHaveBeenCalledTimes(decision === 'Reject' ? 0 : 1);
  } finally {
    open.mockRestore();
  }
});
