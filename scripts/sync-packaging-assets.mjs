import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { CLASSIC_BUILDERS, OVERLAY_BUILDERS } from '../lib/film-render/builder-hashes.ts';
import { isPackagingChromeLog } from '../lib/media-core/packaging-runtime-files.ts';

export function syncFilmBuilderSources(root, packagingTarget) {
  const archive = path.join(packagingTarget, 'film-builders');
  fs.mkdirSync(archive, { recursive: true });
  const files = {};
  for (const file of [...CLASSIC_BUILDERS, ...OVERLAY_BUILDERS]) {
    const key = path.posix.normalize(`lib/film-render/${file}`);
    const bytes = fs.readFileSync(path.join(root, key));
    const target = path.join(archive, key);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
    files[key] = createHash('sha256').update(bytes).digest('hex');
  }
  fs.writeFileSync(path.join(archive, 'manifest.json'), JSON.stringify({ schemaVersion: 1, files }, null, 2) + '\n');
}

/** 空目录可能来自不完整的离线安装。先检查入口，再替换可用的包装负载。 */
export function assertPackagingRuntimeFiles(packagingRoot) {
  const chrome = process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell';
  for (const relative of [
    'node_modules/hyperframes/package.json',
    'node_modules/hyperframes/bin/hyperframes.mjs',
    'runtime/chrome-headless-shell/' + chrome,
  ]) {
    const stat = fs.statSync(path.join(packagingRoot, relative), { throwIfNoEntry: false });
    if (!stat?.isFile() || !stat.size) {
      throw new Error('包装运行组件缺失：' + relative + '，请先运行 npm run setup:packaging');
    }
  }
}

/** Copy only shipped packaging resources; never copy render scratch or uploaded fonts. */
export function syncPackagingAssets(root, standaloneDir) {
  const source = path.join(root, 'packaging');
  const target = path.join(standaloneDir, 'packaging');
  if (!path.resolve(target).startsWith(path.resolve(standaloneDir) + path.sep)) throw new Error('Unsafe packaging target');
  assertPackagingRuntimeFiles(source);
  fs.rmSync(target, { recursive: true, force: true });
  const allowed = ['package.json', 'package-lock.json', 'film-runtime.json', 'package-video.mjs', 'layout-service.mjs', 'win-hide-spawn.cjs', 'templates', 'stickers', 'auto-layout', 'fonts', 'node_modules', 'runtime'];
  for (const entry of allowed) {
    const from = path.join(source, entry);
    if (!fs.existsSync(from)) throw new Error(`包装运行资源缺失：${entry}，请先运行 npm run setup:packaging`);
    // dereference：安装包必须是真实文件。Windows 上普通用户没有创建符号链接的权限，
    // 若把工作区里的 junction（如 packaging/runtime、packaging/node_modules）原样重建会直接 EPERM。
    fs.cpSync(from, path.join(target, entry), { recursive: true, dereference: true, filter: file => {
      const rel = path.relative(source, file).replaceAll('\\', '/');
      return rel !== 'fonts/user'
        && !(rel.startsWith('runtime/') && isPackagingChromeLog(rel.slice('runtime/'.length)))
        && !rel.split('/').some(part => part === '.cache' || part.startsWith('.env') || part.startsWith('config.yaml'));
    } });
  }
  assertPackagingRuntimeFiles(target);
  syncFilmBuilderSources(root, target);
  const previewFontManifestPath = path.join(source, 'fonts', 'preview-woff2.json');
  if (fs.existsSync(previewFontManifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(previewFontManifestPath, 'utf8'));
    if (manifest?.schemaVersion !== 1 || !Array.isArray(manifest.fonts)) {
      throw new Error('包装预览字体清单无效');
    }
    for (const entry of manifest.fonts) {
      if (typeof entry?.woff2 !== 'string' || !/^[A-Za-z0-9._-]+$/.test(entry.woff2)) {
        throw new Error('包装预览字体清单包含非法文件名');
      }
      if (!fs.existsSync(path.join(target, 'fonts', entry.woff2))) {
        throw new Error(`包装预览字体缺失：${entry.woff2}`);
      }
    }
  }
  for (const forbidden of ['fonts/user', 'renders', '.font-scan-cache.json']) {
    if (fs.existsSync(path.join(target, forbidden))) throw new Error(`包装负载含用户数据：${forbidden}`);
  }
}
