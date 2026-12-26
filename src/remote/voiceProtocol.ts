// Shared by the mobile client and the paired Mac. Mono 16 kHz signed PCM16.
export const maxAudioBytes = 128 * 1024 * 1024;
const bytesPerSecond = 32000;

// Keep the short-clip deadline and allow longer audio to run at 6x real time
// plus startup. The Mac derives the deadline from the verified PCM length.
export function voiceTimeoutMs(bytes: unknown) {
  if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 1) return 90_000;
  const seconds = Math.min(bytes, maxAudioBytes) / bytesPerSecond;
  return Math.max(90, 40 + Math.ceil(seconds / 6)) * 1000;
}

export function looping(text: string) {
  const plain = text.toLowerCase().replace(/[\s.,!?，。！？、…-]+/g,'');
  return /^o{4,}$/.test(plain) || /^(.)\1{5,}$/.test(plain) ||
    /^(.{2,22})\1{4,}$/.test(plain) || /(.)\1{11,}/.test(plain);
}

export function transcript(text: string) {
  if (!text.trim()) throw new Error('No reliable speech detected. Play the clip to check the microphone.');
  if (looping(text)) throw new Error('Repetitive output detected. Check the recording before retrying.');
  return text.trim();
}
