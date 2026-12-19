/** @jest-environment node */
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { client, ready } from '@serenity-kit/opaque';

import { enroll, serveAccess } from '../../../daemon/src/authority';
import { ActionGate, SessionGrant } from '../../../daemon/src/sessionAccess';

const password = randomUUID();
const folder = mkdtempSync(join(tmpdir(), 'glovebox-gate-'));
const socket = join(folder, 'verifier.sock');
let verifier: Awaited<ReturnType<typeof serveAccess>>;
beforeAll(async () => {
  await ready;
  verifier = await serveAccess(socket, enroll(password));
});
afterAll(() => { verifier?.close(); rmSync(folder, { recursive: true, force: true }); });

const target = { kind: 'session' as const, runtimeId: 'rt', sessionId: 's', vaultName: 'Lab' };
async function login(gate: ActionGate) {
  const init = client.startLogin({ password });
  const response = await gate.start(init.startLoginRequest);
  const result = client.finishLogin({ ...init, password, loginResponse: response.loginResponse })!;
  const mac = createHmac('sha256', result.sessionKey).update(JSON.stringify(target)).digest('hex');
  return { finishLoginRequest: result.finishLoginRequest, mac };
}
test('an approval proof cannot be replayed or used on a different socket or for another action', async () => {
  const gate = new ActionGate(socket);
  const auth = await login(gate);
  await expect(new ActionGate(socket).finish(target, auth)).rejects.toThrow();
  await expect(gate.finish(target, auth)).resolves.toBeDefined();
  await expect(gate.finish(target, auth)).rejects.toThrow();
  await expect(gate.finish({ ...target, sessionId: 'different' }, await login(gate))).rejects.toThrow();
  gate.close();
});
test('the same session can use multiple turns, but a different session or a revoked grant fails', () => {
  const revoke = jest.fn();
  const grant = new SessionGrant('s', socket, revoke);
  try {
    grant.assertTurn(grant.id, 's');
    grant.assertTurn(grant.id, 's');
    expect(() => grant.assertTurn('wrong', 's')).toThrow();
    expect(() => grant.assertTurn(grant.id, 'other')).toThrow();
    grant.close();
    expect(() => grant.assertTurn(grant.id, 's')).toThrow();
  } finally { grant.close(); }
});
test('a new conversation binds once to its first Codex thread', () => {
  const grant = new SessionGrant(null, socket, jest.fn());
  try {
    grant.assertTurn(grant.id, null);
    grant.bindThread('first');
    grant.assertTurn(grant.id, 'first');
    expect(() => grant.bindThread('other')).toThrow();
    expect(() => grant.assertTurn(grant.id, null)).toThrow();
  } finally { grant.close(); }
});
test('messages do not renew the lease, explicit renewal works only before expiry', () => {
  const clock = jest.spyOn(Date, 'now');
  const grant = new SessionGrant('s', socket, jest.fn());
  try {
    const start = Date.now();
    clock.mockReturnValue(start + 880_000);
    expect(grant.extend(grant.id).remaining).toBe(900_000);
    clock.mockReturnValue(start + 1_000_000);
    grant.assertTurn(grant.id, 's');
    clock.mockReturnValue(start + 1_780_000);
    expect(() => grant.assertTurn(grant.id, 's')).toThrow();
    expect(() => grant.extend(grant.id)).toThrow();
  } finally { grant.close(); clock.mockRestore(); }
});
test('one-turn access binds once, cannot extend and expires at the selected limit', () => {
  const now = jest.spyOn(Date, 'now');
  const start = Date.now();
  now.mockReturnValue(start);
  const grant = new SessionGrant(null, socket, jest.fn(), undefined, 30);
  try {
    grant.assertTurn(grant.id, null);
    grant.bindThread('only');
    expect(() => grant.bindThread('only')).toThrow();
    expect(() => grant.extend(grant.id)).toThrow();
    now.mockReturnValue(start + 20 * 60_000);
    grant.assertTurn(grant.id, 'only');
    now.mockReturnValue(start + 30 * 60_000);
    expect(() => grant.assertTurn(grant.id, 'only')).toThrow();
  } finally { grant.close(); now.mockRestore(); }
});

test.each([0, -1, 999, NaN])('rejects unapproved turn duration %s', minutes => {
  expect(() => new SessionGrant(null, socket, jest.fn(), undefined, minutes)).toThrow();
});

test('custom chat intervals reset explicitly and a signed update can choose a fixed clock time', () => {
  const grant = new SessionGrant('s', socket, jest.fn(), undefined, undefined, {scope:'chat', minutes:15});
  try {
    grant.changeTiming(grant.id, {scope: 'chat', minutes: 47});
    expect(grant.extend(grant.id).remaining).toBe(47 * 60000);
    const until = Date.now() + 60000;
    grant.changeTiming(grant.id, {scope: 'chat', until});
    expect(grant.details().remaining).toBeLessThanOrEqual(60000);
    expect(() => grant.extend(grant.id)).toThrow();
    expect(() => grant.changeTiming(grant.id, {scope: 'turn', minutes: 10})).toThrow();
  } finally { grant.close(); }
});

test('unlimited one-turn access survives the clock but cannot start a second turn', () => {
  const grant = new SessionGrant(null, socket, jest.fn(), undefined, undefined, {scope:'turn', minutes:0});
  try {
    expect(grant.details()).toMatchObject({remaining:0, unlimited:true, background:true});
    grant.bindThread('a');
    grant.changeTiming(grant.id, {scope:'turn',minutes:999});
    expect(() => grant.bindThread('a')).toThrow();
    expect(() => grant.changeTiming('wrong', {scope:'turn',minutes:0})).toThrow();
  } finally { grant.close(); }
});

test('taking the verifier offline revokes the session grant', async () => {
  const revoke = jest.fn();
  const grant = new SessionGrant('s', socket, revoke);
  verifier.close();
  try {
    await new Promise(resolve => setTimeout(resolve, 1150));
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(() => grant.assertTurn(grant.id, 's')).toThrow();
  } finally { grant.close(); }
});
