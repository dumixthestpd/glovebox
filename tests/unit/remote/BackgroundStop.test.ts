import { RemoteClient } from '@/remote/RemoteClient';

it('keeps a background disposal across a long outage and forgets it after acknowledgement', async () => {
  const client = new RemoteClient();
  const rpc = jest.spyOn(client, 'rpc').mockResolvedValue({ ok: true });
  client.disposeBackground('active', 'token', Date.now() + 60000);
  expect(rpc).not.toHaveBeenCalled();
  const connect = () => client['handleMessage'](JSON.stringify({ t: 'hello.ok' }));
  connect();
  expect(rpc).toHaveBeenCalledWith('runtime.dispose', { runtimeId: 'active', sessionGrant: 'token' });
  await Promise.resolve();
  client.close();
  connect();
  expect(rpc).toHaveBeenCalledTimes(1);
  client.close();
});

it('never forwards queued disposal tokens to a different host', () => {
  const client = new RemoteClient();
  const rpc = jest.spyOn(client, 'rpc').mockResolvedValue({});
  client.configure({ url: 'ws://first' });
  client.disposeBackground('active', 'token', Date.now() + 60000);
  client.configure({ url: 'ws://second' });
  client['handleMessage'](JSON.stringify({ t: 'hello.ok' }));
  expect(rpc).not.toHaveBeenCalled();
  client.close();
});
