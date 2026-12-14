import type { Vault } from 'obsidian';

export const maxDelivery = 8 * 1024 * 1024;

export function checkDelivery(name: string, data: Uint8Array): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_. -]{0,110}\.(png|jpe?g|webp|pdf)$/i.test(name) ||
      data.length > maxDelivery) throw new Error('Choose a small PNG, JPEG, WebP or PDF with a simple filename.');
  const sig = (...bytes: number[]) => bytes.every((byte, i) => data[i] === byte);
  const ext = name.toLowerCase().split('.').pop();
  const valid = ext === 'png' ? sig(137, 80, 78, 71, 13, 10, 26, 10)
    : ext === 'pdf' ? sig(37, 80, 68, 70, 45)
    : ext === 'webp' ? sig(82, 73, 70, 70) && String.fromCharCode(...data.subarray(8, 12)) === 'WEBP'
    : sig(255, 216, 255);
  if (!valid) throw new Error('File signature does not match the extension.');
}

export async function writeAttachment(vault: Vault, path: string, bytes: Uint8Array): Promise<void> {
  if (path.includes('\\') || path.includes(':') || path.split('/').some(part => !part || part.startsWith('.')) ||
      vault.getAbstractFileByPath(path)) throw new Error('Destination unavailable.');
  const file = await vault.createBinary(path, Uint8Array.from(bytes).buffer);
  const saved = new Uint8Array(await vault.readBinary(file));
  if (file.path !== path || saved.length !== bytes.length || !saved.every((b, i) => b === bytes[i])) {
    throw new Error('Save unconfirmed.');
  }
}
