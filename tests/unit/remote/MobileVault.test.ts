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
  const path = decision === 'Accept' ? 'Homework/result.pdf' : 'Figures/result 1.pdf';
  const bytes = Buffer.from('%PDF-1.7\n%%EOF');
  const createBinary = jest.fn(async () => ({ path }));
  const device = new MobileVault({
    workspace: { getActiveFile: () => null },
    vault: { getAbstractFileByPath: () => null, getFolderByPath: () => ({}), createBinary, readBinary: async () => bytes },
    fileManager: { getAvailablePathForAttachment: async () => 'Figures/result 1.pdf' },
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
    const res = await device.call({ action: 'deliver', filename: 'result.pdf', base64: bytes.toString('base64'),
      folder: decision === 'Accept' ? 'Homework' : undefined });
    expect(res).toMatchObject({ path });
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

describe('reviewed Vault file operations', () => {
  async function fixture() {
    const { Modal } = await import('obsidian');
    const file = { path: 'Course/L1.md', stat: { size: 4 } };
    const copy = { path: 'Course/Notes/L1.md', stat: { size: 4 } };
    const files = new Map([[file.path, file], [copy.path, copy]]);
    const data = new Map([[file, 'same'], [copy, 'same']]);
    const trash = jest.fn(async () => { files.delete(file.path); });
    const renameFile = jest.fn(async (_file, dest: string) => {
      files.delete(file.path);
      file.path = dest;
      files.set(dest, file);
    });
    const vault = {
      getName: () => 'Test',
      getFileByPath: (path: string) => files.get(path),
      getAbstractFileByPath: (path: string) => files.get(path),
      getFolderByPath: (path: string) => path === 'Course/Notes' ? {} : null,
      read: async (f: typeof file) => data.get(f),
      readBinary: async (f: typeof file) => Uint8Array.from(Buffer.from(data.get(f)!)).buffer,
      trash,
    };
    const workspace = { getActiveFile: () => file, getLeavesOfType: () => [], iterateAllLeaves: jest.fn() };
    const device = new MobileVault({ workspace,
      vault, fileManager: { renameFile } } as unknown as App);
    const { revision } = await device.call({ action: 'read', path: file.path }) as { revision: string };
    const request = { action: 'trash', path: file.path, revision, keep: copy.path };
    const buttons: Record<string, { onclick?: () => void }> = {};
    const open = jest.spyOn(Modal.prototype, 'open').mockImplementation(function (this: InstanceType<typeof Modal>) {
      Object.assign(this, { setTitle: jest.fn(), close: () => this.onClose(),
        contentEl: {
          createEl: () => ({}),
          createDiv: () => ({
            createEl: (_: string, args: { text: string }) => (buttons[args.text] = {}),
            querySelectorAll: () => [],
          }),
        } });
      this.onOpen();
    });
    return { file, copy, data, files, device, request, trash, renameFile, open, buttons, workspace };
  }

  afterEach(() => { jest.restoreAllMocks(); });

  it.each(['confirm', 'reject', 'changed', 'lost copy', 'different copy', 'cancel'])('moves only the reviewed duplicate to local trash: %s', async scenario => {
    const { device, request, file, copy, data, files, buttons, trash } = await fixture();
    const result = device.call(request);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(trash).not.toHaveBeenCalled();
    expect(buttons['Move to trash']).toBeDefined();
    if (scenario === 'changed') data.set(file, 'edited');
    if (scenario === 'lost copy') files.delete(copy.path);
    if (scenario === 'different copy') data.set(copy, 'edited');
    if (scenario === 'cancel') device.cancel();
    else buttons[scenario === 'reject' ? 'Reject' : 'Move to trash'].onclick!();
    expect(await result).toMatchObject({ ok: scenario === 'confirm' });
    expect(trash.mock.calls).toEqual(scenario === 'confirm' ? [[file, false]] : []);
    expect(await device.call(request)).toMatchObject({ ok: false });
  });

  it('reports uncertainty if a sync changes the retained file while trash is running', async () => {
    const { device, request, file, copy, data, files, buttons, trash } = await fixture();
    trash.mockImplementationOnce(async () => { files.delete(file.path); data.set(copy, 'new'); });
    const result = device.call(request);
    await new Promise(resolve => setTimeout(resolve, 0));
    buttons['Move to trash'].onclick!();
    expect(await result).toMatchObject({ ok: false, status: 'save_unconfirmed' });
    expect(trash).toHaveBeenCalledTimes(1);
  });

  it('requires untracked open editors to be closed first', async () => {
    const { device, request, file, workspace, open } = await fixture();
    workspace.iterateAllLeaves.mockImplementation(cb => cb({ view: { file } }));
    const result = device.call(request);
    await new Promise(resolve => setTimeout(resolve, 0));
    device.cancel();
    expect(await result).toMatchObject({ ok: false });
    expect(open).not.toHaveBeenCalled();
  });

  it('refuses unsafe, stale or ambiguous requests without opening review', async () => {
    const { device, request, file, copy, data, trash, renameFile, open } = await fixture();
    for (const input of [
      { path: undefined }, { revision: 'old' }, { keep: file.path }, { keep: '.trash/a.md' },
      ...[copy.path, '../unsafe.md', '.obsidian/test.md', 'Course/Notes/new.js', 'missing/file.md']
        .map(destination => ({ action: 'move', destination })),
    ]) expect(await device.call({ ...request, ...input })).toMatchObject({ ok: false });
    data.set(copy, 'different');
    expect(await device.call(request)).toMatchObject({ ok: false });
    expect(open).not.toHaveBeenCalled();
    expect(trash).not.toHaveBeenCalled();
    expect(renameFile).not.toHaveBeenCalled();
  });

  it.each([true, false])('moves via the Obsidian file manager, checking late collisions: %s', async collision => {
    const { device, request, file, files, buttons, renameFile } = await fixture();
    const destination = 'Course/Notes/renamed.md';
    const result = device.call({ action: 'move', path: request.path, revision: request.revision, destination });
    await new Promise(resolve => setTimeout(resolve, 0));
    if (collision) files.set(destination, { path: destination, stat: { size: 0 } });
    buttons['Move file'].onclick!();
    expect(await result).toMatchObject({ ok: !collision });
    expect(renameFile.mock.calls).toEqual(collision ? [] : [[file, destination]]);
  });
});

it.each(['Create folder', 'Reject', 'changed'])('reviews a new subfolder on the live device: %s', async decision => {
  const { Modal } = await import('obsidian');
  const path = 'notes/Course/Transcription';
  const folders = new Map([['notes/Course', { path: 'notes/Course' }]]);
  const createFolder = jest.fn(async () => {
    const folder = { path };
    folders.set(path, folder);
    return folder;
  });
  const get = (key: string) => folders.get(key);
  const device = new MobileVault({ vault: { getName: () => 'Test', getAbstractFileByPath: get,
    getFolderByPath: get, createFolder } } as unknown as App);
  const buttons: Record<string, { onclick?: () => void }> = {};
  const open = jest.spyOn(Modal.prototype, 'open').mockImplementation(function (this: InstanceType<typeof Modal>) {
    Object.assign(this, {
      contentEl: { createEl: () => ({}), createDiv: () => ({ querySelectorAll: () => [],
        createEl: (_: string, args: { text: string }) => (buttons[args.text] = {}) }) },
      setTitle: jest.fn(), close: () => this.onClose(),
    });
    this.onOpen();
    expect(createFolder).not.toHaveBeenCalled();
    if (decision === 'changed') folders.delete('notes/Course');
    buttons[decision === 'Reject' ? decision : 'Create folder'].onclick!();
  });
  try {
    for (const invalid of ['.obsidian', 'notes/../private', 'missing/child', 'notes/Course/ ']) {
      await expect(device.call({ action: 'mkdir', path: invalid })).resolves.toMatchObject({ ok: false });
    }
    expect(open).not.toHaveBeenCalled();
    const result = await device.call({ action: 'mkdir', path });
    expect(result).toMatchObject({ status: decision === 'Create folder' ? 'applied' : decision.toLowerCase().replace('reject', 'rejected') });
    expect(createFolder).toHaveBeenCalledTimes(decision === 'Create folder' ? 1 : 0);
  } finally { open.mockRestore(); }
});

it('refuses queued edits after a sync changed even unrelated lines', async () => {
  const file = {path:'a.md',stat:{size:6}};
  const process = jest.fn();
  const device = new MobileVault({vault:{getFileByPath: () => file, read:async ()=>'abc123', process},
    workspace:{getActiveFile:()=>file,getLeavesOfType:()=>[]}} as unknown as App);
  await expect(device.reviewPending({payload:{action:'replace',path:'a.md',before:'abc',after:'def'},
    digest:'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',uncertain:false})).rejects.toThrow(/changed/i);
  expect(process).not.toHaveBeenCalled();
});

it('reads a long open note from its current editor for staging', async () => {
  const {MarkdownView} = await import('obsidian');
  const file = {path:'a.md',stat:{size:65000}};
  const view = Object.assign(Object.create(MarkdownView.prototype), {
    file, getMode: () => 'source', editor:{getValue:()=> 'A'.repeat(65000)},
  });
  const device = new MobileVault({vault:{getFileByPath:()=>file},
    workspace:{getActiveFile:()=>file,getLeavesOfType:()=>[{view}]}} as unknown as App);
  const read = await device.call({action:'read',path:'a.md'}) as {base64:string};
  expect(read.base64).toBe(Buffer.from('A'.repeat(65000)).toString('base64'));
});

describe('device-only Vault access', () => {
  it.each(['replace','edit_file','deliver','mkdir','move','trash'])('blocks %s before review or queue in Read',async action=>{
    const device = new MobileVault({vault:{},workspace:{}} as App);
    const result = await device.call({action,canDefer:true,access:'full'},()=> 'read');
    expect(result).toMatchObject({ok:false,status:'read_only'});
  });

  it('applies only a verified revision in Full and stops on a stale revision', async()=>{
    const file={path:'Study.md'};
    let text='old value';
    const process=jest.fn(async (_:unknown,fn:(t:string)=>string)=>{text=fn(text);});
    const device=new MobileVault({
      workspace:{getActiveFile:()=>file,getLeavesOfType:()=>[]},
      vault:{getFileByPath:()=>file,read:async()=>text,process},
    } as unknown as App);
    const read=await device.call({action:'read'}) as {revision:string};
    const request={action:'replace',path:file.path,revision:read.revision,before:'old',after:'new'};
    await expect(device.call(request,()=> 'full')).resolves.toMatchObject({ok:true,status:'applied'});
    expect(text).toBe('new value');
    await expect(device.call(request,()=> 'full')).resolves.toMatchObject({ok:false});
    expect(process).toHaveBeenCalledTimes(1);
  });
});

it('keeps a saved proposal manual in Full and rechecks Read at approval time', async()=>{
  const { Modal } = await import('obsidian');
  const createBinary = jest.fn();
  const device = new MobileVault({
    workspace:{getActiveFile:()=>null},
    vault:{getAbstractFileByPath:()=>null,getFolderByPath:()=>({}),createBinary},
  } as unknown as App);
  const buttons: Record<string,{onclick?:()=>void}> = {};
  let mode:'full'|'read' = 'full';
  const open = jest.spyOn(Modal.prototype,'open').mockImplementation(function(this:InstanceType<typeof Modal>){
    Object.assign(this,{
      contentEl:{createEl:()=>({}),createDiv:()=>({createSpan:jest.fn(),querySelectorAll:()=>[],
        createEl:(_:string,args:{text:string})=>(buttons[args.text]={})})},
      setTitle:jest.fn(),close:()=>this.onClose(),
    });
    this.onOpen();
    mode='read';
    buttons.Accept.onclick!();
  });
  try {
    const result=await device.reviewPending({uncertain:false,payload:{action:'deliver',folder:'Notes',filename:'a.md',base64:'YQ=='}},'one',()=>mode);
    expect(open).toHaveBeenCalled();
    expect(result).toMatchObject({ok:false,status:'read_only'});
    expect(createBinary).not.toHaveBeenCalled();
  } finally {open.mockRestore();}
});

it('asks for revisions of saved drafts with the current edit and never writes the file', async () => {
  const { Modal } = await import('obsidian');
  const file = {path:'Lesson.md'};
  const process = jest.fn();
  const device = new MobileVault({workspace:{getActiveFile:()=>file,getLeavesOfType:()=>[]},
    vault:{getFileByPath:()=>file,read:async ()=>'abc',process}} as unknown as App);
  const inputs: {value:string}[] = [];
  const buttons: Record<string,{onclick?:()=>void}> = {};
  const revise = jest.fn(()=>true);
  const open=jest.spyOn(Modal.prototype,'open').mockImplementation(function(this:InstanceType<typeof Modal>){
    Object.assign(this,{setTitle:jest.fn(),close:()=>this.onClose(),contentEl:{
      addClass:jest.fn(),createEl:(tag:string)=>{const el={value:''}; if(tag==='textarea') inputs.push(el); return el;},
      createDiv:()=>({createSpan:jest.fn(),createEl:(_:string,args:{text:string})=>(buttons[args.text]={})}),
    }});
    this.onOpen();
    inputs[0].value='edited';
    inputs[1].value='Use amber';
    buttons['Request changes'].onclick!();
  });
  try {
    const result=await device.reviewPending({payload:{action:'replace',path:file.path,before:'abc',after:'green'},
      digest:'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',uncertain:false},'draft',()=>'write',revise);
    expect(result.status).toBe('revise');
    expect(revise).toHaveBeenCalledWith('Use amber','edited',undefined);
    expect(process).not.toHaveBeenCalled();
  } finally {open.mockRestore();}
});

it('opens an overlapping saved change for feedback only and waits for the actual comment',async()=>{
  const { Modal }=await import('obsidian');
  const file={path:'Note.md'};
  const process=jest.fn(), revise=jest.fn(()=>true);
  const device=new MobileVault({workspace:{getLeavesOfType:()=>[],getActiveFile:()=>file},
    vault:{getFileByPath:()=>file,read:async()=>'## Cells\nnew facts',process}} as unknown as App);
  const buttons:Record<string,{onclick?:()=>void}>={};
  const inputs:{value:string}[]=[];
  const open=jest.spyOn(Modal.prototype,'open').mockImplementation(function(this:InstanceType<typeof Modal>){
    Object.assign(this,{setTitle:jest.fn(),close:()=>this.onClose(),contentEl:{
      addClass:jest.fn(),createEl:(tag:string)=>{const el={value:''};if(tag==='textarea') inputs.push(el);return el;},
      createDiv:()=>({createSpan:jest.fn(),createEl:(_:string,args:{text:string})=>(buttons[args.text]={})}),
    }});
    this.onOpen();
    expect(revise).not.toHaveBeenCalled();
    inputs[1].value='Keep the new facts';
    buttons['Request changes'].onclick!();
  });
  try {
    const result=await device.reviewPending({payload:{action:'replace',path:file.path,before:'## Cells\nold',after:'short'},
      digest:'changed',uncertain:false},'review',()=>'write',revise);
    expect(result.status).toBe('revise');
    expect(buttons.Accept).toBeUndefined();
    expect(revise).toHaveBeenCalledWith('Keep the new facts','short',undefined);
    expect(process).not.toHaveBeenCalled();
  } finally {open.mockRestore();}
});

it('replays a Full edit on an unchanged passage only, with a final revocation check',async()=>{
  const file={path:'Note.md'};
  let text='abc\nmore', current=true;
  const device=new MobileVault({workspace:{getLeavesOfType:()=>[],getActiveFile:()=>file},
    vault:{getFileByPath:()=>file,read:async()=>text,process:async(_:unknown,fn:(s:string)=>string)=>{text=fn(text);}}} as unknown as App);
  const item={vaultGrant:'g',payload:{action:'replace',path:file.path,before:'abc',after:'xyz'},
    digest:'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',uncertain:false};
  const run=()=>device.applyDeferred(item,()=>current?'g':undefined);
  const inflight=run();
  current=false;
  expect((await inflight).ok).toBe(false);
  expect(text).toBe('abc\nmore');
  current=true;
  expect((await run()).status).toBe('applied');
  expect(text).toBe('xyz\nmore');
  expect((await run()).ok).toBe(false);
  expect(text).toBe('xyz\nmore');
});

describe('initialize empty Vault notes',()=>{
  const payload={action:'replace',path:'Chapter.md',before:'',after:'## Chapter\n'+'a'.repeat(7601)};
  const item={payload,vaultGrant:'current',uncertain:false,
    digest:'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'};
  function setup(initial=''){
    const file={path:payload.path};
    let text=initial;
    const process=jest.fn(async(_:unknown,fn:(s:string)=>string)=>{text=fn(text);});
    const device=new MobileVault({workspace:{getActiveFile:()=>file,getLeavesOfType:()=>[]},
      vault:{getFileByPath:()=>file,read:async()=>text,process}} as unknown as App);
    return {device,process,value:()=>text};
  }
  it('saves a live Full edit on the freshly read empty note',async()=>{
    const {device,value}=setup();
    const read=await device.call({action:'read',path:payload.path}) as {revision:string};
    expect(await device.call({...payload,revision:read.revision},()=> 'full')).toMatchObject({status:'applied'});
    expect(value()).toEqual(payload.after);
  });
  it('syncs a deferred empty-note edit once under its original grant',async()=>{
    const {device,value,process}=setup();
    expect((await device.applyDeferred(item,()=> 'current')).status).toBe('applied');
    expect((await device.applyDeferred(item,()=> 'current')).status).toBe('conflict');
    expect(process).toHaveBeenCalledTimes(1);
    expect(value()).toEqual(payload.after);
  });
  it.each([' ', '\n','my own draft'])('leaves a changed original alone (%j)',async text=>{
    const {device,process,value}=setup(text);
    expect((await device.applyDeferred(item,()=> 'current')).status).toBe('conflict');
    expect(process).not.toHaveBeenCalled();
    expect(value()).toBe(text);
  });
  it('requires a current grant even for a blank file',async()=>{
    const {device,process}=setup();
    expect((await device.applyDeferred(item,()=> 'reissued')).status).toBe('blocked');
    expect(process).not.toHaveBeenCalled();
  });
});

it.each(['draft', 'keep', 'merge', 'stale', 'revoked'])('reviews a selected repeated passage before saving: %s', async decision => {
  const { Modal } = await import('obsidian');
  const file = {path:'Note.md'};
  let disk = 'blue\nblue';
  let write = true;
  const process = jest.fn(async (_, change) => { disk = change(disk); });
  const device = new MobileVault({workspace:{getLeavesOfType:()=>[],getActiveFile:()=>file},
    vault:{getFileByPath:()=>file,read:async()=>disk,process}} as unknown as App);
  let opened = 0;
  const previews: [boolean,string][] = [];
  const open = jest.spyOn(Modal.prototype,'open').mockImplementation(function(this:InstanceType<typeof Modal>){
    const buttons:Record<string,{onclick?:()=>void}>={};
    const fields:{value:string}[]=[];
    Object.assign(this,{setTitle:jest.fn(),close:()=>this.onClose(),selectedPassage:()=>({start:5,base:'blue'}),contentEl:{
      addClass:jest.fn(),createEl:(tag:string)=>{const el={value:''};if(tag==='textarea') fields.push(el);return el;},
      createDiv:()=>({createSpan:jest.fn(),querySelectorAll:()=>[],createEl:(_:string,args:{text:string})=>(buttons[args.text]={})}),
    }});
    this.onOpen();
    expect(process).not.toHaveBeenCalled();
    expect(buttons.Accept).toBeUndefined();
    previews.push([!!buttons['Use version 2'], fields[0].value]);
    if (++opened === 1) {
      buttons['Use selection'].onclick!();
    } else {
      if (decision === 'stale') disk = 'user edits';
      if (decision === 'revoked') write = false;
      if (decision === 'keep') {
        buttons['Keep version 1'].onclick!();
        buttons['Keep version 1'].onclick!();
      } else {
        if (decision === 'merge') {
          buttons.Merge.onclick!();
          fields[0].value = 'merged';
        }
        buttons['Use version 2'].onclick!();
      }
    }
  });
  try {
    const result = await device.reviewPending({payload:{action:'replace',path:file.path,before:'blue',after:'green'},
      digest:'changed',uncertain:false},'review',()=>write?'write':'read');
    expect(previews).toEqual([[false,'green'],[true,'green']]);
    expect(result.status).toBe(decision==='keep'?'discard':decision==='stale'?'changed':decision==='revoked'?'read_only':'applied');
    expect(disk).toBe(decision==='draft'?'blue\ngreen':decision==='merge'?'blue\nmerged':decision==='stale'?'user edits':'blue\nblue');
  } finally {open.mockRestore();}
});

it('accepts individual Markdown rows and independent edits in order without a modal',async()=>{
  const file={path:'Homework.md'};
  let text='blue\nred';
  const app={workspace:{getLeavesOfType:()=>[],getActiveFile:()=>file},vault:{
    getFileByPath:()=>file,read:async()=>text,process:async(_:unknown,edit:(text:string)=>string)=>{text=edit(text);},
  }} as unknown as App;
  const digest=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text))).toString('hex');
  const snapshots:string[]=[];
  const accept=(before:string,after:string,allowed=true)=>new MobileVault(app,()=>snapshots.push(text)).acceptPending({
    payload:{action:'replace',path:file.path,before,after},digest,uncertain:false},()=>allowed);
  expect((await accept('blue','green')).status).toBe('applied');
  expect((await accept('blue','wrong')).status).toBe('conflict');
  expect((await accept('red','wrong',false)).ok).toBe(false);
  expect((await accept('red','yellow')).status).toBe('applied');
  expect(text).toBe('green\nyellow');
  expect(snapshots).toEqual(['blue\nred','green\nred']);
});
