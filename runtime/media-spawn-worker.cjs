/* eslint-disable @typescript-eslint/no-require-imports -- Standalone Node worker loaded directly as CommonJS. */
'use strict';

// Windows CreateProcess can block for tens of milliseconds even for spawn().
// Keep the actual child handles here until close, including on cancellation.
const { parentPort } = require('node:worker_threads');
const { spawn } = require('node:child_process');
const running = new Map();
const fail = (id, error) => parentPort.postMessage({
  id, kind: 'error', code: error.code, message: error.message,
});

parentPort.on('message', ({ id, kind, file, args, cwd }) => {
  if (kind === 'kill') {
    running.get(id)?.kill('SIGKILL');
    return;
  }
  let child;
  try {
    child = spawn(file, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    fail(id, error);
    return;
  }
  running.set(id, child);
  // Only progress and diagnostic streams use this transport. Never pipe
  // encoded video packets or image data over the worker's message port.
  for (const name of ['stdout', 'stderr']) {
    child[name].on('data', chunk => parentPort.postMessage({ id, kind: name, chunk }));
  }
  child.once('error', error => {
    if (!child.pid) fail(id, error);
  });
  child.once('close', (code, signal) => {
    running.delete(id);
    parentPort.postMessage({ id, kind: 'close', code, signal });
  });
});
process.once('exit', () => {
  for (const child of running.values()) child.kill('SIGKILL');
});
