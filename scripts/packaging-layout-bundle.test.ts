// node scripts/packaging-layout-bundle.test.ts — 缓存身份、原地修改与受控冻结预览回归。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PackagingLayoutResolution } from '../lib/media-core/packaging-auto-layout.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'layout-bundle-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
const packaging = path.join(root, 'live');
process.env.CREATIVE_STUDIO_PACKAGING_DIR = packaging;
function write(file: string, value: string) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value); }
const chrome = `runtime/chrome-headless-shell/${process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell'}`;
for (const file of [chrome, 'runtime/chrome-headless-shell/resources.pak', 'package-video.mjs', 'win-hide-spawn.cjs',
  'layout-service.mjs', 'auto-layout/runtime.js', 'auto-layout/replay.js', 'stickers/runtime.js', 'fonts/shared.ttf']) write(path.join(packaging, file), `original:${file}`);
write(path.join(packaging, 'node_modules/hyperframes/package.json'), '{"version":"0.8.134"}');
write(path.join(packaging, 'node_modules/hyperframes/bin/hyperframes.mjs'), 'original engine');
write(path.join(packaging, 'stickers/catalog.json'), '{"assets":[]}');
write(path.join(packaging, 'templates/overlay-poster/index.html'), '<html><head></head><body></body></html>');
write(path.join(root, 'storage/packaging/fonts/user-point-test.ttf'), 'original font');
const {
  materializePackagingLayoutBundle,
  assertPackagingLayoutExportReady,
  packagingLayoutDependenciesRoot,
  packagingLayoutEngineExecutable,
} = await import('../lib/media-core/packaging-layout-manifest.ts');
const { packagingPreviewHtml } = await import('../lib/media-core/packaging-preview.ts');
const { runWithAccessContext, createLocalAccessContext } = await import('../lib/media-core/access-context.ts');
const { optimisticPreviewFontCss, packagingPreviewAssetResponse, packagingPreviewResources } = await import('../lib/media-core/packaging-preview-resources.ts');
const config = { enabled: true, template: 'overlay-poster' as const, varsOverrides: {}, layoutRuntimeBundleVersion: 2,
  pointFont: { family: 'Test font', file: 'user-point-test.ttf' } };
try {
  // 冻结资源包期间源文件被原地修改时，不得发布半成品。
  const originalReadStream = fs.createReadStream;
  let mutated = false;
  const replaySource = path.resolve(packaging, 'auto-layout/replay.js');
  fs.createReadStream = (file, options) => {
    const stream = originalReadStream(file, options);
    if (!mutated && path.resolve(String(file)) === replaySource) {
      stream.once('end', () => { mutated = true; write(replaySource, 'updated-after-first-digest'); });
    }
    return stream;
  };
  try {
    await assert.rejects(() => materializePackagingLayoutBundle({ config, outputWidth: 1080, outputHeight: 1440 }), /已变化或缺失/);
    assert.equal(mutated, true);
    assert.deepEqual(fs.readdirSync(path.join(root, 'storage/packaging/layout-bundles')), [], '来源在冻结期间改变时不能发布半成品');
  } finally {
    fs.createReadStream = originalReadStream;
    write(replaySource, 'original:auto-layout/replay.js');
  }

  const first = await materializePackagingLayoutBundle({ config, outputWidth: 1080, outputHeight: 1440 });
  assert.equal(fs.existsSync(path.join(root, 'storage/packaging/layout-engines')), false, '轻量引擎复用只读运行时，不再复制整套 Chromium/node_modules');
  assert.equal(packagingLayoutEngineExecutable(first.manifest), path.join(packaging, chrome));
  assert.equal(packagingLayoutDependenciesRoot(first.manifest), packaging);
  assert.equal(first.manifest.files['fonts/shared.ttf'], createHash('sha256').update('original:fonts/shared.ttf').digest('hex'));
  write(path.join(packaging, 'fonts/shared.woff2'), 'preview companion');
  write(path.join(packaging, 'fonts/preview-woff2.json'), '{"schemaVersion":1,"fonts":[]}');
  const withPreviewFonts = await materializePackagingLayoutBundle({ config, outputWidth: 1080, outputHeight: 1440 });
  assert.equal(withPreviewFonts.manifest.geometryManifestHash, first.manifest.geometryManifestHash,
    'preview-only WOFF2 companions must not alter frozen/export bundle identity');
  assert.equal(withPreviewFonts.manifest.files['fonts/shared.woff2'], undefined);
  assert.equal(withPreviewFonts.manifest.files['fonts/preview-woff2.json'], undefined);

  const tall = await materializePackagingLayoutBundle({ config, outputWidth: 1080, outputHeight: 1920 });
  assert.notEqual(first.manifest.geometryManifestHash, tall.manifest.geometryManifestHash, '同资源不同画幅不得复用清单');
  const resolution = (bundle: typeof first): PackagingLayoutResolution => ({ schemaVersion: 1, status: 'resolved', inputHash: 'a'.repeat(64),
    runtimeBundleVersion: 2, geometryManifestHash: bundle.manifest.geometryManifestHash, outputWidth: bundle.manifest.outputWidth,
    outputHeight: bundle.manifest.outputHeight, elements: {}, validation: { frameCount: 24, digest: 'test' } });
  for (const bundle of [first, tall]) assert.ok(await assertPackagingLayoutExportReady({ ...config, layoutResolution: resolution(bundle) }, bundle.manifest.outputWidth, bundle.manifest.outputHeight));

  const saved = { ...config, layoutResolution: resolution(first) };
  await assert.rejects(() => assertPackagingLayoutExportReady({ ...saved, layoutRuntimeBundleVersion: 3 }, 1080, 1440), /不支持/);
  assert.throws(() => packagingPreviewHtml({ config: { ...saved, layoutRuntimeBundleVersion: 3 },
    vars: { title: '', subtitle: '', point1: '', point2: '', point3: '', accent1: '', accent2: '', accent3: '' }, totalSec: 3, coverSec: 20 / 24 }), /不支持/);

  const hash = saved.layoutResolution.geometryManifestHash;
  const fontScope = '/api/final-edit-groups/authorized/packaging-layout-resources';
  const pendingFont = { ...config, layoutResolution: undefined };
  const currentFont = ['current-font', 'user-point-test.ttf'];
  assert.throws(() => packagingPreviewAssetResponse(pendingFont, currentFont, fontScope), '仅团队版需要临时授权地址');
  await runWithAccessContext({
    ...createLocalAccessContext(), kind: 'team', actor: { userId: 'tester', role: 'employee' },
  }, async () => {
    assert.ok(optimisticPreviewFontCss(pendingFont, fontScope).includes(fontScope + '/current-font/user-point-test.ttf'));
    assert.ok(optimisticPreviewFontCss(saved, fontScope).includes(fontScope + '/' + hash + '/fonts/user/user-point-test.ttf'));
    const current = packagingPreviewAssetResponse(pendingFont, currentFont, fontScope);
    assert.equal(await current.text(), 'original font');
    assert.equal(current.headers.get('cache-control'), 'private, no-cache');
    const conditional = new Request('https://studio.example.test/font', { headers: { 'If-None-Match': current.headers.get('ETag')! } });
    assert.equal(packagingPreviewAssetResponse(pendingFont, currentFont, fontScope, conditional).status, 304);
    assert.throws(() => packagingPreviewAssetResponse({ ...pendingFont, pointFont: undefined }, currentFont, fontScope, conditional));
    assert.throws(() => packagingPreviewAssetResponse(pendingFont, ['current-font', '../user-point-test.ttf'], fontScope));
    assert.throws(() => packagingPreviewAssetResponse(pendingFont, currentFont, '/another/resources'));
  });
  // 浏览器运行日志不会改变引擎身份。
  for (const name of ['debug.log', 'chrome_debug.log']) write(path.join(packaging, 'runtime/chrome-headless-shell', name), 'live log');
  const withLogs = await materializePackagingLayoutBundle({ config, outputWidth: 1080, outputHeight: 1440 });
  assert.equal(withLogs.manifest.geometryManifestHash, hash, '运行日志不能使同一资源产生新布局身份');

  // 模板、脚本与用户字体仍保持冻结快照，原地修改来源不影响已保存的布局。
  write(path.join(packaging, 'templates/overlay-poster/index.html'), 'changed template');
  write(path.join(packaging, 'auto-layout/replay.js'), 'changed replay');
  write(path.join(root, 'storage/packaging/fonts/user-point-test.ttf'), 'changed font');
  assert.ok(await assertPackagingLayoutExportReady(saved, 1080, 1440));
  const vars = { title: '', subtitle: '', point1: '', point2: '', point3: '', accent1: '', accent2: '', accent3: '' };
  const html = packagingPreviewHtml({ config: saved, vars, totalSec: 3, coverSec: 20 / 24, resourceUrl: '/authorized/resources' });
  assert.match(html, new RegExp(`/authorized/resources/${hash}/`));
  assert.ok(!html.includes('changed template'));
  assert.match(html, /fonts\/user\/user-point-test.ttf/);
  assert.equal(await packagingPreviewAssetResponse(saved, [hash, 'fonts', 'user', 'user-point-test.ttf']).text(), 'original font');
  assert.equal(await packagingPreviewAssetResponse(saved, [hash, 'auto-layout', 'replay.js']).text(), 'original:auto-layout/replay.js');
  for (const segments of [[tall.manifest.geometryManifestHash, 'fonts', 'shared.ttf'], [hash, '..', 'manifest.json'], [hash, 'manifest.json'], [hash, 'layout-service.mjs']]) {
    assert.throws(() => packagingPreviewAssetResponse(saved, segments));
  }

  const updated = await materializePackagingLayoutBundle({ config, outputWidth: 1080, outputHeight: 1440 });
  assert.notEqual(updated.manifest.geometryManifestHash, hash, '模板、脚本或字体变化必须产生新快照');
  const current = { ...config, layoutResolution: resolution(updated) };
  packagingPreviewResources(saved, '/metadata-only/resources');
  assert.throws(() => packagingPreviewAssetResponse(current, [hash, 'auto-layout', 'replay.js'], '/metadata-only/resources'),
    /不存在/, '仅解析 JSON 预览的资源路径不能登记旧文档授权');
  assert.equal(await packagingPreviewAssetResponse(current, [hash, 'auto-layout', 'replay.js'], '/authorized/resources').text(),
    'original:auto-layout/replay.js', '配置切换后，已发出的同一成片文档必须能加载其原冻结资源');
  assert.equal(await packagingPreviewAssetResponse(current, [hash, 'fonts', 'user', 'user-point-test.ttf'], '/authorized/resources').text(),
    'original font', '已发出文档的字体也必须保持同源快照');
  assert.throws(() => packagingPreviewAssetResponse(current, [hash, 'auto-layout', 'replay.js'], '/another-film/resources'),
    /不存在/, '其他成片不能使用本成片的预览授权');
  assert.throws(() => packagingPreviewAssetResponse(current, [tall.manifest.geometryManifestHash, 'fonts', 'shared.ttf'], '/authorized/resources'),
    /不存在/, '存在于磁盘但未向该成片发出文档的旧快照不能访问');

  // 引擎版本变化或浏览器缺失仍必须拦截。
  write(path.join(packaging, 'node_modules/hyperframes/package.json'), '{"version":"0.9.0"}');
  await assert.rejects(() => assertPackagingLayoutExportReady(saved, 1080, 1440), /版本与当前任务不匹配/);
  write(path.join(packaging, 'node_modules/hyperframes/package.json'), '{"version":"0.8.134"}');
  const chromeAbs = path.join(packaging, chrome);
  const chromeBackup = fs.readFileSync(chromeAbs);
  const runtimePath = path.join(packaging, 'film-runtime.json');
  write(runtimePath, '{"chromeBuildId":"another-build"}');
  await assert.rejects(() => assertPackagingLayoutExportReady(saved, 1080, 1440), /版本与当前任务不匹配/);
  fs.unlinkSync(runtimePath);
  fs.unlinkSync(chromeAbs);
  await assert.rejects(() => assertPackagingLayoutExportReady(saved, 1080, 1440), /浏览器已缺失/);
  write(chromeAbs, chromeBackup.toString());

  // 冻结资源包本身被篡改仍必须被逐项哈希拦截。
  write(path.join(first.bundleDir, 'auto-layout/replay.js'), 'tampered frozen');
  assert.throws(() => packagingPreviewAssetResponse(saved, [hash, 'auto-layout', 'replay.js']), /已变化/);
  assert.throws(() => packagingPreviewAssetResponse(current, [hash, 'auto-layout', 'replay.js'], '/authorized/resources'),
    /已变化/, '历史预览授权也必须重验每一份资源的摘要');
  await assert.rejects(() => assertPackagingLayoutExportReady(saved, 1080, 1440), /已变化/);
  console.log('布局冻结回归通过：多画幅、模板/字体冻结、轻量引擎版本门禁及路径边界。');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
