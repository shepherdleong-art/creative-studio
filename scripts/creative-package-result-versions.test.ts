// node scripts/creative-package-result-versions.test.ts
// Calls the real project creative-package route and verifies every scene/shot result
// version keeps its stored filename, extension, MIME identity and bytes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { register } from 'node:module';
import type { NextRequest } from 'next/server';
import JSZip from 'jszip';
import sharp from 'sharp';

register('./typescript-extension-loader.mjs', import.meta.url);
register(`data:text/javascript,${encodeURIComponent(`export async function resolve(s,c,n) {
  if(s==='next/server') return n('next/server.js',c);
  try { return await n(s,c); } catch(e) {
    if(e.code!=='ERR_UNSUPPORTED_DIR_IMPORT') throw e;
    return n(s+'/index.ts',c);
  }
}`)}`, import.meta.url);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-package-versions-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'local';

const { getDb, closeDb } = await import('../lib/db.ts');
const creativePackage = await import('../app/api/projects/[id]/creative-package/route.ts');

const db = getDb();
const storage = path.join(root, 'storage');
const inputs = path.join(storage, 'inputs');
const outputs = path.join(storage, 'outputs');
fs.mkdirSync(inputs, { recursive: true });
fs.mkdirSync(outputs, { recursive: true });

const projectId = 'package-project';
const now = '2026-12-11T00:00:00.000Z';
db.prepare(`INSERT INTO providers (id, name, baseUrl, apiKey, model, type)
  VALUES ('package-provider', '包测试供应商', 'http://127.0.0.1:9', 'fixture', 'image2-medium', 'gateway-task-image')`).run();
db.prepare(`INSERT INTO projects (id, name, providerId, model, prompt)
  VALUES (?, '包测试项目', 'package-provider', 'image2-medium', 'fixture')`).run(projectId);

async function writeImage(filename: string, format: 'jpeg' | 'png', quality?: number) {
  const file = path.join(outputs, filename);
  const pipeline = sharp({
    create: { width: 96, height: 128, channels: 3, background: filename.includes('scene') ? '#c89d72' : '#d7c7b5' },
  });
  const bytes = format === 'jpeg'
    ? await pipeline.jpeg({ quality, chromaSubsampling: quality === 30 ? '4:2:0' : '4:4:4' }).toBuffer()
    : await pipeline.png().toBuffer();
  fs.writeFileSync(file, bytes);
  return { file, bytes };
}

function insertAsset(id: string, filename: string, file: string, mimeType: string, usage: string) {
  db.prepare(`INSERT INTO image_assets
    (id, projectId, role, filename, path, mimeType, usage, width, height, createdAt)
    VALUES (?, ?, 'output', ?, ?, ?, ?, 96, 128, ?)`)
    .run(id, projectId, filename, file, mimeType, usage, now);
}

const seed = await writeImage('path-package-seed.png', 'png');
insertAsset('package-seed', 'path-package-seed.png', seed.file, 'image/png', 'scene_seed');

const sceneJpg = await writeImage('scene-final-v2.jpg', 'jpeg', 95);
const scenePng = await writeImage('scene-history-v1.png', 'png');
insertAsset('scene-jpg', 'scene-final-v2.jpg', sceneJpg.file, 'image/jpeg', 'scene_gen');
const previousPngPath = path.join(root, 'previous-installation', 'storage', 'outputs', 'scene-history-v1.png');
insertAsset('scene-png', 'scene-history-v1.png', previousPngPath, 'image/png', 'scene_gen');
const redo = await writeImage('scene-redo-v3.jpg', 'jpeg', 95);
insertAsset('scene-redo', 'scene-redo-v3.jpg', redo.file, 'image/jpeg', '');
const legacy = await writeImage('scene-redo-v4.png', 'png');
insertAsset('scene-legacy', 'scene-redo-v4.png', path.join('outputs', 'scene-redo-v4.png'), 'image/png', '');
insertAsset('unrelated', 'unrelated.png', legacy.file, 'image/png', '');
db.prepare(`INSERT INTO jobs
  (id, projectId, inputImageId, providerId, model, prompt, status, outputImageId, creationSource)
  VALUES ('redo-1', ?, 'scene-jpg', 'package-provider', 'image2-medium', 'redo', 'succeeded', 'scene-redo', 'project_regenerate'),
         ('redo-2', ?, 'scene-redo', 'package-provider', 'image2-medium', 'redo', 'succeeded', 'scene-legacy', NULL)`)
  .run(projectId, projectId);
insertAsset('scene-missing', 'scene-missing.jpg', path.join(outputs, 'scene-missing.jpg'), 'image/jpeg', 'scene_gen');
db.prepare(`INSERT INTO scene_references (id, projectId, imageAssetId, name, status, createdAt)
  VALUES ('package-scene-reference', ?, 'scene-jpg', '最终场景 JPG', 'active', ?)`).run(projectId, now);

const shotJpg = await writeImage('shot-01-reworked.jpg', 'jpeg', 95);
const shotPng = await writeImage('shot-01-original.png', 'png');
const fallbackPng = await writeImage('shot-02-readable-history.png', 'png');
insertAsset('shot-jpg', 'shot-01-reworked.jpg', shotJpg.file, 'image/jpeg', 'shot_gen');
insertAsset('shot-png', 'shot-01-original.png', shotPng.file, 'image/png', 'shot_gen');
insertAsset('shot-fallback-png', 'shot-02-readable-history.png', fallbackPng.file, 'image/png', 'shot_gen');
insertAsset('shot-missing', 'shot-02-missing-latest.jpg', path.join(outputs, 'shot-02-missing-latest.jpg'), 'image/jpeg', 'shot_gen');

db.prepare(`INSERT INTO shot_sets (id, projectId, name, status, createdAt)
  VALUES ('package-set', ?, '包测试分镜组', 'approved', ?)`).run(projectId, now);
db.prepare(`INSERT INTO jobs
  (id, projectId, inputImageId, providerId, model, prompt, size, status, createdAt)
  VALUES ('shot-job-v1', ?, 'package-seed', 'package-provider', 'image2-medium', 'v1', '1024x1024', 'succeeded', ?),
         ('shot-job-v2', ?, 'package-seed', 'package-provider', 'image2-medium', 'v2', '1024x1024', 'succeeded', ?),
         ('shot-job-missing', ?, 'package-seed', 'package-provider', 'image2-medium', 'missing', '1024x1024', 'succeeded', ?)`)
  .run(projectId, now, projectId, now, projectId, now);
db.prepare(`INSERT INTO shots
  (id, shotSetId, indexNum, sourceImageId, latestGeneratedImageId, latestJobId, createdAt)
  VALUES ('package-shot', 'package-set', 1, 'package-seed', 'shot-jpg', 'shot-job-v2', ?),
         ('package-shot-fallback', 'package-set', 2, 'package-seed', 'shot-missing', 'shot-job-missing', ?),
         ('package-shot-empty', 'package-set', 3, 'package-seed', 'shot-missing', 'shot-job-missing', ?)`)
  .run(now, now, now);
db.prepare(`INSERT INTO shot_result_candidates (id, shotId, jobId, imageAssetId, createdAt)
  VALUES ('candidate-v1', 'package-shot', 'shot-job-v1', 'shot-png', ?),
         ('candidate-v2', 'package-shot', 'shot-job-v2', 'shot-jpg', ?),
         ('candidate-fallback-png', 'package-shot-fallback', 'shot-job-v1', 'shot-fallback-png', ?),
         ('candidate-fallback-missing', 'package-shot-fallback', 'shot-job-missing', 'shot-missing', ?)`)
  .run(now, now, now, now);

try {
  const response = await creativePackage.GET(
    new Request(`http://localhost/api/projects/${projectId}/creative-package`) as NextRequest,
    { params: Promise.resolve({ id: projectId }) },
  );
  assert.equal(response.status, 200, await response.clone().text());
  assert.match(response.headers.get('content-type') ?? '', /^application\/zip/);

  const zip = await JSZip.loadAsync(await response.arrayBuffer(), { checkCRC32: true });
  const files = Object.values(zip.files).filter((entry) => !entry.dir);
  const bySuffix = (suffix: string) => files.filter((entry) => entry.name.endsWith(suffix));

  for (const [id, filename, bytes] of [
    ['scene-jpg', 'scene-final-v2.jpg', sceneJpg.bytes],
    ['scene-png', 'scene-history-v1.png', scenePng.bytes],
    ['scene-redo', 'scene-redo-v3.jpg', redo.bytes],
    ['scene-legacy', 'scene-redo-v4.png', legacy.bytes],
    ['shot-jpg', 'shot-01-reworked.jpg', shotJpg.bytes],
    ['shot-png', 'shot-01-original.png', shotPng.bytes],
    ['shot-fallback-png', 'shot-02-readable-history.png', fallbackPng.bytes],
  ] as const) {
    const matches = bySuffix(`/${filename}`);
    assert.equal(matches.length, 1, `${id} 的真实文件名只能出现一次：${filename}`);
    assert.deepEqual(await matches[0].async('nodebuffer'), bytes, `${id} 必须打包真实字节`);
  }

  assert.equal(bySuffix('/scene-final-v2.jpg').length, 1, '场景生成结果必须纳入项目包');
  assert.equal(bySuffix('/scene-history-v1.png').length, 1, '场景历史 PNG 必须纳入项目包');
  assert.equal(bySuffix('/shot-01-reworked.jpg').length, 1, '分镜当前 JPG 必须纳入项目包');
  assert.equal(bySuffix('/shot-01-original.png').length, 1, '分镜历史 PNG 必须纳入项目包');
  assert.equal(bySuffix('/shot-02-missing-latest.jpg').length, 0, '不存在的已选文件不得进入 ZIP');
  assert.equal(bySuffix('/shot-02-readable-history.png').length, 1, '可读历史 PNG 必须进入 ZIP');
  assert.equal(bySuffix('/scene-missing.jpg').length, 0, '不存在的场景结果不得进入 ZIP');

  const manifestFile = files.find((entry) => entry.name.endsWith('/manifest.json'));
  assert.ok(manifestFile, '项目包必须包含 manifest.json');
  const manifest = JSON.parse(await manifestFile.async('string')) as {
    sceneResults: Array<{ imageAssetId: string; filename: string; mimeType: string; zipFilename: string }>;
    shots: Array<{
      shotId: string;
      sourceImage: string | null;
      selectedImageAssetId: string | null;
      resultVersions: Array<{
        imageAssetId: string; filename: string; mimeType: string; zipFilename: string; selected: boolean;
      }>;
    }>;
  };
  assert.deepEqual(
    manifest.sceneResults.map((entry) => [entry.imageAssetId, entry.filename, entry.mimeType]),
    [
      ['scene-jpg', 'scene-final-v2.jpg', 'image/jpeg'],
      ['scene-png', 'scene-history-v1.png', 'image/png'],
      ['scene-redo', 'scene-redo-v3.jpg', 'image/jpeg'],
      ['scene-legacy', 'scene-redo-v4.png', 'image/png'],
    ],
    'manifest 必须按创建顺序记录场景结果真实身份',
  );
  const shot = manifest.shots.find((entry) => entry.shotId === 'package-shot');
  assert.ok(shot);
  assert.ok(shot.sourceImage);
  assert.match(shot.sourceImage, /shot-01-reworked\.jpg$/, 'sourceImage 继续指向当前选用的真实文件');
  assert.equal(shot.selectedImageAssetId, 'shot-jpg');
  assert.deepEqual(
    shot.resultVersions.map((entry) => [entry.imageAssetId, entry.filename, entry.mimeType, entry.selected]),
    [
      ['shot-png', 'shot-01-original.png', 'image/png', false],
      ['shot-jpg', 'shot-01-reworked.jpg', 'image/jpeg', true],
    ],
    'manifest 必须列出全部分镜版本并标出当前选用项',
  );
  assert.equal(manifest.sceneResults.some((entry) => entry.imageAssetId === 'scene-missing'), false,
    '不可读的场景结果不得在 manifest 中悬空');
  const fallbackShot = manifest.shots.find((entry) => entry.shotId === 'package-shot-fallback');
  assert.ok(fallbackShot);
  assert.ok(fallbackShot.sourceImage);
  assert.match(fallbackShot.sourceImage, /shot-02-readable-history\.png$/,
    'sourceImage 必须指向实际进入 ZIP 的回退版本');
  assert.equal(fallbackShot.selectedImageAssetId, 'shot-fallback-png',
    'selectedImageAssetId 必须指向实际进入 ZIP 的回退版本');
  assert.deepEqual(
    fallbackShot.resultVersions.map((entry) => [entry.imageAssetId, entry.selected]),
    [['shot-fallback-png', true]],
    '只有回退版本可读时，它必须成为唯一 selected 版本',
  );
  assert.equal(fallbackShot.resultVersions.some((entry) => entry.imageAssetId === 'shot-missing'), false,
    '不可读的 latest 不得出现在 resultVersions');
  const emptyShot = manifest.shots.find((entry) => entry.shotId === 'package-shot-empty');
  assert.ok(emptyShot);
  assert.equal(emptyShot.sourceImage, null, '没有任何可用版本时 sourceImage 必须为 null');
  assert.equal(emptyShot.selectedImageAssetId, null, '没有任何可用版本时选用指针必须为 null');
  assert.deepEqual(emptyShot.resultVersions, [], '没有任何可用版本时不得留下悬空版本');
  for (const entry of [...manifest.sceneResults, ...shot.resultVersions, ...fallbackShot.resultVersions]) {
    assert.ok(files.some((file) => file.name === entry.zipFilename), `manifest 文件名必须真实存在于 ZIP：${entry.zipFilename}`);
  }

  assert.equal(
    db.prepare(`SELECT mimeType FROM image_assets WHERE id='shot-jpg'`).pluck().get(),
    'image/jpeg',
    '分镜结果身份必须是 JPG，视频输入与后续重做沿用同一素材',
  );
  assert.equal(
    db.prepare(`SELECT imageAssetId FROM scene_references WHERE id='package-scene-reference'`).pluck().get(),
    'scene-jpg',
    '场景参考图继续引用真实 JPG 素材身份',
  );

  console.log('creative package result-version tests passed');
} finally {
  closeDb();
  fs.rmSync(root, { recursive: true, force: true });
}
