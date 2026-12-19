import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';

import { accessDeadline, type AccessTiming, turnLimits } from '../../src/remote/AccessActions';
import { startProof } from './access';

function identity(path: string) {
  const st = statSync(path, { bigint: true });
  if (!st.isSocket()) throw new Error('The Glovebox verifier is unavailable.');
  return [st.dev, st.ino, st.ctimeNs].join(':');
}

/** One pending OPAQUE handshake per paired connection. Signed actions never become chat messages. */
export class ActionGate {
  private pending?: Awaited<ReturnType<typeof startProof>>;
  private generation = 0;
  constructor(private socket: string) {}
  close() {
    this.generation++;
    this.pending?.close();
    this.pending = undefined;
  }
  async start(request: string) {
    this.close();
    const generation = this.generation;
    const proof = await startProof(this.socket, request);
    if (generation !== this.generation) {
      proof.close();
      throw new Error('Approval canceled.');
    }
    this.pending = proof;
    return { loginResponse: proof.loginResponse };
  }
  async finish(action: object, signature: {finishLoginRequest: string; mac: string}) {
    const proof = this.pending;
    this.pending = undefined;
    if (!proof) throw new Error('Start approval again.');
    const generation = this.generation;
    const initial = identity(this.socket);
    try {
      await proof.finish(action, signature, () => this.close());
      if (generation !== this.generation || initial !== identity(this.socket)) throw new Error('Approval expired.');
      return initial;
    } finally { proof.close(); }
  }
}

export class SessionGrant {
  readonly id = randomUUID();
  private readonly verifier: string;
  private timer?: NodeJS.Timeout;
  private closed = false;
  private consumed = false;
  private timing?: AccessTiming;

  constructor(private session: string | null, private socket: string,
    private revoke: () => void, private expires = Date.now() + 900_000, readonly turnMinutes?: number, timing?: AccessTiming) {
    if (timing) {
      this.expires = accessDeadline(timing);
      this.timing = timing;
    }
    if (turnMinutes !== undefined) {
      if (!turnLimits.some(minutes => minutes === turnMinutes)) throw new Error('Invalid turn duration.');
      this.expires = Date.now() + turnMinutes * 60_000;
    }
    this.verifier = identity(socket);
    this.timer = setInterval(() => {
      if (!this.valid()) {
        this.close();
        this.revoke();
      }
    }, 1000);
    this.timer.unref();
  }

  get background() { return !!this.turnMinutes || this.timing?.scope === 'turn'; }

  details() {
    const unlimited = this.expires === Infinity;
    return {id: this.id, remaining: unlimited ? 0 : Math.max(0, this.expires - Date.now()),
      unlimited, background: this.background, timing: this.timing, turnMinutes: this.turnMinutes};
  }

  changeTiming(id: string, timing: AccessTiming) {
    this.assertTurn(id, this.session);
    const deadline = accessDeadline(timing);
    if (!this.timing || timing.scope !== this.timing.scope) throw new Error('Keep the original grant scope.');
    this.timing = timing;
    this.expires = deadline;
    return this.details();
  }

  get backgroundDeadline() {
    return this.background && !this.closed && Number.isFinite(this.expires) ? this.expires : undefined;
  }

  private valid() {
    try {
      return !this.closed && Date.now() < this.expires && this.verifier === identity(this.socket);
    } catch { return false; }
  }

  assertTurn(id: string | undefined, session: string | null) {
    if (id !== this.id || session !== this.session || !this.valid()) {
      throw new Error('Full access ended or the conversation changed. Unlock this chat again.');
    }
  }

  extend(id: string) {
    if (this.turnMinutes || (this.timing && !this.timing.minutes)) throw new Error('Choose a new deadline.');
    this.assertTurn(id, this.session);
    const remaining = (this.timing?.minutes ?? 15) * 60_000;
    this.expires = Date.now() + remaining;
    return { ...this.details(), remaining };
  }

  bindThread(threadId: string) {
    if (this.consumed || !threadId || !this.valid() || (this.session && this.session !== threadId)) {
      throw new Error('The authorized conversation changed.');
    }
    this.consumed = this.background;
    this.session = threadId;
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
  }
}
