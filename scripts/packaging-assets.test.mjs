import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncPackagingAssets } from './sync-packaging-assets.mjs';
import { CLASSIC_BUILDERS, OVERLAY_BUILDERS, builderHashes } from '../lib/film-render/builder-hashes.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'packaging-assets-'));
const out = path.join(root, 'standalone');
const chrome = 'runtime/chrome-headless-shell/' + (process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell');
const cli = 'node_modules/hyperframes/bin/hyperframes.mjs';
try {
  for (const name of ['package.json', 'package-lock.json', 'film-runtime.json', 'package-video.mjs', 'layout-service.mjs', 'auto-layout/runtime.js', 'auto-layout/replay.js', 'win-hide-spawn.cjs', 'templates/overlay-poster/index.html', 'stickers/catalog.json', 'stickers/runtime.js', 'stickers/show/recommend.png', 'fonts/a.ttf', 'fonts/a.woff2', 'fonts/preview-woff2.json', 'fonts/user/private.ttf', 'node_modules/hyperframes/package.json', cli, chrome, 'renders/work/private.json', '.font-scan-cache.json', '.env.local']) {
    const file = path.join(root, 'packaging', name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'fixture');
  }
  fs.writeFileSync(path.join(root, 'packaging/fonts/preview-woff2.json'), JSON.stringify({
    schemaVersion: 1,
    fonts: [{ source: 'a.ttf', woff2: 'a.woff2' }],
  }));
  const chromeLogs = ['runtime/chrome-headless-shell/debug.log', 'runtime/chrome-headless-shell/chrome_debug.log'];
  for (const name of chromeLogs) fs.writeFileSync(path.join(root, 'packaging', name), 'Chromium runtime log');
  for (const name of [...CLASSIC_BUILDERS, ...OVERLAY_BUILDERS]) {
    const file = path.resolve(root, 'lib/film-render', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(path.resolve('lib/film-render', name), file);
  }
  fs.mkdirSync(path.join(out, 'packaging/renders'), { recursive: true });
  fs.writeFileSync(path.join(out, 'packaging/renders/old.json'), 'stale');
  syncPackagingAssets(root, out);
  for (const entry of ['layout-service.mjs', 'auto-layout/runtime.js', 'auto-layout/replay.js']) assert.ok(fs.existsSync(path.join(out, 'packaging', entry)));
  assert.ok(fs.existsSync(path.join(out, 'packaging/templates/overlay-poster/index.html')));
  assert.ok(fs.existsSync(path.join(out, 'packaging/stickers/catalog.json')));
  assert.ok(fs.existsSync(path.join(out, 'packaging/stickers/runtime.js')));
  assert.ok(fs.existsSync(path.join(out, 'packaging/stickers/show/recommend.png')));
  assert.ok(fs.existsSync(path.join(out, 'packaging/fonts/a.woff2')), 'preview WOFF2 must ship');
  assert.ok(fs.existsSync(path.join(out, 'packaging/fonts/preview-woff2.json')), 'WOFF2 audit manifest must ship');
  for (const entry of [chrome, cli]) {
    const file = path.join(root, 'packaging', entry);
    fs.unlinkSync(file);
    assert.throws(() => syncPackagingAssets(root, out), /包装运行组件缺失/, '空的运行目录不能当成完整依赖');
    assert.ok(fs.existsSync(path.join(out, 'packaging', entry)), '缺件预检必须在替换已有负载之前完成');
    fs.writeFileSync(file, 'fixture');
  }
  fs.rmSync(path.join(root, 'packaging/fonts/a.woff2'));
  assert.throws(() => syncPackagingAssets(root, path.join(root, 'standalone-missing-font')), /包装预览字体缺失/, 'sync must fail closed on a missing preview font');
  assert.ok(fs.existsSync(path.join(out, 'packaging', chrome)));
  for (const forbidden of ['fonts/user', 'renders', '.font-scan-cache.json', '.env.local', ...chromeLogs]) assert.equal(fs.existsSync(path.join(out, 'packaging', forbidden)), false);
  const options = { sourceDir: path.join(root, 'absent-source'), packagingDir: path.join(out, 'packaging') };
  assert.deepEqual(builderHashes(CLASSIC_BUILDERS, options), builderHashes(CLASSIC_BUILDERS));
  assert.deepEqual(builderHashes(OVERLAY_BUILDERS, options), builderHashes(OVERLAY_BUILDERS));
  fs.appendFileSync(path.join(out, 'packaging/film-builders/lib/film-render/python-format.ts'), '\n// corrupt');
  assert.throws(() => builderHashes(CLASSIC_BUILDERS, options), /哈希不符/);
  assert.throws(() => builderHashes(CLASSIC_BUILDERS, { packagingDir: options.packagingDir }), /哈希不符/, 'source checkout must not mask a corrupt shipped archive');
  fs.rmSync(path.join(out, 'packaging/film-builders/manifest.json'));
  assert.throws(() => builderHashes(OVERLAY_BUILDERS, options), /来源缺失/);
  console.log('Packaging build payload: runtime included, personal fonts/cache/renders/secrets excluded');
} finally {
  assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
  fs.rmSync(root, { recursive: true, force: true });
}
