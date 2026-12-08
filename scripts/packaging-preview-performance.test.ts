// node scripts/packaging-preview-performance.test.ts
// Ticket 03: shared content-addressed packaging assets, conditional group assets,
// zero full-workspace reads in the resource route, and preview resource rewriting.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const repoRoot = path.resolve(import.meta.dirname, '..');
const extensions = ['.ts', '.tsx', '/index.ts', '/index.tsx'];
interface ResolvedModule { url: string; format?: string | null; shortCircuit?: boolean }
type NextResolve = (specifier: string, context?: unknown) => ResolvedModule;
const { registerHooks } = module as unknown as {
  registerHooks: (hooks: {
    resolve: (specifier: string, context: unknown, nextResolve: NextResolve) => ResolvedModule;
  }) => void;
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@/')) {
      const base = path.join(repoRoot, specifier.slice(2));
      const candidate = fs.existsSync(base) && fs.statSync(base).isFile()
        ? base
        : extensions.map((extension) => `${base}${extension}`).find((file) => fs.existsSync(file));
      if (candidate) return nextResolve(pathToFileURL(candidate).href, context);
    }
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if ((error as { code?: string }).code === 'ERR_MODULE_NOT_FOUND') {
        if (specifier.startsWith('.')) return nextResolve(`${specifier}.ts`, context);
        if (!specifier.startsWith('/')) return nextResolve(`${specifier}.js`, context);
      }
      throw error;
    }
  },
});

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'packaging-preview-performance-'));
const previousEnv = { ...process.env };
const packagingDir = path.join(root, 'packaging');
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
process.env.CREATIVE_STUDIO_PACKAGING_DIR = packagingDir;

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const write = (file: string, bytes: string | Buffer) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
};

const builtInFont = Buffer.from('built-in font bytes for preview performance');
const builtInWoff2 = Buffer.from('wOF2 built-in preview companion');
const tinyFont = Buffer.from('small built-in font');
const userFont = Buffer.from('private user font');
const stickerBytes = Buffer.from('png sticker bytes');
const stickerThumbBytes = Buffer.from('webp sticker thumb bytes');
const gsapBytes = Buffer.from('gsap built-in bytes');
const replayBytes = Buffer.from('auto-layout replay bytes');
const baseArtwork = 'templates/overlay-poster/assets/base.png';
const handArtwork = 'templates/overlay-poster/assets/hand.png';
const baseArtworkBytes = fs.readFileSync(path.join(repoRoot, 'packaging', baseArtwork));
const handArtworkBytes = fs.readFileSync(path.join(repoRoot, 'packaging', handArtwork));
const indexHtml = `<!doctype html><html><head>
<script src="gsap.min.js"></script>
<style>
@font-face{font-family:"BuiltIn";src:url("fonts/BuiltIn.otf") format("opentype");font-weight:400 900;}
@font-face{font-family:"Small";src:url("fonts/Small.otf") format("opentype");font-weight:400 900;}
.cover{mask-image:url("assets/base.png");}
</style></head><body><div id="root"><img src='assets/base.png'><img src="assets/hand.png"></div><script src="stickers/runtime.js"></script></body></html>`;

write(path.join(packagingDir, 'fonts/BuiltIn.otf'), builtInFont);
write(path.join(packagingDir, 'fonts/BuiltIn.woff2'), builtInWoff2);
write(path.join(packagingDir, 'fonts/Small.otf'), tinyFont);
write(path.join(packagingDir, 'fonts/user/private.ttf'), userFont);
write(path.join(packagingDir, 'fonts/preview-woff2.json'), JSON.stringify({
  schemaVersion: 1,
  fonts: [{
    source: 'BuiltIn.otf',
    woff2: 'BuiltIn.woff2',
    sourceSha256: sha256(builtInFont),
    woff2Sha256: sha256(builtInWoff2),
    glyphCount: 1,
    codePointCount: 1,
  }],
}));
write(path.join(packagingDir, 'stickers/comic/highlight.png'), stickerBytes);
write(path.join(packagingDir, 'stickers/thumbs/comic/highlight.webp'), stickerThumbBytes);
write(path.join(packagingDir, 'stickers/catalog.json'), JSON.stringify({
  assets: [{
    id: 'highlight',
    file: 'comic/highlight.png',
    thumbnail: 'thumbs/comic/highlight.webp',
    width: 10,
    height: 10,
    alpha_gt8_bbox: [0, 0, 10, 10],
    sha256: sha256(stickerBytes),
  }],
}));
write(path.join(packagingDir, 'stickers/runtime.js'), '/* sticker runtime */');
write(path.join(packagingDir, 'auto-layout/runtime.js'), '/* layout runtime */');
write(path.join(packagingDir, 'auto-layout/replay.js'), replayBytes);
write(path.join(packagingDir, 'templates/overlay-poster/index.html'), indexHtml);
write(path.join(packagingDir, 'templates/overlay-poster/gsap.min.js'), gsapBytes);
write(path.join(packagingDir, baseArtwork), baseArtworkBytes);
write(path.join(packagingDir, handArtwork), handArtworkBytes);
write(path.join(packagingDir, 'package-video.mjs'), '/* package-video */');
write(path.join(packagingDir, 'layout-service.mjs'), '/* layout-service */');
write(path.join(packagingDir, 'win-hide-spawn.cjs'), '');
write(path.join(packagingDir, 'node_modules/hyperframes/package.json'), '{"version":"0.8.134"}');
const chrome = `runtime/chrome-headless-shell/${process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell'}`;
write(path.join(packagingDir, chrome), 'chrome');
write(path.join(root, 'storage/packaging/fonts/user-point-test.ttf'), userFont);

const fontHash = sha256(builtInFont);
const woff2Hash = sha256(builtInWoff2);
const stickerHash = sha256(stickerBytes);
const stickerThumbHash = sha256(stickerThumbBytes);
const gsapHash = sha256(gsapBytes);
const replayHash = sha256(replayBytes);
const baseArtworkHash = sha256(baseArtworkBytes);
const baseArtworkPath = baseArtwork.split('/');

function sharedRequest(hash: string, segments: string[], headers: Record<string, string> = {}) {
  const encoded = segments.map((segment) => encodeURIComponent(segment)).join('/');
  return new Request(`https://studio.example.test/api/packaging/shared-assets/${hash}/${encoded}`, {
    headers,
  });
}

function sharedRead(hash: string, segments: string[], headers: Record<string, string> = {}) {
  return route.GET(sharedRequest(hash, segments, headers), {
    params: Promise.resolve({ hash, path: segments }),
  });
}

const {
  materializePackagingLayoutBundle,
} = await import('../lib/media-core/packaging-layout-manifest.ts');
const {
  packagingPreviewHtml,
} = await import('../lib/media-core/packaging-preview.ts');
const {
  packagingPreviewResources,
  rewritePackagingPreviewResources,
} = await import('../lib/media-core/packaging-preview-resources.ts');
const {
  packagingLayoutNeedsRevalidation,
} = await import('../lib/media-core/packaging-preview-state.ts');
const route = await import('../app/api/packaging/shared-assets/[hash]/[...path]/route.ts');
const groupResourceRoute = await import('../app/api/final-edit-groups/[id]/packaging-layout-resources/[...path]/route.ts');

const sticker = {
  id: 's_preview',
  assetId: 'highlight',
  styleMode: 'follow-template' as const,
  fixedStyle: null,
  startFrame: 20,
  endFrame: 68,
  centerXPct: 22,
  centerYPct: 24,
  visualWidthPct: 20,
  rotationDeg: 0,
  trackIndex: 0,
  animation: 'soft' as const,
  origin: { kind: 'manual' as const },
};
const baseConfig = {
  enabled: true as const,
  template: 'overlay-poster' as const,
  varsOverrides: {},
  pointCues: [{ id: 'p_preview', text: '舒适耐用', startSec: 0.9, endSec: 3 }],
  pointCuesMode: 'timed' as const,
  pointCuesLayoutVersion: 2,
  layoutRuntimeBundleVersion: 2,
  stickers: [sticker],
  pointFont: { family: 'Private', file: 'user-point-test.ttf' },
};
let closeDbForCleanup: (() => void) | null = null;
let clearTeamAuthForCleanup: (() => void) | null = null;

try {
  // Local mode: exact content hash, immutable public cache and conditional 304.
  const local = await sharedRead(fontHash, ['fonts', 'BuiltIn.otf']);
  assert.equal(local.status, 200);
  assert.deepEqual(Buffer.from(await local.arrayBuffer()), builtInFont);
  assert.equal(local.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
  assert.equal(local.headers.get('ETag'), `"${fontHash}"`);
  assert.equal(local.headers.get('X-Content-Type-Options'), 'nosniff');
  const local304 = await sharedRead(fontHash, ['fonts', 'BuiltIn.otf'], { 'If-None-Match': `"${fontHash}"` });
  assert.equal(local304.status, 304);
  assert.equal((await local304.arrayBuffer()).byteLength, 0);
  for (const [hash, segments, contentType] of [
    [stickerHash, ['stickers', 'comic', 'highlight.png'], 'image/png'],
    [gsapHash, ['templates', 'overlay-poster', 'gsap.min.js'], 'text/javascript; charset=utf-8'],
    [replayHash, ['auto-layout', 'replay.js'], 'text/javascript; charset=utf-8'],
    [woff2Hash, ['fonts', 'BuiltIn.woff2'], 'font/woff2'],
    [baseArtworkHash, baseArtworkPath, 'image/png'],
  ] as const) {
    const response = await sharedRead(hash, [...segments]);
    assert.equal(response.status, 200, `shared ${segments.join('/')}`);
    assert.equal(response.headers.get('Content-Type'), contentType);
    assert.equal(response.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
    assert.equal(response.headers.get('ETag'), `"${hash}"`);
  }

  // The allowlist includes only the pinned template backgrounds and frames.
  for (const [hash, segments] of [
    ['0'.repeat(64), ['fonts', 'BuiltIn.otf']],
    [fontHash, ['fonts', 'user', 'private.ttf']],
    [fontHash, ['..', 'package-video.mjs']],
    [stickerHash, ['stickers', 'catalog.json']],
    [gsapHash, ['templates', 'overlay-poster', 'index.html']],
    [gsapHash, ['templates', 'overlay-poster', 'gsap.min.js', 'extra']],
    [sha256(handArtworkBytes), handArtwork.split('/')],
  ] as const) {
    const rejected = await sharedRead(hash, [...segments]);
    assert.equal(rejected.status, 404, `must reject ${segments.join('/')}`);
    assert.equal(rejected.headers.get('Cache-Control'), 'no-store');
  }
  const wrongTemplate = await sharedRead(gsapHash, ['templates', 'not-a-template', 'gsap.min.js']);
  assert.equal(wrongTemplate.status, 404);

  const bundle = await materializePackagingLayoutBundle({ config: baseConfig, outputWidth: 1080, outputHeight: 1440 });
  const resolution = {
    schemaVersion: 1 as const,
    status: 'resolved' as const,
    inputHash: 'a'.repeat(64),
    runtimeBundleVersion: 2,
    geometryManifestHash: bundle.manifest.geometryManifestHash,
    outputWidth: 1080,
    outputHeight: 1440,
    elements: {},
    validation: { frameCount: 24, digest: 'preview-performance' },
  };
  const savedConfig = { ...baseConfig, layoutResolution: resolution };

  const { getDb, closeDb } = await import('../lib/db.ts');
  closeDbForCleanup = closeDb;
  const db = getDb();
  db.prepare("INSERT INTO providers (id, name, baseUrl, apiKey, model) VALUES ('provider', 'Preview', '', '', 'model')").run();
  db.prepare("INSERT INTO projects (id, name, providerId, model, prompt, productCode) VALUES ('project-preview', 'Preview', 'provider', 'model', '', 'PREVIEW-01')").run();
  db.prepare("INSERT INTO shot_sets (id, projectId, name) VALUES ('shot-set-preview', 'project-preview', 'Preview')").run();
  db.prepare(`INSERT INTO final_edit_groups (
    id, projectId, scriptDraftId, shotSetId, scriptSnapshotJson, narrationHash,
    narrationConfigJson, coverTitleJson, textStylesJson, status, phase, revision, createdAt, updatedAt, packagingJson
  ) VALUES ('group-preview', 'project-preview', 'script-preview', 'shot-set-preview', '{}', 'narration-preview',
    '{}', '{}', '{}', 'ready', 'ready', 0, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', ?)`)
    .run(JSON.stringify(savedConfig));

  const groupUrl = 'https://studio.example.test/api/final-edit-groups/group-preview/packaging-layout-resources';
  const groupResponse = await groupResourceRoute.GET(
    new Request(`${groupUrl}/${bundle.manifest.geometryManifestHash}/fonts/BuiltIn.otf`),
    { params: Promise.resolve({ id: 'group-preview', path: [bundle.manifest.geometryManifestHash, 'fonts', 'BuiltIn.otf'] }) },
  );
  assert.equal(groupResponse.status, 200, 'resource route must read only packagingJson, not the full workspace');
  assert.deepEqual(Buffer.from(await groupResponse.arrayBuffer()), builtInFont);
  const groupEtag = groupResponse.headers.get('ETag');
  assert.match(groupEtag ?? '', /^"[a-f0-9]{64}"$/);
  assert.equal(groupResponse.headers.get('Cache-Control'), 'public, no-cache');
  const group304 = await groupResourceRoute.GET(
    new Request(`${groupUrl}/${bundle.manifest.geometryManifestHash}/fonts/BuiltIn.otf`, {
      headers: { 'If-None-Match': groupEtag! },
    }),
    { params: Promise.resolve({ id: 'group-preview', path: [bundle.manifest.geometryManifestHash, 'fonts', 'BuiltIn.otf'] }) },
  );
  assert.equal(group304.status, 304);
  assert.equal((await group304.arrayBuffer()).byteLength, 0);
  const groupResourceSource = fs.readFileSync(
    path.join(repoRoot, 'app/api/final-edit-groups/[id]/packaging-layout-resources/[...path]/route.ts'),
    'utf8',
  );
  assert.doesNotMatch(groupResourceSource, /getFinalEditWorkspace|workspace\.load/);
  assert.match(groupResourceSource, /SELECT packagingJson FROM final_edit_groups WHERE id=\?/);
  const routeTimings: number[] = [];
  for (let index = 0; index < 20; index += 1) {
    const started = performance.now();
    const response = await groupResourceRoute.GET(
      new Request(`${groupUrl}/${bundle.manifest.geometryManifestHash}/fonts/BuiltIn.otf`),
      { params: Promise.resolve({ id: 'group-preview', path: [bundle.manifest.geometryManifestHash, 'fonts', 'BuiltIn.otf'] }) },
    );
    assert.equal(response.status, 200);
    routeTimings.push(performance.now() - started);
  }
  routeTimings.sort((left, right) => left - right);
  const routeP95 = routeTimings[Math.floor(routeTimings.length * 0.95) - 1]!;
  console.log(`group layout resource: avg ${(routeTimings.reduce((sum, value) => sum + value, 0) / routeTimings.length).toFixed(3)}ms, p95 ${routeP95.toFixed(3)}ms over 20 reads`);

  // The preview uses the verified manifest hashes, but never leaks user fonts into the shared route.
  const previewResources = packagingPreviewResources(savedConfig, groupUrl);
  assert.equal(previewResources.previewWoff2('fonts/BuiltIn.otf')?.sha256, woff2Hash);
  const previewInput = {
    config: savedConfig,
    vars: { title: '标题', subtitle: '副标题', point1: '卖点', point2: '', point3: '', accent1: '', accent2: '', accent3: '' },
    totalSec: 6,
    coverSec: 20 / 24,
    resourceUrl: groupUrl,
    edit: true,
  };
  const html = packagingPreviewHtml(previewInput);
  assert.match(html, new RegExp(`/api/packaging/shared-assets/${woff2Hash}/fonts/BuiltIn\\.woff2`));
  assert.match(html, new RegExp(`/api/packaging/shared-assets/${fontHash}/fonts/BuiltIn\\.otf`));
  assert.match(html, new RegExp(`/api/packaging/shared-assets/${gsapHash}/templates/overlay-poster/gsap\\.min\\.js`));
  assert.match(html, new RegExp(`/api/packaging/shared-assets/${replayHash}/auto-layout/replay\\.js`));
  assert.match(html, new RegExp(`/api/packaging/shared-assets/${stickerThumbHash}/stickers/thumbs/comic/highlight\\.webp`));
  assert.doesNotMatch(html, new RegExp(`/api/packaging/shared-assets/${stickerHash}/stickers/comic/highlight\\.png`),
    'preview must use the thumbnail, not the full-size sticker PNG');
  const previewStickerAsset = await sharedRead(stickerThumbHash, ['stickers', 'thumbs', 'comic', 'highlight.webp']);
  assert.equal(previewStickerAsset.status, 200);
  assert.deepEqual(Buffer.from(await previewStickerAsset.arrayBuffer()), stickerThumbBytes);
  const liveSticker = path.join(packagingDir, 'stickers/comic/highlight.png');
  const liveThumbnail = path.join(packagingDir, 'stickers/thumbs/comic/highlight.webp');
  write(liveSticker, 'replacement sticker');
  write(liveThumbnail, 'replacement thumbnail');
  const historicalHtml = packagingPreviewHtml(previewInput);
  assert.doesNotMatch(historicalHtml, /shared-assets\/[a-f0-9]{64}\/stickers\//);
  const frozenSticker = await groupResourceRoute.GET(
    new Request(`${groupUrl}/${bundle.manifest.geometryManifestHash}/stickers/comic/highlight.png`),
    { params: Promise.resolve({ id: 'group-preview', path: [bundle.manifest.geometryManifestHash, 'stickers', 'comic', 'highlight.png'] }) },
  );
  assert.equal(frozenSticker.status, 200);
  assert.deepEqual(Buffer.from(await frozenSticker.arrayBuffer()), stickerBytes);
  write(liveSticker, stickerBytes);
  write(liveThumbnail, stickerThumbBytes);
  assert.match(html, /fonts\/user\/user-point-test\.ttf/);
  assert.doesNotMatch(html, /api\/packaging\/shared-assets\/[a-f0-9]{64}\/fonts\/user\//);
  assert.doesNotMatch(html, /url\("fonts\/BuiltIn\.otf"\)/);
  const sharedBase = `/api/packaging/shared-assets/${baseArtworkHash}/${baseArtwork}`;
  assert.ok(html.includes(`url("${sharedBase}")`));
  assert.ok(html.includes(`src='${sharedBase}'`));
  const handSource = `src="data:image/png;base64,${handArtworkBytes.toString('base64')}"`;
  assert.ok(html.includes(handSource));
  assert.ok(rewritePackagingPreviewResources(indexHtml, previewResources).includes(handSource),
    'the single-edit GET preview also uses this resource rewrite');
  assert.equal(bundle.manifest.files[baseArtwork], baseArtworkHash);
  assert.deepEqual(previewResources.readAsset(baseArtwork), baseArtworkBytes);
  assert.deepEqual(previewResources.readAsset('templates/overlay-poster/index.html'), Buffer.from(indexHtml));

  const journalNotes = ['note-s.png', 'note-m.png', 'note-l.png'];
  for (const [template, art] of [
    ['overlay-poster', ['base-gray.png', 'frame.png', 'frame-gray.png']],
    ['overlay-journal', ['bg-mask.png', 'cover-frame.png', ...journalNotes]],
    ['overlay-variety', ['bg.png']],
  ] as const) {
    const relative = `templates/${template}`;
    const paths = new Map<string, string>();
    for (const file of art) {
      const asset = `${relative}/assets/${file}`;
      const bytes = fs.readFileSync(path.join(repoRoot, 'packaging', asset));
      write(path.join(packagingDir, asset), bytes);
      const hash = sha256(bytes);
      const response = await sharedRead(hash, asset.split('/'));
      assert.equal(response.status, 200, asset);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
      paths.set(asset, `/api/packaging/shared-assets/${hash}/${asset}`);
    }
    const shippedHtml = fs.readFileSync(path.join(repoRoot, 'packaging', relative, 'index.html'), 'utf8');
    const rewritten = rewritePackagingPreviewResources(shippedHtml, {
      ...previewResources,
      templateDir: path.join(packagingDir, relative),
      sharedAssetUrl: (asset) => paths.get(asset) ?? null,
    });
    for (const url of paths.values()) assert.ok(rewritten.includes(url), url);
  }

  const replacement = Buffer.from('local replacement for a built-in bottom layer');
  write(path.join(packagingDir, baseArtwork), replacement);
  write(path.join(packagingDir, handArtwork), replacement);
  assert.equal((await sharedRead(baseArtworkHash, baseArtworkPath)).status, 404);
  assert.equal((await sharedRead(sha256(replacement), baseArtworkPath)).status, 404);
  assert.ok(rewritePackagingPreviewResources(indexHtml, previewResources).includes('url("assets/base.png")'));
  const modifiedBundle = await materializePackagingLayoutBundle({ config: baseConfig, outputWidth: 1080, outputHeight: 1440 });
  const modifiedResources = packagingPreviewResources({ ...savedConfig,
    layoutResolution: { ...resolution, geometryManifestHash: modifiedBundle.manifest.geometryManifestHash },
  }, groupUrl);
  assert.equal(modifiedResources.sharedAssetUrl(baseArtwork), null, 'matching a frozen replacement is insufficient');
  assert.deepEqual(modifiedResources.readAsset(baseArtwork), replacement);
  assert.ok(packagingPreviewHtml({ ...previewInput, config: { ...savedConfig,
    layoutResolution: { ...resolution, geometryManifestHash: modifiedBundle.manifest.geometryManifestHash },
  } }).includes('src="assets/hand.png"'), 'a different frozen hand remains a group resource');
  write(path.join(packagingDir, baseArtwork), baseArtworkBytes);
  write(path.join(packagingDir, handArtwork), handArtworkBytes);

  // Resolved current preset/content must not POST revalidate again; stale or mismatched stays pending.
  assert.equal(packagingLayoutNeedsRevalidation({
    enabled: true,
    template: 'overlay-poster',
    varsOverrides: {},
    layoutRuntimeBundleVersion: 2,
    layoutResolution: resolution,
  }, { width: 1080, height: 1440 }, resolution.inputHash), false);
  assert.equal(packagingLayoutNeedsRevalidation({
    enabled: true,
    template: 'overlay-poster',
    varsOverrides: {},
    layoutRuntimeBundleVersion: 2,
    layoutResolution: { ...resolution, status: 'stale' },
  }, { width: 1080, height: 1440 }, resolution.inputHash), true);
  assert.equal(packagingLayoutNeedsRevalidation({
    enabled: true,
    template: 'overlay-poster',
    varsOverrides: {},
    layoutRuntimeBundleVersion: 2,
    layoutResolution: resolution,
  }, { width: 1920, height: 1080 }, resolution.inputHash), true);
  assert.equal(packagingLayoutNeedsRevalidation({
    enabled: true,
    template: 'overlay-poster',
    varsOverrides: {},
    layoutRuntimeBundleVersion: 2,
    layoutResolution: resolution,
  }, { width: 1080, height: 1440 }, 'b'.repeat(64)), true,
  'a changed current layout input hash must revalidate even when resolution status is resolved');
  const previewStepSource = fs.readFileSync(path.join(repoRoot, 'components/mixcut/PreviewStep.tsx'), 'utf8');
  assert.match(previewStepSource, /packagingLayoutNeedsRevalidation\(expectedPackaging, presetSize, selected\.layoutInputHash/,
    'PreviewStep must pass the current variant layout input hash into the skip decision');

  // Team mode: a valid session is required; successful shared responses are session-scoped immutable.
  Object.assign(process.env, {
    CREATIVE_STUDIO_DEPLOYMENT_MODE: 'server',
    CREATIVE_STUDIO_PORT: '3300',
    CREATIVE_STUDIO_DEPLOYMENT_ID: 'deployment-packaging-preview-performance',
    CREATIVE_STUDIO_TRUSTED_ORIGIN: 'https://studio.example.test',
  });
  const { ensureServerDeploymentMarker } = await import('../lib/team-service/config.ts');
  const { checkTeamServiceReadiness } = await import('../lib/team-service/readiness.ts');
  const { schemaUpgradeRuntimePaths } = await import('../lib/schema-upgrade/runtime.ts');
  const { initializeFirstAdministrator } = await import('../lib/team-service/auth/local-admin.ts');
  const { createTeamAuthService, BoundedKdfScheduler } = await import('../lib/team-service/auth/service.ts');
  const { setTeamAuthServiceForTests } = await import('../lib/team-service/auth/runtime.ts');
  clearTeamAuthForCleanup = () => setTeamAuthServiceForTests(null);
  const { issueCsrfToken, sessionCookie } = await import('../lib/team-service/auth/request.ts');
  const { registerRootScope, registerInheritedScope } = await import('../lib/team-service/resource-scopes.ts');
  ensureServerDeploymentMarker({
    mode: 'server',
    dataRoot: root,
    hostname: '127.0.0.1',
    port: 3300,
    deploymentId: 'deployment-packaging-preview-performance',
    trustedOrigin: 'https://studio.example.test',
  });
  const readiness = await checkTeamServiceReadiness({ db, ...schemaUpgradeRuntimePaths(root) });
  assert.equal(readiness.available, true, JSON.stringify(readiness));
  const kdf = new BoundedKdfScheduler({ maxConcurrent: 1, maxQueue: 4 });
  const passwordParams = { N: 1024, r: 8, p: 1 };
  const initialized = await initializeFirstAdministrator({
    db, employeeId: '0000', displayName: '管理员', kdf, passwordParams,
  });
  const service = createTeamAuthService({ db, kdf, passwordParams });
  setTeamAuthServiceForTests(service);
  const testPassword = ['packaging', 'preview', 'performance', 'password'].join('-');
  const login = await service.login({ employeeId: '0000', password: initialized.credential });
  await service.changeOwnPassword(login.principal, initialized.credential, testPassword);
  const authenticated = await service.login({ employeeId: '0000', password: testPassword });
  const cookie = sessionCookie(authenticated.token).split(';', 1)[0];

  const anonymous = await sharedRead(fontHash, ['fonts', 'BuiltIn.otf']);
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get('Cache-Control'), 'no-store');
  const team = await sharedRead(fontHash, ['fonts', 'BuiltIn.otf'], { Cookie: cookie });
  assert.equal(team.status, 200);
  assert.equal(team.headers.get('Cache-Control'), 'private, max-age=31536000, immutable');
  assert.match(team.headers.get('Vary') ?? '', /Cookie/i);
  const conditional = await sharedRead(fontHash, ['fonts', 'BuiltIn.otf'], {
    Cookie: cookie,
    'If-None-Match': team.headers.get('ETag')!,
  });
  assert.equal(conditional.status, 304);
  const invalidTeamHash = await sharedRead('f'.repeat(64), ['fonts', 'BuiltIn.otf'], { Cookie: cookie });
  assert.equal(invalidTeamHash.status, 404);
  assert.equal(invalidTeamHash.headers.get('Cache-Control'), 'no-store');
  const anonymousArtwork = await sharedRead(baseArtworkHash, baseArtworkPath, { 'If-None-Match': `"${baseArtworkHash}"` });
  assert.equal(anonymousArtwork.status, 401);
  assert.equal(anonymousArtwork.headers.get('Cache-Control'), 'no-store');
  const teamArtwork = await sharedRead(baseArtworkHash, baseArtworkPath, { Cookie: cookie });
  assert.equal(teamArtwork.status, 200);
  assert.equal(teamArtwork.headers.get('Cache-Control'), 'private, max-age=31536000, immutable');
  assert.match(teamArtwork.headers.get('Vary') ?? '', /Cookie/i);

  registerRootScope(db, {
    resourceType: 'project',
    resourceId: 'project-preview',
    ownerUserId: authenticated.principal.userId,
  });
  registerInheritedScope(db, {
    resourceType: 'shot_set',
    resourceId: 'shot-set-preview',
    parent: { resourceType: 'project', resourceId: 'project-preview' },
  });
  registerInheritedScope(db, {
    resourceType: 'final_group',
    resourceId: 'group-preview',
    parent: { resourceType: 'shot_set', resourceId: 'shot-set-preview' },
  });
  const teamGroup = await groupResourceRoute.GET(
    new Request(`${groupUrl}/${bundle.manifest.geometryManifestHash}/fonts/BuiltIn.otf`, {
      headers: { Cookie: cookie },
    }),
    { params: Promise.resolve({ id: 'group-preview', path: [bundle.manifest.geometryManifestHash, 'fonts', 'BuiltIn.otf'] }) },
  );
  assert.equal(teamGroup.status, 200);
  assert.equal(teamGroup.headers.get('Cache-Control'), 'private, no-cache');
  assert.match(teamGroup.headers.get('Vary') ?? '', /Cookie/i);

  // A missing LLM receipt must not hide a resolved packaging layer or prevent render admission.
  const { checkExecutionReadiness } = await import('../lib/media-core/execution/readiness.ts');
  const { createExecutionFacade } = await import('../lib/media-core/execution/operations.ts');
  const { createExecutionJournal } = await import('../lib/media-core/execution/journal.ts');
  const { upsertExecutionPool, updateActorPolicy } = await import('../lib/media-core/execution/pools.ts');
  const { registerExecutionInstance } = await import('../lib/media-core/execution/schema.ts');
  const { setExecutionModuleRuntime, clearExecutionModuleRuntime } = await import('../lib/media-core/execution/module-runtime.ts');
  const { createTeamAccessContext } = await import('../lib/team-service/resource-scopes.ts');
  const { runWithAccessContext } = await import('../lib/media-core/access-context.ts');
  const { getFinalEditWorkspace } = await import('../lib/final-edit/runtime.ts');
  const { getAvailableProviders } = await import('../lib/script-providers/index.ts');
  const packagingPreviewRoute = await import('../app/api/final-edit-groups/[id]/packaging-preview/route.ts');
  const packagingLayoutRoute = await import('../app/api/final-edit-groups/[id]/packaging-layout/route.ts');
  assert.equal((await checkExecutionReadiness({ db, ...schemaUpgradeRuntimePaths(root) })).available, true);
  const identity = { instanceId: 'preview-llm', fence: 1, deploymentId: 'preview-llm' };
  registerExecutionInstance(db, identity);
  const execution = createExecutionFacade({
    db, deploymentId: identity.deploymentId,
    journal: createExecutionJournal({ deploymentId: identity.deploymentId, directory: path.join(root, 'preview-llm-journal') }),
    actorAllowed: () => true, scopeAllowed: () => true, maintenance: () => false,
  });
  await execution.lifecycle.start({ ...identity, signal: new AbortController().signal });
  upsertExecutionPool(db, { poolKey: 'llm:remote', kind: 'remote', capacity: 1, enabled: true, mappingSnapshot: { providerId: 'qwen' }, expectedVersion: 0 });
  updateActorPolicy(db, { actorId: authenticated.principal.userId, monthlyLimitMinor: null, personalConcurrency: 1, paused: false, expectedVersion: 0 });
  getAvailableProviders();
  db.prepare(`UPDATE script_providers SET type='openai-compatible', apiStyle='openai-compatible', baseUrl='https://provider.test/v1',
    apiKey='fixture-key', model='fixture-model', enabled=1, executionScope='external' WHERE id='qwen'`).run();
  const variantId = 'variant-preview';
  const overlayBundleId = 'overlay-preview';
  const coverPath = path.join(root, 'storage/cover.png');
  write(coverPath, baseArtworkBytes);
  db.prepare(`INSERT INTO image_assets (id, projectId, role, filename, path) VALUES ('cover-preview', 'project-preview', 'output', 'cover.png', ?)`).run(coverPath);
  db.prepare(`INSERT INTO shots (id, shotSetId, indexNum, sourceImageId, latestGeneratedImageId)
    VALUES ('shot-preview', 'shot-set-preview', 1, 'cover-preview', 'cover-preview')`).run();
  db.prepare(`INSERT INTO final_edit_variants (id, groupId, indexNum, outputPreset, timelineJson, bgmJson, coverJson, createdAt, updatedAt)
    VALUES (?, 'group-preview', 1, '3x4', ?, '{}', '{"coverKey":"image:cover-preview"}', datetime('now'), datetime('now'))`)
    .run(variantId, JSON.stringify({ fps: 24, introFrames: 20, bodyFrames: 144, clips: [] }));
  registerInheritedScope(db, {
    resourceType: 'final_variant', resourceId: variantId, parent: { resourceType: 'final_group', resourceId: 'group-preview' },
  });
  db.prepare(`INSERT INTO final_edit_overlay_bundles (id, groupId, outputPreset, groupRevision, specHash, manifestJson, relativeDir, status, createdAt)
    VALUES (?, 'group-preview', '3x4', 0, 'fixture-overlay', '{}', 'text-overlays', 'ready', datetime('now'))`).run(overlayBundleId);
  const access = createTeamAccessContext({ db, principal: authenticated.principal });
  const workspace = getFinalEditWorkspace();
  const configWithoutPoints = { ...baseConfig, pointCues: undefined, varsOverrides: { title: '包装主标题', subtitle: '包装副标题' } };
  db.prepare(`UPDATE final_edit_groups SET packagingJson=?, editedNarrationText='口播内容使用待核对的提取调用', analysisProviderId='qwen',
    narrationAudioPath='narration.wav', narrationDurationUs=6000000 WHERE id='group-preview'`).run(JSON.stringify(configWithoutPoints));
  const savePackaging = db.prepare(`UPDATE final_edit_groups SET packagingJson=? WHERE id='group-preview'`);
  const currentLayoutHash = () => runWithAccessContext(access, () => workspace.load('group-preview')).variants[0].layoutInputHash;
  const configWithResolvedLayout = { ...configWithoutPoints, layoutResolution: { ...resolution, inputHash: currentLayoutHash() } };
  savePackaging.run(JSON.stringify(configWithResolvedLayout));
  const loadPreview = (query: string) => packagingPreviewRoute.GET(
    new Request(`https://studio.example.test/api/final-edit-groups/group-preview/packaging-preview?variantId=${variantId}&${query}`, { headers: { Cookie: cookie } }),
    { params: Promise.resolve({ id: 'group-preview' }) },
  );
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (input) => {
    assert.equal(String(input), 'https://provider.test/v1/chat/completions');
    calls += 1;
    throw new Error('simulated connection loss before terminal response');
  };
  setExecutionModuleRuntime({ ...identity, facade: execution.facade });
  try {
    const metadataResponse = await loadPreview('metadata=1');
    assert.equal(db.prepare("SELECT status FROM execution_operations WHERE taskId='group-preview' AND step='extract:1'").pluck().get(), 'unknown');
    assert.equal(metadataResponse.status, 200, 'a missing LLM receipt must not fail packaging metadata');
    const metadata = await metadataResponse.json();
    assert.equal(metadata.pointCuesUnavailable, true);
    assert.deepEqual(metadata.timeline.pointCues, []);
    assert.deepEqual(metadata.stickers, [sticker]);
    const overlay = await (await loadPreview('format=html&sync=1&edit=1')).text();
    assert.doesNotMatch(overlay, /data-packaging-layout-pending/);
    assert.match(overlay, /包装主标题/);
    assert.match(overlay, /s_preview/);

    const render = await runWithAccessContext(access, () => workspace.enqueueRender({ groupId: 'group-preview', variantId,
      expectedGroupRevision: 0, expectedVariantRevision: 0, overlayBundleId }));
    const snapshot = JSON.parse(db.prepare('SELECT inputSnapshotJson FROM final_edit_jobs WHERE id=?').pluck().get(render.id) as string);
    assert.equal(render.status, 'queued');
    assert.equal(snapshot.packaging.varsOverrides.title, '包装主标题');
    assert.deepEqual(snapshot.packaging.pointCues, []);
    assert.deepEqual(snapshot.packaging.stickers, [sticker]);
    assert.equal(snapshot.packaging.layoutResolution.geometryManifestHash, resolution.geometryManifestHash);
    const csrf = issueCsrfToken();
    const reextract = await packagingLayoutRoute.POST(
      new Request('https://studio.example.test/api/final-edit-groups/group-preview/packaging-layout', {
        method: 'POST', headers: { Cookie: `${cookie}; ${csrf.cookie.split(';', 1)[0]}`, Origin: 'https://studio.example.test',
          'Content-Type': 'application/json', 'x-csrf-token': csrf.token },
        body: JSON.stringify({ operation: 'reextract-points', expectedRevision: 0, expectedPackaging: configWithResolvedLayout, variantId }),
      }),
      { params: Promise.resolve({ id: 'group-preview' }) },
    );
    assert.equal(reextract.status, 409, await reextract.clone().text());
    assert.equal((await reextract.json()).error, 'packaging_points_unavailable');
    assert.equal(calls, 1, 'preview, export and re-extraction must reuse the unknown operation without re-submitting');
    assert.equal(db.prepare("SELECT packagingJson FROM final_edit_groups WHERE id='group-preview'").pluck().get(), JSON.stringify(configWithResolvedLayout),
      'fallback must leave packaging data and cue freshness unchanged');

    const configWithSavedPoints = { ...configWithResolvedLayout, pointCues: baseConfig.pointCues };
    savePackaging.run(JSON.stringify(configWithSavedPoints));
    configWithSavedPoints.layoutResolution = { ...resolution, inputHash: currentLayoutHash() };
    savePackaging.run(JSON.stringify(configWithSavedPoints));
    const savedPoints = await (await loadPreview('metadata=1')).json();
    assert.deepEqual(savedPoints.timeline.pointCues, baseConfig.pointCues, 'keep saved points while their refresh is pending');
    assert.match(await (await loadPreview('format=html&sync=1&edit=1')).text(), /舒适耐用/);

    savePackaging.run(JSON.stringify({ ...configWithSavedPoints, layoutResolution: { ...configWithSavedPoints.layoutResolution, status: 'stale' } }));
    assert.match(await (await loadPreview('format=html&sync=1&edit=1')).text(), /data-packaging-layout-pending/,
      'a stale geometry resolution still requires layout recomputation');
  } finally {
    globalThis.fetch = originalFetch;
    clearExecutionModuleRuntime();
    execution.closeNewWork();
  }

  // The batch equivalent is a single current-version arrangement read behind the same batch route authorization.
  const batchRouteSource = fs.readFileSync(
    path.join(repoRoot, 'app/api/batch-production/batches/[id]/outputs/[planId]/packaging-layout-resources/[...path]/route.ts'),
    'utf8',
  );
  assert.doesNotMatch(batchRouteSource, /getBatchOutputArrangementView/);
  assert.match(batchRouteSource, /currentVersionId/);
  assert.match(batchRouteSource, /withTeamRoute\('\/api\/batch-production\/batches\/\[id\]\/outputs\/\[planId\]\/packaging-layout-resources/);

  // Large shipped fonts have full-glyph WOFF2 companions and an auditable manifest.
  const previewFontManifestPath = path.join(repoRoot, 'packaging/fonts/preview-woff2.json');
  assert.ok(fs.existsSync(previewFontManifestPath), 'preview WOFF2 manifest must ship with the fonts');
  const previewFontManifest = JSON.parse(fs.readFileSync(previewFontManifestPath, 'utf8')) as {
    schemaVersion: number;
    fonts: Array<{
      source: string;
      woff2: string;
      sourceSha256: string;
      woff2Sha256: string;
      glyphCount: number;
      codePointCount: number;
    }>;
  };
  assert.equal(previewFontManifest.schemaVersion, 1);
  assert.deepEqual(previewFontManifest.fonts.map((entry) => entry.source).sort(), [
    'FZLTKHJW.TTF',
    'FZY4JW.TTF',
    'FZZDHJW.TTF',
    'NotoSansCJKsc-Black.otf',
    'SourceHanSerifCN-Bold.otf',
    'SourceHanSerifCN-Regular.otf',
  ]);
  for (const entry of previewFontManifest.fonts) {
    const source = fs.readFileSync(path.join(repoRoot, 'packaging/fonts', entry.source));
    const woff2 = fs.readFileSync(path.join(repoRoot, 'packaging/fonts', entry.woff2));
    assert.equal(sha256(source), entry.sourceSha256, `${entry.source} source hash`);
    assert.equal(sha256(woff2), entry.woff2Sha256, `${entry.woff2} hash`);
    assert.ok(entry.glyphCount > 0 && entry.codePointCount > 0, `${entry.source} full glyph audit`);
    assert.ok(woff2.length < source.length, `${entry.woff2} must reduce preview bytes`);
  }

  console.log('PASS: shared packaging assets, preview rewriting, conditional group resources, zero workspace.load and WOFF2 assets');
} finally {
  clearTeamAuthForCleanup?.();
  closeDbForCleanup?.();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  process.env = previousEnv;
}
