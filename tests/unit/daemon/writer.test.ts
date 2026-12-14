import { releaseIdleWriter } from '../../../daemon/src/writer';

it('waits for the same disconnected device writer and preserves unrelated or active sessions', async () => {
  const make = (clientId = 'device', session = 'thread') => ({
    clientId, providerId: 'codex', ownerSocket: null as object | null, queryRunning: false,
    runtime: { getSessionId: () => session, cleanup: jest.fn(async () => {}) },
  });
  const current = make();
  const old = make();
  let released = false;
  old.runtime.cleanup.mockImplementation(async () => { await Promise.resolve(); released = true; });
  const hosts = new Map([
    ['current', current], ['old', old], ['other', make('another')], ['different', make('device', 'other')],

  ]);
  await releaseIdleWriter(hosts, current);
  for (const active of [{ ...make(), queryRunning: true }, { ...make(), ownerSocket: {} }]) {
    hosts.set('active', active);
    await expect(releaseIdleWriter(hosts, current)).rejects.toThrow('still active');
    expect(hosts.get('active')).toBe(active);
  }
  expect(released).toBe(true);
  expect(old.runtime.cleanup).toHaveBeenCalledTimes(1);
  expect(hosts.has('old')).toBe(false);
  for (const host of hosts.values()) expect(host.runtime.cleanup).not.toHaveBeenCalled();
});
