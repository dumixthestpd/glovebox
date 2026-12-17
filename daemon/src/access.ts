import { createHmac, timingSafeEqual } from 'node:crypto';
import { createConnection } from 'node:net';

export const accessSocket = '/Library/GloveboxAccess/run/verify.sock';
const denied = () => new Error('Full access unavailable. Check Mac enrollment, password and retry limit.');

export async function startProof(path: string, request: string) {
  const socket = createConnection(path);
  let closed = false;
  let used = false;
  let onRevoke: (() => void) | undefined;
  const close = () => { onRevoke = undefined; socket.destroy(); };
  socket.on('error', () => socket.destroy());
  socket.on('close', () => { closed = true; onRevoke?.(); });
  const exchange = (data: string) => new Promise<string>((resolve, reject) => {
    if (socket.destroyed || closed || typeof data !== 'string' || data.length > 4096 || !/^[a-zA-Z0-9_+/=-]+$/.test(data)) {
      close();
      return reject(denied());
    }
    let value = '';
    const timeout = setTimeout(close, 5000);
    const fail = () => { clearTimeout(timeout); reject(denied()); };
    socket.once('close', fail);
    const receive = (chunk: Buffer) => {
      value += chunk.toString('utf8');
      if (value.length > 4096) return close();
      if (!value.endsWith('\n')) return;
      socket.off('data', receive);
      socket.off('close', fail);
      clearTimeout(timeout);
      resolve(value.slice(0, -1));
    };
    socket.on('data', receive);
    socket.write(data + '\n');
  });
  const loginResponse = await exchange(request);
  return {
    loginResponse, close,
    async finish(payload: object, proof: { finishLoginRequest: string; mac: string }, revoke: () => void) {
      if (used) throw denied();
      used = true;
      const key = await exchange(proof.finishLoginRequest);
      const expected = createHmac('sha256', key).update(JSON.stringify(payload)).digest();
      if (closed || typeof proof.mac !== 'string' || !/^[0-9a-f]{64}$/.test(proof.mac)
        || !timingSafeEqual(expected, Buffer.from(proof.mac, 'hex'))) {
        close();
        throw denied();
      }
      onRevoke = revoke;
    },
  };
}
