import { PocketCodexServer, type PocketCodexServerOptions } from '../../../daemon/src/server';

function createRuntime(full = true) {
  const server = new PocketCodexServer({ vaultPath: '/test' } as PocketCodexServerOptions);
  const runtime = {
    getSessionId: () => 'current',
    steer: jest.fn(async () => true),
  };
  const grant = {
    assertTurn: jest.fn((id: string, session: string) => {
      if (id !== 'active' || session !== 'current') throw new Error('Invalid grant');
    }),
  };
  const host = {
    runtime, queryRunning: true, ownerSocket: {}, grant: full ? grant : undefined,
    activeQueryGrant: full ? 'active' : undefined,
  };
  type Host = ReturnType<typeof server['requireHost']>;
  server['hosts'].set('test', host as unknown as Host);
  const call = (method = 'steer') => server['rpcRuntimeCall']({
    runtimeId: 'test', method, args: [{
      prompt: 'change', request: { text: 'change' }, mcpMentions: [],
    }],
  });
  return { call, host, grant, runtime, server };
}

it('steers the active authorized query with the same grant and thread, without extending access', async () => {
  const { call, runtime, grant } = createRuntime();
  await expect(call()).resolves.toBe(true);
  expect(grant.assertTurn).toHaveBeenCalledWith('active', 'current');
  expect(runtime.steer).toHaveBeenCalledTimes(1);
  await expect(call('resetSession')).rejects.toThrow('Lock this chat');
});

it('does not steer an idle or disconnected full-access chat', async () => {
  const { call, host, runtime } = createRuntime();
  host.queryRunning = false;
  await expect(call()).resolves.toBe(false);
  host.queryRunning = true;
  Object.assign(host, { ownerSocket: null });
  await expect(call()).resolves.toBe(false);
  expect(runtime.steer).not.toHaveBeenCalled();
});

it('preserves workspace steering and rejects updates outside a running query', async () => {
  const { call, host, runtime } = createRuntime(false);
  await expect(call()).resolves.toBe(true);
  host.queryRunning = false;
  await expect(call()).resolves.toBe(false);
  expect(runtime.steer).toHaveBeenCalledTimes(1);
});

it('rejects stale grants, changed threads and revoked access before steering', async () => {
  const { call, host, runtime, grant } = createRuntime();
  host.activeQueryGrant = 'old';
  await expect(call()).rejects.toThrow('Invalid grant');
  host.activeQueryGrant = 'active';
  runtime.getSessionId = () => 'changed';
  await expect(call()).rejects.toThrow('Invalid grant');
  runtime.getSessionId = () => 'current';
  grant.assertTurn.mockImplementation(() => { throw new Error('revoked'); });
  await expect(call()).rejects.toThrow('revoked');
  expect(runtime.steer).not.toHaveBeenCalled();
});

it('requires the same turn token to reconnect and replays only unseen events', () => {
  const { host, server } = createRuntime();
  Object.assign(host, { ownerSocket: null, grant: { id: 'token', background: true },
    buffer: [{seq: 1, ev: { k: 'accepted' }}, {seq: 2, ev: { k: 'end' }}], replayOnly: true });
  const socket = { OPEN: 1, readyState: 1, send: jest.fn() };
  const attach = (sessionGrant?: string) => server['rpcRuntimeAttach'](socket as never,
    {runtimeId: 'test', fromSeq: 1, sessionGrant});
  expect(() => attach()).toThrow();
  expect(() => attach('wrong')).toThrow();
  expect(socket.send).not.toHaveBeenCalled();
  expect(attach('token')).toMatchObject({ found: true });
  expect(socket.send).toHaveBeenCalledTimes(1);
});
