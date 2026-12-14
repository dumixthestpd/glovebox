// Local adapter test. A UTF-8 character can straddle two stdout chunks.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { attachCodexProcess } = require('../src/codex-transport');
test('one managed process, split Chinese response and newline-delimited request', () => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  const rpc = attachCodexProcess(child);
  const lines = [];
  rpc.onMessage(msg => lines.push(msg));
  rpc.send('{"id":7}');
  assert.equal(child.stdin.read().toString(), '{"id":7}\n');
  const bytes = Buffer.from('{"text":"树脂"}\n');
  child.stdout.write(bytes.subarray(0, 10));
  child.stdout.write(bytes.subarray(10));
  assert.deepEqual(lines, ['{"text":"树脂"}']);
  child.stdin.end();
  assert.throws(() => rpc.send('x'), /closed/);
});
