import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { _resetCosMediaCacheForTest } from '../lib/cos-media.ts';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openai-video-adapter-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = tmpDir;
process.env.CREATIVE_STUDIO_PUBLIC_BASE_URL = 'https://media.example.com';

const originalNetworkInterfaces = os.networkInterfaces;
os.networkInterfaces = () => ({
  Ethernet: [{
    address: '10.123.45.67',
    netmask: '255.255.255.0',
    family: 'IPv4',
    mac: '00:00:00:00:00:00',
    internal: false,
    cidr: '10.123.45.67/24',
  }],
});

const storageDir = path.join(tmpDir, 'storage', 'sources');
fs.mkdirSync(storageDir, { recursive: true });
const imagePath = path.join(storageDir, 'source.png');
// 真实 4:3 PNG，供 size 吸附逻辑读取源图宽高
await sharp({ create: { width: 800, height: 600, channels: 3, background: '#336699' } }).png().toFile(imagePath);
const tailImagePath = path.join(storageDir, 'tail.png');
// 与首帧不同内容的尾帧图，保证 COS 内容指纹不同、预签名 URL 可区分
await sharp({ create: { width: 800, height: 600, channels: 3, background: '#993366' } }).png().toFile(tailImagePath);
const outsideImagePath = path.join(tmpDir, 'outside.png');
fs.writeFileSync(outsideImagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

let capturedUrl = '';
let capturedBody: Record<string, unknown> | undefined;
let capturedHeaders: Headers | undefined;
const capturedMethods: string[] = [];

const originalFetch = globalThis.fetch;
const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  capturedUrl = String(input);
  capturedMethods.push(init?.method || 'GET');
  capturedBody = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
  capturedHeaders = new Headers(init?.headers);
  // 公司网关常见形态：完成态不带产物 URL，调用方应回退 /content 下载（文档 §5.3）
  if (capturedUrl.endsWith('/v1/videos/video_no_url')) {
    return new Response(JSON.stringify({
      id: 'video_no_url', object: 'video', status: 'completed', progress: 100,
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  return new Response(JSON.stringify({
    id: 'video_xxx',
    object: 'video',
    status: init?.method === 'POST' ? 'queued' : 'completed',
    progress: init?.method === 'POST' ? 0 : 100,
    // 用 video.url 形态覆盖公司文档 §5.2 的完成响应结构
    video: { url: 'http://localhost:3000/v1/videos/video_xxx/content' },
  }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}) as typeof fetch;

function assertActionablePublicUrlError(error: unknown): boolean {
  assert.ok(error instanceof Error);
  assert.match(error.message, /CREATIVE_STUDIO_PUBLIC_BASE_URL/);
  assert.match(error.message, /(?:设置|配置|公网|访问)/);
  return true;
}

try {
  // dataRoot() depends on the environment, so import after setting the data root.
  const { openaiVideoAdapter } = await import('../lib/video-providers/openai-video.ts');
  const { _setCompanyTailFrameRuntimeInspectorForTest } = await import('../lib/company-gateway-tail-frame.ts');
  const readyCompanyRuntime = {
    status: 'ready' as const,
    reason: '',
    proxyAvailable: true,
    cosConfigured: true,
    startedAt: null,
  };
  globalThis.fetch = mockFetch;

  for (const model of ['kling-3.0', 'qiniuyun/kling-3.0']) {
    for (const durationSec of [2, 16, 3.5, NaN]) {
      for (const tail of [false, true]) {
        const before = capturedMethods.length;
        await assert.rejects(openaiVideoAdapter.submit({
          model, prompt: 'invalid duration', sourceImagePath: imagePath,
          sourceMimeType: 'image/png', durationSec,
          ...(tail ? { tailImagePath, tailMimeType: 'image/png' as const } : {}),
        }, 'gateway-key', 'http://127.0.0.1:4000'), /3–15 秒/);
        assert.equal(capturedMethods.length, before, '非法可灵 3.0 时长必须在上传和提交前拒绝');
      }
    }
  }

  for (const [model, max] of [['doubao-seedance-2-0-260128', 15], ['doubao-seedance-2-0-fast-260128', 15], ['doubao-seedance-2-5-260628', 30]] as const) {
    for (const durationSec of [2, 3, max + 1, 4.5]) {
      const before = capturedMethods.length;
      await assert.rejects(openaiVideoAdapter.submit({
        model, prompt: 'invalid duration', sourceImagePath: imagePath,
        sourceMimeType: 'image/png', durationSec,
      }, 'gateway-key', 'http://127.0.0.1:4000'), new RegExp(`4–${max} 秒`));
      assert.equal(capturedMethods.length, before, '非法 Seedance 时长不得产生上传或生成请求');
    }
  }

  for (const durationSec of [2, 7, 11, 15, 10.5, NaN]) {
    for (const tail of [false, true]) {
      const before = capturedMethods.length;
      await assert.rejects(openaiVideoAdapter.submit({
        model: 'kling-2.5', prompt: 'invalid duration', sourceImagePath: imagePath,
        sourceMimeType: 'image/png', durationSec,
        ...(tail ? { tailImagePath, tailMimeType: 'image/png' as const } : {}),
      }, 'gateway-key', 'http://127.0.0.1:4000'), /仅支持 5 秒或 10 秒/);
      assert.equal(capturedMethods.length, before, '非法时长必须在 COS 上传和供应商提交之前拒绝');
    }
  }

  const result = await openaiVideoAdapter.submit(
    {
      model: 'kling-3.0',
      prompt: '镜头慢慢推进产品细节',
      sourceImagePath: imagePath,
      sourceMimeType: 'image/png',
      durationSec: 5,
      multiShot: true,
    },
    'gateway-key',
    'https://llm-gateway.example.com',
  );

  assert.equal(result.providerTaskId, 'video_xxx');
  assert.equal(capturedMethods[0], 'POST');
  assert.equal(capturedUrl, 'https://llm-gateway.example.com/v1/videos');
  assert.equal(capturedHeaders?.get('authorization'), 'Bearer gateway-key');
  assert.deepEqual(Object.keys(capturedBody || {}).sort(), ['images', 'model', 'multi_shot', 'prompt', 'response_format', 'seconds', 'shot_type', 'size']);
  assert.equal(capturedBody?.model, 'kling-3.0');
  assert.equal(capturedBody?.prompt, '镜头慢慢推进产品细节');
  assert.equal(capturedBody?.seconds, '5');
  assert.equal(capturedBody?.multi_shot, true);
  assert.equal(capturedBody?.shot_type, 'intelligence');
  // 公司模型：补 response_format，size 按源图比例（4:3）吸附到白名单 1K 档
  assert.equal(capturedBody?.response_format, 'mp4');
  assert.equal(capturedBody?.size, '1366x1024');
  assert.deepEqual(capturedBody?.images, [
    'https://media.example.com/api/images/sources/source.png',
  ]);

  // Kling 3.0 Omni 不支持智能分镜：不传 multi_shot / shot_type（公司文档 §5.1）
  await openaiVideoAdapter.submit({
    model: 'kling-2.5', prompt: '1080p probe', sourceImagePath: imagePath,
    sourceMimeType: 'image/png', durationSec: 5,
  }, 'gateway-key', 'https://llm-gateway.example.com');
  assert.deepEqual(capturedBody?.OutputConfig, { Resolution: '1080P', Duration: 5 });
  assert.equal(capturedBody?.size, '1366x1024');
  assert.equal(capturedBody?.multi_shot, undefined);
  assert.ok(!('LastFrameUrl' in (capturedBody || {})));

  await openaiVideoAdapter.submit(
    {
      model: 'kling-3.0-Omni',
      prompt: 'omni 测试',
      sourceImagePath: imagePath,
      sourceMimeType: 'image/png',
      durationSec: 5,
    },
    'gateway-key',
    'https://llm-gateway.example.com',
  );
  assert.deepEqual(Object.keys(capturedBody || {}).sort(), ['images', 'model', 'prompt', 'response_format', 'seconds', 'size']);
  assert.equal(capturedBody?.multi_shot, undefined);
  assert.equal(capturedBody?.shot_type, undefined);

  // 智能分镜只受精确的公司 kling-3.0 管理；相近模型名不得注入字段。
  await openaiVideoAdapter.submit(
    {
      model: 'kling-v3',
      prompt: 'legacy v3 must not opt in',
      sourceImagePath: imagePath,
      sourceMimeType: 'image/png',
      durationSec: 5,
    },
    'gateway-key',
    'https://llm-gateway.example.com',
  );
  assert.equal(capturedBody?.multi_shot, undefined);
  assert.equal(capturedBody?.shot_type, undefined);

  // 只有精确的 kling-3.0 才受公司智能分镜开关管理；相近/大小写变体与 Seedance
  // 都必须同时省略 multi_shot 与 shot_type。
  for (const model of ['kling-v3.0', 'kling-3.0-fast', 'KLING-3.0', 'doubao-seedance-2-0-260128']) {
    await openaiVideoAdapter.submit(
      {
        model,
        prompt: `negative multi-shot model: ${model}`,
        sourceImagePath: imagePath,
        sourceMimeType: 'image/png',
        durationSec: 5,
      },
      'gateway-key',
      'https://llm-gateway.example.com',
    );
    assert.equal(capturedBody?.multi_shot, undefined, `${model} must not receive multi_shot`);
    assert.equal(capturedBody?.shot_type, undefined, `${model} must not receive shot_type`);
  }

  // 数据库存储的 0 会通过队列映射为 false，适配器必须尊重关闭开关。
  const disabledMultiShotRequest = {
    model: 'kling-3.0',
    prompt: 'explicitly disabled',
    sourceImagePath: imagePath,
    sourceMimeType: 'image/png' as const,
    durationSec: 5,
    multiShot: false,
  };
  await openaiVideoAdapter.submit(
    disabledMultiShotRequest,
    'gateway-key',
    'https://llm-gateway.example.com',
  );
  assert.equal(capturedBody?.multi_shot, undefined);
  assert.equal(capturedBody?.shot_type, undefined);

  delete process.env.CREATIVE_STUDIO_PUBLIC_BASE_URL;
  const fetchCountBeforePrivateNetworkSubmit = capturedMethods.length;
  await assert.rejects(
    openaiVideoAdapter.submit(
      {
        model: 'kling-3.0',
        prompt: 'test',
        sourceImagePath: imagePath,
        sourceMimeType: 'image/png',
        durationSec: 5,
      },
      'gateway-key',
      'https://llm-gateway.example.com',
    ),
    assertActionablePublicUrlError,
  );
  assert.equal(capturedMethods.length, fetchCountBeforePrivateNetworkSubmit);

  const fetchCountBeforeUnresolvableSubmit = capturedMethods.length;
  await assert.rejects(
    openaiVideoAdapter.submit(
      {
        model: 'kling-3.0',
        prompt: 'test',
        sourceImagePath: outsideImagePath,
        sourceMimeType: 'image/png',
        durationSec: 5,
      },
      'gateway-key',
      'https://llm-gateway.example.com',
    ),
    assertActionablePublicUrlError,
  );
  assert.equal(capturedMethods.length, fetchCountBeforeUnresolvableSubmit);

  process.env.CREATIVE_STUDIO_PUBLIC_BASE_URL = 'http://192.168.1.10:3000';
  const fetchCountBeforeConfiguredPrivateSubmit = capturedMethods.length;
  await openaiVideoAdapter.submit(
    {
      model: 'doubao-seedance-2-0-260128',
      prompt: 'test',
      sourceImagePath: imagePath,
      sourceMimeType: 'image/png',
      durationSec: 5,
    },
    'gateway-key',
    'https://llm-gateway.example.com',
  );
  assert.equal(capturedMethods.length, fetchCountBeforeConfiguredPrivateSubmit + 1);
  assert.equal(capturedUrl, 'https://llm-gateway.example.com/v1/videos');
  // Seedance 2.0 标准版显式请求 1080p；不发送 response_format，也不开智能分镜。
  assert.deepEqual(Object.keys(capturedBody || {}).sort(), ['images', 'model', 'prompt', 'seconds', 'size']);
  assert.equal(capturedBody?.size, '1664x1248');
  assert.deepEqual(capturedBody?.images, [
    'http://192.168.1.10:3000/api/images/sources/source.png',
  ]);

  // 用户的 3:4 输入：标准版 1080p、Fast 720p，不随输入像素大小降档。
  const portraitPath = path.join(storageDir, 'portrait.png');
  await sharp({ create: { width: 300, height: 400, channels: 3, background: '#336699' } }).png().toFile(portraitPath);
  for (const [model, size] of [
    ['doubao-seedance-2-0-260128', '1248x1664'],
    ['doubao-seedance-2-0-fast-260128', '834x1112'],
  ]) {
    await openaiVideoAdapter.submit({
      model, prompt: 'portrait resolution', sourceImagePath: portraitPath,
      sourceMimeType: 'image/png', durationSec: 5,
    }, 'gateway-key', 'http://127.0.0.1:4000');
    assert.equal(capturedBody?.size, size);
    assert.deepEqual(Object.keys(capturedBody || {}).sort(), ['images', 'model', 'prompt', 'seconds', 'size']);
  }

  // 各模型有效秒数必须原样进入网关，2.5 的 30 秒不得被截为 15 秒。
  for (const [model, min, max] of [
    ['doubao-seedance-2-5-260628', 4, 30],
    ['doubao-seedance-2-0-260128', 4, 15],
    ['doubao-seedance-2-0-fast-260128', 4, 15],
    ['kling-3.0', 3, 15],
  ] as const) {
    for (const durationSec of [min, max]) {
      await openaiVideoAdapter.submit({ model, prompt: 'duration boundary', sourceImagePath: imagePath,
        sourceMimeType: 'image/png', durationSec }, 'gateway-key', 'http://127.0.0.1:4000');
      assert.equal(capturedBody?.seconds, String(durationSec));
    }
    const before = capturedMethods.length;
    for (const durationSec of [min - 1, max + 1, 4.5]) {
      await assert.rejects(openaiVideoAdapter.submit({ model, prompt: 'invalid duration', sourceImagePath: imagePath,
        sourceMimeType: 'image/png', durationSec }, 'gateway-key', 'http://127.0.0.1:4000'), /视频时长/);
    }
    assert.equal(capturedMethods.length, before, 'Invalid duration must fail before network I/O');
  }

  // Seedance 2.5：按官网 1080p 表送 size（源图 4:3 → 1664x1248），
  // 但不送 response_format（未核验字段），也不开智能分镜
  await openaiVideoAdapter.submit(
    {
      model: 'doubao-seedance-2-5-260628',
      prompt: 'test 2.5',
      sourceImagePath: imagePath,
      sourceMimeType: 'image/png',
      durationSec: 5,
    },
    'gateway-key',
    'https://llm-gateway.example.com',
  );
  assert.deepEqual(Object.keys(capturedBody || {}).sort(), ['images', 'model', 'prompt', 'seconds', 'size']);
  assert.equal(capturedBody?.size, '1664x1248');

  // 配置 COS 后：即使没有任何公网基础地址，首帧图也走 COS 预签名 URL
  // （mock 对 HEAD 一律 200，视为对象已存在，跳过 PUT）
  delete process.env.CREATIVE_STUDIO_PUBLIC_BASE_URL;
  process.env.CREATIVE_STUDIO_COS_SECRET_ID = 'test-cos-id';
  process.env.CREATIVE_STUDIO_COS_SECRET_KEY = 'test-cos-key';
  process.env.CREATIVE_STUDIO_COS_DOMAIN = 'cos.example.com';
  _resetCosMediaCacheForTest();
  await openaiVideoAdapter.submit(
    {
      model: 'kling-3.0',
      prompt: 'test',
      sourceImagePath: imagePath,
      sourceMimeType: 'image/png',
      durationSec: 5,
    },
    'gateway-key',
    'https://llm-gateway.example.com',
  );
  const cosImages = capturedBody?.images as string[];
  assert.equal(cosImages.length, 1);
  assert.ok(cosImages[0].startsWith('https://cos.example.com/ref-images/'), cosImages[0]);
  assert.match(cosImages[0], /q-sign-algorithm=sha1/);
  assert.match(cosImages[0], /q-signature=[0-9a-f]{40}/);
  delete process.env.CREATIVE_STUDIO_COS_SECRET_ID;
  delete process.env.CREATIVE_STUDIO_COS_SECRET_KEY;
  delete process.env.CREATIVE_STUDIO_COS_DOMAIN;
  _resetCosMediaCacheForTest();
  process.env.CREATIVE_STUDIO_PUBLIC_BASE_URL = 'http://192.168.1.10:3000';

  // ── 公司尾帧（D9 硬门禁：回环 LiteLLM + COS 预签名 URL，禁止公网回退）──
  // 能力合同：只有有文档或实测依据的精确别名开放，其余一律 contract_unverified
  assert.deepEqual(openaiVideoAdapter.tailFrameCapability?.('kling-3.0'), {
    supported: true, protocol: 'company-gateway-kling',
  });
  assert.deepEqual(openaiVideoAdapter.tailFrameCapability?.('qiniuyun/kling-3.0'), {
    supported: true, protocol: 'company-gateway-qiniuyun-kling',
  });
  for (const unverified of ['qiniuyun/kling-3.0-Omni', 'qiniuyun/kling-3.0-fast', 'QINIUYUN/kling-3.0']) {
    assert.equal(openaiVideoAdapter.tailFrameCapability?.(unverified).supported, false);
  }
  assert.deepEqual(openaiVideoAdapter.tailFrameCapability?.('doubao-seedance-2-0-260128'), {
    supported: true, protocol: 'company-gateway-seedance',
  });
  assert.deepEqual(openaiVideoAdapter.tailFrameCapability?.('doubao-seedance-2-0-fast-260128'), {
    supported: true, protocol: 'company-gateway-seedance',
  });
  // Seedance 2.5 尾帧（2026-09-08 开放）：官网文档支持首尾帧，与 2.0 同
  // 网关 images[1] 协议；首帧 1080p 已实测，末帧收束待真实任务复核
  assert.deepEqual(openaiVideoAdapter.tailFrameCapability?.('doubao-seedance-2-5-260628'), {
    supported: true, protocol: 'company-gateway-seedance',
  });
  assert.deepEqual(openaiVideoAdapter.tailFrameCapability?.('kling-2.5'), {
    supported: true, protocol: 'company-gateway-kling',
  });
  for (const model of ['kling-2.5-fast', 'kling-2.5-turbo', 'KLING-2.5', 'qiniuyun/kling-2.5']) {
    assert.deepEqual(openaiVideoAdapter.tailFrameCapability?.(model), { supported: false, reason: 'contract_unverified' });
  }
  assert.deepEqual(openaiVideoAdapter.tailFrameCapability?.('kling-3.0-Omni'), {
    supported: false, reason: 'contract_unverified',
  });
  assert.deepEqual(openaiVideoAdapter.tailFrameCapability?.('sora-2'), {
    supported: false, reason: 'contract_unverified',
  });

  _setCompanyTailFrameRuntimeInspectorForTest(async () => readyCompanyRuntime);
  process.env.CREATIVE_STUDIO_COS_SECRET_ID = 'test-cos-id';
  process.env.CREATIVE_STUDIO_COS_SECRET_KEY = 'test-cos-key';
  process.env.CREATIVE_STUDIO_COS_DOMAIN = 'cos.example.com';
  delete process.env.CREATIVE_STUDIO_PUBLIC_BASE_URL;
  _resetCosMediaCacheForTest();

  for (const [model, resolution, min, max] of [
    ['minimax-h3', '2K', 4, 15], ['wan-3.0', '1080P', 2, 30],
  ] as const) {
    assert.deepEqual(openaiVideoAdapter.tailFrameCapability?.(model), {
      supported: true, protocol: 'company-gateway-tencent-file-infos',
    });
    for (const tail of [false, true]) {
      const request = {
        model, prompt: 'native frame roles', sourceImagePath: imagePath,
        sourceMimeType: 'image/png' as const, durationSec: max, multiShot: true,
        ...(tail ? { tailImagePath, tailMimeType: 'image/png' as const } : {}),
      };
      await openaiVideoAdapter.submit(request, 'gateway-key', 'http://127.0.0.1:4000');
      assert.equal(capturedBody?.model, model);
      assert.equal(capturedBody?.seconds, String(max));
      assert.deepEqual(capturedBody?.OutputConfig, {
        Duration: max, Resolution: resolution, ...(model === 'wan-3.0' ? { AspectRatio: '4:3' } : {}),
      });
      const frames = capturedBody?.FileInfos as Array<{ Type: string; Category: string; Usage: string; Url: string }>;
      assert.deepEqual(frames.map(frame => frame.Usage), tail ? ['FirstFrame', 'LastFrame'] : ['FirstFrame']);
      for (const frame of frames) {
        assert.equal(frame.Type, 'Url');
        assert.equal(frame.Category, 'Image');
        assert.match(frame.Url, /^https:\/\/cos\.example\.com\//);
        assert.match(frame.Url, /q-signature=/);
      }
      if (tail) assert.notEqual(frames[0].Url, frames[1].Url);
      for (const field of ['images', 'size', 'LastFrameUrl', 'multi_shot', 'shot_type', 'response_format']) {
        assert.equal(capturedBody?.[field], undefined, `${model}: must not inherit Kling field ${field}`);
      }
      const before = capturedMethods.length;
      if (model === 'wan-3.0') {
        await assert.rejects(openaiVideoAdapter.submit({ ...request, sourceImagePath: outsideImagePath },
          'gateway-key', 'http://127.0.0.1:4000'), /无法读取公司视频首帧尺寸/);
      }
      for (const durationSec of [min - 1, max + 1, 4.5, NaN]) {
        await assert.rejects(openaiVideoAdapter.submit({ ...request, durationSec }, 'gateway-key', 'http://127.0.0.1:4000'), /视频时长/);
      }
      await assert.rejects(openaiVideoAdapter.submit(request, 'gateway-key', 'https://external.example.com'), /LiteLLM/);
      const savedSecret: string | undefined = process.env.CREATIVE_STUDIO_COS_SECRET_KEY;
      try {
        delete process.env.CREATIVE_STUDIO_COS_SECRET_KEY;
        _resetCosMediaCacheForTest();
        await assert.rejects(openaiVideoAdapter.submit(request, 'gateway-key', 'http://127.0.0.1:4000'), /CREATIVE_STUDIO_COS/);
      } finally {
        process.env.CREATIVE_STUDIO_COS_SECRET_KEY = savedSecret;
        _resetCosMediaCacheForTest();
      }
      assert.equal(capturedMethods.length, before, 'Invalid duration/transport must fail before network I/O');
    }
  }
  for (const model of ['MiniMax-H3', 'minimax-h3-max', 'wan-3.0-prime', 'wan-3.0-unknown']) {
    assert.equal(openaiVideoAdapter.tailFrameCapability?.(model).supported, false);
  }

  // 公司全能参考：调用方已交付 URL，适配器只发一次 POST，不上传、不改用首尾帧字段。
  for (const [model, resolution, aspectRatio] of [
    ['minimax-h3', '2K', '21:9'], ['wan-3.0', '1080P', '4:3'],
  ] as const) {
    const before = capturedMethods.length;
    await openaiVideoAdapter.submitReference!({
      model, prompt: '参考图、运镜和声音', durationSec: 5, aspectRatio,
      references: [
        { kind: 'image', url: 'https://cos.example.com/image.png', mimeType: 'image/png' },
        { kind: 'video', url: 'https://cos.example.com/video.mp4', mimeType: 'video/mp4', durationSec: 2 },
        { kind: 'audio', url: 'https://cos.example.com/audio.mp3', mimeType: 'audio/mpeg', durationSec: 3 },
      ],
    }, 'gateway-key', 'http://127.0.0.1:4000');
    assert.equal(capturedMethods.length, before + 1);
    assert.equal(capturedMethods[capturedMethods.length - 1], 'POST');
    assert.equal(capturedUrl, 'http://127.0.0.1:4000/v1/videos');
    assert.deepEqual(Object.keys(capturedBody || {}).sort(), ['FileInfos', 'OutputConfig', 'model', 'prompt', 'seconds']);
    assert.equal(capturedBody?.seconds, '5');
    assert.deepEqual(capturedBody?.FileInfos, [
      { Type: 'Url', Category: 'Image', Url: 'https://cos.example.com/image.png', Usage: 'Reference' },
      { Type: 'Url', Category: 'Video', Url: 'https://cos.example.com/video.mp4', Usage: 'Reference' },
      { Type: 'Url', Category: 'Audio', Url: 'https://cos.example.com/audio.mp3', Usage: 'Reference' },
    ]);
    assert.deepEqual(capturedBody?.OutputConfig, { Duration: 5, Resolution: resolution, AspectRatio: aspectRatio });
    for (const field of ['images', 'LastFrameUrl', 'end_image_url', 'multi_shot', 'shot_type', 'size', 'content']) {
      assert.equal(capturedBody?.[field], undefined, `${model}: forbidden reference field ${field}`);
    }
  }

  for (const model of ['minimax-h3', 'wan-3.0']) {
    const before = capturedMethods.length;
    await assert.rejects(openaiVideoAdapter.submitReference!({
      model, prompt: '缺少比例必须失败', durationSec: 5,
      references: [{ kind: 'image', url: 'https://cos.example.com/image.png', mimeType: 'image/png' }],
    }, 'gateway-key', 'http://127.0.0.1:4000'), /必须显式指定输出比例/);
    assert.equal(capturedMethods.length, before, `${model} 缺比例不得发送 undefined 或发起 POST`);
  }

  // 公司 Seedance 复用方舟 content 顺序与 LiteLLM 外层 prompt/seconds。
  for (const [model, durationSec, resolution] of [
    ['doubao-seedance-2-0-260128', 8, '1080p'],
    ['doubao-seedance-2-0-fast-260128', 8, '720p'],
    ['doubao-seedance-2-5-260628', 20, '1080p'],
  ] as const) {
    await openaiVideoAdapter.submitReference!({
      model, prompt: '保留方舟参考顺序', durationSec, aspectRatio: '9:16',
      references: [
        { kind: 'image', url: 'https://cos.example.com/image.png', mimeType: 'image/png' },
        { kind: 'video', url: 'https://cos.example.com/video.mp4', mimeType: 'video/mp4', durationSec: durationSec === 20 ? 20 : 4 },
        { kind: 'audio', url: 'https://cos.example.com/audio.mp3', mimeType: 'audio/mpeg', durationSec: 3 },
      ],
      ...(model === 'doubao-seedance-2-0-260128' ? { omniReferenceTaskType: 'edit' as const } : {}),
    }, 'gateway-key', 'http://127.0.0.1:4000');
    assert.equal(capturedUrl, 'http://127.0.0.1:4000/v1/videos');
    assert.equal(capturedBody?.prompt, '保留方舟参考顺序');
    assert.equal(capturedBody?.seconds, String(durationSec));
    assert.equal(capturedBody?.duration, durationSec);
    assert.equal(capturedBody?.resolution, resolution);
    assert.equal(capturedBody?.ratio, '9:16');
    assert.deepEqual(capturedBody?.content, [
      { type: 'text', text: '保留方舟参考顺序' },
      { type: 'image_url', image_url: { url: 'https://cos.example.com/image.png' }, role: 'reference_image' },
      { type: 'video_url', video_url: { url: 'https://cos.example.com/video.mp4' }, role: 'reference_video' },
      { type: 'audio_url', audio_url: { url: 'https://cos.example.com/audio.mp3' }, role: 'reference_audio' },
    ]);
    assert.equal(capturedBody?.omni_reference_task_type, model === 'doubao-seedance-2-5-260628' ? 'reference' : undefined);
    for (const field of ['FileInfos', 'OutputConfig', 'images', 'LastFrameUrl', 'end_image_url', 'multi_shot', 'shot_type', 'camera_fixed']) {
      assert.equal(capturedBody?.[field], undefined, `${model}: forbidden Seedance reference field ${field}`);
    }
  }

  const beforeUnsupportedReference = capturedMethods.length;
  await assert.rejects(openaiVideoAdapter.submitReference!({
    model: 'kling-2.5', prompt: 'unsupported', durationSec: 5,
    references: [{ kind: 'image', url: 'https://cos.example.com/image.png', mimeType: 'image/png' }],
  }, 'gateway-key', 'http://127.0.0.1:4000'), /不支持全能参考/);
  await assert.rejects(openaiVideoAdapter.submitReference!({
    model: 'minimax-h3', prompt: 'gate', durationSec: 5, aspectRatio: '16:9',
    references: [{ kind: 'image', url: 'https://cos.example.com/image.png', mimeType: 'image/png' }],
  }, 'gateway-key', 'https://external.example.com'), /LiteLLM/);
  assert.equal(capturedMethods.length, beforeUnsupportedReference);

  // 可灵 3.0 尾帧（2026-08-17 实测合同）：images 只放首帧，尾帧是腾讯原生
  // LastFrameUrl，比例走 OutputConfig.AspectRatio，size 在首尾帧模式被忽略不发送；
  // 时长走 OutputConfig.Duration（2026-08-18 实测：网关 LastFrameUrl 分支不透传
  // seconds，OutputConfig 字段会原样透传腾讯，Duration=10 产出 10.042s）；
  // 两张图都是 COS 预签名 URL，POST 只发回本机 LiteLLM
  const tailSubmit = await openaiVideoAdapter.submit(
    {
      model: 'kling-3.0',
      prompt: '镜头推进到产品 logo 特写',
      sourceImagePath: imagePath,
      sourceMimeType: 'image/png',
      tailImagePath,
      tailMimeType: 'image/png',
      durationSec: 5,
    },
    'gateway-key',
    'http://127.0.0.1:4000',
  );
  assert.equal(tailSubmit.providerTaskId, 'video_xxx');
  assert.equal(capturedUrl, 'http://127.0.0.1:4000/v1/videos');
  const klingTailImages = capturedBody?.images as string[];
  assert.equal(klingTailImages.length, 1);
  assert.ok(klingTailImages[0].startsWith('https://cos.example.com/ref-images/'), klingTailImages[0]);
  assert.match(klingTailImages[0], /q-sign-algorithm=sha1/);
  const klingLastFrameUrl = capturedBody?.LastFrameUrl as string;
  assert.ok(klingLastFrameUrl.startsWith('https://cos.example.com/ref-images/'), klingLastFrameUrl);
  assert.match(klingLastFrameUrl, /q-sign-algorithm=sha1/);
  assert.notEqual(klingTailImages[0], klingLastFrameUrl);
  assert.equal(capturedBody?.response_format, 'mp4');
  assert.equal(capturedBody?.size, undefined);
  assert.deepEqual(capturedBody?.OutputConfig, { AspectRatio: '4:3', Resolution: '1080P', Duration: 5 });
  // aspect_ratio 探测被网关 400 拒绝（UnknownParameter，2026-08-17），不得再发送
  assert.equal(capturedBody?.aspect_ratio, undefined);

  // Kling 2.5 首尾帧：腾讯要求 1080P；5/10 秒均显式透传，不能误用双参考图。
  for (const durationSec of [5, 10]) {
    await openaiVideoAdapter.submit({
      model: 'kling-2.5', prompt: '从首帧过渡到尾帧',
      sourceImagePath: imagePath, sourceMimeType: 'image/png',
      tailImagePath, tailMimeType: 'image/png', durationSec,
    }, 'gateway-key', 'http://127.0.0.1:4000');
    assert.equal(capturedUrl, 'http://127.0.0.1:4000/v1/videos');
    assert.equal(capturedBody?.model, 'kling-2.5');
    assert.deepEqual(capturedBody?.images, klingTailImages, '首帧必须独占 images，且与已核对的首帧一致');
    assert.equal(capturedBody?.LastFrameUrl, klingLastFrameUrl, '尾帧必须走腾讯原生字段');
    assert.deepEqual(capturedBody?.OutputConfig, { AspectRatio: '4:3', Resolution: '1080P', Duration: durationSec });
    assert.equal(capturedBody?.seconds, String(durationSec));
    assert.equal(capturedBody?.size, undefined);
    assert.equal(capturedBody?.multi_shot, undefined);
    assert.equal(capturedBody?.shot_type, undefined);
  }

  // 尺寸探测失败也必须显式要求 1080P，不得落到腾讯不支持首尾帧的默认档位。
  await openaiVideoAdapter.submit({
    model: 'kling-2.5', prompt: 'test', sourceImagePath: outsideImagePath, sourceMimeType: 'image/png',
    tailImagePath, tailMimeType: 'image/png', durationSec: 5,
  }, 'gateway-key', 'http://127.0.0.1:4000');
  assert.deepEqual(capturedBody?.OutputConfig, { Resolution: '1080P', Duration: 5 });

  const kling25TailRequest = {
    model: 'kling-2.5', prompt: 'test', sourceImagePath: imagePath, sourceMimeType: 'image/png',
    tailImagePath, tailMimeType: 'image/png', durationSec: 5,
  } as const;
  const beforeKling25Gate = capturedMethods.length;
  await assert.rejects(openaiVideoAdapter.submit(kling25TailRequest, 'gateway-key', 'https://external.example.com'), /LiteLLM/);
  const cosSecret = process.env.CREATIVE_STUDIO_COS_SECRET_KEY;
  try {
    delete process.env.CREATIVE_STUDIO_COS_SECRET_KEY;
    _resetCosMediaCacheForTest();
    await assert.rejects(openaiVideoAdapter.submit(kling25TailRequest, 'gateway-key', 'http://127.0.0.1:4000'), /CREATIVE_STUDIO_COS/);
  } finally {
    process.env.CREATIVE_STUDIO_COS_SECRET_KEY = cosSecret;
    _resetCosMediaCacheForTest();
  }
  assert.equal(capturedMethods.length, beforeKling25Gate, 'Kling 2.5 尾帧同样必须在门禁失败时禁止提交');

  // 七牛公司渠道：首帧必须走 images，尾帧是 end_image_url，不得混入腾讯字段。
  await openaiVideoAdapter.submit({
    model: 'qiniuyun/kling-3.0', prompt: '从首帧过渡至尾帧',
    sourceImagePath: imagePath, sourceMimeType: 'image/png',
    tailImagePath, tailMimeType: 'image/png', durationSec: 5,
  }, 'gateway-key', 'http://127.0.0.1:4000');
  assert.equal((capturedBody?.images as string[]).length, 1);
  assert.match(String(capturedBody?.end_image_url), /^https:\/\/cos\.example\.com\//);
  assert.match(String(capturedBody?.end_image_url), /q-signature=/);
  assert.notEqual((capturedBody?.images as string[])[0], capturedBody?.end_image_url);
  assert.equal(capturedBody?.LastFrameUrl, undefined);
  assert.equal(capturedBody?.OutputConfig, undefined);
  assert.equal(capturedBody?.image_list, undefined);
  assert.equal(capturedBody?.start_image_url, undefined);
  assert.equal(capturedBody?.mode, 'pro');
  assert.equal(capturedBody?.size, '1366x1024');
  assert.equal(capturedBody?.generate_audio, true);
  assert.equal(capturedBody?.multi_shot, true);
  assert.equal(capturedBody?.shot_type, 'intelligence', '七牛可灵智能分镜必须使用上游接受的枚举值');
  assert.equal(capturedBody?.multi_prompt, undefined);
  await openaiVideoAdapter.submit({
    model: 'qiniuyun/kling-4.0', prompt: '首尾帧',
    sourceImagePath: imagePath, sourceMimeType: 'image/png', durationSec: 3,
    tailImagePath, tailMimeType: 'image/png', multiShot: true,
  }, 'gateway-key', 'http://127.0.0.1:4000');
  const kling4Body = capturedBody as Record<string, unknown>;
  assert.equal(kling4Body.seconds, '3');
  assert.equal(kling4Body.duration, 3);
  assert.equal(kling4Body.resolution, '720p');
  assert.equal(kling4Body.size, undefined);
  assert.deepEqual(kling4Body.images, [kling4Body.start_image_url]);
  assert.match(String(kling4Body.start_image_url), /^https:\/\/cos\.example\.com\//);
  assert.match(String(kling4Body.end_image_url), /^https:\/\/cos\.example\.com\//);
  assert.notEqual(kling4Body.start_image_url, kling4Body.end_image_url);
  assert.equal(kling4Body.multi_shot, undefined);

  const largeFramePath = path.join(storageDir, 'large-transparent.png');
  // The live failed request had a 2:3 source and the gateway rejected its inferred 3:4 output.
  await sharp({ create: { width: 1600, height: 2400, channels: 4, background: '#33669980' } })
    .png({ compressionLevel: 0 }).toFile(largeFramePath);
  assert.ok(fs.statSync(largeFramePath).size > 10 * 1024 * 1024);
  const frameDimensions: number[][] = [];
  _resetCosMediaCacheForTest();
  globalThis.fetch = async (input, init) => {
    if (new Headers(init?.headers).has('range')) return new Response(null, { status: 404 });
    if (init?.method === 'PUT' && Buffer.isBuffer(init.body)) {
      const { width, height } = await sharp(init.body).metadata();
      frameDimensions.push([width, height]);
      return new Response(null, { status: 200 });
    }
    if (String(input).endsWith('/v1/videos') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      const frames = [body.start_image_url, body.end_image_url].filter(Boolean);
      if (body.size === '1080x1440') {
        return Response.json({ code: 'invalid_kling_v4_request',
          message: 'Kling v4 does not support aspect_ratio "3:4" for this operation' }, { status: 400 });
      }
      if (frames.some(url => !/\.(png|jpg)$/.test(new URL(url).pathname))) {
        return Response.json({ error: { message: '仅支持 PNG 或 JPEG 首尾帧' } }, { status: 400 });
      }
    }
    return mockFetch(input, init);
  };
  try {
    for (const withTail of [false, true]) {
      const result = await openaiVideoAdapter.submit({
        model: 'qiniuyun/kling-4.0', prompt: '自然生长', durationSec: 5, resolution: '1080p',
        sourceImagePath: largeFramePath, sourceMimeType: 'image/png',
        ...(withTail ? { aspectRatio: '3:4', tailImagePath, tailMimeType: 'image/png' } : {}),
      }, 'gateway-key', 'http://127.0.0.1:4000');
      assert.equal(result.providerTaskId, 'video_xxx');
      assert.equal((capturedBody as Record<string, unknown>).resolution, '1080p');
      assert.equal((capturedBody as Record<string, unknown>).size, undefined);
      assert.equal((capturedBody as Record<string, unknown>).aspect_ratio, undefined);
      if (withTail) assert.match(String(capturedBody?.prompt), /1242×1656[\s\S]*自然生长$/);
      else assert.equal(capturedBody?.prompt, '自然生长');
    }
    assert.deepEqual(frameDimensions, [[1600, 2400], [1599, 2132], [450, 600]]);
  } finally {
    globalThis.fetch = mockFetch;
  }

  const middleFrame = { id: 'middle', kind: 'image', path: tailImagePath, mimeType: 'image/png', byteSize: 256 } as const;
  await openaiVideoAdapter.submit({
    model: 'qiniuyun/kling-4.0', prompt: '多关键帧', durationSec: 3,
    sourceImagePath: imagePath, sourceMimeType: 'image/png', tailImagePath, tailMimeType: 'image/png',
    middleFrames: [middleFrame], resolution: '1080p',
  }, 'gateway-key', 'http://127.0.0.1:4000');
  const framesBody = capturedBody as Record<string, unknown>;
  assert.equal(framesBody.resolution, '1080p');
  assert.equal(framesBody.size, undefined);
  assert.equal(framesBody.aspect_ratio, undefined);
  assert.deepEqual(framesBody.middle_image_urls, [framesBody.end_image_url], '中间帧走独立字段');
  assert.deepEqual(framesBody.images, [framesBody.start_image_url]);
  const imageUrl = String(framesBody.start_image_url);
  const videoUrl = 'https://cos.example.com/reference.mp4';
  await openaiVideoAdapter.submitReference!({
    model: 'qiniuyun/kling-4.0', prompt: '参考图片和视频', durationSec: 3, aspectRatio: '16:9', resolution: '1080p',
    references: [
      { kind: 'image', url: imageUrl, mimeType: 'image/png' },
      { kind: 'video', url: videoUrl, mimeType: 'video/mp4', durationSec: 3 },
    ],
  }, 'gateway-key', 'http://127.0.0.1:4000');
  assert.deepEqual({ ...capturedBody }, {
    model: 'qiniuyun/kling-4.0', prompt: '参考图片和视频', seconds: '3', duration: 3, resolution: '1080p',
    aspect_ratio: '16:9', image_urls: [imageUrl], video_urls: [videoUrl],
  });
  await openaiVideoAdapter.submitReference!({
    model: 'qiniuyun/kling-4.0', prompt: '目标画幅：1242×1656 像素，3:4 竖屏。\n竖版', durationSec: 5, aspectRatio: '3:4', resolution: '1080p',
    references: [{ kind: 'image', url: imageUrl, mimeType: 'image/png' }],
  }, 'gateway-key', 'http://127.0.0.1:4000');
  assert.equal(capturedBody?.aspect_ratio, 'adaptive');
  assert.equal(capturedBody?.prompt, '【3:4 竖屏】按参考图的竖幅构图生成，全程保持 3:4 画幅。\n目标画幅：1242×1656 像素，3:4 竖屏。\n竖版');
  assert.ok(String(capturedBody?.prompt).endsWith('竖版'), '保留原运镜指令');
  assert.deepEqual(capturedBody?.image_urls, [imageUrl]);

  await openaiVideoAdapter.submit({
    model: 'qiniuyun/kling-3.0', prompt: '单镜头',
    sourceImagePath: imagePath, sourceMimeType: 'image/png', durationSec: 5, multiShot: false,
  }, 'gateway-key', 'http://127.0.0.1:4000');
  assert.equal(capturedBody?.multi_shot, false);
  assert.equal(capturedBody?.shot_type, undefined);
  assert.equal(capturedBody?.end_image_url, undefined);
  assert.equal(capturedBody?.size, '1366x1024');
  for (const durationSec of [2, 16, 3.5]) {
    capturedMethods.length = 0;
    await assert.rejects(openaiVideoAdapter.submit({
      model: 'qiniuyun/kling-3.0', prompt: 'invalid duration',
      sourceImagePath: imagePath, sourceMimeType: 'image/png', durationSec,
    }, 'gateway-key', 'http://127.0.0.1:4000'), /3–15/);
    assert.equal(capturedMethods.length, 0, 'invalid duration must fail before upload or submission');
  }
  // 同一精确模型即使只有首帧，也必须遵守本机 LiteLLM 门禁。
  capturedMethods.length = 0;
  await assert.rejects(openaiVideoAdapter.submit({
    model: 'qiniuyun/kling-3.0', prompt: 'test',
    sourceImagePath: imagePath, sourceMimeType: 'image/png', durationSec: 5,
  }, 'gateway-key', 'https://external.example.com'));
  assert.equal(capturedMethods.includes('POST'), false);

  // 公司 Seedance Fast 尾帧：images[1] 双图，显式锁定方舟 720p。
  await openaiVideoAdapter.submit(
    {
      model: 'doubao-seedance-2-0-fast-260128',
      prompt: 'test tail',
      sourceImagePath: imagePath,
      sourceMimeType: 'image/png',
      tailImagePath,
      tailMimeType: 'image/png',
      durationSec: 5,
    },
    'gateway-key',
    'http://127.0.0.1:4000',
  );
  assert.deepEqual(Object.keys(capturedBody || {}).sort(), ['images', 'model', 'prompt', 'seconds', 'size']);
  assert.equal(capturedBody?.size, '1112x834');
  assert.equal((capturedBody?.images as string[]).length, 2);

  await openaiVideoAdapter.submit({
    model: 'doubao-seedance-2-0-260128', prompt: 'test 2.0 tail',
    sourceImagePath: imagePath, sourceMimeType: 'image/png',
    tailImagePath, tailMimeType: 'image/png', durationSec: 5,
  }, 'gateway-key', 'http://127.0.0.1:4000');
  assert.deepEqual(Object.keys(capturedBody || {}).sort(), ['images', 'model', 'prompt', 'seconds', 'size']);
  assert.equal(capturedBody?.size, '1664x1248');
  assert.equal((capturedBody?.images as string[]).length, 2);

  // 公司 Seedance 2.5 尾帧（2026-09-08 开放+同日实测）：同 images[1] 双图
  // 协议；双图任务实测未进官网首尾帧强校验（按参考图模式处理），size 与
  // 单图一致按 1080p 官网像素表发送（源图 4:3 → 1664x1248），
  // 不加 response_format / multi_shot / LastFrameUrl
  await openaiVideoAdapter.submit(
    {
      model: 'doubao-seedance-2-5-260628',
      prompt: 'test 2.5 tail',
      sourceImagePath: imagePath,
      sourceMimeType: 'image/png',
      tailImagePath,
      tailMimeType: 'image/png',
      durationSec: 5,
    },
    'gateway-key',
    'http://127.0.0.1:4000',
  );
  assert.deepEqual(Object.keys(capturedBody || {}).sort(), ['images', 'model', 'prompt', 'seconds', 'size']);
  assert.equal((capturedBody?.images as string[]).length, 2);
  assert.equal(capturedBody?.size, '1664x1248');

  // tailImagePath / tailMimeType 必须成对出现
  await assert.rejects(
    openaiVideoAdapter.submit(
      {
        model: 'kling-3.0',
        prompt: 'test',
        sourceImagePath: imagePath,
        sourceMimeType: 'image/png',
        tailImagePath,
        durationSec: 5,
      },
      'gateway-key',
      'http://127.0.0.1:4000',
    ),
    /tailImagePath and tailMimeType together/,
  );

  // 未核验别名带尾帧：submit 前拒绝，不发任何请求
  const fetchBeforeUnsupportedTail = capturedMethods.length;
  await assert.rejects(
    openaiVideoAdapter.submit(
      {
        model: 'kling-2.5-fast',
        prompt: 'test',
        sourceImagePath: imagePath,
        sourceMimeType: 'image/png',
        tailImagePath,
        tailMimeType: 'image/png',
        durationSec: 5,
      },
      'gateway-key',
      'http://127.0.0.1:4000',
    ),
    /不支持首尾帧/,
  );
  assert.equal(capturedMethods.length, fetchBeforeUnsupportedTail);

  // 非回环 baseUrl：门禁失败关闭，不发任何请求（含 COS）
  const fetchBeforeNonLoopback = capturedMethods.length;
  await assert.rejects(
    openaiVideoAdapter.submit(
      {
        model: 'kling-3.0',
        prompt: 'test',
        sourceImagePath: imagePath,
        sourceMimeType: 'image/png',
        tailImagePath,
        tailMimeType: 'image/png',
        durationSec: 5,
      },
      'gateway-key',
      'https://llm-gateway.example.com',
    ),
    /LiteLLM/,
  );
  assert.equal(capturedMethods.length, fetchBeforeNonLoopback);

  // COS 未配置：transport_unavailable，禁止回退公网 URL，不发任何请求
  delete process.env.CREATIVE_STUDIO_COS_SECRET_ID;
  delete process.env.CREATIVE_STUDIO_COS_SECRET_KEY;
  delete process.env.CREATIVE_STUDIO_COS_DOMAIN;
  _resetCosMediaCacheForTest();
  process.env.CREATIVE_STUDIO_PUBLIC_BASE_URL = 'https://media.example.com';
  const fetchBeforeNoCos = capturedMethods.length;
  await assert.rejects(
    openaiVideoAdapter.submit(
      {
        model: 'kling-3.0',
        prompt: 'test',
        sourceImagePath: imagePath,
        sourceMimeType: 'image/png',
        tailImagePath,
        tailMimeType: 'image/png',
        durationSec: 5,
      },
      'gateway-key',
      'http://127.0.0.1:4000',
    ),
    /CREATIVE_STUDIO_COS/,
  );
  assert.equal(capturedMethods.length, fetchBeforeNoCos);

  // COS 上传失败：失败关闭，绝不发出 POST /v1/videos
  process.env.CREATIVE_STUDIO_COS_SECRET_ID = 'test-cos-id';
  process.env.CREATIVE_STUDIO_COS_SECRET_KEY = 'test-cos-key';
  process.env.CREATIVE_STUDIO_COS_DOMAIN = 'cos.example.com';
  delete process.env.CREATIVE_STUDIO_PUBLIC_BASE_URL;
  _resetCosMediaCacheForTest();
  const videoPostsDuringCosFailure: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = String(input);
    if (requestUrl.includes('/v1/videos') && init?.method === 'POST') {
      videoPostsDuringCosFailure.push(requestUrl);
    }
    if (requestUrl.includes('cos.example.com')) {
      return new Response('cos unavailable', { status: 500 });
    }
    return mockFetch(input, init);
  }) as typeof fetch;
  await assert.rejects(
    openaiVideoAdapter.submit(
      {
        model: 'kling-3.0',
        prompt: 'test',
        sourceImagePath: imagePath,
        sourceMimeType: 'image/png',
        tailImagePath,
        tailMimeType: 'image/png',
        durationSec: 5,
      },
      'gateway-key',
      'http://127.0.0.1:4000',
    ),
    /上传 COS 失败/,
  );
  assert.equal(videoPostsDuringCosFailure.length, 0);
  globalThis.fetch = mockFetch;
  delete process.env.CREATIVE_STUDIO_COS_SECRET_ID;
  delete process.env.CREATIVE_STUDIO_COS_SECRET_KEY;
  delete process.env.CREATIVE_STUDIO_COS_DOMAIN;
  _resetCosMediaCacheForTest();
  process.env.CREATIVE_STUDIO_PUBLIC_BASE_URL = 'http://192.168.1.10:3000';

  const pollResult = await openaiVideoAdapter.poll(
    'video_xxx',
    'gateway-key',
    'https://llm-gateway.example.com/',
  );

  assert.equal(pollResult.status, 'succeeded');
  assert.equal(pollResult.videoUrl, 'https://llm-gateway.example.com/v1/videos/video_xxx/content');
  assert.equal(capturedMethods[capturedMethods.length - 1], 'GET');
  assert.equal(capturedUrl, 'https://llm-gateway.example.com/v1/videos/video_xxx');
  assert.equal(capturedHeaders?.get('authorization'), 'Bearer gateway-key');

  // 完成态不带产物 URL：回退用原始任务 id 拼 /content 下载地址
  const noUrlPollResult = await openaiVideoAdapter.poll(
    'video_no_url',
    'gateway-key',
    'https://llm-gateway.example.com/',
  );
  assert.equal(noUrlPollResult.status, 'succeeded');
  assert.equal(noUrlPollResult.videoUrl, 'https://llm-gateway.example.com/v1/videos/video_no_url/content');

  const secretApiKey = 'gateway key/?';
  const encodedApiKey = encodeURIComponent(secretApiKey);
  const sasUrl = 'https://account.blob.core.windows.net/c/video.mp4?sv=1&sig=azure-secret';
  const assertSecretFree = (value: unknown) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    assert.doesNotMatch(text, /gateway key\/\?|azure-secret|(?:^|[?&])sig=|(?:^|[?&])sv=/i);
    assert.equal(text.toLowerCase().includes(encodedApiKey.toLowerCase()), false);
    assert.match(text, /\?\[query redacted\]/);
  };
  const secretRequest = {
    model: 'kling-3.0',
    prompt: 'test',
    sourceImagePath: imagePath,
    sourceMimeType: 'image/png' as const,
    durationSec: 5,
  };

  globalThis.fetch = (async () => new Response(JSON.stringify({
    error: `raw=${secretApiKey}; encoded=${encodedApiKey}; url=${sasUrl}`,
    code: 'E_SUBMIT', retry: false,
  }), { status: 403, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
  await assert.rejects(
    openaiVideoAdapter.submit(secretRequest, secretApiKey, 'https://llm-gateway.example.com'),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assertSecretFree(error.message);
      return true;
    },
  );

  globalThis.fetch = (async () => new Response(JSON.stringify({
    id: 'video_secret', status: 'queued',
    diagnostic: `raw=${secretApiKey}; encoded=${encodedApiKey}; url=${sasUrl}`,
    authorization: 'Bearer bearer-secret',
    code: 'E_QUEUED', retry: false,
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
  const sanitizedSubmit = await openaiVideoAdapter.submit(secretRequest, secretApiKey, 'https://llm-gateway.example.com');
  assertSecretFree(sanitizedSubmit.rawResponse);
  assert.doesNotMatch(JSON.stringify(sanitizedSubmit.rawResponse), /bearer-secret/i);
  assert.equal((sanitizedSubmit.rawResponse as Record<string, unknown>).authorization, 'Bearer [REDACTED]');
  assert.equal((sanitizedSubmit.rawResponse as Record<string, unknown>).code, 'E_QUEUED');
  assert.equal((sanitizedSubmit.rawResponse as Record<string, unknown>).retry, false);

  globalThis.fetch = (async () => new Response(JSON.stringify({
    error: `raw=${secretApiKey}; encoded=${encodedApiKey}; url=${sasUrl}`,
    code: 'E_POLL', retry: false,
  }), { status: 429, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
  const rejectedPoll = await openaiVideoAdapter.poll('video_secret', secretApiKey, 'https://llm-gateway.example.com');
  assert.equal(rejectedPoll.status, 'unknown');
  assert.equal(rejectedPoll.videoUrl, undefined);
  assertSecretFree(rejectedPoll.errorMessage);
  assertSecretFree(rejectedPoll.rawResponse);
  assert.equal((rejectedPoll.rawResponse as Record<string, unknown>).code, 'E_POLL');
  assert.equal((rejectedPoll.rawResponse as Record<string, unknown>).retry, false);

  globalThis.fetch = (async () => new Response(JSON.stringify({
    id: 'video_secret', status: 'failed', progress: 100,
    error: { message: `get meta data failed, status code:302; raw=${secretApiKey}; encoded=${encodedApiKey}; url=${sasUrl}` },
    code: 'E_TASK', retry: false,
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
  const failedPoll = await openaiVideoAdapter.poll('video_secret', secretApiKey, 'https://llm-gateway.example.com');
  assert.equal(failedPoll.status, 'failed');
  assert.equal(failedPoll.videoUrl, undefined);
  assert.match(failedPoll.errorMessage ?? '', /get meta data failed/);
  assertSecretFree(failedPoll.errorMessage);
  assertSecretFree(failedPoll.rawResponse);
  assert.equal((failedPoll.rawResponse as Record<string, unknown>).code, 'E_TASK');
  assert.equal((failedPoll.rawResponse as Record<string, unknown>).retry, false);
  for (const [upstream, expected] of [
    ['initializing', 'pending'], ['queued', 'pending'], ['in_progress', 'processing'],
    ['downloading', 'processing'], ['uploading', 'processing'], ['unreported_status', 'unknown'],
  ]) {
    globalThis.fetch = async () => new Response(JSON.stringify({id:'poll-id-without-model',status:upstream}));
    const result = await openaiVideoAdapter.poll('original-submit-id', 'gateway-key', 'http://127.0.0.1:4000');
    assert.equal(result.status, expected);
    assert.equal(result.videoUrl, undefined);
  }
} finally {
  const { _setCompanyTailFrameRuntimeInspectorForTest: resetInspector } = await import('../lib/company-gateway-tail-frame.ts');
  resetInspector(null);
  globalThis.fetch = originalFetch;
  os.networkInterfaces = originalNetworkInterfaces;
  delete process.env.CREATIVE_STUDIO_PUBLIC_BASE_URL;
  delete process.env.CREATIVE_STUDIO_DATA_ROOT;
  delete process.env.CREATIVE_STUDIO_COS_SECRET_ID;
  delete process.env.CREATIVE_STUDIO_COS_SECRET_KEY;
  delete process.env.CREATIVE_STUDIO_COS_DOMAIN;
  _resetCosMediaCacheForTest();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log('openai-video adapter tests passed');
