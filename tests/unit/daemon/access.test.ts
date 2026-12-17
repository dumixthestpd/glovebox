/** @jest-environment node */
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { client, ready } from '@serenity-kit/opaque';

import { startProof } from '../../../daemon/src/access';
import { enroll, serveAccess } from '../../../daemon/src/authority';

const password = randomUUID();
const folder = mkdtempSync(join(tmpdir(), 'gb-proof-'));
const socket = join(folder, 'auth.sock');
const request = { runtimeId: 'rt', conversation: { sessionId: 'thread' }, request: { text: '@full test' } };
let server: Awaited<ReturnType<typeof serveAccess>>;
beforeAll(async () => {
  await ready;
  server = await serveAccess(socket, enroll(password), 400);
});
afterAll(() => { server?.close(); rmSync(folder, { recursive: true, force: true }); });

async function login() {
  const init = client.startLogin({ password });
  const proof = await startProof(socket, init.startLoginRequest);
  const result = client.finishLogin({ ...init, password, loginResponse: proof.loginResponse })!;
  const mac = createHmac('sha256', result.sessionKey).update(JSON.stringify(request)).digest('hex');
  return { proof, access: { finishLoginRequest: result.finishLoginRequest, mac } };
}

it('accepts one proof, rejects replay and revokes on broker deadline', async () => {
  const { proof, access } = await login();
  const revoked = jest.fn();
  await proof.finish(request, access, revoked);
  await expect(proof.finish(request, access, revoked)).rejects.toThrow();
  await new Promise(resolve => setTimeout(resolve, 550));
  expect(revoked).toHaveBeenCalledTimes(1);
});
it('rejects a changed prompt or session', async () => {
  const { proof, access } = await login();
  await expect(proof.finish({ ...request, runtimeId: 'another' }, access, jest.fn())).rejects.toThrow();
});
it('fails closed for an unavailable verifier', async () => {
  await expect(startProof(join(folder, 'missing'), 'test')).rejects.toThrow();
});
it('rejects a wrong password and limits repeated starts', async () => {
  const bad = randomUUID();
  const init = client.startLogin({ password: bad });
  const proof = await startProof(socket, init.startLoginRequest);
  expect(client.finishLogin({ ...init, password: bad, loginResponse: proof.loginResponse })).toBeFalsy();
  proof.close();
  for (let i = 0; i < 4; i++) (await startProof(socket, init.startLoginRequest)).close();
  await expect(startProof(socket, init.startLoginRequest)).rejects.toThrow();
});
