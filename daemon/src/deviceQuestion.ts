// A dropped socket has no answer. A deliberate dismissal does.
export const disconnectedQuestion = Symbol('device disconnected');

interface QuestionLink {
  active(): boolean;
  online(): boolean;
  wait(ms:number): Promise<void>;
  send(ms:number): Promise<unknown>;
}

export async function askDevice(link:QuestionLink, timeout:number, now=Date.now) {
  const deadline=now()+timeout;
  while (link.active()) {
    const remaining=deadline-now();
    if (remaining<=0) break;
    if (!link.online()) {
      await link.wait(remaining);
      continue;
    }
    const answer=await link.send(remaining);
    if (answer!==disconnectedQuestion) return link.active() ? answer : null;
  }
  return null;
}
