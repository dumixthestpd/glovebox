import { spawn } from 'node:child_process';
import { homedir } from 'node:os';

import { voiceTimeoutMs } from '../../src/remote/voiceProtocol';

// 16 kHz, mono, signed 16-bit PCM. Legacy inline requests already contain decoded samples.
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
    loaded = load(str(model_dir))
    # mlx-audio 0.6.10 forwards lookups from Model to its Qwen3ASRModel.
    # Install the bounded encoder on the object that actually runs generate().
    model = getattr(loaded, '_model', loaded)
    # Qwen already limits encoder attention to independent windows. Evaluate
    # aligned groups to avoid a dense mask spanning minutes of unrelated windows.
    # Keep the same full mel input, token sequence, decoder and language context.
    tower = model.audio_tower
    window = tower.n_window_infer
    stride = 2 * tower.n_window
    encode = model.get_audio_features
    def encode_windows(input_features, feature_attention_mask=None):
        frames = input_features.shape[-1]
        if input_features.shape[0] != 1 or frames <= window * 8 or window % stride:
            return encode(input_features, feature_attention_mask)
        features = []
        start = 0
        while start < frames:
            end = min(start + window * 8, frames)
            if frames - end < stride:
                end = frames
            mask = None if feature_attention_mask is None else feature_attention_mask[..., start:end]
            part = encode(input_features[..., start:end], mask)
            mx.eval(part)
            features.append(part)
            start = end
        return mx.concatenate(features, axis=0)
    model.get_audio_features = encode_windows
    token_budget = max(350, round(min(len(audio) / 16000, 1200) * 20))
    result = model.generate(audio, chunk_duration=1200, prefill_step_size=512, max_tokens=token_budget, repetition_penalty=1.08)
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
        if (code === 75) return reject(new Error('Mac model busy or paused by resource limits. Retry from More → Latest recording.'));
        if (signal) return reject(new Error('Mac transcription interrupted or timed out. Retry from More → Latest recording.'));
        if (code !== 0) reject(new Error('Check the offline Qwen3-ASR model and Python environment on the Mac.'));
        else resolve({ text: text.trim() });
      });
      child.stdin.end(pcm);
    });
  } finally { busy = false; }
}
