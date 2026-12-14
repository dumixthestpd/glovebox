interface Writer {
  clientId: string;
  providerId: string;
  ownerSocket: object | null;
  queryRunning: boolean;
  runtime: { getSessionId(): string | null; cleanup(): void | Promise<void> };
}

/** A restarted app creates a new runtime, while a brief disconnect reattaches the old one. */
export async function releaseIdleWriter<T extends Writer>(hosts: Map<string, T>, current: T): Promise<void> {
  if (current.providerId !== 'codex') return;
  const session = current.runtime.getSessionId();
  if (!session) return;
  for (const [id, previous] of hosts) {
    if (previous === current || previous.providerId !== current.providerId ||
        previous.clientId !== current.clientId ||
        previous.runtime.getSessionId() !== session) continue;
    if (previous.ownerSocket || previous.queryRunning) {
      throw new Error('This conversation is still active. Finish or close the other session first.');
    }
    hosts.delete(id);
    await previous.runtime.cleanup();
  }
}
