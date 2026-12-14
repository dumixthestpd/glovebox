import type { Vault } from 'obsidian';

export const maxDelivery = 8 * 1024 * 1024;

export function visible(path: string): boolean {
  return !/[\\:]/.test(path) && !Array.from(path).some(c => c.charCodeAt(0) < 32) && path.split('/').every(part => !!part && !part.startsWith('.'));
}

export function simpleFilename(name: unknown): name is string {
  return typeof name === 'string' && visible(name) && !name.includes('/') && name.length <= 200;
}

export function extension(name: string): string {
  const leaf = name.split('/').pop()!;
  return leaf.includes('.') ? leaf.split('.').pop()!.toLowerCase() : '';
}

export function checkDelivery(name: string, data: Uint8Array): void {
  if (!simpleFilename(name) || data.length > maxDelivery) throw new Error('Choose a visible file up to 8 MiB.');
  const sig = (...bytes: number[]) => bytes.every((byte, i) => data[i] === byte);
  const ext = extension(name);
  const valid = ext === 'png' ? sig(137, 80, 78, 71, 13, 10, 26, 10)
    : ext === 'pdf' ? sig(37, 80, 68, 70, 45)
    : ext === 'webp' ? sig(82, 73, 70, 70) && String.fromCharCode(...data.subarray(8, 12)) === 'WEBP'
    : ['jpg', 'jpeg'].includes(ext) ? sig(255, 216, 255) : true;
  if (!valid) throw new Error('File signature does not match the extension.');
}

export function sameBytes(buffer: ArrayBuffer, bytes: Uint8Array): boolean {
  return buffer.byteLength === bytes.length && new Uint8Array(buffer).every((b, i) => b === bytes[i]);
}

export async function writeAttachment(vault: Vault, path: string, bytes: Uint8Array): Promise<void> {
  if (!visible(path) || vault.getAbstractFileByPath(path)) throw new Error('Destination unavailable.');
  const file = await vault.createBinary(path, Uint8Array.from(bytes).buffer);
  if (file.path !== path || !sameBytes(await vault.readBinary(file), bytes)) throw new Error('Save unconfirmed.');
}
