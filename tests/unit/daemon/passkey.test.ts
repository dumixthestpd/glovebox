import { PasskeyService } from '../../../daemon/src/passkey';

test('rejects public listening addresses and unknown transactions', () => {
  expect(() => new PasskeyService({host:'0.0.0.0',port:8443,rpID:'glovebox.home.arpa',dir:'/tmp',verifier:'/tmp/v',record:'/tmp/r'})).toThrow();
  const service = new PasskeyService({host:'127.0.0.1',port:8443,rpID:'glovebox.home.arpa',dir:'/tmp',verifier:'/tmp/v',record:'/tmp/r'});
  expect(() => service.consume('device','unknown')).toThrow();
});

test('the optional private resolver serves only the configured Glovebox name', async () => {
  const { privateDns } = await import('../../../daemon/src/privateDns');
  const packet = await import('dns-packet');
  const query = (name:string, type:'A'|'AAAA') => packet.encode({ type:'query', id:42, questions:[{type, name}] });
  const answer = packet.decode(privateDns(query('glovebox.home.arpa','A'), 'glovebox.home.arpa','10.1.2.3'));
  expect(answer.id).toBe(42);
  expect(answer.answers?.[0]).toMatchObject({type:'A',data:'10.1.2.3'});
  expect(packet.decode(privateDns(query('glovebox.home.arpa','AAAA'), 'glovebox.home.arpa','10.1.2.3')).answers).toHaveLength(0);
  expect(() => privateDns(query('other.invalid','A'), 'glovebox.home.arpa','10.1.2.3')).toThrow();
  expect(() => privateDns(query('glovebox.home.arpa','A'), 'glovebox.home.arpa','8.8.8.8')).toThrow();
});
