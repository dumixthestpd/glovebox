/** @jest-environment jsdom */
import { RemoteClient } from '@/remote/RemoteClient';

const sockets: FakeSocket[] = [];
class FakeSocket {
  static OPEN = 1;
  readyState = 1;
  send = jest.fn();
  close = jest.fn();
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
  jest.advanceTimersByTime(12001);
  await attempt;
  expect(sockets[0].close).toHaveBeenCalled();
  const next = client.ensureConnected();
  stale?.({data:JSON.stringify({t:'hello.ok'})});
  expect(client.getState()).toBe('connecting');
  sockets[1].receive({t:'hello.ok'});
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
