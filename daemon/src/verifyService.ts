import { ready } from '@serenity-kit/opaque';
import { lstatSync, readFileSync, unlinkSync } from 'node:fs';

import { accessSocket } from './access';
import { serveAccess } from './authority';

async function main() {
  if (process.getuid?.() !== 4294967294) throw new Error('Run as nobody on macOS.');
  const record = JSON.parse(readFileSync('/Library/GloveboxAccess/credential.json', 'utf8'));
  await ready;
  if (lstatSync(accessSocket, { throwIfNoEntry: false })?.isSocket()) unlinkSync(accessSocket);
  await serveAccess(accessSocket, record);
}

void main().catch(() => { process.exitCode = 1; });
