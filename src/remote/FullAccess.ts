import { client, ready } from '@serenity-kit/opaque';
import { type App, Modal } from 'obsidian';

import type { RuntimeQueryParams } from './protocol';

export function fullAccessPrompt(text: string): boolean {
  return text.startsWith('@full ');
}

export async function authorizeFullAccess(
  app: App,
  params: RuntimeQueryParams,
  start: (request: { runtimeId: string; sessionId: string; startLoginRequest: string }) => Promise<{ loginResponse: string }>,
): Promise<NonNullable<RuntimeQueryParams['access']>> {
  const sessionId = params.conversation?.sessionId;
  if (!sessionId) throw new Error('Full access requires an existing conversation.');
  const password = await new Promise<string>((resolve, reject) => {
    const modal = new Modal(app);
    let submitted = false;
    modal.titleEl.setText('Authorize one turn of full access');
    modal.contentEl.createEl('p', { text: 'Allow file changes, commands and networking on this computer for one turn, up to 15 minutes. Stop the turn to revoke. Use the separate authorization password.' });
    modal.contentEl.createEl('pre', { text: params.request.text });
    const input = modal.contentEl.createEl('input', { attr: { type: 'password', autocomplete: 'off', autocapitalize: 'none', 'aria-label': 'Glovebox authorization password' } });
    const button = modal.contentEl.createEl('button', { text: 'Authorize', cls: 'mod-cta' });
    const submit = () => {
      if (!input.value) return;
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
  await ready;
  const login = client.startLogin({ password });
  const reply = await start({ runtimeId: params.runtimeId, sessionId, startLoginRequest: login.startLoginRequest });
  const result = client.finishLogin({
    clientLoginState: login.clientLoginState, loginResponse: reply.loginResponse, password,
  });
  if (!result) throw new Error('Authorization failed.');
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(result.sessionKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(JSON.stringify(params)));
  const mac = Array.from(new Uint8Array(signature), b => b.toString(16).padStart(2, '0')).join('');
  return { finishLoginRequest: result.finishLoginRequest, mac };
}
