import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { PACKAGING_TEMPLATE_IDS } from './packaging-vars.ts';
import { resolvePackagingDir } from './packaging-runtime.ts';

const MIME: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff2': 'font/woff2',
};

const FONT_EXTENSIONS = new Set(['.ttf', '.otf', '.woff2']);
const STICKER_EXTENSIONS = new Set(['.png', '.webp']);

export interface PackagingPreviewWoff2Entry {
  source: string;
  woff2: string;
  sourceSha256: string;
  woff2Sha256: string;
  glyphCount: number;
  codePointCount: number;
}

interface PackagingPreviewWoff2Manifest {
  schemaVersion: 1;
  fonts: PackagingPreviewWoff2Entry[];
}

export interface PackagingSharedAsset {
  relative: string;
  absolute: string;
  bytes: Buffer;
  sha256: string;
  contentType: string;
}

function isSafeSegment(segment: string): boolean {
  return Boolean(segment)
    && segment !== '.'
    && segment !== '..'
    && !segment.includes('/')
    && !segment.includes('\\')
    && !segment.includes(':')
    && !segment.includes('\0');
}

function safeSegments(segments: readonly string[]): boolean {
  return segments.length > 0 && segments.every(isSafeSegment);
}

function resolveWithin(root: string, relative: string): string | null {
  const resolved = path.resolve(root, ...relative.split('/'));
  return resolved !== root && resolved.startsWith(`${root}${path.sep}`) ? resolved : null;
}

function classifySharedRelative(segments: readonly string[]): string | null {
  if (!safeSegments(segments)) return null;
  const relative = segments.join('/');
  const extension = path.extname(relative).toLowerCase();
  if (!MIME[extension]) return null;

  if (segments[0] === 'fonts') {
    if (segments.length !== 2 || segments[1] === 'user' || !FONT_EXTENSIONS.has(extension)) return null;
    return relative;
  }
  if (segments[0] === 'stickers') {
    if (segments.length < 3 || !STICKER_EXTENSIONS.has(extension)) return null;
    return relative;
  }
  if (relative === 'auto-layout/replay.js') return relative;
  if (segments.length === 3
    && segments[0] === 'templates'
    && (PACKAGING_TEMPLATE_IDS as readonly string[]).includes(segments[1])
    && segments[2] === 'gsap.min.js') return relative;
  return null;
}

const FILE_DIGEST_CACHE_KEY = Symbol.for('creative-studio.packaging-shared-asset-digests');
function fileDigestCache(): Map<string, string> {
  const globals = globalThis as Record<PropertyKey, unknown>;
  if (!globals[FILE_DIGEST_CACHE_KEY]) globals[FILE_DIGEST_CACHE_KEY] = new Map();
  return globals[FILE_DIGEST_CACHE_KEY] as Map<string, string>;
}

export function packagingSharedFileSha256(absolute: string): string {
  const stat = fs.statSync(absolute);
  const key = JSON.stringify([path.resolve(absolute), stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
  const cache = fileDigestCache();
  const cached = cache.get(key);
  if (cached) return cached;
  const digest = createHash('sha256').update(fs.readFileSync(absolute)).digest('hex');
  cache.set(key, digest);
  if (cache.size > 1024) cache.delete(cache.keys().next().value!);
  return digest;
}

/** Read only the built-in packaging files that are safe to share across projects. */
export function readPackagingSharedAsset(segments: readonly string[]): PackagingSharedAsset | null {
  const relative = classifySharedRelative(segments);
  if (!relative) return null;
  const packagingDir = resolvePackagingDir();
  const absolute = resolveWithin(packagingDir, relative);
  if (!absolute) return null;
  const stat = fs.statSync(absolute, { throwIfNoEntry: false });
  if (!stat?.isFile()) return null;
  const bytes = fs.readFileSync(absolute);
  return {
    relative,
    absolute,
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    contentType: MIME[path.extname(relative).toLowerCase()],
  };
}

export function packagingSharedAssetUrl(hash: string, relative: string): string {
  const encoded = relative.split('/').map(encodeURIComponent).join('/');
  return `/api/packaging/shared-assets/${hash}/${encoded}`;
}

const WOFF2_MANIFEST_CACHE_KEY = Symbol.for('creative-studio.packaging-preview-woff2-manifests');
function woff2ManifestCache(): Map<string, { statKey: string; entries: Map<string, PackagingPreviewWoff2Entry> }> {
  const globals = globalThis as Record<PropertyKey, unknown>;
  if (!globals[WOFF2_MANIFEST_CACHE_KEY]) globals[WOFF2_MANIFEST_CACHE_KEY] = new Map();
  return globals[WOFF2_MANIFEST_CACHE_KEY] as Map<string, { statKey: string; entries: Map<string, PackagingPreviewWoff2Entry> }>;
}

function readWoff2Entries(packagingDir: string): Map<string, PackagingPreviewWoff2Entry> {
  const manifestPath = path.join(packagingDir, 'fonts', 'preview-woff2.json');
  const stat = fs.statSync(manifestPath, { throwIfNoEntry: false });
  if (!stat?.isFile()) return new Map();
  const statKey = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  const cache = woff2ManifestCache();
  const cached = cache.get(manifestPath);
  if (cached?.statKey === statKey) return cached.entries;
  const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Partial<PackagingPreviewWoff2Manifest>;
  const entries = new Map<string, PackagingPreviewWoff2Entry>();
  if (parsed.schemaVersion === 1 && Array.isArray(parsed.fonts)) {
    for (const entry of parsed.fonts) {
      if (!entry || typeof entry.source !== 'string' || typeof entry.woff2 !== 'string'
        || !/^[a-f0-9]{64}$/.test(entry.sourceSha256) || !/^[a-f0-9]{64}$/.test(entry.woff2Sha256)) continue;
      entries.set(entry.source, entry);
    }
  }
  cache.set(manifestPath, { statKey, entries });
  return entries;
}

/**
 * Resolve a preview-only WOFF2 companion only when the source font in the frozen
 * manifest is byte-identical to the source recorded for the companion.
 */
export function resolvePackagingPreviewWoff2(
  packagingDir: string,
  sourceRelative: string,
  sourceSha256: string,
): { relative: string; sha256: string } | null {
  if (!sourceRelative.startsWith('fonts/') || sourceRelative.slice('fonts/'.length).includes('/')) return null;
  const source = sourceRelative.slice('fonts/'.length);
  const entry = readWoff2Entries(packagingDir).get(source);
  if (!entry || entry.sourceSha256 !== sourceSha256) return null;
  const relative = `fonts/${entry.woff2}`;
  const absolute = resolveWithin(packagingDir, relative);
  if (!absolute || !fs.statSync(absolute, { throwIfNoEntry: false })?.isFile()) return null;
  if (packagingSharedFileSha256(absolute) !== entry.woff2Sha256) return null;
  return { relative, sha256: entry.woff2Sha256 };
}
