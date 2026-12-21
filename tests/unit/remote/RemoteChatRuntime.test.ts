import type { QueryEvent } from '@/remote/protocol';
import { RemoteChatRuntime } from '@/remote/RemoteChatRuntime';

it('resets sequence numbers for each new turn but drops duplicates within a turn', async () => {
  let deliver: (seq: number, ev: QueryEvent) => void;
  let turn = 0;
  const client = {
    setQueryEventHandler: (_: string, handler: typeof deliver) => { deliver = handler; },
    setRuntimeEventHandler: jest.fn(),
    setCallbackHandler: jest.fn(),
    rpc: async (method: string) => {
      if (method === 'runtime.create') return { runtimeId: 'lab', state: {} };
      if (method === 'runtime.query') {
        const event: QueryEvent = { k: 'chunk', chunk: { type: 'text', content: String(++turn) } };
        deliver(1, event);
        deliver(1, event);
        deliver(2, { k: 'end' });
      }
      return {};
    },
  };
  const runtime = new RemoteChatRuntime({
    client: client as never, providerId: 'codex', capabilities: {} as never,
  });
  for (const expected of ['1', '2', '3']) {
    const chunks = [];
    const request = runtime.prepareTurn({ text: 'review' } as never);
    for await (const chunk of runtime.query(request)) chunks.push(chunk);
    expect(chunks).toEqual([{ type: 'text', content: expected }]);
  }
}, 1500);

it('sends the open device Vault name on runtime creation', async () => {
  const client = {
    rpc: jest.fn().mockResolvedValue({ runtimeId: 'scope', mobileVault: true, state: {} }),
    setQueryEventHandler: jest.fn(), setRuntimeEventHandler: jest.fn(), setCallbackHandler: jest.fn(),
  };
  const runtime = new RemoteChatRuntime({
    client: client as never, providerId: 'codex', capabilities: {} as never,
    mobileVault: { vaultName: 'Lab notes', call: jest.fn(), cancel: jest.fn() },
  });
  await runtime.ensureReady();
  expect(client.rpc).toHaveBeenCalledWith('runtime.create', {
    providerId: 'codex', mobileVault: true, vaultName: 'Lab notes', fileManagement: true, folderCreation: true, pendingReviews: true,
  });
});

it('sends the last completed device session on follow-up and clears it on reset', async () => {
  let deliver: (seq: number, ev: QueryEvent) => void;
  const refs: unknown[] = [];
  const client = {
    setQueryEventHandler: (_: string, handler: typeof deliver) => { deliver = handler; },
    setRuntimeEventHandler: jest.fn(), setCallbackHandler: jest.fn(),
    rpc: async (method: string, params: { conversation?: unknown }) => {
      if (method === 'runtime.create') return { runtimeId: 'device', mobileVault: true, state: {} };
      if (method === 'runtime.query') {
        refs.push(params.conversation);
        deliver(1, { k: 'state', state: { sessionId: 'saved', sessionInvalidated: false, isReady: true,
          sessionUpdates: { sessionId: 'saved', providerState: { threadId: 'saved' } } } });
        deliver(2, { k: 'end' });
      }
      return {};
    },
  };
  const runtime = new RemoteChatRuntime({
    client: client as never, providerId: 'codex', capabilities: {} as never,
    mobileVault: { call: jest.fn(), cancel: jest.fn() },
  });
  for (let i = 0; i < 3; i++) {
    if (i === 2) runtime.resetSession();
    const request = runtime.prepareTurn({ text: 'review' } as never);
    for await (const chunk of runtime.query(request)) expect(chunk).toBeDefined();
  }
  expect(refs).toEqual([null, { sessionId: 'saved', providerState: { threadId: 'saved' } }, null]);
});

it('recreates a Mac runtime when the selected folder changes and fails closed on old hosts', async () => {
  let path = '/Projects/A';
  const client = {
    rpc: jest.fn(async (method, params) => method === 'runtime.create'
      ? { ...params, runtimeId: path, state: {}, workspacePath: path === 'old' ? undefined : path }
      : true),
    setQueryEventHandler: jest.fn(), setRuntimeEventHandler: jest.fn(), setCallbackHandler: jest.fn(),
  };
  const runtime = new RemoteChatRuntime({
    client: client as never, providerId: 'codex', capabilities: {} as never,
    mobileVault: { vaultName: 'Lab', call: jest.fn(), cancel: jest.fn() },
  });
  runtime.bindWorkspace(() => ({ workspacePath: path, contextPaths: ['/Research'] }));
  await runtime.ensureReady();
  path = '/Projects/B';
  await runtime.ensureReady();
  expect(client.rpc).toHaveBeenCalledWith('runtime.dispose', { runtimeId: '/Projects/A' });
  expect(client.rpc).toHaveBeenCalledWith('runtime.create', expect.objectContaining({
    workspacePath: path, contextPaths: ['/Research'],
  }));
  path = 'old';
  await expect(runtime.ensureReady()).rejects.toThrow(/workspace/i);
  runtime.cleanup();
});

it('waits for a reconnect before sending the first turn after a Mac restart', async () => {
  let id = 0;
  let resume!: () => void;
  const pending = new Promise<void>(resolve => { resume = resolve; });
  const client = {
    ensureConnected: async () => {},
    rpc: jest.fn(async method => {
      if (method === 'runtime.attach') { await pending; return { found: false }; }
      if (method === 'runtime.create') return { runtimeId: String(++id), state: {} };
      return true;
    }),
    setQueryEventHandler: jest.fn(), setRuntimeEventHandler: jest.fn(), setCallbackHandler: jest.fn(),
  };
  const runtime = new RemoteChatRuntime({ client: client as never, providerId: 'codex', capabilities: {} as never });
  await runtime.ensureReady();
  const reconnect = runtime.reattach();
  const ready = runtime.ensureReady();
  await new Promise(resolve => setTimeout(resolve, 0));
  resume();
  await Promise.all([reconnect, ready]);
  expect(client.rpc).toHaveBeenLastCalledWith('runtime.call', expect.objectContaining({ runtimeId: '2' }));
  runtime.cleanup();
});

it('shows a permission expiry instead of a lost connection when the mobile deadline fires mid-turn', async () => {
  let started!: () => void;
  const sent = new Promise<void>(resolve => { started = resolve; });
  const client = {
    setQueryEventHandler: jest.fn(), setRuntimeEventHandler: jest.fn(), setCallbackHandler: jest.fn(), notify:jest.fn(),
    rpc: async (method:string) => {
      if (method === 'runtime.create') return {runtimeId:'lease', mobileVault:true, state:{}};
      if (method === 'runtime.query') started();
      return {};
    },
  };
  const runtime = new RemoteChatRuntime({client:client as never,providerId:'codex',capabilities:{} as never,
    mobileVault:{vaultName:'Lab',call:jest.fn(),cancel:jest.fn()}});
  Object.assign(runtime, {grant:{id:'grant',expires:Date.now()+10000}});
  const stream = runtime.query(runtime.prepareTurn({text:'run'} as never));
  const pending = stream.next();
  await sent;
  runtime.lockAccess();
  expect((await pending).value).toMatchObject({type:'error',content:expect.stringMatching(/full access/i)});
  expect(client.notify).toHaveBeenCalledWith({t:'q.cancel',runtimeId:'lease'});
  await stream.return(undefined);
});

it.each([false, true])('reattaches a background turn and revokes Full (lost acknowledgement: %s)', async lost => {
  let connection!: (state: string) => void;
  let deliver!: (seq: number, ev: QueryEvent) => void;
  let signal!: () => void;
  const started = new Promise<void>(ok => { signal = ok; });
  const client = {
    getState: () => 'disconnected',
    onConnectionChange: (fn: typeof connection) => { connection = fn; },
    setQueryEventHandler: (_: string, handler: typeof deliver) => { deliver = handler; },
    setRuntimeEventHandler: jest.fn(), setCallbackHandler: jest.fn(),
    rpc: jest.fn(async (method: string) => {
      if (method === 'runtime.create') return { runtimeId: 'lease', mobileVault: true, state: {} };
      if (method === 'runtime.query') {
        signal();
        if (lost) throw new Error('connection lost');
      }
      if (method === 'runtime.attach') {
        deliver(1, { k: 'chunk', chunk: { type: 'text', content: 'finished' } });
        deliver(2, { k: 'end' });
        return { found: true };
      }
      return {};
    }),
  };
  const runtime = new RemoteChatRuntime({client:client as never,providerId:'codex',capabilities:{} as never,
    mobileVault:{vaultName:'Lab',call:jest.fn(),cancel:jest.fn()}});
  Object.assign(runtime, {grant:{id:'token',expires:Date.now()+10000,turnMinutes:60}});
  const updates = jest.fn();
  runtime.onAccessChange(updates);
  const stream = runtime.query(runtime.prepareTurn({text:'run'} as never));
  const pending = stream.next();
  await started;
  connection('disconnected');
  await Promise.resolve();
  await runtime.reattach();
  expect(client.rpc).toHaveBeenCalledWith('runtime.attach', {runtimeId:'lease', fromSeq:0, sessionGrant:'token'});
  expect((await pending).value).toMatchObject({content:'finished'});
  expect((await stream.next()).done).toBe(true);
  expect(updates).toHaveBeenLastCalledWith(0, false, false, false);
});

it('keeps a Workspace stream through two consecutive tunnel drops', async () => {
  let deliver!: (seq:number, event:QueryEvent) => void;
  let started!: () => void;
  const sent = new Promise<void>(resolve => { started = resolve; });
  let attaches = 0;
  const client = {
    getState: () => attaches === 1 ? 'disconnected' : 'connected',
    setQueryEventHandler: (_:string, fn:typeof deliver) => { deliver = fn; },
    setRuntimeEventHandler: jest.fn(), setCallbackHandler: jest.fn(),
    rpc: jest.fn(async (method:string) => {
      if (method === 'runtime.create') return {runtimeId:'workspace',state:{}};
      if (method === 'runtime.query') started();
      if (method === 'runtime.attach') {
        if (++attaches === 1) throw new Error('tunnel dropped again');
        deliver(1,{k:'chunk',chunk:{type:'text',content:'resumed'}});
        deliver(2,{k:'end'});
        return {found:true};
      }
      return {};
    }),
  };
  const runtime = new RemoteChatRuntime({ client:client as never, providerId:'codex', capabilities:{} as never });
  const stream = runtime.query(runtime.prepareTurn({text:'run'} as never));
  const pending = stream.next();
  await sent;
  await runtime.reattach();
  await runtime.reattach();
  expect((await pending).value).toMatchObject({content:'resumed'});
  expect(client.rpc.mock.calls.filter(([method]) => method === 'runtime.query')).toHaveLength(1);
  await stream.next();
  runtime.cleanup();
});

it('ends a stranded stream when reattach reports idle, then accepts the next turn once',async()=>{
  let deliver!: (seq:number,event:QueryEvent)=>void;
  let started!: ()=>void;
  const sent=new Promise<void>(resolve=>{started=resolve;});
  let turns=0;
  const client={
    setQueryEventHandler:(_:string,fn:typeof deliver)=>{deliver=fn;},
    setRuntimeEventHandler:jest.fn(),setCallbackHandler:jest.fn(),
    rpc:async(method:string)=>{
      if(method==='runtime.create') return {runtimeId:'test',state:{}};
      if(method==='runtime.attach') return {found:true,queryActive:false};
      if(method==='runtime.query'){
        if(++turns===1) started();
        else {
          deliver(1,{k:'chunk',chunk:{type:'text',content:'OK'}});
          deliver(2,{k:'end'});
        }
      }
      return {};
    },
  };
  const runtime=new RemoteChatRuntime({client:client as never,providerId:'codex',capabilities:{} as never});
  const run=async()=>{
    const chunks=[];
    for await(const chunk of runtime.query(runtime.prepareTurn({text:'test'}))) chunks.push(chunk);
    return chunks;
  };
  const first=run();
  await sent;
  await runtime.reattach();
  expect(await first).toEqual([expect.objectContaining({type:'error',content:expect.stringMatching(/history/i)})]);
  expect(await run()).toEqual([{type:'text',content:'OK'}]);
  expect(turns).toBe(2);
  runtime.cleanup();
},1500);

it('resumes a Workspace turn after a lost acknowledgement without resending the query',async()=>{
  let deliver!:(seq:number,event:QueryEvent)=>void;
  let state='connected';
  const client={
    getState:()=>state,
    setQueryEventHandler:(_:string,fn:typeof deliver)=>{deliver=fn;},
    setRuntimeEventHandler:jest.fn(),setCallbackHandler:jest.fn(),
    rpc:jest.fn(async(method:string)=>{
      if(method==='runtime.create') return {runtimeId:'test',state:{}};
      if(method==='runtime.query'){state='disconnected';throw new Error('lost acknowledgement');}
      if(method==='runtime.attach'){
        deliver(1,{k:'chunk',chunk:{type:'text',content:'resumed'}});
        deliver(2,{k:'end'});
        return {found:true,queryActive:false};
      }
      return {};
    }),
  };
  const runtime=new RemoteChatRuntime({client:client as never,providerId:'codex',capabilities:{} as never});
  const stream=runtime.query(runtime.prepareTurn({text:'request'}));
  const pending=stream.next();
  await new Promise(resolve=>setTimeout(resolve,0));
  state='connected';
  await runtime.reattach();
  expect((await pending).value).toMatchObject({content:'resumed'});
  expect((await stream.next()).done).toBe(true);
  expect(client.rpc.mock.calls.filter(([m])=>m==='runtime.query')).toHaveLength(1);
  runtime.cleanup();
});

it('isolates replies across reconnects on one runtime and keeps normal follow-ups small',async()=>{
  let deliver!:(seq:number,event:QueryEvent,turnId?:string)=>void;
  const turns:Array<{turnId?:string;history?:unknown[]}>=[];
  const client={
    setQueryEventHandler:(_:string,fn:typeof deliver)=>{deliver=fn;},
    setRuntimeEventHandler:jest.fn(),setCallbackHandler:jest.fn(),
    rpc:async(method:string,p:{turnId?:string;history?:unknown[]})=>{
      if(method==='runtime.create') return {runtimeId:'same',mobileVault:true,turnIds:true,state:{}};
      if(method==='runtime.query'){
        turns.push(p);
        if(turns.length===2){
          deliver(500,{k:'chunk',chunk:{type:'text',content:'old reply'}},turns[0].turnId);
          deliver(501,{k:'end'},turns[0].turnId);
        }
        deliver(1,{k:'chunk',chunk:{type:'text',content:'answer '+turns.length}},p.turnId);
        deliver(2,{k:'end'},p.turnId);
      }
      return {};
    },
  };
  const runtime=new RemoteChatRuntime({client:client as never,providerId:'codex',capabilities:{} as never,
    mobileVault:{vaultName:'Course',call:jest.fn(),cancel:jest.fn()}});
  runtime.syncConversationState({sessionId:'current'});
  for(const n of [1,2]){
    const chunks=[];
    for await(const c of runtime.query(runtime.prepareTurn({text:'follow up'}),[{content:'x'.repeat(100000)}] as never)) chunks.push(c);
    expect(chunks).toEqual([{type:'text',content:'answer '+n}]);
  }
  expect(turns[0].turnId).toBeTruthy();
  expect(turns[1].turnId).not.toBe(turns[0].turnId);
  expect(turns[1].history).toBeUndefined();
  runtime.cleanup();
});

it.each([true,false])('matches the outstanding turn after a lost acknowledgement (missing: %s)',async missing=>{
  let deliver!:(seq:number,event:QueryEvent,id?:string)=>void;
  let state='connected', expected:string|undefined;
  const client={
    getState:()=>state,
    setQueryEventHandler:(_:string,fn:typeof deliver)=>{deliver=fn;},
    setRuntimeEventHandler:jest.fn(),setCallbackHandler:jest.fn(),
    rpc:jest.fn(async(method:string,p:{turnId?:string})=>{
      if(method==='runtime.create') return {runtimeId:'same',turnIds:true,state:{}};
      if(method==='runtime.query'){expected=p.turnId;state='disconnected';throw new Error('ack lost');}
      if(method==='runtime.attach'){
        deliver(600,{k:'end'},'different');
        if(!missing){
          deliver(1,{k:'chunk',chunk:{type:'text',content:'resumed'}},p.turnId);
          deliver(2,{k:'end'},p.turnId);
        }
        return {found:true,turnMissing:missing,queryActive:false};
      }
      return {};
    }),
  };
  const runtime=new RemoteChatRuntime({client:client as never,providerId:'codex',capabilities:{} as never});
  const stream=runtime.query(runtime.prepareTurn({text:'request'}));
  const pending=stream.next();
  await new Promise(resolve=>setTimeout(resolve,0));
  state='connected';
  await runtime.reattach();
  expect(expected).toBeTruthy();
  expect(client.rpc).toHaveBeenCalledWith('runtime.attach',{runtimeId:'same',turnId:expected,fromSeq:0});
  const unmatched={type:'error',content:expect.stringContaining('could not match')};
  expect((await pending).value).toMatchObject(missing?unmatched:{type:'text',content:'resumed'});
  expect((await stream.next()).done).toBe(true);
  expect(client.rpc.mock.calls.filter(([m])=>m==='runtime.query')).toHaveLength(1);
  runtime.cleanup();
});

it('returns selected answers and dismisses only the matching expired question', async () => {
  const client = {
    setQueryEventHandler: jest.fn(), setRuntimeEventHandler: jest.fn(), setCallbackHandler: jest.fn(),
    rpc: async () => ({ runtimeId: 'lab', state: {} }),
  };
  const runtime = new RemoteChatRuntime({
    client: client as never, providerId: 'codex', capabilities: {} as never,
  });
  await runtime.ensureReady();
  const ask = client.setCallbackHandler.mock.calls[0][1];
  const emit = client.setRuntimeEventHandler.mock.calls[0][1];
  const input = { questions: [{ id: 'scope', question: 'Which part?', options: [{ label: 'Intro' }, { label: 'All' }] }] };
  runtime.setAskUserQuestionCallback(async data => {
    expect(data).toEqual(input);
    return { scope: 'Intro' };
  });
  await expect(ask('askUser', { input, questionId: 1 })).resolves.toEqual({ scope: 'Intro' });
  let current: AbortSignal | undefined;
  runtime.setAskUserQuestionCallback((_, signal) => new Promise(resolve => {
    current = signal;
    signal?.addEventListener('abort', () => resolve(null));
  }));
  const pending = ask('askUser', { input, questionId: 2 });
  emit('questionClosed', 1);
  expect(current?.aborted).toBe(false);
  emit('questionClosed', 2);
  expect(current?.aborted).toBe(true);
  await expect(pending).resolves.toBeNull();
});
