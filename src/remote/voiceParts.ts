// Keep each request below 768 KB and cut near a quiet 25 ms window.
export function audioParts(samples: Float32Array) {
  const parts: Float32Array[] = [];
  let start = 0;
  while (samples.length - start > 18 * 16000) {
    let end = start + 16 * 16000;
    let min = Infinity;
    for (let i = start + 14 * 16000; i < start + 17 * 16000; i += 400) {
      let energy = 0;
      for (let j = i; j < i + 400; ++j) energy += samples[j] ** 2;
      if (energy < min) { min = energy; end = i + 200; }
    }
    parts.push(samples.subarray(start,end));
    start = end;
  }
  parts.push(samples.subarray(start));
  return parts;
}

export function looping(text: string) {
  const plain = text.toLowerCase().replace(/[\s.,!?，。！？、…-]+/g,'');
  return /^o{4,}$/.test(plain) || /^(.)\1{5,}$/.test(plain) ||
    /^(.{2,22})\1{4,}$/.test(plain) || /(.)\1{11,}/.test(plain);
}

export async function recognizeParts(parts: Float32Array[], saved: string[],
  send: (samples:Float32Array, index:number) => Promise<string>, save:()=>Promise<void>) {
  for (let i = saved.length; i < parts.length; i++) {
    const text = (await send(parts[i],i)).trim();
    if (looping(text)) throw new Error('Repetitive output detected. Check the recording before retrying.');
    saved.push(text);
    await save();
  }
  const result = saved.filter(Boolean).join(' ');
  if (!result || looping(result)) {
    saved.length = 0;
    await save();
    throw new Error('No reliable speech detected. Play the clip to check the microphone.');
  }
  return result;
}

export function recordingLabel(seconds:number) {
  return 'Stop ' + Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2,'0');
}

async function decodeMono(clip:Blob) {
  const decoder=new OfflineAudioContext(1,1,16000);
  const audio=await decoder.decodeAudioData(await clip.arrayBuffer());
  return audio.getChannelData(0);
}

export async function decodeRecording(clip:Blob,decode=decodeMono) {
  if (!clip.size) throw new Error('The recording is empty.');
  return audioParts(await decode(clip));
}
