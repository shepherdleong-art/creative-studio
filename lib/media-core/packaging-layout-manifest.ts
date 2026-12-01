import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { dataRoot } from '../data-root.ts';
import { PackagingError, resolvePackagingDir, resolvePackagingTemplateDir } from './packaging-runtime.ts';
import { isPackagingChromeLog } from './packaging-runtime-files.ts';
import { resolvePackagingStickerAssets } from './packaging-sticker-assets.ts';
import { safeFontFilename, userFontDir } from './packaging-font.ts';
import { assertSupportedPackagingConfigLayoutVersions, type FinalEditPackagingConfig } from './packaging-vars.ts';
import type { PackagingLayoutResolution } from './packaging-auto-layout.ts';

type FileMap = Map<string, string>;

export interface PackagingLayoutBundleManifest {
  schemaVersion: 1;
  geometryManifestHash: string;
  runtimeBundleVersion: number;
  template: string;
  outputWidth: number;
  outputHeight: number;
  engineHash: string;
  hyperframesVersion: string;
  files: Record<string, string>;
}

interface LegacyEngineManifest {
  schemaVersion: 1;
  engineHash: string;
  hyperframesVersion: string;
  platform: string;
  arch: string;
  files: Record<string, string>;
}

const MANIFEST_IO_CONCURRENCY = 16;

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIndex = 0;
  const count = Math.min(concurrency, items.length);
  const results = await Promise.allSettled(Array.from({ length: count }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      await worker(items[index]!, index);
    }
  }));
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
}

async function hashFile(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function addFile(files: FileMap, relative: string, absolute: string): void {
  if (!fs.existsSync(absolute)) throw new PackagingError('layout_resource_missing', `自动布局资源缺失：${relative}`, 409);
  files.set(relative.replaceAll(path.sep, '/'), absolute);
}

async function addDirectory(files: FileMap, relativeRoot: string, absoluteRoot: string, skipFile?: (relative: string) => boolean): Promise<void> {
  if (!fs.existsSync(absoluteRoot)) return;
  const visit = async (dir: string): Promise<void> => {
    for (const entry of (await fs.promises.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = path.join(dir, entry.name);
      const relative = `${relativeRoot}/${path.relative(absoluteRoot, absolute).replaceAll(path.sep, '/')}`;
      if (entry.isDirectory()) await visit(absolute);
      else if (entry.isFile() && !skipFile?.(relative)) addFile(files, relative, absolute);
    }
  };
  await visit(absoluteRoot);
}

async function manifestFiles(files: FileMap): Promise<Record<string, string>> {
  const sorted = [...files.entries()].sort(([left], [right]) => left.localeCompare(right));
  const digests = new Array<string>(sorted.length);
  await runWithConcurrency(sorted, MANIFEST_IO_CONCURRENCY, async ([, absolute], index) => {
    digests[index] = await hashFile(absolute);
  });
  const result: Record<string, string> = {};
  sorted.forEach(([relative], index) => {
    result[relative] = digests[index]!;
  });
  return result;
}

async function copySnapshot(source: string, destination: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(destination), { recursive: true });
  // 硬链接共享 inode，原地更新部署资源会悄悄改掉历史任务的冻结文件。
  await fs.promises.copyFile(source, destination, fs.constants.COPYFILE_EXCL);
}

async function publishDirectory(tempDir: string, finalDir: string): Promise<void> {
  const manifestPath = path.join(finalDir, 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    await fs.promises.rm(tempDir, { recursive: true, force: true });
    return;
  }
  let lastError: unknown;
  // Windows 在并发发布或安全扫描新文件时可能短暂拒绝目录 rename；只接受完整 manifest，否则有限重试后闭门。
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      await fs.promises.rename(tempDir, finalDir);
      return;
    } catch (error) {
      lastError = error;
      if (fs.existsSync(manifestPath)) {
        await fs.promises.rm(tempDir, { recursive: true, force: true });
        return;
      }
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EEXIST' && code !== 'ENOTEMPTY') throw error;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  throw lastError;
}

function chromeExecutableName(): string {
  return process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell';
}

function installedChromeExecutable(packagingDir: string): string {
  return path.join(packagingDir, 'runtime', 'chrome-headless-shell', chromeExecutableName());
}

function engineRoot(): string {
  return path.join(dataRoot(), 'storage', 'packaging', 'layout-engines');
}

function bundleRoot(): string {
  return path.join(dataRoot(), 'storage', 'packaging', 'layout-bundles');
}

function readHyperframesVersion(rootDir: string): string {
  const pkgPath = path.join(rootDir, 'node_modules', 'hyperframes', 'package.json');
  if (!fs.existsSync(pkgPath)) {
    throw new PackagingError('layout_engine_missing', '自动布局引擎依赖缺失，请检查包装运行时安装', 409);
  }
  const version = String(JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version ?? '').trim();
  if (!version) throw new PackagingError('layout_engine_mismatch', '自动布局引擎版本信息无效', 409);
  return version;
}

function readChromeBuildId(packagingDir: string): string {
  const runtimePath = path.join(packagingDir, 'film-runtime.json');
  if (!fs.existsSync(runtimePath)) return '';
  try {
    const parsed = JSON.parse(fs.readFileSync(runtimePath, 'utf8')) as { chromeBuildId?: unknown; chromeVersion?: unknown };
    return String(parsed.chromeBuildId ?? parsed.chromeVersion ?? '').trim();
  } catch {
    return '';
  }
}

/** 轻量读取当前包装运行时身份（版本 + 浏览器主程序元信息），不再复制或逐文件哈希 5000+ 引擎文件。 */
function inspectCurrentEngine(packagingDir: string): { engineHash: string; hyperframesVersion: string } {
  const hyperframesVersion = readHyperframesVersion(packagingDir);
  const chromePath = installedChromeExecutable(packagingDir);
  let chromeStat: fs.Stats;
  try {
    chromeStat = fs.statSync(chromePath);
  } catch {
    throw new PackagingError('layout_engine_missing', '自动布局浏览器已缺失，请检查包装运行时安装', 409);
  }
  if (!chromeStat.isFile()) {
    throw new PackagingError('layout_engine_missing', '自动布局浏览器无效，请检查包装运行时安装', 409);
  }
  const engineHash = createHash('sha256').update(JSON.stringify({
    hyperframesVersion,
    chromeBuildId: readChromeBuildId(packagingDir),
    chromeSize: chromeStat.size,
    platform: process.platform,
    arch: process.arch,
  })).digest('hex');
  return { engineHash, hyperframesVersion };
}

function resolveLegacyFrozenEngineDir(engineHash: string): string | null {
  if (!/^[a-f0-9]{64}$/.test(engineHash)) return null;
  const legacyDir = path.join(engineRoot(), engineHash);
  return fs.existsSync(path.join(legacyDir, 'manifest.json')) ? legacyDir : null;
}

/** 将 v2 布局所需的模板、字体、贴纸与脚本冻结到内容寻址目录；浏览器引擎直接复用只读安装运行时。 */
export async function materializePackagingLayoutBundle(input: {
  config: FinalEditPackagingConfig;
  outputWidth: number;
  outputHeight: number;
}): Promise<{ bundleDir: string; manifest: PackagingLayoutBundleManifest }> {
  const packagingDir = resolvePackagingDir();
  const engine = inspectCurrentEngine(packagingDir);
  const templateDir = resolvePackagingTemplateDir(packagingDir, input.config.template);
  const files: FileMap = new Map();
  await addDirectory(files, `templates/${input.config.template}`, templateDir);
  // Preview-only WOFF2 copies and their audit manifest do not participate in the
  // frozen/export bundle identity; originals remain the sole export source.
  await addDirectory(
    files,
    'fonts',
    path.join(packagingDir, 'fonts'),
    (relative) => relative.endsWith('.woff2') || relative === 'fonts/preview-woff2.json',
  );
  addFile(files, 'stickers/runtime.js', path.join(packagingDir, 'stickers', 'runtime.js'));
  addFile(files, 'stickers/catalog.json', path.join(packagingDir, 'stickers', 'catalog.json'));
  addFile(files, 'auto-layout/runtime.js', path.join(packagingDir, 'auto-layout', 'runtime.js'));
  addFile(files, 'auto-layout/replay.js', path.join(packagingDir, 'auto-layout', 'replay.js'));
  addFile(files, 'layout-service.mjs', path.join(packagingDir, 'layout-service.mjs'));
  addFile(files, 'package-video.mjs', path.join(packagingDir, 'package-video.mjs'));
  addFile(files, 'win-hide-spawn.cjs', path.join(packagingDir, 'win-hide-spawn.cjs'));
  const stickerAssets = resolvePackagingStickerAssets({ packagingDir, template: input.config.template, stickers: input.config.stickers });
  for (const asset of Object.values(stickerAssets)) addFile(files, `stickers/${asset.file}`, path.join(packagingDir, 'stickers', asset.file));
  for (const slot of [input.config.titleFont, input.config.subtitleFont, input.config.pointFont]) {
    if (!slot) continue;
    const file = safeFontFilename(slot.file);
    if (!file) throw new PackagingError('layout_font_missing', `自动布局字体无效：${slot.family}`, 409);
    addFile(files, `user-fonts/${file}`, path.join(userFontDir(), file));
  }
  const identity = {
    schemaVersion: 1,
    runtimeBundleVersion: input.config.layoutRuntimeBundleVersion ?? 2,
    template: input.config.template,
    outputWidth: input.outputWidth,
    outputHeight: input.outputHeight,
    engineHash: engine.engineHash,
    hyperframesVersion: engine.hyperframesVersion,
    files: await manifestFiles(files),
  };
  const geometryManifestHash = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  const manifest: PackagingLayoutBundleManifest = { ...identity, schemaVersion: 1, geometryManifestHash };
  const bundleDir = path.join(bundleRoot(), geometryManifestHash);
  if (fs.existsSync(path.join(bundleDir, 'manifest.json'))) {
    await assertHashes(bundleDir, manifest.files, '自动布局冻结资源', true);
    return { bundleDir, manifest };
  }
  const tempDir = path.join(bundleRoot(), `.tmp-${randomUUID()}`);
  await fs.promises.mkdir(tempDir, { recursive: true });
  try {
    await runWithConcurrency([...files.entries()], MANIFEST_IO_CONCURRENCY, async ([relative, absolute]) => {
      await copySnapshot(absolute, path.join(tempDir, relative));
    });
    await assertHashes(tempDir, manifest.files, '冻结中的自动布局资源');
    await fs.promises.writeFile(path.join(tempDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    await publishDirectory(tempDir, bundleDir);
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  }
  return { bundleDir, manifest };
}

const FROZEN_DIGEST_CACHE_KEY = Symbol.for('creative-studio.packaging-frozen-digests');
function frozenDigestCache(): Map<string, string> {
  const globals = globalThis as Record<PropertyKey, unknown>;
  if (!globals[FROZEN_DIGEST_CACHE_KEY]) globals[FROZEN_DIGEST_CACHE_KEY] = new Map();
  return globals[FROZEN_DIGEST_CACHE_KEY] as Map<string, string>;
}

async function hashFrozenFileCached(file: string): Promise<string> {
  const stat = await fs.promises.stat(file);
  const key = JSON.stringify([path.resolve(file), stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
  const cache = frozenDigestCache();
  const cached = cache.get(key);
  if (cached) return cached;
  const digest = await hashFile(file);
  cache.set(key, digest);
  if (cache.size > 1024) cache.delete(cache.keys().next().value!);
  return digest;
}

async function assertHashes(root: string, expected: Record<string, string>, label: string, useFrozenCache = false): Promise<void> {
  const entries = Object.entries(expected);
  await runWithConcurrency(entries, MANIFEST_IO_CONCURRENCY, async ([relative, sha256]) => {
    if (!relative || relative.includes('..') || path.isAbsolute(relative)) throw new PackagingError('layout_manifest_invalid', `${label}包含非法路径`, 409);
    const absolute = path.join(root, relative);
    if (!fs.existsSync(absolute)) {
      throw new PackagingError('layout_resource_mismatch', `${label}已变化或缺失：${relative}，请重新完成自动布局`, 409);
    }
    const actual = useFrozenCache ? await hashFrozenFileCached(absolute) : await hashFile(absolute);
    if (actual !== sha256) {
      throw new PackagingError('layout_resource_mismatch', `${label}已变化或缺失：${relative}，请重新完成自动布局`, 409);
    }
  });
}

export function readPackagingLayoutBundle(resolution: PackagingLayoutResolution): { bundleDir: string; manifest: PackagingLayoutBundleManifest } {
  if (!/^[a-f0-9]{64}$/.test(resolution.geometryManifestHash)) throw new PackagingError('layout_manifest_invalid', '自动布局资源标识无效', 409);
  const bundleDir = path.join(bundleRoot(), resolution.geometryManifestHash);
  const manifestPath = path.join(bundleDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) throw new PackagingError('layout_bundle_missing', '自动布局冻结资源不存在，请重新完成自动布局', 409);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as PackagingLayoutBundleManifest;
  if (manifest.schemaVersion !== 1 || manifest.geometryManifestHash !== resolution.geometryManifestHash
    || manifest.runtimeBundleVersion !== resolution.runtimeBundleVersion
    || manifest.outputWidth !== resolution.outputWidth || manifest.outputHeight !== resolution.outputHeight
    || !/^[a-f0-9]{64}$/.test(manifest.engineHash)) {
    throw new PackagingError('layout_bundle_mismatch', '自动布局资源清单与解析结果不一致，请重新完成自动布局', 409);
  }
  const { geometryManifestHash, ...identity } = manifest;
  if (createHash('sha256').update(JSON.stringify(identity)).digest('hex') !== geometryManifestHash) {
    throw new PackagingError('layout_manifest_invalid', '自动布局资源清单已变化', 409);
  }
  return { bundleDir, manifest };
}

export async function resolveVerifiedPackagingLayoutBundle(
  resolution: PackagingLayoutResolution,
): Promise<{ bundleDir: string; manifest: PackagingLayoutBundleManifest }> {
  const { bundleDir, manifest } = readPackagingLayoutBundle(resolution);
  await assertHashes(bundleDir, manifest.files, '自动布局冻结资源', true);
  const legacyDir = resolveLegacyFrozenEngineDir(manifest.engineHash);
  const mismatch = () => new PackagingError('layout_engine_mismatch', '自动布局引擎版本与当前任务不匹配，请重新完成自动布局', 409);
  if (legacyDir) {
    const engine = JSON.parse(fs.readFileSync(path.join(legacyDir, 'manifest.json'), 'utf8')) as LegacyEngineManifest;
    const { files, platform, arch } = engine;
    if (engine.schemaVersion !== 1 || engine.engineHash !== manifest.engineHash || platform !== process.platform
      || arch !== process.arch || engine.hyperframesVersion !== manifest.hyperframesVersion || !files) throw mismatch();
    const hash = createHash('sha256').update(JSON.stringify({
      files, hyperframesPackage: files['node_modules/hyperframes/package.json'], platform, arch,
    })).digest('hex');
    if (hash !== manifest.engineHash) throw mismatch();
    const engineFiles = Object.fromEntries(Object.entries(files).filter(([relative]) => !isPackagingChromeLog(relative)));
    await assertHashes(legacyDir, engineFiles, '自动布局引擎', true);
  } else {
    const engine = inspectCurrentEngine(resolvePackagingDir());
    if (engine.engineHash !== manifest.engineHash || engine.hyperframesVersion !== manifest.hyperframesVersion) throw mismatch();
  }
  return { bundleDir, manifest };
}

/** 单条、批量与发布前共用的 v2 校验门禁；v1 配置保持原路径。 */
export async function assertPackagingLayoutExportReady(
  config: {
    enabled: boolean;
    template: string;
    layoutRuntimeBundleVersion?: number;
    pointCuesLayoutVersion?: number;
    layoutResolution?: PackagingLayoutResolution;
  },
  outputWidth: number,
  outputHeight: number,
): Promise<{ bundleDir: string; manifest: PackagingLayoutBundleManifest } | null> {
  if (!config.enabled) return null;
  assertSupportedPackagingConfigLayoutVersions(config);
  if (config.layoutRuntimeBundleVersion !== 2) return null;
  const resolution = config.layoutResolution;
  if (!resolution || resolution.status !== 'resolved') {
    throw new PackagingError('packaging_layout_stale', '自动布局尚未完成，请先更新布局后再导出', 409);
  }
  if (resolution.runtimeBundleVersion !== 2 || resolution.outputWidth !== outputWidth || resolution.outputHeight !== outputHeight) {
    throw new PackagingError('layout_output_mismatch', '自动布局结果与当前输出画幅不一致，请重新完成自动布局', 409);
  }
  const verified = await resolveVerifiedPackagingLayoutBundle(resolution);
  if (verified.manifest.template !== config.template) {
    throw new PackagingError('layout_template_mismatch', '自动布局结果与当前模板不一致，请重新完成自动布局', 409);
  }
  return verified;
}

export function packagingLayoutEngineExecutable(manifest: PackagingLayoutBundleManifest): string {
  const legacyDir = resolveLegacyFrozenEngineDir(manifest.engineHash);
  if (legacyDir) return path.join(legacyDir, 'chrome-headless-shell', chromeExecutableName());
  return installedChromeExecutable(resolvePackagingDir());
}

export function packagingLayoutDependenciesRoot(manifest: PackagingLayoutBundleManifest): string {
  const legacyDir = resolveLegacyFrozenEngineDir(manifest.engineHash);
  if (legacyDir) return legacyDir;
  return resolvePackagingDir();
}
