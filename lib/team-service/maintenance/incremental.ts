import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { TeamBackupFileEntry, TeamBackupManifest, TeamBackupSuccess } from './backup.ts';
import { assertNoSymlinkPath, assertSafeRelativePath, readJsonFile, safeMaintenanceId, sha256File, sha256Text } from './paths.ts';

// A number references a block in the immutable full backup. A digest names an
// object in this snapshot. No recovery ever depends on another daily snapshot.
const BLOCK_BYTES = 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;
const INCREMENTAL_TYPES = ['daily', 'manual', 'pre-restore'];
type Segment = number | string;
type Payload = 'database' | 'journal';
export interface IncrementalBinding {
  version: 1;
  backupId: string;
  deploymentId: string;
  manifestSha256: string;
}
interface BlockMap { byteSize: number; blocks: Segment[] }
export interface IncrementalSnapshot {
  base: IncrementalBinding;
  database: BlockMap;
  journal: BlockMap;
}
const payloadPath = (directory: string, key: Payload) => key === 'database'
  ? path.join(directory, 'data', 'workbench.db')
  : path.join(directory, 'evidence', 'execution-journal.jsonl');

function objectFile(directory: string, hash: string): string {
  if (!HASH.test(hash)) throw new Error('增量文件摘要无效');
  return path.join(directory, 'blocks', hash.slice(0, 2), hash);
}

function fullDirectory(root: string, binding: IncrementalBinding): string {
  return path.join(root, 'pre-upgrade', safeMaintenanceId(binding.backupId, 'backupId'));
}

export function incrementalMediaPath(directory: string, manifest: TeamBackupManifest, file: TeamBackupFileEntry): string {
  if (!manifest.incremental) throw new Error('增量清单缺少基线');
  const base = fullDirectory(path.dirname(path.dirname(directory)), manifest.incremental.base);
  const result = file.baselinePath
    ? path.join(base, 'files', ...assertSafeRelativePath(file.baselinePath).split('/'))
    : objectFile(directory, file.sha256);
  assertNoSymlinkPath(result);
  return result;
}

async function checkedManifest(directory: string, digest?: string): Promise<TeamBackupManifest> {
  const successPath = path.join(directory, 'success.json');
  const manifestPath = path.join(directory, 'manifest.json');
  assertNoSymlinkPath(manifestPath);
  assertNoSymlinkPath(successPath);
  const success = await readJsonFile<TeamBackupSuccess>(successPath);
  const contents = await fs.readFile(manifestPath, 'utf8');
  if (success.status !== 'success' || success.manifestSha256 !== sha256Text(contents)
    || (digest && digest !== success.manifestSha256)) throw new Error('备份清单校验失败');
  const manifest = JSON.parse(contents) as TeamBackupManifest;
  if (manifest.backupId !== path.basename(directory) || manifest.backupId !== success.backupId
    || manifest.type !== success.type) throw new Error('备份编号不一致');
  return manifest;
}

async function readBase(root: string, binding: IncrementalBinding, deploymentId: string, identity: string) {
  if (binding.version !== 1 || binding.deploymentId !== deploymentId || !HASH.test(binding.manifestSha256)) {
    throw new Error('增量备份基线绑定无效');
  }
  const directory = fullDirectory(root, binding);
  const manifest = await checkedManifest(directory, binding.manifestSha256);
  if (manifest.schemaVersion !== 1 || manifest.kind !== 'team-full-backup' || manifest.type !== 'pre-upgrade'
    || manifest.deploymentId !== deploymentId || manifest.dataRootIdentity !== identity) {
    throw new Error('增量备份基线不属于当前部署和数据根');
  }
  return { directory, manifest };
}

async function readBlock(handle: fs.FileHandle, index: number, length: number) {
  const block = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(block, offset, length - offset, index * BLOCK_BYTES + offset);
    if (!bytesRead) throw new Error('增量快照中的数据块不完整');
    offset += bytesRead;
  }
  return block;
}

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function* previousSnapshots(root: string) {
  for (const type of INCREMENTAL_TYPES) {
    const dir = path.join(root, type);
    assertNoSymlinkPath(dir);
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      yield path.join(dir, entry.name);
    }
  }
}

async function priorObjects(root: string, binding: IncrementalBinding) {
  const sources = new Map<string, string>();
  for await (const folder of previousSnapshots(root)) {
    const old = await checkedManifest(folder).catch(() => null);
    if (old?.schemaVersion !== 3 || old.deploymentId !== binding.deploymentId
      || old.incremental?.base.manifestSha256 !== binding.manifestSha256) continue;
    for (const key of ['database', 'journal'] as const) {
      for (const item of old.incremental[key].blocks) {
        if (typeof item === 'string' && HASH.test(item)) sources.set(item, folder);
      }
    }
    for (const file of old.files) if (!file.baselinePath && HASH.test(file.sha256)) sources.set(file.sha256, folder);
  }
  return sources;
}

export async function openIncrementalStore(root: string, deploymentId: string, identity: string, staging: string) {
  const marker = path.join(root, 'incremental-base.json');
  assertNoSymlinkPath(marker);
  const binding = await readJsonFile<IncrementalBinding>(marker).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (binding === undefined) {
    // 切换后的根丢失标记时不能退回另一套存储模式，尤其不能再复制一遍素材。
    for await (const folder of previousSnapshots(root)) {
      const file = path.join(folder, 'success.json');
      assertNoSymlinkPath(file);
      const success = await readJsonFile<TeamBackupSuccess>(file).catch(() => null);
      if (success?.newSnapshotBytes !== undefined) throw new Error('已有增量还原点，缺少基线绑定');
    }
    return null;
  }
  if (!binding || typeof binding !== 'object') throw new Error('增量备份基线绑定无效');
  if (path.basename(path.dirname(staging)) === 'pre-upgrade') throw new Error('已使用增量基线，禁止新增升级前完整备份');
  const base = await readBase(root, binding, deploymentId, identity);
  const media = new Map(base.manifest.files.map(file => [file.sha256, file]));
  const previous = await priorObjects(root, binding);
  const written = new Set<string>();

  async function store(hash: string, size: number, create: (destination: string) => Promise<void>): Promise<number> {
    if (written.has(hash)) return 0;
    const target = objectFile(staging, hash);
    assertNoSymlinkPath(target);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const prior = previous.get(hash);
    if (prior) {
      const existing = objectFile(prior, hash);
      assertNoSymlinkPath(existing);
      const stat = await fs.lstat(existing).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return null;
        throw e;
      });
      if (stat?.isFile() && stat.size === size && await sha256File(existing) === hash) {
        // Only link immutable, verified backup objects. Never link the live source.
        await fs.link(existing, target);
        written.add(hash);
        return 0;
      }
    }
    await create(target);
    written.add(hash);
    return size;
  }

  async function storePayload(key: Payload): Promise<BlockMap> {
    const original = payloadPath(base.directory, key);
    const file = payloadPath(staging, key);
    assertNoSymlinkPath(original);
    assertNoSymlinkPath(file);
    const baseIndex = new Map<string, number>();
    const baseHash = createHash('sha256');
    const old = await fs.open(original, 'r');
    try {
      const length = (await old.stat()).size;
      for (let offset = 0; offset < length; offset += BLOCK_BYTES) {
        const block = await readBlock(old, offset / BLOCK_BYTES, Math.min(BLOCK_BYTES, length - offset));
        baseHash.update(block);
        baseIndex.set(sha(block), offset / BLOCK_BYTES);
      }
    } finally { await old.close(); }
    if (baseHash.digest('hex') !== base.manifest[key].sha256) throw new Error('增量基线文件校验失败');
    const input = await fs.open(file, 'r');
    const blocks: Segment[] = [];
    let byteSize = 0;
    try {
      byteSize = (await input.stat()).size;
      for (let offset = 0; offset < byteSize; offset += BLOCK_BYTES) {
        const chunk = await readBlock(input, offset / BLOCK_BYTES, Math.min(BLOCK_BYTES, byteSize - offset));
        const digest = sha(chunk);
        const index = baseIndex.get(digest);
        if (index === undefined) {
          newSnapshotBytes += await store(digest, chunk.length, target => fs.writeFile(target, chunk, { flag: 'wx', mode: 0o600 }));
        }
        blocks.push(index ?? digest);
      }
    } finally { await input.close(); }
    return { blocks, byteSize };
  }

  let newSnapshotBytes = 0;
  return {
    async storeMedia(file: TeamBackupFileEntry, source: string, copy: (from: string, to: string) => Promise<void>) {
      const original = media.get(file.sha256);
      const stat = await fs.lstat(source);
      if (!stat.isFile() || stat.size !== file.byteSize || await sha256File(source) !== file.sha256) {
        throw new Error('源媒体与登记摘要不一致');
      }
      if (original) {
        file.baselinePath = assertSafeRelativePath(original.relativePath);
        return 0;
      }
      return store(file.sha256, file.byteSize, target => copy(source, target));
    },
    async finish() {
      const database = await storePayload('database');
      const journal = await storePayload('journal');
      await fs.unlink(payloadPath(staging, 'database'));
      await fs.unlink(payloadPath(staging, 'journal'));
      return { incremental: { base: binding, database, journal }, newSnapshotBytes };
    },
  };
}

// The hash covers the exact reconstructed byte stream, including a partial
// final block. Restore rechecks the database on disk before using any rows.
async function reconstruct(directory: string, base: string, manifest: TeamBackupManifest, key: Payload, output?: fs.FileHandle) {
  const map = manifest.incremental![key];
  if (!Number.isSafeInteger(map.byteSize) || map.byteSize < 0 || !Array.isArray(map.blocks)
    || map.blocks.length !== Math.ceil(map.byteSize / BLOCK_BYTES)
    || (key === 'database' && (map.byteSize < 512 || map.byteSize !== manifest.database.byteSize))) {
    throw new Error('增量快照分块大小不合法');
  }
  const file = payloadPath(base, key);
  assertNoSymlinkPath(file);
  const source = await fs.open(file, 'r');
  const digest = createHash('sha256');
  try {
    const baseBytes = (await source.stat()).size;
    for (let i = 0; i < map.blocks.length; i++) {
      const ref = map.blocks[i];
      const length = Math.min(BLOCK_BYTES, map.byteSize - i * BLOCK_BYTES);
      let bytes: Buffer;
      if (typeof ref === 'number') {
        if (!Number.isSafeInteger(ref) || ref < 0 || ref * BLOCK_BYTES + length > baseBytes) {
          throw new Error('增量快照引用基线越界');
        }
        bytes = await readBlock(source, ref, length);
      } else {
        if (typeof ref !== 'string') throw new Error('增量快照块引用无效');
        const part = objectFile(directory, ref);
        assertNoSymlinkPath(part);
        const stat = await fs.lstat(part);
        if (!stat.isFile() || stat.size !== length) throw new Error('增量快照缺少数据块');
        bytes = await fs.readFile(part);
        if (bytes.length !== length || sha(bytes) !== ref) throw new Error('增量快照块校验失败');
      }
      if (key === 'database' && i === 0 && bytes.subarray(0, 16).toString('binary') !== 'SQLite format 3\0') {
        throw new Error('增量快照数据库头不合法');
      }
      digest.update(bytes);
      if (output) await output.writeFile(bytes);
    }
    if (digest.digest('hex') !== manifest[key].sha256) throw new Error('增量快照完整内容校验失败');
  } finally { await source.close(); }
}

async function verifiedBase(directory: string, manifest: TeamBackupManifest) {
  if (!manifest.incremental || !INCREMENTAL_TYPES.includes(manifest.type)
    || path.basename(path.dirname(directory)) !== manifest.type) throw new Error('增量快照位置不匹配');
  const root = path.dirname(path.dirname(directory));
  return readBase(root, manifest.incremental.base, manifest.deploymentId, manifest.dataRootIdentity);
}

export async function verifyIncrementalPayloads(directory: string, manifest: TeamBackupManifest) {
  const base = await verifiedBase(directory, manifest);
  const media = new Map(base.manifest.files.map(file => [file.relativePath, file]));
  for (const file of manifest.files) {
    if (file.baselinePath === undefined) continue;
    const ref = media.get(file.baselinePath);
    if (!ref || ref.sha256 !== file.sha256 || ref.byteSize !== file.byteSize) throw new Error('增量基线素材引用无效');
  }
  await reconstruct(directory, base.directory, manifest, 'database');
  await reconstruct(directory, base.directory, manifest, 'journal');
}

export async function restoreIncrementalDatabase(directory: string, manifest: TeamBackupManifest, target: string) {
  const base = await verifiedBase(directory, manifest);
  assertNoSymlinkPath(target);
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const output = await fs.open(target, 'wx', 0o600);
  try {
    await reconstruct(directory, base.directory, manifest, 'database', output);
    await output.sync();
  } finally { await output.close(); }
  if (await sha256File(target) !== manifest.database.sha256) throw new Error('增量还原数据库写入校验失败');
}
