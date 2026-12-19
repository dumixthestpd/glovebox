import { randomUUID } from 'node:crypto';

import { accessDeadline, describeAction, turnLimits, type AccessAction } from '../../src/remote/AccessActions';
import { accessSocket } from './access';
import { browseHostFolders } from './hostManagement';
import { changeGrant, mobileScope } from './mobileWorkspace';
import type { PasskeyService } from './passkey';
import { ActionGate, SessionGrant } from './sessionAccess';

type Approval = { finishLoginRequest: string; mac: string };
type Params = {
  action: AccessAction; startLoginRequest: string; signature: Approval;
  id: string; path?: string; vaultName: string; mode: 'work' | 'link';
};
type FolderAction = Extract<AccessAction, {kind:'folders'}>;

/** One instance per paired WebSocket. No authorization is restored on reconnect. */
export class ConnectionAccess {
  private gate = new ActionGate(accessSocket);
  private browser?: { id: string; action: AccessAction };
  private folders?: { action: FolderAction; grant: SessionGrant };
  private closed = false;

  constructor(private readonly clientId: string, private readonly vaultPath: string,
    private readonly keys: PasskeyService | undefined,
    private readonly unlock: (action: Extract<AccessAction, {kind:'session'}>) => {id:string; remaining:number}) {}

  close() {
    this.closed = true;
    this.gate.close();
    this.clearBrowser();
    this.clearFolders();
  }

  private clearBrowser() {
    if (this.browser) this.keys?.cancel(this.browser.id);
    this.browser = undefined;
  }

  private clearFolders() {
    this.folders?.grant.close();
    this.folders = undefined;
  }

  private validate(action: AccessAction) {
    if (action?.kind === 'session' && action.timing !== undefined) {
      if (action.turnMinutes !== undefined) throw new Error('Ambiguous time limit.');
      accessDeadline(action.timing);
    }
    if (!action || typeof action.vaultName !== 'string' || !action.vaultName.trim() || action.vaultName.length > 255 ||
        /[\x00-\x1f]/.test(action.vaultName) ||
        !['register','session','folders'].includes(action.kind) ||
        (action.kind === 'session' && action.turnMinutes !== undefined && !turnLimits.some(m => m === action.turnMinutes)) ||
        (action.kind === 'folders' && !['work','link'].includes(action.mode))) {
      throw new Error('Invalid approval request.');
    }
  }

  private beginBrowser(action: AccessAction) {
    if (!this.keys) throw new Error('Passkey HTTPS is unavailable on this Mac.');
    this.clearBrowser();
    const request = this.keys.begin(this.clientId, action.kind === 'register' ? 'register' : 'authenticate', describeAction(action));
    this.browser = { id:request.id, action };
    return request;
  }

  private allow(action: AccessAction) {
    if (this.closed) throw new Error('Device disconnected.');
    if (action.kind === 'register') return this.beginBrowser(action);
    if (action.kind === 'session') return this.unlock(action);
    this.clearFolders();
    const grant = new SessionGrant(null, accessSocket, () => this.clearFolders(), Date.now() + 120_000);
    this.folders = {action, grant};
    return {id:grant.id, remaining:120_000};
  }

  async dispatch(method: string, raw: unknown): Promise<unknown> {
    const p = raw as Params;
    if (this.closed) throw new Error('Device disconnected.');
    switch (method) {
      case 'access.profile':
        if (!this.keys) throw new Error('Set up Glovebox private HTTPS on this Mac first.');
        return this.keys.profile();
      case 'access.status': return { passkeys: !!this.keys, backgroundTurn: true, customTiming: true };
      case 'access.start': return this.gate.start(p.startLoginRequest);
      case 'access.finish':
        this.validate(p.action);
        await this.gate.finish(p.action, p.signature);
        return this.allow(p.action);
      case 'access.passkey':
        this.validate(p.action);
        if (p.action.kind !== 'session') throw new Error('Enter the Mac authorization password for this action.');
        return this.beginBrowser(p.action);
      case 'access.poll': {
        const pending = this.browser;
        if (!this.keys || !pending || p.id !== pending.id) throw new Error('Passkey request ended.');
        const result = this.keys.consume(this.clientId, pending.id);
        if (result === 'pending') return null;
        this.browser = undefined;
        if (result === 'register' && pending.action.kind === 'register') return {registered:true};
        if (result !== 'authenticate' || pending.action.kind !== 'session') throw new Error('Wrong passkey request.');
        return this.allow(pending.action);
      }
      case 'access.cancel':
        if (this.browser?.id === p.id) this.clearBrowser();
        if (this.folders?.grant.id === p.id) this.clearFolders();
        return {};
      case 'access.browse':
      case 'access.approve': {
        const permission = this.folders;
        if (!permission || p.vaultName !== permission.action.vaultName || p.mode !== permission.action.mode) {
          throw new Error('Unlock folder approval again.');
        }
        permission.grant.assertTurn(p.id, null);
        const dir = browseHostFolders(p.path, this.vaultPath);
        if (method === 'access.browse') return dir;
        if (!dir.selectable || !p.path || dir.path !== p.path) throw new Error('Choose a project subfolder.');
        const scope = mobileScope(this.vaultPath, this.clientId, undefined, p.vaultName);
        const other = p.mode === 'work' ? scope.project.references : scope.project.workspaces;
        if (other.includes(dir.path)) throw new Error('This folder already has a different grant. Revoke it on the Mac first.');
        changeGrant(scope.project.id, p.mode === 'work' ? 'write' : 'read', dir.path, this.vaultPath);
        this.clearFolders();
        return {path:dir.path};
      }
      default: throw new Error('Unknown approval method.');
    }
  }
}
