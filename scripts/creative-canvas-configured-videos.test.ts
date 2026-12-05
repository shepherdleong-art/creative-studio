import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { configuredCanvasVideos } from '../lib/creative-canvas/adapters/configured-videos.ts';
import { canvasModelOptions } from '../lib/creative-canvas/model-options.ts';
import { canvasGenerationSpecSummary } from '../lib/creative-canvas/generation-spec.ts';

const db = new Database(':memory:');
try {
  db.exec(`CREATE TABLE video_providers (id TEXT, name TEXT, type TEXT, defaultModel TEXT, baseUrl TEXT, apiKey TEXT, enabled INTEGER)`);
  const insert = db.prepare("INSERT INTO video_providers VALUES (?, ?, 'openai-video', ?, ?, ?, 1)");
  const fast = 'doubao-seedance-2-0-fast-260128';
  insert.run('company-seedance-2-0-fast', '即梦 Seedance 2.0 Fast', fast, 'https://fixture.invalid/v1', 'test-key');
  insert.run('jimeng-2-0', '即梦 2.0 (Seedance 2.0)', fast, 'https://fixture.invalid/v1/', 'test-key');
  insert.run('company-seedance-2-0', '即梦 Seedance 2.0', 'doubao-seedance-2-0-260128', 'https://fixture.invalid/v1', 'test-key');
  insert.run('different-account', '另一账号', fast, 'https://fixture.invalid/v1', 'different-key');
  insert.run('different-channel', '另一渠道', fast, 'https://other.invalid/v1', 'test-key');
  const models = configuredCanvasVideos(db);
  assert.equal(models.length, 5, '所有旧键仍可供执行和恢复使用');
  assert.equal(canvasModelOptions(models).length, 4, '只合并精确模型、协议、地址与凭据均相同的配置');
  const legacy = models.find(model => model.providerIdentity === 'jimeng-2-0')!;
  assert.equal(legacy.displayName, '即梦 Seedance 2.0 Fast');
  assert.ok(legacy.selectionAliasOf);
  const options = canvasModelOptions(models, legacy.key);
  assert.equal(options.length, 4);
  assert.ok(options.some(model => model.key === legacy.key));
  assert.ok(!options.some(model => model.key === legacy.selectionAliasOf));
  assert.ok(!JSON.stringify(models).includes('test-key'));
  assert.ok(!JSON.stringify(models).includes('fixture.invalid'));
  db.prepare("UPDATE video_providers SET enabled = 0 WHERE id = 'company-seedance-2-0-fast'").run();
  assert.equal(configuredCanvasVideos(db).find(model => model.providerIdentity === 'jimeng-2-0')?.selectionAliasOf, undefined);
  insert.run('company-qiniuyun-kling-4-0', '七牛可灵 4.0', 'qiniuyun/kling-4.0', 'http://127.0.0.1:4300', 'fixture-key');
  const kling4 = configuredCanvasVideos(db).find(model => model.modelAlias === 'qiniuyun/kling-4.0')!;
  assert.deepEqual(kling4.modes, ['image-to-video', 'frames-to-video', 'reference-to-video', 'text-to-video']);
  for (const mode of kling4.modes) {
    const ratio = kling4.parameters.find(parameter => parameter.label === '比例' && parameter.modes?.includes(mode));
    assert.deepEqual(ratio?.options, mode === 'text-to-video'
      ? ['16:9', '9:16', '1:1'] : ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9', 'adaptive']);
    assert.equal(ratio?.default, mode === 'reference-to-video' || mode === 'text-to-video' ? '16:9' : 'adaptive');
  }
  assert.equal(canvasGenerationSpecSummary(kling4, 'text-to-video', { textAspectRatio: '9:16' }, 1), '720P·5s·9:16·×1');
  assert.deepEqual(kling4.inputs.filter(rule => rule.kind === 'image' && rule.modes?.includes('image-to-video')).map(rule => [rule.roles, rule.min, rule.max]), [
    [['first-frame'], 1, 1], [['last-frame'], 0, 1],
  ]);
  console.log('PASS: duplicate video configuration options and historical canvas selection');
} finally { db.close(); }
