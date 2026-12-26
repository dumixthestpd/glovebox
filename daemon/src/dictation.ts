import { spawn } from 'node:child_process';
import { homedir } from 'node:os';

import { voiceTimeoutMs } from '../../src/remote/voiceProtocol';

// 16 kHz, mono, signed 16-bit PCM. The host never decodes uploaded containers.
export function decodeAudio(value: unknown) {
  if (typeof value !== 'string' || value.length > 5120000) throw new Error('Voice clip is too long.');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length < 3200 || bytes.length % 2 || bytes.toString('base64') !== value) {
    throw new Error('Invalid voice clip.');
  }
  return bytes;
}

const recognize = `
import contextlib, json, os, sys
from pathlib import Path
import numpy as np
model_dir = Path(os.environ['GLOVEBOX_QWEN_MODEL'])
if not model_dir.is_absolute() or json.loads((model_dir / 'config.json').read_bytes()).get('model_type') != 'qwen3_asr':
    sys.exit(1)
audio = np.frombuffer(sys.stdin.buffer.read(), dtype='<i2').astype(np.float32) / 32768
if np.max(np.abs(audio)) < 0.002:
    sys.exit(0)
with contextlib.redirect_stdout(sys.stderr):
    import mlx.core as mx
    from mlx_audio.stt import load
    mx.set_cache_limit(64 * 1024**2)
    model = load(str(model_dir))
    token_budget = max(350, round(min(len(audio) / 16000, 1200) * 20))
    result = model.generate(audio, chunk_duration=1200, max_tokens=token_budget, repetition_penalty=1.08)
print(result.text.strip())
`;

let busy = false;

// Older mobile clients send a short clip in one message.
export async function transcribe(value: unknown) {
  return transcribePcm(decodeAudio(value));
}

export async function transcribePcm(pcm: Buffer) {
  if (busy) throw new Error('Mac is already transcribing. Try again shortly.');
  const model = process.env.GLOVEBOX_QWEN_MODEL;
  if (!model) throw new Error('Configure a local Qwen3-ASR model on the Mac.');
  const timeout = voiceTimeoutMs(pcm.length);
  busy = true;
  try {
    return await new Promise<{ text: string }>((resolve, reject) => {
      const child = spawn(process.env.GLOVEBOX_VOICE_PYTHON || 'python3', ['-I', '-c', recognize], {
        cwd: homedir(), stdio: ['pipe', 'pipe', 'ignore'], timeout, killSignal: 'SIGKILL',
        env: {
          HOME: homedir(), PATH: process.env.PATH, GLOVEBOX_QWEN_MODEL: model,
          GLOVEBOX_VOICE_TIMEOUT_SECONDS: String(timeout / 1000), HF_HUB_OFFLINE: '1', OMP_NUM_THREADS: '3',
        },
      });
      let text = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => { text += chunk; });
      child.stdin.on('error', () => { /* close reports the worker status */ });
      child.on('error', () => reject(new Error('Check the Mac dictation Python installation.')));
      child.on('close', (code,signal) => {
        if (code === 75) return reject(new Error('Mac model busy or paused by resource limits. Retry from Clips.'));
        if (signal) return reject(new Error('Mac transcription interrupted or timed out. Retry from Clips.'));
        if (code !== 0) reject(new Error('Check the offline Qwen3-ASR model and Python environment on the Mac.'));
        else resolve({ text: text.trim() });
      });
      child.stdin.end(pcm);
    });
  } finally { busy = false; }
}
