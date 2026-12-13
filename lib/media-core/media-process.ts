import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { PassThrough, type Readable } from 'node:stream';
import { isMainThread, Worker } from 'node:worker_threads';

export type MediaChild = EventEmitter & {
  stdout: Readable;
  stderr: Readable;
  kill(signal: 'SIGKILL'): boolean;
  on(event: 'close', listener: (code: number | null) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
};

type WorkerReply =
  | { id: number; kind: 'close'; code: number | null; signal: string | null }
  | { id: number; kind: 'error'; code?: string; message: string }
  | { id: number; kind: 'stdout' | 'stderr'; chunk: Uint8Array };

type ProcessProxy = EventEmitter & {
  stdout: PassThrough;
  stderr: PassThrough;
  kill: () => boolean;
};
type Lane = { worker: Worker; children: Map<number, ProcessProxy>; sequence: number };
const slot = Symbol.for('creative-studio.ffmpeg-spawn-worker');

function newLane(filename: string): Lane {
  // Only packaging-supplied code is executable here, never a request path.
  const worker = new Worker(filename, { execArgv: [] });
  const lane: Lane = { worker, children: new Map(), sequence: 0 };
  const registry = globalThis as typeof globalThis & { [slot]?: Lane };
  const retire = (error: Error) => {
    if (registry[slot] === lane) delete registry[slot];
    const waiting = [...lane.children.values()];
    lane.children.clear();
    for (const child of waiting) {
      child.stdout.end();
      child.stderr.end();
      child.emit('error', error);
    }
  };
  worker.on('message', (reply: WorkerReply) => {
    const child = lane.children.get(reply.id);
    if (!child) return;
    if ('chunk' in reply) {
      child[reply.kind].write(Buffer.from(reply.chunk));
      return;
    }
    lane.children.delete(reply.id);
    if (!lane.children.size) worker.unref();
    child.stdout.end();
    child.stderr.end();
    if (reply.kind === 'error') {
      child.emit('error', Object.assign(new Error(reply.message), { code: reply.code }));
    } else {
      child.emit('close', reply.code, reply.signal);
    }
  });
  worker.once('error', retire);
  worker.once('exit', () => retire(new Error('媒体启动线程已退出')));
  worker.unref();
  return lane;
}

export function spawnMediaProcess(file: string, args: string[], options: { windowsHide: true }): MediaChild {
  if (process.platform !== 'win32' || !isMainThread || process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE !== 'server') {
    return spawn(file, args, options);
  }
  const registry = globalThis as typeof globalThis & { [slot]?: Lane };
  if (!registry[slot]) {
    const filename = path.resolve(/*turbopackIgnore: true*/ process.cwd(), 'runtime', 'media-spawn-worker.cjs');
    if (!existsSync(filename)) return spawn(file, args, options);
    registry[slot] = newLane(filename);
  }
  const lane = registry[slot];
  const id = ++lane.sequence;
  const proxy = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: () => {
      if (!lane.children.has(id)) return false;
      lane.worker.postMessage({ kind: 'kill', id });
      return true;
    },
  });
  lane.children.set(id, proxy);
  lane.worker.ref();
  try {
    lane.worker.postMessage({ id, kind: 'start', file, args, cwd: process.cwd() });
  } catch (error) {
    lane.children.delete(id);
    if (!lane.children.size) lane.worker.unref();
    throw error;
  }
  return proxy;
}
