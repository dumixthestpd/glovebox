export const turnLimits = [30, 60, 120] as const;

export type AccessTiming = { scope: 'chat' | 'turn'; minutes?: number; until?: number };
export type GrantInfo = { id: string; remaining: number; turnMinutes?: number; timing?: AccessTiming;
  unlimited?: boolean; background?: boolean };

export function accessDeadline(timing: AccessTiming, now = Date.now()) {
  if (!timing || !['chat', 'turn'].includes(timing.scope) ||
      (timing.minutes === undefined) === (timing.until === undefined)) throw new Error('Choose one time limit.');
  if (timing.minutes === 0) return Infinity;
  if (timing.minutes !== undefined && (!Number.isSafeInteger(timing.minutes) || timing.minutes < 1)) {
    throw new Error('Enter whole minutes, or 0 for no timer.');
  }
  const end = timing.until !== undefined ? timing.until : now + timing.minutes! * 60000;
  if (!Number.isSafeInteger(end) || end <= now || end > 8640000000000000) throw new Error('Choose a valid future time.');
  return end;
}

export type AccessAction =
  | { kind: 'session'; timing?: AccessTiming; renew?: string; turnMinutes?: number; runtimeId: string; sessionId: string | null; vaultName: string }
  | { kind: 'folders'; vaultName: string; mode: 'work' | 'link' }
  | { kind: 'register'; vaultName: string };

export function describeAction(target: AccessAction) {
  if (target.kind === 'session' && target.timing) {
    const time = target.timing;
    const limit = time.until ? 'until ' + new Date(time.until).toLocaleString() :
      time.minutes === 0 ? 'with no time limit' : 'for up to ' + time.minutes + ' minutes';
    return target.vaultName + ' · Full Mac access as your Mac user ' + limit + '. ' +
      (time.scope === 'turn' ? 'Ends with this turn. Runs even if disconnected. Stop requires a connection.' :
        'Shared by messages in this chat. Disconnecting or switching chats ends access.') +
      ' Vault changes still require review.';
  }
  if (target.kind === 'session' && target.turnMinutes) return target.vaultName +
    ' · Full Mac access for one turn, up to ' + target.turnMinutes + ' minutes from approval. Runs as your Mac user even when disconnected. Stop requires a connection. Vault changes still need device approval.';
  if (target.kind === 'session') return target.vaultName +
    ' · Full Mac access for this chat until the 15-minute timer ends. Files, commands and networking run as your Mac user. Only Extend resets the timer.';
  if (target.kind === 'register') return target.vaultName + ' · Register a passkey for this paired device.';
  return target.vaultName + ' · Browse Mac folders and approve one ' +
    (target.mode === 'work' ? 'read/write workspace' : 'read-only reference folder') +
    ' for this vault. The selected folder stays approved on the Mac.';
}

export type AccessResult = GrantInfo | {id:string; url:string};
