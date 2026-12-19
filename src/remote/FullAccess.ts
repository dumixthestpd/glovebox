import { client, ready } from '@serenity-kit/opaque';
import { type App, Modal } from 'obsidian';

import { type AccessAction, type AccessResult, describeAction, type GrantInfo, turnLimits } from './AccessActions';
import { timingControls } from './AccessTiming';
import type { RemoteClient } from './RemoteClient';
import { prepareForAuthorization } from './transcript';

export function fullAccessPrompt(text: string): boolean {
  return text.startsWith('@full ');
}

type Approved = GrantInfo;

export async function authorize(app: App, remote: RemoteClient, action: AccessAction): Promise<Approved> {
  prepareForAuthorization();
  const status = await remote.rpc<{passkeys:boolean; backgroundTurn?:boolean; customTiming?:boolean}>('access.status', {});
  if (action.kind === 'register' && !status.passkeys) throw new Error('Set up private HTTPS on the Mac first.');
  const password = await new Promise<string | null>((resolve, reject) => {
    const modal = new Modal(app);
    let submitted = false;
    modal.titleEl.setText(action.kind === 'session' ? 'Unlock full access' :
      action.kind === 'folders' ? 'Approve a Mac folder' : 'Register a passkey');
    const details = modal.contentEl.createEl('p', {text: describeAction(action)});
    const validate = action.kind === 'session' && status.customTiming
      ? timingControls(modal.contentEl, action, details) : () => true;
    if (action.kind === 'session' && status.backgroundTurn && !status.customTiming) {
      const select = modal.contentEl.createEl('select', {attr: { 'aria-label': 'Full access duration' }});
      select.createEl('option', { value: '', text: 'This chat · 15 min' });
      for (const minutes of turnLimits) {
        select.createEl('option', { value: String(minutes), text: 'One background turn · ' + minutes + ' min max' });
      }
      select.onchange = () => {
        if (select.value) action.turnMinutes = Number(select.value);
        else delete action.turnMinutes;
        details.setText(describeAction(action));
      };
    }
    if (action.kind === 'session' && status.passkeys) {
      const key = modal.contentEl.createEl('button', {text:'Use passkey'});
      key.onclick = () => { if (!validate()) return; submitted = true; modal.close(); resolve(null); };
    }
    modal.contentEl.createEl('p', {text:'Glovebox password'});
    const input = modal.contentEl.createEl('input', { attr: { type: 'password', autocomplete: 'off', autocapitalize: 'none', 'aria-label': 'Glovebox authorization password' } });
    const button = modal.contentEl.createEl('button', { text: 'Authorize', cls: 'mod-cta' });
    const submit = () => {
      if (!validate() || !input.value) return;
      const value = input.value;
      input.value = '';
      submitted = true;
      modal.close();
      resolve(value);
    };
    button.onclick = submit;
    input.onkeydown = e => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); e.stopPropagation(); submit(); }
    };
    modal.onClose = () => {
      input.value = '';
      modal.contentEl.empty();
      if (!submitted) reject(new Error('Authorization canceled.'));
    };
    modal.open();
    input.focus();
  });
  let result: AccessResult;
  if (password === null) result = await remote.rpc('access.passkey', {action});
  else {
    await ready;
    const login = client.startLogin({password});
    const reply = await remote.rpc<{loginResponse:string}>('access.start', {startLoginRequest: login.startLoginRequest});
    const check = client.finishLogin({...login, loginResponse:reply.loginResponse, password});
    if (!check) throw new Error('Authorization failed.');
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', encoder.encode(check.sessionKey), {name:'HMAC',hash:'SHA-256'}, false, ['sign']);
    const bytes = await crypto.subtle.sign('HMAC',key,encoder.encode(JSON.stringify(action)));
    const mac = Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2,'0')).join('');
    result = await remote.rpc('access.finish', {action, signature:{finishLoginRequest:check.finishLoginRequest, mac}});
  }
  if (!('url' in result)) return result;
  const {id, url} = result;
  if (!/^[a-zA-Z0-9_-]{43}$/.test(id) || url !== 'https://glovebox.home.arpa:18443/#' + id) {
    throw new Error('Unexpected passkey link.');
  }
  const modal = new Modal(app);
  let closed = false;
  modal.titleEl.setText('Verify in your browser');
  modal.contentEl.createEl('p', {text:'Open the private Glovebox page. After confirming, return to this chat within two minutes.'});
  modal.contentEl.createEl('a', {text:'Open passkey page', cls:'external-link pocket-codex-passkey-link',
    attr:{href:url, target:'_blank',rel:'noopener noreferrer',referrerpolicy:'no-referrer'} });
  modal.onClose = () => { closed = true; };
  modal.open();
  const end = Date.now()+120000;
  try {
    while (!closed && Date.now() < end) {
      await new Promise(resolve => window.setTimeout(resolve, 1000));
      if (closed) break;
      const approval = await remote.rpc<Approved | {registered:true} | null>('access.poll', {id});
      if (!approval) continue;
      if ('registered' in approval) return {id:'',remaining:0};
      if (closed) {
        if (action.kind === 'session') await remote.rpc('runtime.lock', {runtimeId:action.runtimeId,id:approval.id});
        break;
      }
      return approval;
    }
    throw new Error('Passkey approval canceled or expired.');
  } finally {
    modal.close();
    void remote.rpc('access.cancel',{id}).catch(() => undefined);
  }
}
