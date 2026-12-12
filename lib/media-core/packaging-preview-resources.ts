import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { assertSupportedPackagingConfigLayoutVersions, type FinalEditPackagingConfig } from './packaging-vars.ts';
import { PackagingError, resolvePackagingDir, resolvePackagingTemplateDir } from './packaging-runtime.ts';
import { readPackagingLayoutBundle } from './packaging-layout-manifest.ts';
import { buildConfigFontFacesCss, safeFontFilename, userFontDir } from './packaging-font.ts';
import { dataRoot } from '../data-root.ts';
import {
  packagingSharedAssetUrl,
  packagingSharedFileSha256,
  packagingTemplateArtworkSha256,
  resolvePackagingPreviewWoff2,
} from './packaging-shared-assets.ts';
import {
  actorScopedContentEtag,
  currentTeamActorUserId,
  ifNoneMatchMatches,
  mergeVaryCookie,
  requestAllowsConditionalRead,
} from './conditional-cache.ts';

function previewGrantPath(scope: string, hash: string): string {
  return path.join(dataRoot(), 'storage', 'packaging', 'preview-grants', createHash('sha256').update(scope).digest('hex'), `${hash}.json`);
}

/** 仅在 HTML 成功构造后登记；配置切换不能撤掉该文档仍在加载的 gsap/字体。 */
export function registerPackagingPreviewBundle(config: FinalEditPackagingConfig, scope?: string): void {
  if (config.layoutRuntimeBundleVersion !== 2) return;
  const resolution = config.layoutResolution;
  if (!scope || resolution?.status !== 'resolved') throw new PackagingError('packaging_layout_stale', '自动布局尚未完成', 409);
  const file = previewGrantPath(scope, resolution.geometryManifestHash);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) {
    try {
      fs.writeFileSync(file, JSON.stringify({ scope, config: { enabled: true, template: config.template,
        layoutRuntimeBundleVersion: 2, layoutResolution: { ...resolution, elements: {} } } }), { flag: 'wx' });
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
}

export interface PackagingPreviewResources {
  packagingDir: string;
  templateDir: string;
  fontRoot: string;
  baseHref: string;
  /** Frozen + verified built-in resources get a project-independent URL. */
  sharedAssetUrl: (relative: string) => string | null;
  stickerPreviewUrl: (relative: string) => string | null;
  previewWoff2: (fontRelative: string) => { relative: string; sha256: string } | null;
  readAsset: (relative: string) => Buffer | null;
  posterHandDataUrl?: () => string | null;
}

const POSTER_HAND = 'templates/overlay-poster/assets/hand.png';
const POSTER_HAND_SHA256 = '709213896ac6ca0d7a1302a463e3c4ba3c7dd98cd2513f81cc0b2bdf611db6d1';

/** 正式 v2 预览仅使用当前成片授权的冻结包；草稿与旧配置沿用原资源。 */
export function packagingPreviewResources(config: FinalEditPackagingConfig, resourceUrl?: string): PackagingPreviewResources {
  assertSupportedPackagingConfigLayoutVersions(config);
  if (config.layoutRuntimeBundleVersion === 2) {
    const resolution = config.layoutResolution;
    if (!resolution || resolution.status !== 'resolved' || !resourceUrl) {
      throw new PackagingError('packaging_layout_stale', '自动布局尚未完成', 409);
    }
    const { bundleDir, manifest } = readPackagingLayoutBundle(resolution);
    if (manifest.template !== config.template) throw new PackagingError('layout_template_mismatch', '自动布局模板不一致', 409);
    // HTML 与 catalog 由服务端直接读取，同样先校验内容。
    for (const relative of [`templates/${config.template}/index.html`, 'stickers/catalog.json']) {
      verifiedBytes(bundleDir, manifest.files, relative);
    }
    const livePackagingDir = resolvePackagingDir();
    const sharedAssetUrl = (relative: string): string | null => {
      const hash = manifest.files[relative];
      const shippedArtworkHash = packagingTemplateArtworkSha256(relative);
      if (!hash || (shippedArtworkHash && hash !== shippedArtworkHash)) return null;
      const absolute = path.resolve(livePackagingDir, ...relative.split('/'));
      if (!absolute.startsWith(`${path.resolve(livePackagingDir)}${path.sep}`)
        || !fs.statSync(absolute, { throwIfNoEntry: false })?.isFile()
        || packagingSharedFileSha256(absolute) !== hash) return null;
      return packagingSharedAssetUrl(hash, relative);
    };
    const readAsset = (relative: string): Buffer | null =>
      manifest.files[relative] ? verifiedBytes(bundleDir, manifest.files, relative) : null;
    return { packagingDir: bundleDir, templateDir: path.join(bundleDir, 'templates', config.template),
      fontRoot: path.join(bundleDir, 'user-fonts'), baseHref: `${resourceUrl}/${resolution.geometryManifestHash}/`,
      sharedAssetUrl,
      stickerPreviewUrl: (relative: string) => {
        if (!relative.endsWith('.webp')) return null;
        const absolute = path.resolve(livePackagingDir, 'stickers', ...relative.split('/'));
        if (!absolute.startsWith(`${path.resolve(livePackagingDir, 'stickers')}${path.sep}`)
          || !fs.statSync(absolute, { throwIfNoEntry: false })?.isFile()) return null;
        return packagingSharedAssetUrl(
          packagingSharedFileSha256(absolute),
          `stickers/${relative}`,
        );
      },
      previewWoff2: (fontRelative: string) => {
        const hash = manifest.files[fontRelative];
        return hash ? resolvePackagingPreviewWoff2(livePackagingDir, fontRelative, hash) : null;
      },
      readAsset,
      posterHandDataUrl: () => {
        // Send the shipped copy with the authorized HTML to save a round trip.
        // Different historical artwork keeps its frozen group resource URL.
        if (manifest.files[POSTER_HAND] !== POSTER_HAND_SHA256) return null;
        const hand = verifiedBytes(bundleDir, manifest.files, POSTER_HAND);
        return `data:image/png;base64,${hand.toString('base64')}`;
      },
    };
  }
  const packagingDir = resolvePackagingDir();
  return { packagingDir, templateDir: resolvePackagingTemplateDir(packagingDir, config.template),
    fontRoot: userFontDir(), baseHref: `/api/packaging/templates/${encodeURIComponent(config.template)}/`,
    sharedAssetUrl: () => null, stickerPreviewUrl: () => null, previewWoff2: () => null,
    readAsset: (relative: string) => {
      const file = path.join(packagingDir, ...relative.split('/'));
      return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(file) : null;
    } };
}

const FROZEN_DIGEST_CACHE_KEY = Symbol.for('creative-studio.packaging-frozen-digests');
function frozenDigestCache(): Map<string, string> {
  const globals = globalThis as Record<PropertyKey, unknown>;
  if (!globals[FROZEN_DIGEST_CACHE_KEY]) globals[FROZEN_DIGEST_CACHE_KEY] = new Map();
  return globals[FROZEN_DIGEST_CACHE_KEY] as Map<string, string>;
}

function verifiedBytes(root: string, files: Record<string, string>, relative: string): Buffer {
  const expected = files[relative];
  if (!expected) throw new PackagingError('layout_resource_missing', '自动布局资源不存在', 404);
  const file = path.join(root, relative);
  if (!fs.existsSync(file)) throw new PackagingError('layout_resource_missing', '自动布局资源已缺失', 409);
  const stat = fs.statSync(file);
  const cacheKey = JSON.stringify([path.resolve(file), stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
  const cache = frozenDigestCache();
  const bytes = fs.readFileSync(file);
  if (cache.get(cacheKey) === expected && bytes.length === stat.size) {
    return bytes;
  }
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expected) {
    throw new PackagingError('layout_resource_mismatch', '自动布局资源已变化，请重新完成布局', 409);
  }
  cache.set(cacheKey, actual);
  if (cache.size > 1024) cache.delete(cache.keys().next().value!);
  return bytes;
}

const MIME: Record<string, string> = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf', '.ttc': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff', '.woff2': 'font/woff2' };

const PREVIEW_FONT_URL = /(url\(\s*["'])(fonts\/[^"')]+)(["']\s*\))(\s*format\(\s*["']([^"']+)["']\s*\))?/g;
const TEMPLATE_ARTWORK_URL = /(["'])(assets\/[\w-]+\.png)\1/g;
const POSTER_HAND_SOURCE = /src=(["'])assets\/hand\.png\1/;
const STICKER_RUNTIME_SOURCE = "image.src = 'stickers/' + String(asset.file).split('/').map(encodeURIComponent).join('/');";
const STICKER_RUNTIME_PREVIEW = "image.src = typeof asset.url === 'string' && asset.url ? asset.url : 'stickers/' + String(asset.file).split('/').map(encodeURIComponent).join('/');";

/** Rewrite only shipped, verified built-ins; user fonts stay on the group-scoped baseHref. */
export function rewritePackagingPreviewResources(html: string, resources: PackagingPreviewResources): string {
  let next = html.replace(PREVIEW_FONT_URL, (match, open: string, relative: string, close: string, _format: string, format: string) => {
    if (relative.startsWith('fonts/user/')) return match;
    const shared = resources.sharedAssetUrl(relative);
    if (!shared) return match;
    const originalFormat = format ? ` format("${format}")` : '';
    const woff2 = resources.previewWoff2(relative);
    if (woff2) {
      const woff2Url = packagingSharedAssetUrl(woff2.sha256, woff2.relative);
      return `${open}${woff2Url}${close} format("woff2"), ${open}${shared}${close}${originalFormat}`;
    }
    return `${open}${shared}${close}${originalFormat}`;
  });
  const templateRelative = `templates/${path.basename(resources.templateDir)}`;
  next = next.replace(TEMPLATE_ARTWORK_URL, (match, quote: string, relative: string) => {
    const asset = `${templateRelative}/${relative}`;
    if (!packagingTemplateArtworkSha256(asset)) return match;
    const shared = resources.sharedAssetUrl(asset);
    return shared ? `${quote}${shared}${quote}` : match;
  });
  if (templateRelative === 'templates/overlay-poster' && POSTER_HAND_SOURCE.test(next)) {
    const hand = resources.posterHandDataUrl?.();
    if (hand) next = next.replace(POSTER_HAND_SOURCE, `src="${hand}"`);
  }
  const templateGsap = resources.sharedAssetUrl(`${templateRelative}/gsap.min.js`);
  if (templateGsap) {
    next = next
      .replace('<script src="gsap.min.js"></script>', `<script src="${templateGsap}"></script>`)
      .replace("<script src='gsap.min.js'></script>", `<script src="${templateGsap}"></script>`);
  }
  const stickerRuntime = resources.readAsset('stickers/runtime.js')?.toString('utf8');
  if (stickerRuntime?.includes(STICKER_RUNTIME_SOURCE)) {
    const inlineRuntime = stickerRuntime.replace(STICKER_RUNTIME_SOURCE, STICKER_RUNTIME_PREVIEW)
      .replace(/<\/script/gi, '<\\/script');
    next = next
      .replace('<script src="stickers/runtime.js"></script>', `<script>${inlineRuntime}</script>`)
      .replace("<script src='stickers/runtime.js'></script>", `<script>${inlineRuntime}</script>`);
  }
  return next;
}

export function sharedPackagingStickerAssets<T extends { file: string; previewFile?: string; previewSha256?: string }>(
  assets: Record<string, T>,
  resources: PackagingPreviewResources,
): Record<string, T & { url?: string }> {
  return Object.fromEntries(Object.entries(assets).map(([id, asset]) => {
    // The installed thumbnail only represents this edit while the installed
    // source PNG matches the frozen original. Otherwise use the scoped PNG.
    const sharedOriginal = resources.sharedAssetUrl(`stickers/${asset.file}`);
    const url = sharedOriginal && asset.previewFile
      ? resources.stickerPreviewUrl(asset.previewFile) ?? sharedOriginal
      : sharedOriginal;
    return [id, url ? { ...asset, url } : asset];
  }));
}

/** 切换模板时只替换模板和内置资源，用户字体仍由成片的鉴权路由交付。 */
export function optimisticPreviewFontCss(config: FinalEditPackagingConfig, scope: string): string {
  if (!currentTeamActorUserId()) return buildConfigFontFacesCss(config);
  const files = [config.titleFont, config.subtitleFont, config.pointFont]
    .map(font => safeFontFilename(font?.file)).filter((file): file is string => Boolean(file));
  if (!files.length) return '';
  if (config.layoutRuntimeBundleVersion === 2 && config.layoutResolution?.status === 'resolved') {
    const { bundleDir, manifest } = readPackagingLayoutBundle(config.layoutResolution);
    if (manifest.template === config.template && files.every(file => manifest.files['user-fonts/' + file])) {
      registerPackagingPreviewBundle(config, scope);
      return buildConfigFontFacesCss(config, path.join(bundleDir, 'user-fonts'))
        .replaceAll('"fonts/user/', '"' + scope + '/' + manifest.geometryManifestHash + '/fonts/user/');
    }
  }
  // 首次布局或尚未冻结的新字体只能读取当前组保存的字体槽。
  return buildConfigFontFacesCss(config).replaceAll('"fonts/user/', '"' + scope + '/current-font/');
}

function selectedFontResponse(config: FinalEditPackagingConfig, segments: string[], scope: string, request?: Request) {
  const file = safeFontFilename(segments[1]);
  if (segments.length !== 2 || !file || ![config.titleFont, config.subtitleFont, config.pointFont].some(font => font?.file === file)) {
    throw new PackagingError('layout_resource_missing', '字体不属于当前成片', 404);
  }
  const absolute = path.join(userFontDir(), file);
  if (!fs.lstatSync(absolute, { throwIfNoEntry: false })?.isFile()) {
    throw new PackagingError('layout_resource_missing', '字体不存在', 404);
  }
  const bytes = fs.readFileSync(absolute);
  return previewAssetBytes(bytes, createHash('sha256').update(bytes).digest('hex'),
    MIME[path.extname(file).toLowerCase()], 'current-font/' + file, scope, request);
}

/** 调用方先经过成片归属授权；仅接受当前布局或此前已向同一成片交付文档的冻结资源。 */
export function packagingPreviewAssetResponse(
  config: FinalEditPackagingConfig,
  segments: string[],
  scope?: string,
  request?: Request,
): Response {
  if (currentTeamActorUserId() && scope?.startsWith('/api/final-edit-groups/') && segments?.[0] === 'current-font') {
    return selectedFontResponse(config, segments, scope, request);
  }
  if (scope && /^[a-f0-9]{64}$/.test(segments?.[0] ?? '')) {
    const file = previewGrantPath(scope, segments[0]);
    if (fs.existsSync(file)) {
      const grant = JSON.parse(fs.readFileSync(file, 'utf8')) as { scope: string; config: FinalEditPackagingConfig };
      if (grant.scope === scope && grant.config.layoutResolution?.geometryManifestHash === segments[0]) config = grant.config;
    }
  }
  const resolution = config.layoutResolution;
  if (!resolution || segments?.[0] !== resolution.geometryManifestHash
    || segments.length < 2 || segments.some(segment => !segment || segment === '.' || segment === '..' || /[\\/:\0]/.test(segment))) {
    throw new PackagingError('layout_resource_missing', '自动布局资源不存在', 404);
  }
  const { bundleDir, manifest } = readPackagingLayoutBundle(resolution);
  if (manifest.template !== config.template) throw new PackagingError('layout_template_mismatch', '自动布局模板不一致', 409);
  const relative = segments.slice(1).join('/');
  let file: string;
  if (relative.startsWith('fonts/user/')) file = `user-fonts/${relative.slice('fonts/user/'.length)}`;
  else if (relative.startsWith('fonts/')) file = relative;
  else if (relative.startsWith('stickers/')) file = relative;
  else if (relative === 'auto-layout/replay.js') file = relative;
  else file = `templates/${config.template}/${relative}`;
  const mime = MIME[path.extname(file).toLowerCase()];
  if (!mime) throw new PackagingError('layout_resource_missing', '自动布局资源不存在', 404);
  // 模板内字体优先，与管线复制模板后再补共享字体一致。
  if (relative.startsWith('fonts/') && !relative.startsWith('fonts/user/') && manifest.files[`templates/${config.template}/${relative}`]) {
    file = `templates/${config.template}/${relative}`;
  }
  const bytes = verifiedBytes(bundleDir, manifest.files, file);
  return previewAssetBytes(bytes, manifest.files[file]!, mime, file, scope, request);
}

function previewAssetBytes(bytes: Buffer, contentHash: string, mime: string, file: string, scope?: string, request?: Request) {
  const actorUserId = currentTeamActorUserId();
  const etag = actorScopedContentEtag(actorUserId, 'packaging-layout-resource', contentHash, [scope ?? '', file]);
  const headers = new Headers({
    'Content-Type': mime,
    'Cache-Control': actorUserId ? 'private, no-cache' : 'public, no-cache',
    'ETag': etag,
    'Content-Length': String(bytes.length),
    'X-Content-Type-Options': 'nosniff',
    ...(actorUserId ? { Vary: mergeVaryCookie(null) } : {}),
  });
  if (request && requestAllowsConditionalRead(request)) {
    const ifNoneMatch = request.headers.get('if-none-match');
    if (ifNoneMatch !== null && ifNoneMatchMatches(ifNoneMatch, etag)) {
      return new Response(null, { status: 304, headers });
    }
  }
  return new Response(new Uint8Array(bytes), { headers });
}
