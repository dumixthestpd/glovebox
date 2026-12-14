import type { App } from 'obsidian';

import { MobileVault, uniqueRange } from '@/remote/MobileVault';

jest.mock('@/features/chat/InlineReview', () => ({ InlineReview: jest.requireMock('obsidian').Modal }));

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

  it('rejects paths outside visible Vault files before resolving a file', async () => {
    const getFileByPath = jest.fn();
    const device = new MobileVault({
      workspace: { getActiveFile: () => null },
      vault: { getFileByPath },
    } as unknown as App);
    for (const path of ['../note.md', '/note.md', '.obsidian/test.md', 'a/.hidden.md', 'a/../b.md', 'a//file', '.obsidian/data.json']) {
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
      createDiv: () => ({ createSpan: jest.fn(),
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
    const fields: Array<{ value?: string }> = [];
    Object.assign(this, {
      contentEl: {
        addClass: jest.fn(), createEl: (tag: string) => {
          const element = {};
          if (tag === 'textarea') fields.push(element);
          return element;
        },
        createDiv: () => ({ createSpan: jest.fn(),
          createEl: (_: string, args: { text: string }) => (buttons[args.text] = {}),
          querySelectorAll: () => [],
        }),
      }, setTitle: jest.fn(), close: () => this.onClose(),
    });
    this.onOpen();
    if (scenario === 'disk changed') disk = 'another device';
    buttons.Accept.onclick!();
    buttons.Revert.onclick!();
    expect(fields[0].value).toBe('green');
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

it.each(['Accept', 'Reject'])('requires review to deliver a PDF: %s', async decision => {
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
        createDiv: () => ({ createSpan: jest.fn(), querySelectorAll: () => [], createEl: (_: string, args: { text: string }) => (buttons[args.text] = {}) }),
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

it.each(['Accept', 'Reject', 'Request changes', 'sync', 'cancel'])('reviews existing binary files in place: %s', async decision => {
  const { Modal } = await import('obsidian');
  const file = { path: 'Data/notes.bin', stat: { size: 3 } };
  let disk = Buffer.from([0, 1, 2]);
  const modifyBinary = jest.fn(async (_file, bytes) => { disk = Buffer.from(bytes); });
  const vault = {
    getFileByPath: () => file, getFiles: () => [file, { path: '.obsidian/test' }],
    readBinary: async () => Uint8Array.from(disk).buffer, modifyBinary,
  };
  const device = new MobileVault({ workspace: { getActiveFile: () => file, getLeavesOfType: () => [] }, vault } as unknown as App);
  expect(await device.call({ action: 'find' })).toMatchObject({ paths: [file.path] });
  const read = await device.call({ action: 'read', path: file.path }) as { revision: string; base64: string };
  expect(read.base64).toBe(disk.toString('base64'));
  const request = { action: 'edit_file', path: file.path, revision: read.revision, filename: 'edited.bin', base64: 'AAME' };
  expect(await device.call({ ...request, revision: 'wrong' })).toMatchObject({ ok: false });
  const buttons: Record<string, { onclick?: () => void }> = {};
  const feedback = { value: '' };
  const open = jest.spyOn(Modal.prototype, 'open').mockImplementation(function (this: InstanceType<typeof Modal>) {
    Object.assign(this, {
      contentEl: {
        createEl: (tag: string) => tag === 'textarea' ? feedback : {},
        createDiv: () => ({ createSpan: jest.fn(), querySelectorAll: () => [], createEl: (_: string, args: { text: string }) => (buttons[args.text] = {}) }),
      }, setTitle: jest.fn(), close: () => this.onClose(),
    });
    this.onOpen();
    expect(modifyBinary).not.toHaveBeenCalled();
    feedback.value = 'Keep the first byte';
    if (decision === 'sync') disk = Buffer.from([0, 5, 6]);
    if (decision === 'cancel') device.cancel();
    buttons[decision === 'sync' || decision === 'cancel' ? 'Accept' : decision].onclick!();
  });
  try {
    const result = await device.call(request);
    expect(result).toMatchObject(decision === 'Request changes'
      ? { status: 'revise', feedback: feedback.value, saved: false }
      : { status: decision === 'sync' ? 'changed' : decision === 'Accept' ? 'applied' : 'rejected' });
    expect(modifyBinary).toHaveBeenCalledTimes(decision === 'Accept' ? 1 : 0);
    expect([...disk]).toEqual(decision === 'Accept' ? [0, 3, 4] : decision === 'sync' ? [0, 5, 6] : [0, 1, 2]);
    expect(await device.call(request)).toMatchObject({ ok: false });
  } finally {
    open.mockRestore();
  }
});

it('reads visible Canvas files as text', async () => {
  const file = { path: 'My.canvas' };
  const device = new MobileVault({
    workspace: { getActiveFile: () => file, getLeavesOfType: () => [] },
    vault: { getFileByPath: () => file, read: async () => '{"nodes":[]}' },
  } as unknown as App);
  expect(await device.call({ action: 'read' })).toMatchObject({ ok: true, text: '{"nodes":[]}' });
});

it('maps closed CRLF notes to editor offsets and verifies disk before saving', async () => {
  const { MarkdownView } = await import('obsidian');
  const file = { path: 'Sample.md' };
  let disk = 'one\r\nblue\r\nthree';
  let opened = false;
  let text = disk.replace(/\r\n/g, '\n');
  const view = Object.assign(Object.create(MarkdownView.prototype), {
    file, getMode: () => 'source',
    editor: {
      getValue: () => text, offsetToPos: (i: number) => i,
      replaceRange: (value: string, start: number, end: number) => {
        text = text.slice(0, start) + value + text.slice(end);
      },
    },
    save: async () => { disk = text; },
  });
  const device = new MobileVault({
    workspace: { getActiveFile: () => file, getLeavesOfType: () => opened ? [{ view }] : [] },
    vault: { getFileByPath: () => file, read: async () => disk },
  } as unknown as App);
  const read = await device.call({ action: 'read' }) as { revision: string };
  jest.spyOn(device as unknown as { review: (r: { apply: (v: string, cb: () => void) => Promise<void> }) => Promise<void> },
    'review').mockImplementation(async r => {
    opened = true;
    await r.apply('green', jest.fn());
  });
  await device.call({ action: 'replace', revision: read.revision, before: 'blue', after: 'green' });
  expect(disk).toBe('one\ngreen\nthree');
});
