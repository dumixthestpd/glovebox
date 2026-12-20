/** @jest-environment jsdom */
import { RemoteClient } from '@/remote/RemoteClient';

const sockets: FakeSocket[] = [];
class FakeSocket {
  static OPEN = 1;
  readyState = 1;
  send = jest.fn();
  close = jest.fn();
  onclose?: ()=>void;
  onmessage?: (e:{data:string})=>void;
  constructor(){ sockets.push(this); }
  receive(data:unknown){this.onmessage?.({data:JSON.stringify(data)});}
}
const original = globalThis.WebSocket;
beforeEach(()=>{
  jest.useFakeTimers();
  sockets.length = 0;
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
});
afterEach(()=>{
  globalThis.WebSocket = original;
  jest.useRealTimers();
});

test('a stalled handshake is abandoned and late replies cannot replace a new connection', async()=>{
  const client = new RemoteClient();
  client.configure({url:'ws://localhost'});
  const attempt = client.ensureConnected().catch(()=>null);
  const stale = sockets[0].onmessage;
  jest.advanceTimersByTime(22000);
  await attempt;
  expect(sockets[0].close).toHaveBeenCalled();
  const next = client.ensureConnected();
  stale?.({data:JSON.stringify({t:'hello.ok'})});
  expect(client.getState()).toBe('connecting');
  expect(sockets).toHaveLength(5);
  sockets[4].receive({t:'hello.ok'});
  await next;
  expect(client.getState()).toBe('connected');
  client.close();
});

test('a silent open socket is replaced on wake without resubmitting a user message',async()=>{
  const client = new RemoteClient();
  client.configure({url:'ws://localhost'});
  const ready = client.ensureConnected();
  sockets[0].receive({t:'hello.ok'});
  await ready;
  client.checkConnection();
  await Promise.resolve();
  expect(JSON.parse(sockets[0].send.mock.calls[0][0] as string)).toMatchObject({method:'daemon.status'});
  await jest.advanceTimersByTimeAsync(12500);
  await Promise.resolve();
  expect(sockets[0].close).toHaveBeenCalled();
  jest.advanceTimersByTime(900);
  expect(sockets).toHaveLength(2);
  client.close();
});

test('an idle foreground tunnel is checked and ongoing traffic prevents a false disconnect',async()=>{
  const client = new RemoteClient();
  client.configure({url:'ws://localhost'});
  const ready = client.ensureConnected();
  sockets[0].receive({t:'hello.ok'});
  await ready;
  await jest.advanceTimersByTimeAsync(16000);
  expect(sockets[0].send).toHaveBeenCalled();
  sockets[0].receive({t:'ev',runtimeId:'r',kind:'ready',payload:true});
  await jest.advanceTimersByTimeAsync(12000);
  expect(client.getState()).toBe('connected');
  await jest.advanceTimersByTimeAsync(16000);
  expect(sockets[0].close).toHaveBeenCalled();
  client.close();
});

test('stops after three automatic retries, shares the budget and permits a fresh manual attempt',async()=>{
  const client=new RemoteClient();
  client.configure({url:'ws://localhost'});
  const outcomes=Promise.allSettled([client.ensureConnected(),client.ensureConnected()]);
  for(const delay of [800,1600,3200,60000]){
    sockets.at(-1)!.onclose?.();
    const count=sockets.length;
    await jest.advanceTimersByTimeAsync(delay-1);
    expect(sockets).toHaveLength(count);
    await jest.advanceTimersByTimeAsync(1);
  }
  for (const result of await outcomes) {
    expect(result).toMatchObject({status:'rejected',reason:expect.objectContaining({message:expect.stringMatching(/3 retries/)})});
  }
  expect(sockets).toHaveLength(4);
  expect(client.getState()).toBe('offline');
  const retry=client.ensureConnected();
  sockets[4].receive({t:'hello.ok'});
  await retry;
  expect(client.getState()).toBe('connected');
  client.close();
});

test('a queued call is sent once after two failed handshakes',async()=>{
  const client=new RemoteClient();
  client.configure({url:'ws://localhost'});
  const reply=client.rpc('runtime.query',{});
  sockets[0].onclose?.();
  await jest.advanceTimersByTimeAsync(800);
  sockets[1].onclose?.();
  await jest.advanceTimersByTimeAsync(1600);
  sockets[2].receive({t:'hello.ok'});
  await jest.advanceTimersByTimeAsync(0);
  expect(sockets.map(s=>s.send.mock.calls.length)).toEqual([0,0,1]);
  sockets[2].receive({t:'rpc.ok',id:1,result:'received'});
  expect(await reply).toBe('received');
  client.close();
});

test('does not retry rejected pairing',async()=>{
  const client=new RemoteClient();
  client.configure({url:'ws://localhost'});
  const ready=client.ensureConnected();
  sockets[0].receive({t:'hello.err',error:'not paired'});
  await expect(ready).rejects.toThrow('not paired');
  await jest.advanceTimersByTimeAsync(60000);
  expect(sockets).toHaveLength(1);
});

test('handshakes without a working attach do not refill the retry budget',async()=>{
  const client=new RemoteClient();
  client.configure({url:'ws://localhost'});
  const ready=client.ensureConnected();
  sockets[0].receive({t:'hello.ok'});
  await ready;
  client.setReconnectedHook(()=>void client.rpc('runtime.attach',{}).catch(()=>undefined));
  sockets[0].onclose?.();
  for(const delay of [800,1600,3200]){
    await jest.advanceTimersByTimeAsync(delay);
    sockets.at(-1)!.receive({t:'hello.ok'});
    await jest.advanceTimersByTimeAsync(8001);
  }
  expect(client.getState()).toBe('offline');
  await jest.advanceTimersByTimeAsync(60000);
  expect(sockets).toHaveLength(4);
  client.close();
});

test('waits out a closing socket before sending a call',async()=>{
  const client=new RemoteClient();
  client.configure({url:'ws://localhost'});
  const ready=client.ensureConnected();
  sockets[0].receive({t:'hello.ok'});
  await ready;
  sockets[0].readyState=2;
  const result=client.rpc('runtime.query',{});
  await jest.advanceTimersByTimeAsync(801);
  expect(sockets).toHaveLength(2);
  sockets[1].receive({t:'hello.ok'});
  await jest.advanceTimersByTimeAsync(1);
  sockets[1].receive({t:'rpc.ok',id:1,result:'sent'});
  expect(await result).toBe('sent');
  client.close();
});
