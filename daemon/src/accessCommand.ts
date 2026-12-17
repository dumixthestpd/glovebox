import { ready } from '@serenity-kit/opaque';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { accessSocket } from './access';
import { enroll } from './authority';

declare const __VERIFY_HASH__: string;
declare const __NODE_HASH__: string;
declare const __SERVICE_PLIST__: string;

function checkFile(file: string, hash: string) {
  if (createHash('sha256').update(readFileSync(file)).digest('hex') !== hash) {
    throw new Error('Verifier integrity check failed. Reinstall from a trusted build.');
  }
}

const root = '/Library/GloveboxAccess';
const label = 'local.glovebox.access';
const job = 'system/' + label;
const plist = '/Library/LaunchDaemons/' + label + '.plist';
const payload = join(__dirname, '../share/Glovebox/Access');
const say = (text: string) => process.stdout.write(text + '\n');

function secret(prompt: string): string {
  const result = spawnSync('/bin/bash', [
    '--noprofile', '--norc', '-c', 'IFS= read -r -s -p "$1" secret && printf "%s" "$secret"', 'glovebox', prompt,
  ], { stdio: ['inherit','pipe','inherit'], env: { PATH: '/usr/bin:/bin' }, maxBuffer: 4096 });
  say('');
  try {
    if (result.status !== 0 || !result.stdout?.length) throw new Error('Input canceled or empty.');
    return result.stdout.toString('utf8');
  } finally {
    result.stdout?.fill(0);
  }
}

function admin(args: string[], data?: string): void {
  const result = spawnSync('/usr/bin/sudo', ['-n', ...args], {
    input: data, stdio: ['pipe', 'ignore', 'inherit'],
  });
  if (result.status !== 0) throw new Error('Mac administrator approval or installation failed. Run the command again.');
}

async function online() {
  return new Promise<boolean>(resolve => {
    const connection = createConnection(accessSocket);
    const done = (ok: boolean) => { connection.destroy(); resolve(ok); };
    connection.once('connect', () => done(true));
    connection.once('error', () => done(false));
    connection.setTimeout(1500, () => done(false));
  });
}

async function main() {
  const action = process.argv[2];
  if (process.argv.length !== 3 || !['passwd','reset','status','revoke','remove'].includes(action)) {
    say('Usage: glovebox-access passwd | reset | status | revoke | remove');
    return;
  }
  if (action === 'status') {
    say(await online() ? 'Glovebox verifier is running.' : 'Glovebox verifier is not available. Run glovebox-access passwd to enroll.');
    return;
  }
  if (process.platform !== 'darwin' || !process.stdin.isTTY || !process.stdout.isTTY || !process.getuid?.()
    || process.env.SSH_CONNECTION || process.env.SSH_TTY) throw new Error('Use Terminal on the Mac as your usual account.');
  const owner = userInfo().username;
  if (!/^[a-zA-Z0-9_.-]+$/.test(owner)) throw new Error('Unsupported account name.');
  const current = lstatSync(root, { throwIfNoEntry: false });
  if (current && (!current.isDirectory() || current.uid !== 0 || (current.mode & 0o022))) {
    throw new Error('Untrusted installation directory.');
  }
  if ((action === 'revoke' || action === 'remove') && !current) throw new Error('No Glovebox verifier installed.');
  if (action === 'remove') say('Removing the verifier and its credential. Existing elevated turns will stop.');
  if (action === 'passwd' || action === 'reset') {
    say('Installs a local-only verification service under /Library/GloveboxAccess (~122 MiB).');
    say('It starts with macOS as nobody, with no TCP listener. To uninstall, run glovebox-access remove.');
    say('The first prompt is from sudo for your Mac login. Then choose a separate Glovebox password.');
  }
  if (!current && (action === 'passwd' || action === 'reset')) {
    checkFile(join(payload,'node'), __NODE_HASH__);
    checkFile(join(payload,'verify.cjs'), __VERIFY_HASH__);
  }
  spawnSync('/usr/bin/sudo', ['-k']);
  if (spawnSync('/usr/bin/sudo', ['-v'], { stdio: 'inherit' }).status !== 0) throw new Error('Authorization canceled.');
  try {
    if (action === 'revoke') {
      admin(['/bin/launchctl','kickstart','-k',job]);
      say('Existing verifier connections closed.');
      return;
    }
    let record = '';
    if (action !== 'remove') {
      await ready;
      const password = secret('New Glovebox password (15–256 characters): ');
      if (password !== secret('Repeat Glovebox password: ')) throw new Error('Passwords differ. Nothing changed.');
      record = JSON.stringify(enroll(password));
    }
    const loaded = spawnSync('/bin/launchctl', ['print',job], { stdio: 'ignore' }).status === 0;
    if (loaded) admin(['/bin/launchctl','bootout',job]);
    if (action === 'remove') {
      admin(['/bin/rm','-f',plist]);
      admin(['/bin/rm','-rf',root]);
      say('Glovebox verifier uninstalled.');
      return;
    }
    const install = '/usr/bin/install';
    admin([install,'-d','-o','root','-g','wheel','-m','0711',root]);
    admin([install,'-d','-o','nobody','-g','nobody','-m','0700',root + '/run']);
    admin(['/bin/chmod','-N',root + '/run']);
    admin(['/bin/chmod','+a','user:' + owner + ' allow search',root + '/run']);
    for (const [name, digest, mode] of [['node', __NODE_HASH__, '0755'], ['verify.cjs', __VERIFY_HASH__, '0644']]) {
      const dest = join(root, name);
      if (!lstatSync(dest, { throwIfNoEntry: false })) {
        admin([install,'-o','root','-g','wheel','-m',mode,join(payload,name),dest]);
      }
      checkFile(dest, digest);
    }
    admin([install,'-o','root','-g','wheel','-m','0600','/dev/null',root + '/new.json']);
    admin(['/usr/bin/tee',root + '/new.json'],record);
    admin(['/usr/sbin/chown','root:nobody',root + '/new.json']);
    admin(['/bin/chmod','0640',root + '/new.json']);
    admin(['/bin/mv','-f',root + '/new.json',root + '/credential.json']);
    admin([install,'-o','root','-g','wheel','-m','0644','/dev/null',plist]);
    admin(['/usr/bin/tee',plist],__SERVICE_PLIST__);
    const attrs = lstatSync(plist);
    if (!attrs.isFile() || attrs.uid !== 0 || (attrs.mode & 0o022) ||
        readFileSync(plist, 'utf8') !== __SERVICE_PLIST__) throw new Error('Untrusted service manifest.');
    admin(['/bin/launchctl','bootstrap','system',plist]);
    for (let i=0;i<30;i++) {
      if (await online()) { say('Glovebox password set. Verifier ready.'); return; }
      await delay(350);
    }
    throw new Error('Verifier did not become ready. Check glovebox-access status.');
  } finally { spawnSync('/usr/bin/sudo',['-k']); }
}

void main().catch(err => {
  process.stderr.write((err instanceof Error ? err.message : 'Setup failed.') + '\n');
  process.exitCode = 1;
});
