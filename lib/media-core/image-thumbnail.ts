import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, open, readFile, readdir, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate as yieldToRequests } from 'node:timers/promises';
import { authorizeManagedFileRead, requireAccessContext } from './access-context.ts';
import { assertNoStorageSymlink } from './storage-path.ts';
import { fileContentWitness, fileIdentityJson, fileIdentityMatches, readFileHandleWitness } from './file-identity.ts';
import {
  consumePreviewJob, createPreviewJobLifecycle, runPreviewOperation, stopPreviewJobs, stopPreviewSourceOperations,
  waitForPreviewJob, type PreviewJobLifecycle, type SharedPreviewJob,
} from './shared-preview-job.ts';
import {
  ifNoneMatchMatches,
  managedMediaEtag,
  mergeVaryCookie,
  requestAllowsConditionalRead,
  TEAM_PRIVATE_REVALIDATE,
} from './conditional-cache.ts';

export const SIZES = [240, 480, 1280] as const;
export type ThumbnailSize = typeof SIZES[number];
const CACHE_DIRECTORY = '.preview-thumbnails';
export const PREVIEW_THUMBNAIL_CACHE_VERSION = 'v2';
const VIDEO_CACHE_SUBDIRECTORIES = ['video-frames', 'video-strips'] as const;
const LEGACY_CACHE_SUBDIRECTORIES = SIZES.map(String);
const CACHE_SUBDIRECTORIES = [
  ...SIZES.map((size) => path.join(PREVIEW_THUMBNAIL_CACHE_VERSION, String(size))),
  ...VIDEO_CACHE_SUBDIRECTORIES,
] as const;
const FINGERPRINT = /^[a-f0-9]{64}$/;
const DEFAULT_CACHE_BYTES = 2 * 1024 * 1024 * 1024;
const ACCESS_WRITE_INTERVAL_MS = 5 * 60 * 1000;

interface ThumbnailSource {
  storageRoot: string;
  absolutePath: string;
  fingerprint: string;
}

interface CacheUsage {
  bytes: number;
  pendingBytes: number;
  prune: Promise<void> | null;
}

interface ThumbnailState {
  inflight: Map<string, SharedPreviewJob<Buffer> & { invalidated?: boolean }>;
  verifiedSources: Map<string, { fingerprint: string; stat: string; identity: string }>;
  usage: Map<string, CacheUsage>;
  writing?: Set<string>;
  queued: Map<string, ThumbnailSource>;
  warming: Map<string, Promise<void>>;
  legacyCleanup?: Map<string, Promise<void>>;
  generationSlots?: { active: number; waiters: Array<() => void> };
  stopping: boolean;
  previewLifecycle?: PreviewJobLifecycle;
}

const stateKey = Symbol.for('creative-studio.preview-thumbnails');
const globals = globalThis as typeof globalThis & { [stateKey]?: ThumbnailState };
const state: ThumbnailState = globals[stateKey] ??= {
  inflight: new Map(), verifiedSources: new Map(), usage: new Map(),
  queued: new Map(), warming: new Map(), stopping: false,
};
const writing = state.writing ??= new Set<string>();
const previewLifecycle = state.previewLifecycle ??= createPreviewJobLifecycle();
export const PREVIEW_THUMBNAIL_GENERATION_CONCURRENCY = 2;
const generationSlots = state.generationSlots ??= { active: 0, waiters: [] };

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  return new DOMException('预览生成等待已取消', 'AbortError');
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

async function withPreviewThumbnailGenerationSlot<T>(
  signal: AbortSignal | undefined,
  work: () => Promise<T>,
): Promise<T> {
  throwIfAborted(signal);
  if (generationSlots.active >= PREVIEW_THUMBNAIL_GENERATION_CONCURRENCY) {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const ready = () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', abort);
        generationSlots.active += 1;
        resolve();
      };
      const abort = () => {
        if (settled) return;
        settled = true;
        const index = generationSlots.waiters.indexOf(ready);
        if (index >= 0) generationSlots.waiters.splice(index, 1);
        reject(abortError(signal));
      };
      generationSlots.waiters.push(ready);
      signal?.addEventListener('abort', abort, { once: true });
    });
  } else {
    generationSlots.active += 1;
  }
  try {
    throwIfAborted(signal);
    return await work();
  } finally {
    generationSlots.active = Math.max(0, generationSlots.active - 1);
    generationSlots.waiters.shift()?.();
  }
}

export function trackPreviewThumbnailStaging(file: string): () => void {
  writing.add(file);
  return () => { writing.delete(file); };
}
const localPreviews = new Map<string, Promise<Buffer>>();

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const statIdentity = (stat: fs.Stats) => JSON.stringify([stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
const missing = () => Object.assign(new Error('图片文件不可用'), { code: 'ENOENT' });

async function renderPreview(bytes: Buffer, size: ThumbnailSize, signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted();
  const { default: sharp } = await import('sharp');
  signal?.throwIfAborted();
  const image = sharp(bytes).rotate();
  let result: Buffer;
  if (size === 480) {
    const metadata = await image.metadata();
    const width = metadata.autoOrient?.width ?? metadata.width;
    const height = metadata.autoOrient?.height ?? metadata.height;
    if (width > 0 && height > width * 2) {
      const outputWidth = Math.min(480, width);
      result = await image.resize(outputWidth, outputWidth * 2, {
        fit: 'cover', position: 'top', withoutEnlargement: true,
      }).webp({ quality: 76 }).toBuffer();
    } else {
      result = await image.resize(size, undefined, {
        fit: 'inside', withoutEnlargement: true,
      }).webp({ quality: 76 }).toBuffer();
    }
  } else {
    result = await image.resize(size, size === 240 ? size : undefined, {
      fit: 'inside', withoutEnlargement: true,
    }).webp({ quality: size === 1280 ? 82 : 76 }).toBuffer();
  }
  signal?.throwIfAborted();
  return result;
}

function cacheFile(storageRoot: string, fingerprint: string, size: ThumbnailSize): string {
  return assertNoStorageSymlink(storageRoot, path.join(
    CACHE_DIRECTORY, PREVIEW_THUMBNAIL_CACHE_VERSION, String(size), fingerprint + '.webp',
  ));
}

function legacyCacheFile(storageRoot: string, fingerprint: string, size: ThumbnailSize): string {
  return assertNoStorageSymlink(storageRoot, path.join(CACHE_DIRECTORY, String(size), fingerprint + '.webp'));
}

export function previewThumbnailCachePath(storageRoot: string, relativePath: string): string {
  return assertNoStorageSymlink(storageRoot, path.join(CACHE_DIRECTORY, relativePath));
}

export async function readPreviewThumbnailCache(file: string): Promise<Buffer | null> {
  try {
    const [bytes, digest] = await Promise.all([readFile(file), readFile(file + '.sha256', 'utf8')]);
    if (sha256(bytes) !== digest) return null;
    // Only the sidecar's mtime is used for LRU.
    const access = await stat(file + '.access').catch(() => null);
    if (!access || Date.now() - access.mtimeMs >= ACCESS_WRITE_INTERVAL_MS) {
      await writeFile(file + '.access', '', { mode: 0o600 }).catch(() => undefined);
    }
    // Maintenance can unlink the preview while the access timestamp is being written.
    if (!fs.existsSync(file)) {
      await rm(file + '.access', { force: true });
      return null;
    }
    return bytes;
  } catch {
    return null;
  }
}

function maxCacheBytes(): number {
  const configured = Number(process.env.CREATIVE_STUDIO_PREVIEW_THUMBNAIL_MAX_BYTES);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_CACHE_BYTES;
}

async function pruneDiskCache(storageRoot: string, budget: number): Promise<number> {
  const entries: { file: string; size: number; lastAccess: number }[] = [];
  for (const directory of CACHE_SUBDIRECTORIES) {
    const dir = assertNoStorageSymlink(storageRoot, path.join(CACHE_DIRECTORY, directory));
    const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const present = new Set(names);
    for (const name of present) {
      // Only the serving process publishes previews. Keep its in-flight files while
      // reclaiming private staging files left by an interrupted publication.
      const temp = /^([a-f0-9]{40,64}(?:-[a-z0-9._-]+)?\.webp\.[a-f0-9-]{36}\.tmp(?:\.jpg)?)(?:\.sha256)?$/i.exec(name);
      if (temp && !writing.has(path.join(dir, temp[1]))) {
        await rm(path.join(dir, name), { force: true });
        continue;
      }
      if (name.endsWith('.webp.sha256') && /^(?:[a-f0-9]{40,64}(?:-[a-z0-9._-]+)?)$/i.test(name.slice(0, -12))) {
        const previewName = name.slice(0, -7);
        if (present.has(previewName)) continue;
        const preview = path.join(dir, previewName);
        // Both renames in writeCached run in the same JS turn. Check and remove
        // together so a newly published pair cannot lose its checksum.
        if (!fs.existsSync(preview)) fs.rmSync(preview + '.sha256', { force: true });
        await yieldToRequests();
        continue;
      }
      if (name.endsWith('.webp.access')) {
        const previewName = name.slice(0, -7);
        if (present.has(previewName)) continue;
        await rm(path.join(dir, name), { force: true });
        continue;
      }
      if (!name.endsWith('.webp') || !/^(?:[a-f0-9]{40,64}(?:-[a-z0-9._-]+)?)\.webp$/i.test(name)) continue;
      const file = path.join(dir, name);
      const info = await stat(file).catch(() => null);
      if (info?.isFile()) {
        const access = await stat(file + '.access').catch(() => null);
        entries.push({ file, size: info.size + 64 + (access?.size ?? 0), lastAccess: access?.mtimeMs ?? info.mtimeMs });
      }
    }
  }
  let bytes = entries.reduce((total, entry) => total + entry.size, 0);
  if (bytes <= budget) return bytes;
  const target = Math.floor(budget * 0.9);
  entries.sort((a, b) => a.lastAccess - b.lastAccess);
  for (const entry of entries) {
    await Promise.all([
      rm(entry.file, { force: true }),
      rm(entry.file + '.sha256', { force: true }),
      rm(entry.file + '.access', { force: true }),
    ]);
    bytes -= entry.size;
    if (bytes <= target) break;
  }
  return bytes;
}

export function schedulePreviewThumbnailCachePrune(storageRoot: string, addedBytes = 0): void {
  if (state.stopping) return;
  scheduleLegacyCacheCleanup(storageRoot);
  const limit = maxCacheBytes();
  let usage = state.usage.get(storageRoot);
  if (!usage) {
    usage = { bytes: Infinity, pendingBytes: 0, prune: null };
    state.usage.set(storageRoot, usage);
  }
  usage.pendingBytes += addedBytes;
  if (!usage.prune && usage.bytes + usage.pendingBytes > limit) {
    const current = usage;
    current.prune = (async () => {
      while (current.bytes + current.pendingBytes > limit) {
        current.pendingBytes = 0;
        current.bytes = await pruneDiskCache(storageRoot, limit);
      }
    })().catch(() => {
      // The next read can retry maintenance after a temporary filesystem error.
      current.bytes = Infinity;
    }).finally(() => { current.prune = null; });
  }
}

function scheduleLegacyCacheCleanup(storageRoot: string): void {
  if (state.stopping) return;
  const cleanup = state.legacyCleanup ??= new Map<string, Promise<void>>();
  if (cleanup.has(storageRoot)) return;
  const task = (async () => {
    for (const directory of LEGACY_CACHE_SUBDIRECTORIES) {
      const legacy = assertNoStorageSymlink(storageRoot, path.join(CACHE_DIRECTORY, directory));
      await rm(legacy, { recursive: true, force: true });
    }
  })().catch(() => undefined);
  cleanup.set(storageRoot, task);
}

function assertOriginal(source: ThumbnailSource, originalIdentity: string): void {
  const current = fs.lstatSync(source.absolutePath, { throwIfNoEntry: false });
  if (!current?.isFile() || statIdentity(current) !== originalIdentity) throw missing();
}

export async function writePreviewThumbnailCache(input: {
  file: string;
  bytes: Buffer;
  storageRoot: string;
  mayPublish?(): boolean;
  beforePublish?(): void | Promise<void>;
  afterPublish?(): void | Promise<void>;
}): Promise<void> {
  const { file, bytes } = input;
  const temporary = file + '.' + randomUUID() + '.tmp';
  const untrack = trackPreviewThumbnailStaging(temporary);
  try {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
    await writeFile(temporary + '.sha256', sha256(bytes), { flag: 'wx', mode: 0o600 });
    await input.beforePublish?.();
    if (input.mayPublish && !input.mayPublish()) return;
    fs.renameSync(temporary + '.sha256', file + '.sha256');
    fs.renameSync(temporary, file);
    fs.rmSync(file + '.access', { force: true });
    await input.afterPublish?.();
    schedulePreviewThumbnailCachePrune(input.storageRoot, bytes.length + 64);
  } finally {
    try {
      await Promise.all([rm(temporary, { force: true }), rm(temporary + '.sha256', { force: true })]);
    } finally {
      untrack();
    }
  }
}

async function verifySource(
  handle: FileHandle,
  source: ThumbnailSource,
  originalStat: fs.Stats,
  originalIdentity: string,
): Promise<Buffer | undefined> {
  const previous = state.verifiedSources.get(source.absolutePath);
  if (previous?.fingerprint === source.fingerprint && previous.stat === originalIdentity) {
    const witness = await readFileHandleWitness(handle, originalStat.size);
    if (fileIdentityMatches(originalStat, witness, previous.identity)) return undefined;
  }
  const bytes = await handle.readFile();
  if (bytes.length !== originalStat.size || sha256(bytes) !== source.fingerprint) throw missing();
  assertOriginal(source, originalIdentity);
  if (state.verifiedSources.size >= 2048) state.verifiedSources.delete(state.verifiedSources.keys().next().value!);
  state.verifiedSources.set(source.absolutePath, {
    fingerprint: source.fingerprint, stat: originalIdentity, identity: fileIdentityJson(originalStat, fileContentWitness(bytes)),
  });
  return bytes;
}

async function teamThumbnail(source: ThumbnailSource, size: ThumbnailSize, signal?: AbortSignal, allowLinked = false): Promise<Buffer> {
  return runPreviewOperation(previewLifecycle, async (assertActive) => {
    signal?.throwIfAborted();
    if (!FINGERPRINT.test(source.fingerprint)) throw missing();
    if (!allowLinked) {
      assertNoStorageSymlink(source.storageRoot, source.absolutePath, { allowAbsolute: true });
    }
    const handle = await open(source.absolutePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    let handleOwnedByJob = false;
    try {
      const originalStat = await handle.stat();
      if (!originalStat.isFile()) throw missing();
      const originalIdentity = statIdentity(originalStat);
      const verifiedBytes = await verifySource(handle, source, originalStat, originalIdentity);
      assertActive();
      signal?.throwIfAborted();
      schedulePreviewThumbnailCachePrune(source.storageRoot);
      const file = cacheFile(source.storageRoot, source.fingerprint, size);
      let entry = state.inflight.get(file);
      while (entry?.controller.signal.aborted) {
        await waitForPreviewJob(entry.promise.catch(() => undefined), signal);
        entry = state.inflight.get(file);
      }
      assertActive();
      signal?.throwIfAborted();
      assertOriginal(source, originalIdentity);
      if (!entry) {
        const controller = new AbortController();
        const jobSignal = controller.signal;
        const promise = (async () => {
          try {
            const cached = await readPreviewThumbnailCache(file);
            jobSignal.throwIfAborted();
            if (cached) return cached;
            return await withPreviewThumbnailGenerationSlot(jobSignal, async () => {
              const original = verifiedBytes ?? await handle.readFile();
              if (!verifiedBytes && sha256(original) !== source.fingerprint) throw missing();
              const result = await renderPreview(original, size, jobSignal);
              await writePreviewThumbnailCache({
                file,
                bytes: result,
                storageRoot: source.storageRoot,
                mayPublish: () => !entry?.invalidated,
                beforePublish: () => {
                  jobSignal.throwIfAborted();
                  assertOriginal(source, originalIdentity);
                },
                afterPublish: () => {
                  try {
                    assertOriginal(source, originalIdentity);
                  } catch (error) {
                    fs.rmSync(file, { force: true });
                    fs.rmSync(file + '.sha256', { force: true });
                    throw error;
                  }
                },
              }).catch(() => {
                jobSignal.throwIfAborted();
                // Cache write failures are recoverable, provided the authorized source still exists.
                assertOriginal(source, originalIdentity);
              });
              return result;
            });
          } finally {
            await handle.close();
          }
        })();
        handleOwnedByJob = true;
        entry = { controller, promise, consumers: 0 };
        state.inflight.set(file, entry);
        const current = entry;
        void promise.finally(() => {
          if (state.inflight.get(file) === current) state.inflight.delete(file);
        }).catch(() => undefined);
      }
      const bytes = await consumePreviewJob(entry, signal);
      signal?.throwIfAborted();
      assertOriginal(source, originalIdentity);
      return bytes;
    } finally {
      if (!handleOwnedByJob) await handle.close();
    }
  });
}

async function localThumbnail(file: string, size: ThumbnailSize): Promise<Buffer> {
  const handle = await open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw missing();
    const key = JSON.stringify([file, size, statIdentity(stat)]);
    let preview = localPreviews.get(key);
    if (!preview) {
      preview = withPreviewThumbnailGenerationSlot(undefined, () =>
        handle.readFile().then(bytes => renderPreview(bytes, size)));
      if (localPreviews.size >= 256) localPreviews.delete(localPreviews.keys().next().value!);
      localPreviews.set(key, preview);
    }
    try {
      return await preview;
    } catch (error) {
      if (localPreviews.get(key) === preview) localPreviews.delete(key);
      throw error;
    }
  } finally {
    await handle.close();
  }
}

/** Authorize the original on every read, including disk cache hits. */
export async function materializeImageThumbnail(source: ThumbnailSource, signal?: AbortSignal): Promise<{ absolutePath: string; relativePath: string }> {
  authorizeManagedFileRead(source.absolutePath);
  signal?.throwIfAborted();
  await teamThumbnail(source, 480, signal, requireAccessContext().kind === 'local');
  const absolutePath = cacheFile(source.storageRoot, source.fingerprint, 480);
  return { absolutePath, relativePath: path.relative(source.storageRoot, absolutePath) };
}

export async function imageThumbnailResponse(
  request: Request,
  file: string,
  size: ThumbnailSize,
  storageRoot: string,
): Promise<Response> {
  const grant = authorizeManagedFileRead(file);
  const etag = grant
    ? managedMediaEtag(grant, ['preview-thumbnail', size, PREVIEW_THUMBNAIL_CACHE_VERSION])
    : null;
  if (etag && requestAllowsConditionalRead(request)) {
    const ifNoneMatch = request.headers.get('if-none-match');
    if (ifNoneMatch !== null && ifNoneMatchMatches(ifNoneMatch, etag)) {
      return new Response(null, { status: 304, headers: {
        'Cache-Control': TEAM_PRIVATE_REVALIDATE,
        'ETag': etag,
        'Vary': mergeVaryCookie(null),
      } });
    }
  }
  let bytes: Buffer;
  try {
    bytes = grant
      ? await teamThumbnail({ storageRoot, absolutePath: file, fingerprint: grant.sha256 }, size, request.signal)
      : await localThumbnail(file, size);
  } catch (error) {
    if (grant && request.signal.aborted) {
      return new Response(null, { status: 499, headers: { 'Cache-Control': 'no-store' } });
    }
    throw error;
  }
  return new Response(new Uint8Array(bytes), { headers: {
    'Content-Type': 'image/webp',
    'Cache-Control': grant ? TEAM_PRIVATE_REVALIDATE : 'private, max-age=3600',
    ...(etag ? { 'ETag': etag, 'Vary': mergeVaryCookie(null) } : {}),
  } });
}

const WARMUP_CONCURRENCY = 2;

function pumpWarmups(): void {
  while (!state.stopping && state.queued.size > 0 && state.warming.size < WARMUP_CONCURRENCY) {
    const [key, source] = state.queued.entries().next().value!;
    state.queued.delete(key);
    const active = teamThumbnail(source, 480).then(() => undefined, () => undefined).finally(() => {
      state.warming.delete(key);
      pumpWarmups();
    });
    state.warming.set(key, active);
  }
}

/** Called after publication only; warmups share active work with foreground reads. */
export function schedulePreviewThumbnailWarmup(source: ThumbnailSource): void {
  if (state.stopping || !FINGERPRINT.test(source.fingerprint)) return;
  const key = path.resolve(source.storageRoot, source.fingerprint);
  if (!state.queued.has(key) && !state.warming.has(key)) {
    state.queued.set(key, source);
    pumpWarmups();
  }
}

/** Pending work can be regenerated on demand; allow current writes to finish. */
export async function stopPreviewThumbnailWarmup(): Promise<void> {
  state.stopping = true;
  state.queued.clear();
  await Promise.all([...state.warming.values(), stopPreviewSourceOperations(), stopPreviewJobs(previewLifecycle, state.inflight.values())]);
  await Promise.all(Array.from(state.usage.values(), usage => usage.prune));
  await Promise.all(Array.from(state.legacyCleanup?.values() ?? []));
}

/** Use the current operation's storage root, including when invoked by maintenance. */
export function removePreviewThumbnails(storageRoot: string, fingerprint: string): void {
  if (!FINGERPRINT.test(fingerprint)) return;
  state.queued.delete(path.resolve(storageRoot, fingerprint));
  for (const size of SIZES) {
    for (const file of [
      cacheFile(storageRoot, fingerprint, size),
      legacyCacheFile(storageRoot, fingerprint, size),
    ]) {
      const inflight = state.inflight.get(file);
      if (inflight) inflight.invalidated = true;
      fs.rmSync(file, { force: true });
      fs.rmSync(file + '.sha256', { force: true });
      fs.rmSync(file + '.access', { force: true });
    }
  }
  for (const directory of VIDEO_CACHE_SUBDIRECTORIES) {
    const videoDirectory = previewThumbnailCachePath(storageRoot, directory);
    let names: string[];
    try {
      names = fs.readdirSync(videoDirectory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for (const name of names) {
      if (!name.startsWith(`${fingerprint.slice(0, 40)}-`)) continue;
      fs.rmSync(path.join(videoDirectory, name), { force: true });
    }
  }
}
