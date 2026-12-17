import { createHash, randomBytes } from 'node:crypto';
import { createSecureServer, type Http2SecureServer, type Http2ServerRequest, type Http2ServerResponse } from 'node:http2';
import { privateAddress, privateDns } from './privateDns';
import { readFileSync, writeFileSync, renameSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  generateRegistrationOptions, generateAuthenticationOptions,
  verifyRegistrationResponse, verifyAuthenticationResponse,
  type WebAuthnCredential, type RegistrationResponseJSON, type AuthenticationResponseJSON,
} from '@simplewebauthn/server';

type Kind = 'register' | 'authenticate';
type Stored = Omit<WebAuthnCredential, 'publicKey'> & { publicKey: string; clientId: string };
type Transaction = { clientId: string; kind: Kind; label: string; expires: number; challenge?: string; done?: boolean; busy?: boolean };
const token = () => randomBytes(32).toString('base64url');

export class PasskeyService {
  private server?: Http2SecureServer;
  private transactions = new Map<string, Transaction>();
  private credentials: Stored[] = [];
  private identity = '';
  private verifying = false;
  private origin: string;
  constructor(private options: { host: string; port: number; rpID: string; dir: string; verifier: string; record: string; address?:string }) {
    if ((options.host !== '127.0.0.1' && !privateAddress(options.host)) ||
      !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(options.rpID) ||
      !Number.isInteger(options.port) || options.port < 1 || options.port > 65535) throw new Error('Invalid private passkey address.');
    this.origin = 'https://' + options.rpID + (options.port === 443 ? '' : ':' + options.port);
  }
  profile() {
    const file = join(this.options.dir,'Glovebox.mobileconfig');
    if (!existsSync(file)) throw new Error('Prepare the private iPad profile on this Mac first.');
    const profile = readFileSync(file);
    if (profile.length > 32000 || !profile.includes('com.apple.dnsSettings.managed') ||
        !profile.includes('com.apple.security.root') || profile.includes('PRIVATE KEY')) {
      throw new Error('Invalid iPad profile.');
    }
    return profile.toString('base64');
  }
  private current() {
    const s = statSync(this.options.record);
    if (!statSync(this.options.verifier).isSocket()) throw new Error('Verifier unavailable.');
    return [s.dev, s.ino, s.mtimeMs, s.size].join(':');
  }
  private refresh() {
    const identity = this.current();
    if (identity !== this.identity) {
      this.transactions.clear();
      this.credentials = [];
      const file = join(this.options.dir, 'passkeys.json');
      if (existsSync(file)) {
        const data = JSON.parse(readFileSync(file,'utf8')) as { identity: string; credentials: Stored[] };
        if (data.identity === identity) this.credentials = data.credentials;
      }
      this.identity = identity;
    }
  }
  async start() {
    this.refresh();
    const server = createSecureServer({
      allowHTTP1:true,
      cert: readFileSync(join(this.options.dir,'cert.pem')),
      key: readFileSync(join(this.options.dir,'key.pem')),
    }, (req,res) => { void this.handle(req,res).catch(() => { if (!res.headersSent) res.writeHead(400); res.end('Verification failed.'); }); });
    await new Promise<void>((resolve,reject) => { server.once('error',reject); server.listen(this.options.port,this.options.host,resolve); });
    this.server = server;
  }
  close() { this.transactions.clear(); this.server?.close(); this.server = undefined; }
  begin(clientId: string, kind: Kind, label: string) {
    if (!this.server || !clientId || !['register','authenticate'].includes(kind)) throw new Error('Passkey service unavailable.');
    this.refresh();
    if (kind === 'authenticate' && !this.credentials.some(c => c.clientId === clientId)) {
      throw new Error('Register a passkey in Mac workspace settings first.');
    }
    for (const [id,t] of this.transactions) if (t.expires < Date.now()) this.transactions.delete(id);
    if (this.transactions.size >= 64) throw new Error('Too many passkey requests.');
    const id = token();
    this.transactions.set(id,{clientId,kind,label:label.slice(0,200),expires:Date.now()+120000});
    return {id,url:this.origin + '/#' + id};
  }
  consume(clientId: string,id: string): 'pending' | Kind {
    this.refresh();
    const t = this.transactions.get(id);
    if (!t || t.clientId !== clientId || Date.now() >= t.expires) throw new Error('Invalid passkey request.');
    if (!t.done) return 'pending';
    this.transactions.delete(id);
    return t.kind;
  }
  cancel(id: string) { this.transactions.delete(id); }
  private async handle(req: Http2ServerRequest, res: Http2ServerResponse) {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('X-Frame-Options','DENY');
    if ((req.headers[':authority'] ?? req.headers.host) !== new URL(this.origin).host) throw new Error('Host');
    if (this.options.address && (req.url === '/dns-query' || req.url.startsWith('/dns-query?'))) {
      let data:Buffer;
      if (req.method === 'GET') {
        const encoded = new URL(req.url,this.origin).searchParams.get('dns');
        if (!encoded || encoded.length > 5500) throw new Error('Invalid DNS query.');
        data = Buffer.from(encoded,'base64url');
      } else if (req.method === 'POST' && req.headers['content-type'] === 'application/dns-message') {
        const chunks:Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 4096) throw new Error('Invalid DNS query.');
          chunks.push(chunk);
        }
        data = Buffer.concat(chunks);
      } else throw new Error('Invalid DNS query.');
      const response = privateDns(data,this.options.rpID,this.options.address);
      res.setHeader('Content-Type','application/dns-message');
      res.end(response);
      return;
    }
    if (req.method === 'GET' && req.url === '/') {
      res.setHeader('Content-Type','text/html; charset=utf-8');
      res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
      res.end(page);
      return;
    }
    if (req.method !== 'POST' || req.headers.origin !== this.origin || req.headers['content-type'] !== 'application/json') throw new Error('Origin');
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 65536) throw new Error('Size'); }
    const data = JSON.parse(body);
    this.refresh();
    const t = this.transactions.get(data.id);
    if (!t || t.done || t.busy || Date.now() >= t.expires) throw new Error('Expired');
    let result: unknown;
    if (req.url === '/options') {
      const creds = this.credentials.filter(c => c.clientId === t.clientId).map(c => ({id:c.id}));
      const opts = t.kind === 'register'
        ? await generateRegistrationOptions({rpName:'Glovebox',rpID:this.options.rpID,userName:'Glovebox device',userID:Buffer.from(clientHash(t.clientId)),excludeCredentials:creds,authenticatorSelection:{residentKey:'preferred',userVerification:'required'}})
        : await generateAuthenticationOptions({rpID:this.options.rpID,allowCredentials:creds,userVerification:'required'});
      if (t.kind === 'authenticate' && !creds.length) throw new Error('No passkey');
      t.challenge = opts.challenge;
      result = {kind:t.kind,label:t.label,options:opts};
    } else if (req.url === '/verify') {
      if (!t.challenge || this.verifying) throw new Error('Challenge');
      this.verifying = true;
      t.busy = true;
      try {
        const expected = {expectedChallenge:t.challenge,expectedOrigin:this.origin,expectedRPID:this.options.rpID,requireUserVerification:true};
        let updated = this.credentials.map(c => ({ ...c }));
        if (t.kind === 'register') {
          const verification = await verifyRegistrationResponse({...expected,response:data.response as RegistrationResponseJSON});
          if (!verification.verified || !verification.registrationInfo) throw new Error('Invalid');
          const c = verification.registrationInfo.credential;
          if (this.credentials.some(x => x.id === c.id)) throw new Error('Duplicate');
          updated.push({...c,publicKey:Buffer.from(c.publicKey).toString('base64url'),clientId:t.clientId});
        } else {
          const response = data.response as AuthenticationResponseJSON;
          const c = this.credentials.find(x => x.id === response.id && x.clientId === t.clientId);
          if (!c) throw new Error('Credential');
          const verification = await verifyAuthenticationResponse({...expected,response,credential:{...c,publicKey:Buffer.from(c.publicKey,'base64url')}});
          if (!verification.verified) throw new Error('Invalid');
          updated = this.credentials.map(x => x.id === c.id ? {...x, counter:verification.authenticationInfo.newCounter} : {...x});
        }
        if (this.current() !== this.identity || this.transactions.get(data.id) !== t || Date.now() >= t.expires) throw new Error('Changed');
        const file = join(this.options.dir,'passkeys.json');
        const temp = file + '.' + token();
        writeFileSync(temp,JSON.stringify({identity:this.identity,credentials:updated}),{mode:0o600,flag:'wx'});
        renameSync(temp,file);
        this.credentials = updated;
        t.done = true;
        result = {ok:true};
      } finally { this.verifying = false; t.busy = false; t.challenge = undefined; }
    } else throw new Error('Route');
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify(result));
  }
}
function clientHash(id: string) { return createHash('sha256').update(id).digest(); }
const page = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Glovebox Passkey</title>
<h2>Glovebox</h2><p id="label"></p><button id="go" disabled>Continue with Passkey</button><p id="status"></p>
<script>
const id=location.hash.slice(1), label=document.querySelector('#label'), go=document.querySelector('#go'), status=document.querySelector('#status');
history.replaceState(null,'','/');
const decode=s=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
const encode=b=>btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
async function post(path,data){const r=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id,...data})});if(!r.ok)throw Error('Verification failed');return r.json();}
let settings;
if(!id)status.textContent='Private connection ready. Open a passkey request from Glovebox.';else post('/options',{}).then(s=>{settings=s;label.textContent=s.label;go.disabled=false;}).catch(e=>status.textContent=e.message);
go.onclick=async()=>{go.disabled=true;try{
const {kind}=settings, o=JSON.parse(JSON.stringify(settings.options));o.challenge=decode(o.challenge);
if(o.user)o.user.id=decode(o.user.id);
for(const k of ['allowCredentials','excludeCredentials'])if(o[k])o[k]=o[k].map(c=>({...c,id:decode(c.id)}));
const c=kind==='register'?await navigator.credentials.create({publicKey:o}):await navigator.credentials.get({publicKey:o});
const r=c.response, response={id:c.id,rawId:encode(c.rawId),type:c.type,clientExtensionResults:c.getClientExtensionResults(),response:{clientDataJSON:encode(r.clientDataJSON)}};
if(r.attestationObject){response.response.attestationObject=encode(r.attestationObject);response.response.transports=r.getTransports?.()||[];}
else {response.response.authenticatorData=encode(r.authenticatorData);response.response.signature=encode(r.signature);if(r.userHandle)response.response.userHandle=encode(r.userHandle);}
await post('/verify',{response});status.textContent='Verified. Return to Obsidian.';
}catch(e){status.textContent=e.message;go.disabled=false;}};
</script>`;
