import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { spawnMediaProcess, type MediaChild } from '../lib/media-core/media-process.ts';

process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'server';
function invoke(script: string) {
  return spawnMediaProcess(process.execPath, ['-e', script], { windowsHide: true });
}
async function collect(child: MediaChild) {
  const stdout: Buffer[] = [], stderr: Buffer[] = [];
  child.stdout.on('data', chunk => stdout.push(chunk));
  child.stderr.on('data', chunk => stderr.push(chunk));
  const [code] = await once(child, 'close');
  return { code, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() };
}
const results = await Promise.all(Array.from({ length: 5 }, (_, i) => collect(
  invoke('process.stdout.write("stdout' + i + '");process.stderr.write("err' + i + '")'),
)));
for (let i = 0; i < results.length; i++) {
  assert.deepEqual(results[i], { stdout: 'stdout' + i, stderr: 'err' + i, code: 0 });
}
const slow = invoke('process.stdout.write("ready");setInterval(()=>{}, 2000)');
await once(slow.stdout, 'data');
const close = once(slow, 'close');
slow.kill('SIGKILL');
const [code] = await close;
assert.notEqual(code, 0);
const bad = spawnMediaProcess('studio-missing-ffmpeg-' + process.pid, [], { windowsHide: true });
const [error] = await once(bad, 'error');
assert.equal(error.code, 'ENOENT');
await sleep(5);
const last = await collect(invoke('process.exitCode=7'));
assert.equal(last.code, 7);
console.log('PASS: media process stream isolation, spawn error, cancellation and real exit status');
