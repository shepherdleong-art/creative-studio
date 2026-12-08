import { BUILTIN_OPENING_CODES } from './media-core/production-codes.ts';
import { resolveCoreUsagePlan } from './usage-pricing.ts';
import { getDb } from './db.ts';
import { isPlaceholderValue } from './video-auth.ts';
import { defaultScriptProviderConfigs } from './script-providers/config.ts';
import { QINIU_IMAGE_26_MODELS, QINIU_IMAGE_MEDIUM_MODEL, QINIU_IMAGE_MEDIUM_PROVIDER_ID } from './company-qiniu-image-models.ts';
import { COMPANY_SEEDREAM_50_PRO_MODEL, COMPANY_SEEDREAM_55 } from './company-seedream-image.ts';
import { QINIU_KLING_4_MODEL, QINIU_KLING_4_PROVIDER_ID, QINIU_KLING_4_PROVIDER_NAME } from './company-qiniu-kling-4.ts';
import {
  UNIFIED_IMAGE_ANCHOR_ID,
  UNIFIED_IMAGE_DISPLAY_NAME,
  UNIFIED_IMAGE_MODEL_KEY,
  UNIFIED_KLING3_ANCHOR_ID,
  UNIFIED_KLING3_DISPLAY_NAME,
  UNIFIED_KLING3_MODEL_KEY,
} from './media-core/unified-media/catalog.ts';

// 公司供应商统一经本机 LiteLLM 代理（127.0.0.1:4000）转发；代理不校验调用方
// Bearer（上游真实 Key 由包内 config.yaml 持有），所以种子里的 apiKey 只需非空
// 且不被占位清理识别——不能含 'example.com' / 'your-'（见 video-auth.ts）。
// 这两项只在新库首次播种时写入；已有库的用户配置不会被覆盖。
export const COMPANY_LITELLM_BASE_URL = `http://127.0.0.1:${process.env.CREATIVE_STUDIO_LITELLM_PORT || '4000'}`;
const COMPANY_LITELLM_PLACEHOLDER_KEY = 'litellm-local-passthrough';

export function seedProviders() {
  const db = getDb();
  cleanPlaceholderKeys(db);
  ensureCompanyImageProviders(db);
  ensureCompanySeedream55Provider(db);
  ensureCompanyQiniuImage26Providers(db);
  ensureUnifiedImageAnchor(db);
}

function ensureUnifiedImageAnchor(db: ReturnType<typeof getDb>) {
  db.prepare(`
    INSERT INTO providers
      (id, name, baseUrl, apiKeyEnv, apiKey, model, type, enabled, defaultCostPerImage)
    SELECT ?, ?, '', '', '', ?, 'unified-image', 1, NULL
    WHERE NOT EXISTS (SELECT 1 FROM providers WHERE id = ?)
  `).run(
    UNIFIED_IMAGE_ANCHOR_ID,
    UNIFIED_IMAGE_DISPLAY_NAME,
    UNIFIED_IMAGE_MODEL_KEY,
    UNIFIED_IMAGE_ANCHOR_ID,
  );
}

/**
 * 公司图片供应商（经本机 LiteLLM）开箱即用补种。
 * 只在 canonical ID 缺失时插入；同模型的手工/公网配置仍可并存，且已有
 * canonical 行的连接、模型与启用状态不会被覆盖；固定图片价格跟随计价表同步。
 */
function ensureCompanyImageProviders(db: ReturnType<typeof getDb>) {
  const providers = [
    {
      id: 'company-gateway-image2-medium',
      name: '公司网关 image2-medium',
      model: 'image2-medium',
      defaultCostPerImage: 1.58,
    },
    {
      id: QINIU_IMAGE_MEDIUM_PROVIDER_ID,
      name: '公司网关 七牛云 GPT Image 2 Medium',
      model: QINIU_IMAGE_MEDIUM_MODEL,
      defaultCostPerImage: 0.25,
    },
    {
      id: 'company-gateway-seedream-5-0-pro',
      name: '公司 Seedream 5.0 Pro',
      model: COMPANY_SEEDREAM_50_PRO_MODEL,
      defaultCostPerImage: 0.61,
    },
    {
      id: 'company-gateway-nano-banana-pro',
      name: '公司 Nano Banana Pro',
      model: 'nano-banana-3.0',
      defaultCostPerImage: 1.27,
    },
    {
      id: 'company-gateway-nano-banana-2',
      name: '公司 Nano Banana 2',
      model: 'nano-banana-3.1',
      defaultCostPerImage: 0.82,
    },
  ];
  const insert = db.prepare(`
    INSERT INTO providers
      (id, name, baseUrl, apiKeyEnv, apiKey, model, type, enabled, defaultCostPerImage)
    SELECT
      ?, ?, ?, 'COMPANY_API_KEY', ?, ?, 'gateway-task-image', 1, ?
    WHERE NOT EXISTS (
      SELECT 1 FROM providers
      WHERE id = ?
    )
  `);
  for (const provider of providers) {
    insert.run(
      provider.id,
      provider.name,
      COMPANY_LITELLM_BASE_URL,
      COMPANY_LITELLM_PLACEHOLDER_KEY,
      provider.model,
      provider.defaultCostPerImage,
      provider.id,
    );
    const plan = resolveCoreUsagePlan({ providerTable: 'providers', providerId: provider.id, providerName: provider.name, providerType: 'gateway-task-image', configuredModel: provider.model, requestModel: provider.model });
    if (plan) db.prepare(`UPDATE providers SET defaultCostPerImage = ? WHERE id = ? AND type = 'gateway-task-image' AND model = ?`).run(plan.unitPriceMicros / 1_000_000, provider.id, provider.model);
  }
}

export function ensureCompanySeedream55Provider(db: ReturnType<typeof getDb>) {
  const { id, name, model } = COMPANY_SEEDREAM_55;
  const type = 'gateway-task-image';
  const plan = resolveCoreUsagePlan({
    providerTable: 'providers', providerId: id, providerName: name,
    providerType: type, configuredModel: model, requestModel: model,
  });
  if (!plan) return;
  const cost = plan.unitPriceMicros / 1_000_000;
  db.prepare(`
    INSERT INTO providers
      (id, name, baseUrl, apiKeyEnv, apiKey, model, type, enabled, defaultCostPerImage)
    SELECT ?, ?, baseUrl, apiKeyEnv, apiKey, ?, type, enabled, ?
    FROM providers
    WHERE id = 'company-gateway-seedream-5-0-pro' AND model = ? AND type = ?
      AND length(trim(baseUrl)) > 0 AND length(trim(apiKey)) > 0
    ON CONFLICT (id) DO NOTHING
  `).run(id, name, model, cost, COMPANY_SEEDREAM_50_PRO_MODEL, type);
  db.prepare(`UPDATE providers SET defaultCostPerImage = ?
    WHERE id = ? AND type = ? AND model = ? AND defaultCostPerImage IS NOT ?`).run(cost, id, type, model, cost);
}

export function ensureCompanyQiniuImage26Providers(db: ReturnType<typeof getDb>) {
  // 受控名额按地址＋凭据映射。继承 Medium 的现有连接以加入同一个七牛池，
  // 包括服务器上已有的专用端口和七牛账号标识。
  const insert = db.prepare(`
    INSERT INTO providers
      (id, name, baseUrl, apiKeyEnv, apiKey, model, type, enabled, defaultCostPerImage)
    SELECT ?, ?, baseUrl, apiKeyEnv, apiKey, ?, type, enabled, ?
    FROM providers
    WHERE id = ? AND model = ? AND type = 'gateway-task-image'
      AND length(trim(baseUrl)) > 0 AND length(trim(apiKey)) > 0
    ON CONFLICT (id) DO NOTHING
  `);
  for (const { id, name, model } of QINIU_IMAGE_26_MODELS) {
    const plan = resolveCoreUsagePlan({
      providerTable: 'providers', providerId: id, providerName: name,
      providerType: 'gateway-task-image', configuredModel: model, requestModel: model,
    });
    if (plan) insert.run(id, name, model, plan.unitPriceMicros / 1_000_000, QINIU_IMAGE_MEDIUM_PROVIDER_ID, QINIU_IMAGE_MEDIUM_MODEL);
  }
}

function cleanPlaceholderKeys(db: ReturnType<typeof getDb>) {
  const rows = db.prepare(
    `SELECT id, apiKey FROM providers WHERE apiKey IS NOT NULL AND apiKey != ''`
  ).all() as Array<{ id: string; apiKey: string }>;

  for (const row of rows) {
    if (isPlaceholderValue(row.apiKey)) {
      db.prepare(`UPDATE providers SET apiKey = '' WHERE id = ?`).run(row.id);
    }
  }
}

export function seedVideoProviders() {
  const db = getDb();

  const existing = db.prepare(`SELECT COUNT(*) as count FROM video_providers`).get() as { count: number };
  if (existing.count === 0) {
  const providers = [
    {
      id: 'kling-3',
      name: '可灵 3.0',
      type: 'kling',
      baseUrlEnv: 'KLING_VIDEO_BASE_URL',
      apiKeyEnv: 'KLING_VIDEO_API_KEY',
      modelEnv: 'KLING_VIDEO_MODEL',
      defaultModel: 'kling-v3',
      enabled: 1,
      defaultDurationSec: 5,
      baseUrl: '',
      apiKey: '',
      accessKey: '',
      secretKey: '',
    },
    {
      id: 'jimeng-2',
      name: '即梦 1.5 Pro (Seedance)',
      type: 'jimeng',
      baseUrlEnv: 'JIMENG_VIDEO_BASE_URL',
      apiKeyEnv: 'JIMENG_VIDEO_API_KEY',
      modelEnv: 'JIMENG_VIDEO_MODEL',
      defaultModel: 'doubao-seedance-1-5-pro-251215',
      enabled: 1,
      defaultDurationSec: 5,
      baseUrl: '',
      apiKey: '',
      accessKey: '',
      secretKey: '',
    },
  ];

  const insert = db.prepare(
    `INSERT INTO video_providers (id, name, type, baseUrlEnv, apiKeyEnv, modelEnv, defaultModel, enabled, defaultDurationSec, baseUrl, apiKey, accessKey, secretKey)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  for (const p of providers) {
    insert.run(p.id, p.name, p.type, p.baseUrlEnv, p.apiKeyEnv, p.modelEnv, p.defaultModel, p.enabled, p.defaultDurationSec, p.baseUrl, p.apiKey, p.accessKey, p.secretKey);
  }
  }

  ensureCompanyVideoProviders(db);
  ensureUnifiedKlingAnchor(db);
}

function ensureUnifiedKlingAnchor(db: ReturnType<typeof getDb>) {
  db.prepare(`
    INSERT INTO video_providers
      (id, name, type, baseUrlEnv, apiKeyEnv, modelEnv, defaultModel, enabled,
       defaultDurationSec, baseUrl, apiKey, accessKey, secretKey)
    SELECT ?, ?, 'openai-video', '', '', '', ?, 1, 5, '', '', '', ''
    WHERE NOT EXISTS (SELECT 1 FROM video_providers WHERE id = ?)
  `).run(
    UNIFIED_KLING3_ANCHOR_ID,
    UNIFIED_KLING3_DISPLAY_NAME,
    UNIFIED_KLING3_MODEL_KEY,
    UNIFIED_KLING3_ANCHOR_ID,
  );
}

/**
 * 公司视频供应商（腾讯/七牛可灵 3.0 / 即梦 Seedance 2.0 Fast / 即梦 Seedance 2.5，经本机
 * LiteLLM）开箱即用补种。
 * 别名必须与 config.yaml 的 model_name 一致；尾帧 allowlist 见
 * lib/company-gateway-tail-frame.ts，各渠道协议与验证记录见 docs/reference/公司网关与COS中转.md。
 * 只在 canonical ID 缺失时插入；同模型的手工/公网
 * 配置仍可并存，且已有 canonical 行的用户配置不会被覆盖。
 */
function ensureCompanyVideoProviders(db: ReturnType<typeof getDb>) {
  const companyProviders = [
    {
      id: 'company-seedance-2-0',
      name: '公司即梦 Seedance 2.0 · 1080p',
      modelEnv: 'COMPANY_SEEDANCE_2_0_VIDEO_MODEL',
      defaultModel: 'doubao-seedance-2-0-260128',
    },
    {
      id: 'company-minimax-h3',
      name: '公司 MiniMax H3 · 2K',
      modelEnv: 'COMPANY_MINIMAX_H3_VIDEO_MODEL',
      defaultModel: 'minimax-h3',
    },
    {
      id: 'company-wan-3-0',
      name: '公司万相 Wan 3.0 · 1080p',
      modelEnv: 'COMPANY_WAN_3_0_VIDEO_MODEL',
      defaultModel: 'wan-3.0',
    },
    {
      id: 'company-kling-2-5',
      name: '公司可灵 2.5 · 1080p',
      modelEnv: 'COMPANY_KLING_2_5_VIDEO_MODEL',
      defaultModel: 'kling-2.5',
    },
    {
      id: 'company-kling-3-0',
      name: '公司可灵 3.0',
      modelEnv: 'COMPANY_KLING_VIDEO_MODEL',
      defaultModel: 'kling-3.0',
    },
    {
      id: 'company-qiniuyun-kling-3-0',
      name: '公司七牛可灵 3.0',
      modelEnv: 'COMPANY_QINIUYUN_KLING_VIDEO_MODEL',
      defaultModel: 'qiniuyun/kling-3.0',
    },
    {
      id: 'company-seedance-2-0-fast',
      name: '公司即梦 Seedance 2.0 Fast',
      modelEnv: 'COMPANY_SEEDANCE_VIDEO_MODEL',
      defaultModel: 'doubao-seedance-2-0-fast-260128',
    },
    {
      id: 'company-seedance-2-5',
      name: '公司即梦 Seedance 2.5',
      modelEnv: 'COMPANY_SEEDANCE_2_5_VIDEO_MODEL',
      defaultModel: 'doubao-seedance-2-5-260628',
    },
  ];

  const insert = db.prepare(`
    INSERT INTO video_providers
      (id, name, type, baseUrlEnv, apiKeyEnv, modelEnv, defaultModel, enabled, defaultDurationSec, baseUrl, apiKey, accessKey, secretKey)
    SELECT ?, ?, 'openai-video', 'COMPANY_VIDEO_BASE_URL', 'COMPANY_VIDEO_API_KEY', ?, ?, 1, 5, ?, ?, '', ''
    WHERE NOT EXISTS (
      SELECT 1 FROM video_providers
      WHERE id = ?
    )
  `);

  for (const p of companyProviders) {
    insert.run(p.id, p.name, p.modelEnv, p.defaultModel, COMPANY_LITELLM_BASE_URL, COMPANY_LITELLM_PLACEHOLDER_KEY, p.id);
  }
  ensureCompanyQiniuKling4Provider(db);
}

export function ensureCompanyQiniuKling4Provider(db: ReturnType<typeof getDb>) {
  // 七牛可灵的现有地址与账号标识映射到同一名额池。
  db.prepare(`
    INSERT INTO video_providers
      (id, name, type, baseUrlEnv, apiKeyEnv, modelEnv, defaultModel, enabled, defaultDurationSec, baseUrl, apiKey, accessKey, secretKey)
    SELECT ?, ?, type, baseUrlEnv, apiKeyEnv, 'COMPANY_QINIUYUN_KLING_4_0_VIDEO_MODEL', ?, enabled, 5, baseUrl, apiKey, '', ''
    FROM video_providers
    WHERE id = 'company-qiniuyun-kling-3-0' AND type = 'openai-video' AND defaultModel = 'qiniuyun/kling-3.0'
      AND length(trim(baseUrl)) > 0 AND length(trim(apiKey)) > 0
    ON CONFLICT (id) DO NOTHING
  `).run(QINIU_KLING_4_PROVIDER_ID, QINIU_KLING_4_PROVIDER_NAME, QINIU_KLING_4_MODEL);
}

export function seedScriptProviders() {
  const db = getDb();

  // 新库首次播种时，GPT 与 DeepSeek V4.1 Flash 直接指向公司供应商（本机 LiteLLM + 公司模型），
  // 开箱即用；ON CONFLICT 不更新 name/baseUrl/apiKey/model/executionScope/
  // supportsVision，已有库的用户配置保持不变。
  const insert = db.prepare(`
    INSERT INTO script_providers
      (id, name, type, apiStyle, baseUrl, apiKey, model, keyEnv, baseUrlEnv, modelEnv, defaultBaseUrl, defaultModel, maxTokens, enabled, isBuiltin, executionScope, supportsVision)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      keyEnv = excluded.keyEnv,
      baseUrlEnv = excluded.baseUrlEnv,
      modelEnv = excluded.modelEnv,
      defaultBaseUrl = excluded.defaultBaseUrl,
      defaultModel = excluded.defaultModel,
      isBuiltin = 1
  `);

  for (const config of defaultScriptProviderConfigs) {
    if (db.prepare('SELECT 1 FROM script_provider_seed_suppressions WHERE providerId = ?').get(config.id)) continue;
    const isCompanyGpt = config.id === 'gpt';
    insert.run(
      config.id,
      config.name,
      config.id === 'gemini' ? 'gemini' : 'openai-compatible',
      config.apiStyle,
      isCompanyGpt ? COMPANY_LITELLM_BASE_URL : '',
      isCompanyGpt ? COMPANY_LITELLM_PLACEHOLDER_KEY : '',
      isCompanyGpt ? 'GPT-5-6-Luna-Standard' : '',
      config.keyEnv,
      config.baseUrlEnv,
      config.modelEnv,
      config.defaultBaseUrl,
      config.defaultModel,
      config.maxTokens,
      isCompanyGpt ? 'company' : 'external',
      isCompanyGpt ? 1 : 0
    );
  }
  const companyDeepSeekId = 'company-deepseek-v4-1-flash-openai';
  if (!db.prepare('SELECT 1 FROM script_provider_seed_suppressions WHERE providerId = ?').get(companyDeepSeekId)) {
    // 团队服务器可能使用非 4000 的本机 LiteLLM 端口或自定义 master_key；优先沿用已有公司 gpt 行的回环连接配置。
    const companyGpt = db.prepare(`
      SELECT baseUrl, apiKey FROM script_providers
      WHERE id = 'gpt' AND executionScope = 'company'
    `).get() as { baseUrl?: string; apiKey?: string } | undefined;
    const inheritedBaseUrl = (companyGpt?.baseUrl || '').trim();
    const useInheritedBaseUrl = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(inheritedBaseUrl);
    const deepSeekBaseUrl = useInheritedBaseUrl ? inheritedBaseUrl : COMPANY_LITELLM_BASE_URL;
    const deepSeekApiKey = useInheritedBaseUrl && (companyGpt?.apiKey || '').trim()
      ? companyGpt!.apiKey!.trim()
      : COMPANY_LITELLM_PLACEHOLDER_KEY;
    insert.run(
      companyDeepSeekId,
      'DeepSeek V4.1 Flash',
      'openai-compatible',
      'openai-compatible',
      deepSeekBaseUrl,
      deepSeekApiKey,
      'DeepSeek-V4-1-Flash-OpenAi',
      '',
      '',
      '',
      deepSeekBaseUrl,
      'DeepSeek-V4-1-Flash-OpenAi',
      16384,
      'company',
      1,
    );
  }
  // 存量兼容：规范 gpt 行如果 type 为空，补种为 openai-compatible，保证用量身份可匹配。
  db.prepare(`
    UPDATE script_providers
    SET type = 'openai-compatible'
    WHERE id = 'gpt' AND (type IS NULL OR trim(type) = '')
  `).run();
}

export function seedMotionTemplates() {
  const db = getDb();

  // category 恒为 camera_motion（随机填充与面板都按它过滤），不再逐条声明。
  // inRandomPool 缺省入池；个别模板（如开头的场景变身）语义特殊，显式关池，
  // 只在 INSERT 时给初始值——DO UPDATE 不碰它，用户后续手动开关不会被播种重置。
  const templates: Array<{
    id: string;
    name: string;
    description: string;
    prompt: string;
    inRandomPool?: boolean;
  }> = [
    // ── 以下 10 条直接对齐视频模型自带的运镜词表 ──────────────────────
    // 用模型训练过的词（推进 / 拉远 / 右摇 / 上摇…），比自造措辞可靠得多。
    {
      id: 'slow-push-in',
      name: '推进',
      description: '镜头向主体缓慢靠近，突出产品质感。',
      prompt: '以当前图片为首帧，镜头推进，向主体缓慢靠近，运动平稳自然。保持产品结构、材质、比例、颜色和画面构图稳定，不要添加文字，不要让主体变形。',
    },
    {
      id: 'steady-pull-back',
      name: '拉远',
      description: '镜头匀速退离主体，交代整体环境，适合收尾。',
      prompt: '以当前图片为首帧，镜头拉远，缓慢退离主体，逐渐展现主体与整体环境的关系，运动匀速自然。保持产品结构、材质、比例、颜色和画面构图稳定，不要添加文字，不要让主体变形。',
    },
    {
      id: 'gentle-static',
      name: '固定镜头',
      description: '机位和光线都不动，只有极轻微的环境微动。',
      prompt: '以当前图片为首帧，固定镜头，机位与镜头全程不动，光线保持恒定，仅有布料、蒸汽、微尘一类极轻微的环境微动。保持产品结构、材质、比例、颜色和构图稳定，不要添加文字。',
    },
    {
      id: 'handheld-drift',
      name: '手持镜头',
      description: '模拟手持呼吸感，给静物加一点活气。',
      prompt: '以当前图片为首帧，手持镜头，画面带有轻微的呼吸感和自然晃动，不产生明显位移。保持产品结构、材质、比例、颜色和构图稳定，不要添加文字，不要让主体变形。',
    },
    {
      id: 'subtle-orbit',
      name: '环绕',
      // 和 orbit-subject 的分别写死在措辞里：这条是「一小段弧线」。
      description: '绕主体走一小段侧向弧线，增强立体感。',
      prompt: '以当前图片为首帧，镜头环绕，绕主体走一小段侧向弧线，幅度小、速度慢、运动平稳。保持产品结构、材质、比例、颜色和构图稳定，不要添加文字。',
    },
    {
      id: 'orbit-subject',
      name: '围绕主体运镜',
      description: '以主体为圆心持续绕行，比「环绕」幅度大。',
      prompt: '以当前图片为首帧，围绕主体运镜，镜头以主体为圆心持续绕行，始终把主体保持在画面中心，运动连贯平稳。保持产品结构、材质、比例、颜色稳定，不要添加文字，不要让主体变形。',
    },
    {
      id: 'follow-subject',
      name: '跟随',
      description: '镜头与主体保持固定距离一路跟着走。',
      prompt: '以当前图片为首帧，跟随镜头，镜头与主体保持相对稳定的距离一路跟随移动，主体始终完整清晰地留在画面内。保持产品结构、材质、比例、颜色稳定，不要添加文字，不要产生畸变。',
    },
    {
      id: 'pan-right',
      name: '右摇',
      description: '机位不动，镜头原地向右转。',
      prompt: '以当前图片为首帧，镜头右摇，机位固定不动，只让镜头原地向右转动，不做任何平移。保持产品结构、材质、比例、颜色稳定，不要添加文字，不要产生畸变。',
    },
    {
      id: 'tilt-up',
      name: '上摇',
      description: '机位不动，镜头由下往上摇起，突出体量感。',
      prompt: '以当前图片为首帧，镜头上摇，机位固定不动，镜头由下向上缓慢摇起，突出主体的体量与气势。保持产品结构、材质、比例、颜色稳定，不要添加文字，不要让主体变形。',
    },
    {
      id: 'tilt-down',
      name: '下摇',
      description: '机位不动，镜头由上往下摇落，交代主体与台面的关系。',
      prompt: '以当前图片为首帧，镜头下摇，机位固定不动，镜头由上向下缓慢摇落，逐渐显露主体与台面的关系。保持产品结构、材质、比例、颜色稳定，不要添加文字，不要让主体变形。',
    },

    // ── 词表之外只补这一条 ──────────────────────────────────────────
    {
      id: 'pan-left',
      name: '左摇',
      // 词表里只给了右摇，左摇是同一个动作的反向，白送的变体。
      description: '右摇的反向，用来错开重复感。',
      prompt: '以当前图片为首帧，镜头左摇，机位固定不动，只让镜头原地向左转动，不做任何平移。保持产品结构、材质、比例、颜色稳定，不要添加文字，不要产生畸变。',
    },

    // ── 开头用的场景变身（用户自定义转内置，2026-09-18）───────────────
    // 不是运镜：整段描述场景从空到首帧的变化，开头一格用。默认不进随机池，
    // 避免批量填充把每个镜头都洗成装修/变身画面。文案按用户定稿原样收录，
    // 不套「以当前图片为首帧 / 不要添加文字」的运镜安全壳。
    {
      id: 'carton-explosion',
      name: '纸箱爆炸',
      description: '开头用',
      prompt: '空无一物的场景里放着一个纸箱，纸箱突然炸开，家具和软装飞出来，很快将场景布置好，变成首帧图的样子。',
      inRandomPool: false,
    },
    {
      id: 'bare-shell-renovation',
      name: '毛坯房变身',
      description: '开头用',
      prompt: '延时摄影，原本空旷的毛坯房空间里几个工人忙碌装修，很快将家具和软装布置好，变成首帧图的样子。',
      inRandomPool: false,
    },
    {
      id: 'giant-hand-place',
      name: '手放家居',
      description: '开头用',
      prompt: '一只大手将家具放入空白的空间里，其他家具和软装自然飞入空间，最后布置成首帧图的模样。',
      inRandomPool: false,
    },
    {
      id: 'magic-growth',
      name: '自然生长',
      description: '开头用',
      prompt: '原本空白的场景里，家具和软装自然生长出来，像魔法一样，最终变成首帧图的样子。',
      inRandomPool: false,
    },
  ];

  // 逐行幂等写入（而非空表才种子），让老库也能拿到后续新增的模板。
  // 这里用 upsert 而不是 INSERT OR IGNORE：detail-push 原先的措辞和 slow-push-in
  // 是同一个镜头动作（六条里有两条是推进），老库必须能拿到修正后的文案，否则
  // 批量填充洗出来的画面还是三分之一在推镜头。DO UPDATE 上的 WHERE 保证只改
  // 内置行，用户自建模板（isBuiltin = 0）永远不会被种子覆盖。
  // inRandomPool 只随 INSERT 给初始值，不进 DO UPDATE——用户在面板里的手动
  // 开关（含内置行）不会被播种重置。
  const upsert = db.prepare(
    `INSERT INTO video_prompt_templates (id, name, description, prompt, category, isBuiltin, inRandomPool)
     VALUES (@id, @name, @description, @prompt, 'camera_motion', 1, @inRandomPool)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       description = excluded.description,
       prompt = excluded.prompt,
       category = excluded.category
     WHERE video_prompt_templates.isBuiltin = 1`
  );



  // 退役的内置模板：措辞和别的条目撞脸（detail-push 是推进、横移和左右摇
  // 分不开、升降和上下摇分不开），留着只会让批量填充洗出重复画面。
  const retiredBuiltinIds = [
    'detail-push',
    'left-to-right-slide',
    'right-to-left-slide',
    'slow-pan',
    'pedestal-up',
    'pedestal-down',
    'tilt-up-hero',
    'tilt-down-overview',
    // 这两条不是运镜（一个动焦点一个动光），不在词表里，去掉。
    'rack-focus',
    'light-drift',
  ];

  // video_jobs.templateId 有外键指向这张表，被历史任务引用的行删不掉、也不该
  // 删——那是那条视频的出处。所以只清理没人引用的内置行；仍被引用的留在库里，
  // 代价只是选择器里多一个旧条目。用户自建模板（isBuiltin = 0）一律不碰。
  const retire = db.prepare(
    `DELETE FROM video_prompt_templates
     WHERE id = ?
       AND isBuiltin = 1
       AND NOT EXISTS (SELECT 1 FROM video_jobs WHERE video_jobs.templateId = ?)`
  );

  const writeAll = db.transaction(() => {
    for (const t of templates) {
      upsert.run({
        id: t.id,
        name: t.name,
        description: t.description,
        prompt: t.prompt,
        inRandomPool: t.inRandomPool === false ? 0 : 1,
      });
    }
    for (const [id, code] of Object.entries(BUILTIN_OPENING_CODES)) {
      db.prepare(`UPDATE video_prompt_templates SET openingCode=? WHERE id=? AND isBuiltin=1 AND openingCode IS NULL
        AND NOT EXISTS (SELECT 1 FROM video_prompt_templates WHERE openingCode=? COLLATE NOCASE AND ownerKey='local')`).run(code, id, code);
    }
    for (const id of retiredBuiltinIds) retire.run(id, id);
  });
  writeAll();
}

export function seedAllVideo() {
  seedVideoProviders();
  seedMotionTemplates();
  seedScriptProviders();
}
