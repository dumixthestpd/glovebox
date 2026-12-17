import { client, server } from '@serenity-kit/opaque';
import { chmodSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';

const userIdentifier = 'glovebox-full-v1';

export function enroll(password: string) {
  if (Array.from(password).length < 15 || password.length > 256 || !password.trim()) {
    throw new Error('Use 15 to 256 characters.');
  }
  const serverSetup = server.createSetup();
  const { registrationRequest, clientRegistrationState } = client.startRegistration({ password });
  const { registrationResponse } = server.createRegistrationResponse({ serverSetup, registrationRequest, userIdentifier });
  const { registrationRecord } = client.finishRegistration({ password, registrationResponse, clientRegistrationState });
  return { serverSetup, registrationRecord };
}

export async function serveAccess(path: string, record: ReturnType<typeof enroll>, lifetime = 900_000) {
  const attempts = new Set<symbol>();
  const listener = createServer(socket => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(8_000, () => socket.destroy());
    let pending = '';
    const attempt = Symbol();
    readLine(socket, first => {
      if (attempts.size >= 5) return socket.destroy();
      attempts.add(attempt);
      setTimeout(() => attempts.delete(attempt), 60_000).unref();
      const { loginResponse, serverLoginState } = server.startLogin({
        ...record, userIdentifier, startLoginRequest: first,
      });
      pending = serverLoginState;
      socket.setTimeout(45_000);
      readLine(socket, last => {
        const { sessionKey } = server.finishLogin({ serverLoginState: pending, finishLoginRequest: last });
        pending = '';
        attempts.delete(attempt);
        socket.setTimeout(0);
        const timer = setTimeout(() => socket.destroy(), lifetime);
        socket.once('close', () => clearTimeout(timer));
        socket.once('data', () => socket.destroy());
        socket.write(sessionKey + '\n');
      });
      socket.write(loginResponse + '\n');
    });
  });
  listener.maxConnections = 16;
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(path, () => {
      chmodSync(path, 0o666); // The enclosing directory restricts traversal to the host user and verifier.
      resolve();
    });
  });
  return listener;
}

function readLine(socket: Socket, accept: (value: string) => void) {
  let buffer = '';
  const receive = (data: Buffer) => {
    buffer += data.toString('utf8');
    if (buffer.length > 4096) return socket.destroy();
    if (!buffer.includes('\n')) return;
    socket.off('data', receive);
    if (!/^[a-zA-Z0-9_+/=-]+\n$/.test(buffer)) return socket.destroy();
    try { accept(buffer.slice(0, -1)); } catch { socket.destroy(); }
  };
  socket.on('data', receive);
}
