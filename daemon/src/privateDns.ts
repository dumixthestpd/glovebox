import { isIPv4 } from 'node:net';

import { AUTHORITATIVE_ANSWER, decode, encode } from 'dns-packet';

export function privateAddress(address: string) {
  return typeof address === 'string' && isIPv4(address) &&
    /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(address);
}

/** Split DNS for the private passkey origin. Never resolve or forward any other name. */
export function privateDns(query: Buffer, name: string, address: string) {
  if (!privateAddress(address) || !query.length || query.length > 4096) throw new Error('Invalid DNS request.');
  const message = decode(query);
  const question = message.questions?.[0];
  if (message.type !== 'query' || message.questions?.length !== 1 || !question ||
    question.name.toLowerCase() !== name || question.class !== 'IN') throw new Error('Unknown name.');
  return encode({ type:'response', id:message.id, flags:AUTHORITATIVE_ANSWER,
    questions:[question], answers:question.type === 'A' ? [{type:'A',name,ttl:60,data:address}] : [] });
}
