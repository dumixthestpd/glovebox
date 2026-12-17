export type AccessAction =
  | { kind: 'session'; runtimeId: string; sessionId: string | null; vaultName: string }
  | { kind: 'folders'; vaultName: string; mode: 'work' | 'link' }
  | { kind: 'register'; vaultName: string };

export function describeAction(target: AccessAction) {
  if (target.kind === 'session') return target.vaultName +
    ' · Full Mac access for this chat until the 15-minute timer ends. Files, commands and networking run as your Mac user. Only Extend resets the timer.';
  if (target.kind === 'register') return target.vaultName + ' · Register a passkey for this paired device.';
  return target.vaultName + ' · Browse Mac folders and approve one ' +
    (target.mode === 'work' ? 'read/write workspace' : 'read-only reference folder') +
    ' for this vault. The selected folder stays approved on the Mac.';
}

export type AccessResult = {id: string; remaining: number} | {id:string; url:string};
