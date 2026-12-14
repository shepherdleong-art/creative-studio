'use client';

import { resolveCoreUsagePlan } from '@/lib/usage-pricing';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'next/navigation';
import { Icon, type IconName } from '@/components/ui/Icon';
import PageToolbar from '@/components/team/PageToolbar';
import { useTeamRole } from '@/components/team/useTeamRole';
import { EmptyState, GroupHeading, StatusDot, Tag, ToolbarButton } from '@/components/ui/Appearance';
import ProxyCacheSettingsSection from '@/components/batch-production/ProxyCacheSettingsSection';
import MotionTemplateSettings from '@/components/MotionTemplateSettings';
import VideoDurationInput from '@/components/VideoDurationInput';
import { describeVideoDurationOptions, normalizeVideoDraftDuration, videoDurationOptions } from '@/lib/video-duration';
import CompanyProviderRuntimeStatus from '@/components/company-provider/CompanyProviderRuntimeStatus';
import type { CompanyProviderRuntimeStatus as RuntimeStatus } from '@/lib/company-provider-runtime';
import ScriptKnowledgeSettings from '@/components/script-studio/ScriptKnowledgeSettings';
import { ADMIN_VIEW_PROJECTION_KEYS } from '@/lib/team-view-cache';
import { useAdminProjectionWriter } from '@/components/team/TeamViewContext';
import {
  scriptProviderApiStyleOptions,
  scriptProviderProtocolFields,
} from '@/lib/script-providers/config';
import type { ApiStyle, ProviderExecutionScope } from '@/lib/script-providers/types';

type Category = 'image' | 'script' | 'video' | 'tts' | 'storage' | 'motion-template' | 'script-knowledge';

interface ImageProvider {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  type: string;
  enabled: number;
  defaultCostPerImage?: number;
  hasApiKey: boolean;
}

interface ScriptProvider {
  id: string;
  name: string;
  category: 'script';
  type: string;
  baseUrl: string;
  model: string;
  apiStyle: ApiStyle;
  supportsVision: boolean;
  enabled: number;
  configured: boolean;
  missing?: string[];
  hasApiKey: boolean;
  maxTokens?: number;
  visionCostPerRequest?: number;
  executionScope: ProviderExecutionScope;
}

interface VideoProvider {
  id: string;
  name: string;
  category: 'video';
  type: 'kling' | 'jimeng' | 'openai-video';
  baseUrl: string;
  defaultModel: string;
  defaultDurationSec: number;
  enabled: number;
  configured: boolean;
  missing?: string[];
  hasApiKey: boolean;
}

type ProviderFormState = {
  name: string;
  type: string;
  apiStyle: ApiStyle;
  baseUrl: string;
  model: string;
  apiKey: string;
  accessKey: string;
  secretKey: string;
  enabled: boolean;
  /** 仅 script 分类使用：该供应商是否支持图片理解（视觉识别）。 */
  supportsVision: boolean;
  defaultCostPerImage: number;
  defaultDurationSec: number;
  maxTokens: number;
  visionCostPerRequest: number;
  executionScope: ProviderExecutionScope;
};

const KEY_PLACEHOLDER = '••••••••';
const FIXED_GPT_PROVIDER_ID = 'gpt';
const FIXED_GPT_MODEL = 'GPT-5-6-Luna-Standard';
const FIXED_TTS_PROVIDER_ID = 'doubao-seed-tts-2';

function isFixedImageProvider(
  providerId: string | null | undefined,
  type: string,
  model: string,
): boolean {
  return resolveCoreUsagePlan({ providerTable: 'providers', providerId: providerId ?? '',
    providerName: '', providerType: type, configuredModel: model, requestModel: model }) !== null;
}

function isFixedCompanyLuna(
  providerId: string | null | undefined,
  executionScope: ProviderExecutionScope,
  model: string,
  apiStyle: ApiStyle,
  type: string,
): boolean {
  return providerId === FIXED_GPT_PROVIDER_ID
    && executionScope === 'company'
    && apiStyle === 'openai-compatible'
    && type.trim() === 'openai-compatible'
    && model.trim() === FIXED_GPT_MODEL;
}

function isFixedCompanyScript(
  providerId: string | null | undefined,
  executionScope: ProviderExecutionScope,
  model: string,
  apiStyle: ApiStyle,
  type: string,
  baseUrl?: string,
): boolean {
  return isFixedCompanyLuna(providerId, executionScope, model, apiStyle, type)
    || resolveCoreUsagePlan({
      providerTable: 'script_providers',
      providerId: providerId ?? '',
      providerName: '',
      providerType: type.trim(),
      executionScope,
      apiStyle,
      configuredModel: model.trim(),
      requestModel: model.trim(),
      baseUrl,
    }) !== null;
}

function isFixedDoubaoTts(
  providerId: string | null | undefined,
  type: string,
  model: string,
): boolean {
  return providerId === FIXED_TTS_PROVIDER_ID
    && type.trim() === 'doubao-http-chunked'
    && model.trim() === 'seed-tts-2.0';
}

const emptyForm: ProviderFormState = {
  name: '',
  type: 'openai-compatible',
  apiStyle: 'openai-compatible',
  baseUrl: '',
  model: '',
  apiKey: '',
  accessKey: '',
  secretKey: '',
  enabled: true,
  supportsVision: false,
  defaultCostPerImage: 0,
  defaultDurationSec: 5,
  maxTokens: 8192,
  visionCostPerRequest: 0,
  executionScope: 'external',
};

const sections: Array<{ id: Category; title: string; description: string; icon: IconName }> = [
  { id: 'image', title: '图片生成', description: '场景图、分镜图和图片重做供应商', icon: 'image' },
  { id: 'script', title: '脚本生成', description: '卖点分析和短视频脚本文案模型', icon: 'file-text' },
  { id: 'video', title: '视频生成', description: '可灵、即梦等图生视频供应商', icon: 'video' },
  { id: 'tts', title: '口播配音', description: '成片剪辑的 V-API Qwen3 TTS', icon: 'monitor' },
  { id: 'storage', title: '存储管理', description: '批量生产代理缓存占用与清理', icon: 'folder' },
  { id: 'motion-template', title: '运镜模板', description: '视频提示词模板与随机填充池', icon: 'film' },
  { id: 'script-knowledge', title: '脚本知识与模板', description: '产品策略知识库与脚本模板库的不可变版本', icon: 'file-text' },
];

export interface SettingsProvidersSeed {
  imageProviders?: ImageProvider[];
  scriptProviders?: ScriptProvider[];
  videoProviders?: VideoProvider[];
}

export default function SettingsPage({
  role,
  initialProviders,
  initialCompanyStatus,
  revalidate = false,
}: {
  role?: 'employee' | 'admin';
  initialProviders?: SettingsProvidersSeed;
  initialCompanyStatus?: RuntimeStatus | null;
  revalidate?: boolean;
} = {}) {
  const beginProjectionWrite = useAdminProjectionWriter();
  const teamRole = useTeamRole(role);
  const searchParams = useSearchParams();
  const requestedSection = searchParams.get('section');
  const [active, setActive] = useState<Category>(() => sections.some((section) => section.id === requestedSection)
    ? requestedSection as Category : 'image');
  const [imageProviders, setImageProviders] = useState<ImageProvider[]>(initialProviders?.imageProviders ?? []);
  const [scriptProviders, setScriptProviders] = useState<ScriptProvider[]>(initialProviders?.scriptProviders ?? []);
  const [videoProviders, setVideoProviders] = useState<VideoProvider[]>(initialProviders?.videoProviders ?? []);
  const [loading, setLoading] = useState(!initialProviders);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState<{ category: Category; id: string } | null>(null);
  const [creating, setCreating] = useState<Category | null>(null);
  const [form, setForm] = useState<ProviderFormState>(emptyForm);
  const seededRef = useRef(Boolean(initialProviders));
  const previousRevalidate = useRef(revalidate);

  const loadAll = async (showLoading = true) => {
    if (showLoading) setLoading(true);
    const writeProviders = beginProjectionWrite(ADMIN_VIEW_PROJECTION_KEYS.providers);
    try {
      const [imageRes, scriptRes, videoRes] = await Promise.all([
        fetch('/api/providers'),
        fetch('/api/providers/script'),
        fetch('/api/providers/video?all=1'),
      ]);
      const [imageData, scriptData, videoData] = await Promise.all([
        imageRes.json().catch(() => []),
        scriptRes.json().catch(() => []),
        videoRes.json().catch(() => []),
      ]);
      if (Array.isArray(imageData)) setImageProviders(imageData);
      if (Array.isArray(scriptData)) setScriptProviders(scriptData);
      if (Array.isArray(videoData)) setVideoProviders(videoData);
      if (Array.isArray(imageData) && Array.isArray(scriptData) && Array.isArray(videoData)) {
        writeProviders({ imageProviders: imageData, scriptProviders: scriptData, videoProviders: videoData });
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    // 首屏已随服务端注入三类供应商时跳过首轮重复请求；从别的页面暖切回来时静默刷新一次。
    const wasRevalidate = previousRevalidate.current;
    previousRevalidate.current = revalidate;
    if (seededRef.current) {
      seededRef.current = false;
      if (!revalidate) return;
    } else if (!revalidate && wasRevalidate) return;
    void loadAll(!initialProviders);
  }, [initialProviders, revalidate]);

  const beginCreate = (category: Category) => {
    if (category === 'tts') return;
    setActive(category);
    setCreating(category);
    setEditing(null);
    setForm({
      ...emptyForm,
      type: category === 'image' ? 'openai-compatible' : category === 'video' ? 'jimeng' : 'openai-compatible',
      apiStyle: 'openai-compatible',
      model: category === 'image' ? 'gpt-image-2' : category === 'video' ? 'doubao-seedance-1-5-pro-251215' : 'gpt-4o',
    });
  };

  const beginEdit = (category: Category, provider: ImageProvider | ScriptProvider | VideoProvider) => {
    setActive(category);
    setCreating(null);
    setEditing({ category, id: provider.id });
    const hasKey = provider.hasApiKey;
    const apiStyle = 'apiStyle' in provider ? provider.apiStyle : 'openai-compatible';
    const type = category === 'script' ? scriptProviderProtocolFields(apiStyle).type : provider.type;
    setForm({
      ...emptyForm,
      name: provider.name,
      type,
      enabled: Boolean(provider.enabled),
      baseUrl: 'baseUrl' in provider ? provider.baseUrl : '',
      model: 'model' in provider ? provider.model : ('defaultModel' in provider ? provider.defaultModel : ''),
      apiStyle,
      supportsVision: 'supportsVision' in provider ? Boolean(provider.supportsVision) : false,
      defaultCostPerImage: 'defaultCostPerImage' in provider ? provider.defaultCostPerImage || 0 : 0,
      defaultDurationSec: 'defaultDurationSec' in provider ? provider.defaultDurationSec || 5 : 5,
      maxTokens: 'maxTokens' in provider ? (provider as ScriptProvider).maxTokens || 8192 : 8192,
      visionCostPerRequest: 'visionCostPerRequest' in provider ? provider.visionCostPerRequest || 0 : 0,
      executionScope: 'executionScope' in provider ? provider.executionScope : 'external',
      apiKey: hasKey && provider.type !== 'kling' ? KEY_PLACEHOLDER : '',
      accessKey: hasKey && provider.type === 'kling' ? KEY_PLACEHOLDER : '',
      secretKey: hasKey && provider.type === 'kling' ? KEY_PLACEHOLDER : '',
    });
  };

  const cancelForm = () => {
    setCreating(null);
    setEditing(null);
    setForm(emptyForm);
  };

  const saveProvider = async (clearSecret = false) => {
    const category = creating || editing?.category;
    if (!category) return;
    setSaving(true);
    try {
      const body = buildPayload(category, clearSecret);
      const url = editing
        ? `/api/providers/${category === 'image' ? '' : `${category}/`}${editing.id}`
        : `/api/providers${category === 'image' ? '' : `/${category}`}`;
      const res = await fetch(url, {
        method: editing ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.error) {
        alert(data?.error || `保存失败：HTTP ${res.status}`);
        return;
      }
      cancelForm();
      await loadAll();
    } finally {
      setSaving(false);
    }
  };

  const buildPayload = (category: Category, clearSecret: boolean) => {
    const base = {
      name: form.name,
      type: form.type,
      enabled: form.enabled,
    };
    const realKey = (v: string) => {
      const t = v.trim();
      return t && t !== KEY_PLACEHOLDER ? t : '';
    };
    if (category === 'image') {
      return {
        ...base,
        baseUrl: form.baseUrl,
        model: form.model,
        ...(isFixedImageProvider(editing?.id, form.type, form.model) ? {} : { defaultCostPerImage: form.defaultCostPerImage }),
        ...(realKey(form.apiKey) || clearSecret ? { apiKey: clearSecret ? '' : realKey(form.apiKey) } : {}),
      };
    }
    if (category === 'script') {
      const protocol = scriptProviderProtocolFields(form.apiStyle);
      return {
        ...base,
        ...protocol,
        baseUrl: form.baseUrl,
        model: form.model,
        maxTokens: form.maxTokens,
        supportsVision: form.supportsVision,
        ...(isFixedCompanyScript(editing?.id, form.executionScope, form.model, protocol.apiStyle, protocol.type, form.baseUrl) ? {} : { visionCostPerRequest: form.visionCostPerRequest }),
        executionScope: form.executionScope,
        ...(realKey(form.apiKey) || clearSecret ? { apiKey: clearSecret ? '' : realKey(form.apiKey) } : {}),
      };
    }
    return {
      ...base,
      baseUrl: form.baseUrl,
      defaultModel: form.model,
      defaultDurationSec: form.defaultDurationSec,
      ...(form.type === 'kling'
        ? {
            ...(realKey(form.accessKey) || clearSecret ? { accessKey: clearSecret ? '' : realKey(form.accessKey) } : {}),
            ...(realKey(form.secretKey) || clearSecret ? { secretKey: clearSecret ? '' : realKey(form.secretKey) } : {}),
            ...(clearSecret ? { apiKey: '' } : {}),
          }
        : {
            ...(realKey(form.apiKey) || clearSecret ? { apiKey: clearSecret ? '' : realKey(form.apiKey) } : {}),
            ...(clearSecret ? { accessKey: '', secretKey: '' } : {}),
          }),
    };
  };

  const deleteProvider = async (category: Category, id: string) => {
    if (!confirm('确定删除这个供应商吗？')) return;
    const res = await fetch(`/api/providers/${category === 'image' ? '' : `${category}/`}${id}`, { method: 'DELETE' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data?.error) {
      alert(data?.error || '删除失败');
      return;
    }
    await loadAll();
  };

  const toggleEnabled = async (category: Category, id: string, enabled: boolean) => {
    const res = await fetch(`/api/providers/${category === 'image' ? '' : `${category}/`}${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data?.error) {
      alert(data?.error || '更新失败');
      return;
    }
    await loadAll();
  };

  const currentProviders =
    active === 'image' ? imageProviders : active === 'script' ? scriptProviders : active === 'video' ? videoProviders : [];

  return (
    <div className="mx-auto w-full max-w-5xl space-y-4">
      {teamRole ? (
        <PageToolbar
          role={teamRole}
          subtitle="管理图片、脚本和视频生成模型。所有密钥统一从这里配置，避免和环境变量产生冲突。"
          actions={active !== 'tts' && active !== 'storage' && active !== 'motion-template' && active !== 'script-knowledge'
            ? <ToolbarButton icon="plus" variant="primary" onClick={() => beginCreate(active)}>添加供应商</ToolbarButton>
            : undefined}
        />
      ) : (
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-[1.6rem] font-semibold tracking-[-0.02em] text-ink">供应商配置</h1>
            <p className="mt-1 text-[13px] text-ink-secondary">
              管理图片、脚本和视频生成模型。所有密钥统一从这里配置，避免和环境变量产生冲突。
            </p>
          </div>
          {active !== 'tts' && active !== 'storage' && active !== 'motion-template' && active !== 'script-knowledge' && <ToolbarButton icon="plus" variant="primary" onClick={() => beginCreate(active)}>添加供应商</ToolbarButton>}
        </div>
      )}

      <div>
        <CompanyProviderRuntimeStatus initialStatus={initialCompanyStatus ?? null} />
      </div>

      <div className="grid grid-cols-1 gap-2 md:grid-cols-4">
        {sections.map((section) => (
          <button
            key={section.id}
            onClick={() => setActive(section.id)}
            aria-pressed={active === section.id}
            className={`rounded-[11px] border p-3.5 text-left transition-colors ${
              active === section.id
                ? 'border-accent bg-run-tint'
                : 'border-hairline bg-surface hover:border-accent/40'
            }`}
          >
            <div className="flex items-center gap-2 text-[13px] font-semibold text-ink">
              <Icon name={section.icon} size={16} />
              {section.title}
            </div>
            <p className="mt-1 text-[12px] text-ink-tertiary">{section.description}</p>
          </button>
        ))}
      </div>

      {loading ? (
        <div className="card py-12 text-center text-[13px] text-ink-tertiary">加载中...</div>
      ) : (
        <div className="space-y-4">
          {active === 'storage' && <ProxyCacheSettingsSection />}
          {active === 'tts' && <TtsSettingsCard />}
          {active === 'motion-template' && <MotionTemplateSettings />}
          {active === 'script-knowledge' && <ScriptKnowledgeSettings />}
          {(creating === active || editing?.category === active) && (
            <div className="card border-accent/30 bg-run-tint p-5">
              <GroupHeading>{creating ? '新建供应商' : '编辑供应商'}</GroupHeading>
              <ProviderForm category={active} providerId={editing?.id ?? null} form={form} onChange={setForm} />
              <div className="mt-4 flex flex-wrap justify-end gap-2">
                {editing && (
                  <ToolbarButton onClick={() => void saveProvider(true)} disabled={saving}>清除密钥</ToolbarButton>
                )}
                <ToolbarButton onClick={cancelForm}>取消</ToolbarButton>
                <ToolbarButton variant="primary" onClick={() => void saveProvider(false)} disabled={saving}>
                  {saving ? '保存中...' : '保存'}
                </ToolbarButton>
              </div>
            </div>
          )}

          {currentProviders.map((provider) => (
            <ProviderCard
              key={provider.id}
              category={active}
              provider={provider}
              editing={editing?.id === provider.id && editing.category === active}
              onEdit={() => beginEdit(active, provider)}
              onToggle={() => void toggleEnabled(active, provider.id, !provider.enabled)}
              onDelete={() => void deleteProvider(active, provider.id)}
            />
          ))}

          {active !== 'tts' && active !== 'storage' && active !== 'script-knowledge' && currentProviders.length === 0 && (
            <EmptyState
              icon="settings"
              title="暂无供应商配置"
              description="点击「添加供应商」开始。"
              action={<ToolbarButton icon="plus" variant="primary" onClick={() => beginCreate(active)}>添加供应商</ToolbarButton>}
            />
          )}
        </div>
      )}

      <div className="flex gap-2 rounded-[11px] bg-group p-4 text-[13px] text-ink-secondary">
        <Icon name="lock" size={16} className="mt-0.5 shrink-0 text-ink-tertiary" />
        <p>
          <strong className="text-ink">安全提示：</strong>
          密钥只保存在本地 SQLite 中，前端只显示是否已配置。编辑时密钥框留空表示不修改，使用“清除密钥”才会删除本地保存的值。
        </p>
      </div>
    </div>
  );
}

function ProviderCard({
  category,
  provider,
  editing,
  onEdit,
  onToggle,
  onDelete,
}: {
  category: Category;
  provider: ImageProvider | ScriptProvider | VideoProvider;
  editing: boolean;
  onEdit: () => void;
  onToggle: () => void;
  onDelete: () => void;
}) {
  const configured = category === 'image'
    ? provider.hasApiKey
    : 'configured' in provider ? provider.configured : false;
  const missing = 'missing' in provider ? provider.missing || [] : [];
  const model = 'model' in provider ? provider.model : provider.defaultModel;
  const baseUrl = 'baseUrl' in provider ? provider.baseUrl : '';
  const fixedImagePrice = category === 'image' && isFixedImageProvider(provider.id, provider.type, model);
  const fixedCompanyScript = category === 'script'
    && 'executionScope' in provider
    && isFixedCompanyScript(provider.id, provider.executionScope, provider.model, provider.apiStyle, provider.type, baseUrl);

  return (
    <div className={`card p-5${editing ? ' border-accent/40' : ''}`}>
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <h3 className="text-[15px] font-semibold text-ink">{provider.name}</h3>
            <Tag tone={configured ? 'ok' : 'warn'}>{configured ? '已配置' : '未配置'}</Tag>
            {!provider.enabled && <Tag tone="idle">已禁用</Tag>}
            {category === 'script' && 'executionScope' in provider && (
              <Tag tone="idle">
                {provider.executionScope === 'company' ? '公司 LiteLLM' : '外部直连'}
              </Tag>
            )}
          </div>
          <div className="grid grid-cols-1 gap-x-8 gap-y-1 text-[13px] text-ink-secondary sm:grid-cols-2">
            {baseUrl && (
              <div className="min-w-0">
                <span className="text-ink-tertiary">Base URL:</span>{' '}
                <code className="break-all rounded bg-group px-1 text-[12px]">{baseUrl}</code>
              </div>
            )}
            <div><span className="text-ink-tertiary">模型:</span> {model || '-'}</div>
            <div><span className="text-ink-tertiary">类型:</span> {provider.type}</div>
            {category === 'image' && 'defaultCostPerImage' in provider && !fixedImagePrice && (
              <div><span className="text-ink-tertiary">成本:</span> ¥{provider.defaultCostPerImage || 0}/张</div>
            )}
            {category === 'script' && 'visionCostPerRequest' in provider && provider.supportsVision && !fixedCompanyScript && (
              <div><span className="text-ink-tertiary">视觉分析成本:</span> ¥{provider.visionCostPerRequest || 0}/次</div>
            )}
            {category === 'video' && 'defaultDurationSec' in provider && (
              <div><span className="text-ink-tertiary">默认时长:</span> {provider.defaultDurationSec}s</div>
            )}
          </div>
          {missing.length > 0 && (
            <p className="mt-2 flex items-center gap-1.5 text-[12px] text-fail"><StatusDot tone="fail" />缺少配置：{missing.join(', ')}</p>
          )}
          {(fixedImagePrice || fixedCompanyScript) && (
            <p className="mt-2 text-[12px] text-ink-tertiary">固定单价由后台计算</p>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap justify-end gap-2">
          <ToolbarButton onClick={onToggle} variant={provider.enabled ? 'default' : 'primary'}>{provider.enabled ? '禁用' : '启用'}</ToolbarButton>
          <ToolbarButton onClick={onEdit}>编辑</ToolbarButton>
          <button onClick={onDelete} className="cap cap-icon text-fail" title="删除" aria-label={`删除 ${provider.name}`}>
            <Icon name="trash" size={15} />
          </button>
        </div>
      </div>
    </div>
  );
}

function ProviderForm({
  category,
  providerId,
  form,
  onChange,
}: {
  category: Category;
  providerId: string | null;
  form: ProviderFormState;
  onChange: (form: ProviderFormState) => void;
}) {
  const isVideoKling = category === 'video' && form.type === 'kling';
  const fixedImagePrice = category === 'image' && isFixedImageProvider(providerId, form.type, form.model);
  const fixedCompanyScript = category === 'script' && isFixedCompanyScript(providerId, form.executionScope, form.model, form.apiStyle, form.type, form.baseUrl);

  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
      <Field label="名称">
        <input value={form.name} onChange={(e) => onChange({ ...form, name: e.target.value })} className="input-field" placeholder="例如：Packy API" />
      </Field>

      {category !== 'script' && (
        <Field label="接口类型">
          <select value={form.type} onChange={(e) => onChange({ ...form, type: e.target.value,
            ...(category === 'video' ? { defaultDurationSec: normalizeVideoDraftDuration(form.defaultDurationSec, videoDurationOptions(e.target.value, form.model)) } : {}),
          })} className="input-field">
            {category === 'image' && (
              <>
                <option value="geekai-json">GeekAI (JSON + async polling)</option>
                <option value="gateway-task-image">网关异步任务（/v1/videos 协议）</option>
                <option value="packy-images">Packy Images API</option>
                <option value="packy-gemini-image">Gemini Image API</option>
                <option value="ark-images">火山方舟图片直连（Seedream）</option>
                <option value="openai-compatible">OpenAI-compatible</option>
              </>
            )}
            {category === 'video' && (
              <>
                <option value="jimeng">即梦 / Seedance</option>
                <option value="kling">可灵</option>
                <option value="openai-video">OpenAI 视频网关（/v1/videos）</option>
              </>
            )}
          </select>
        </Field>
      )}

      {category === 'script' && (
        <Field label="API 风格">
          <select
            value={form.apiStyle}
            onChange={(e) => {
              const apiStyle = e.target.value as ApiStyle;
              onChange({ ...form, ...scriptProviderProtocolFields(apiStyle) });
            }}
            className="input-field"
          >
            {scriptProviderApiStyleOptions.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </Field>
      )}

      {category === 'script' && (
        <Field label="运行方式">
          <select
            value={form.executionScope}
            onChange={(e) => onChange({ ...form, executionScope: e.target.value as ProviderExecutionScope })}
            className="input-field"
          >
            <option value="external">外部供应商（直连）</option>
            <option value="company">公司供应商（本机 LiteLLM）</option>
          </select>
        </Field>
      )}

      {category === 'script' && (
        <div className="flex items-end pb-2">
          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={form.supportsVision}
              onChange={(e) => onChange({ ...form, supportsVision: e.target.checked })}
              className="h-4 w-4 rounded border-hairline accent-accent"
            />
            <span className="text-[13px] text-ink-secondary">支持图片理解</span>
          </label>
        </div>
      )}

      <Field label="Base URL">
        <input value={form.baseUrl} onChange={(e) => onChange({ ...form, baseUrl: e.target.value })} className="input-field font-mono text-[12px]" placeholder="https://api.example.net" />
      </Field>

      <Field label={category === 'video' ? '默认模型' : '模型名'}>
        <input value={form.model} onChange={(e) => onChange({ ...form, model: e.target.value,
          ...(category === 'video' ? { defaultDurationSec: normalizeVideoDraftDuration(form.defaultDurationSec, videoDurationOptions(form.type, e.target.value)) } : {}),
        })} className="input-field" placeholder="gpt-4o / kling-v3" />
      </Field>

      {isVideoKling ? (
        <>
          <Field label="Access Key">
            <input type="password" value={form.accessKey} onChange={(e) => onChange({ ...form, accessKey: e.target.value })} className="input-field font-mono" autoComplete="off" placeholder="留空则不修改" />
          </Field>
          <Field label="Secret Key">
            <input type="password" value={form.secretKey} onChange={(e) => onChange({ ...form, secretKey: e.target.value })} className="input-field font-mono" autoComplete="off" placeholder="留空则不修改" />
          </Field>
        </>
      ) : (
        <Field label="API Key">
          <input type="password" value={form.apiKey} onChange={(e) => onChange({ ...form, apiKey: e.target.value })} className="input-field font-mono" autoComplete="off" placeholder="留空则不修改" />
        </Field>
      )}

      {category === 'image' && !fixedImagePrice && (
        <Field label="预估单张成本 (¥)">
          <input type="number" min="0" step="0.01" value={form.defaultCostPerImage} onChange={(e) => onChange({ ...form, defaultCostPerImage: Number(e.target.value) || 0 })} className="input-field" />
        </Field>
      )}

      {fixedImagePrice && (
        <p className="rounded-[11px] bg-group px-3 py-2.5 text-[13px] text-ink-secondary">固定单价由后台计算</p>
      )}

      {category === 'script' && (
        <>
          <Field label="预估输出 Token">
            <input type="number" min="512" step="512" value={form.maxTokens} onChange={(e) => onChange({ ...form, maxTokens: Number(e.target.value) || 8192 })} className="input-field"
              title="纯文本默认由模型决定输出长度。此值用于费用预估，并作为视觉任务和必填协议的默认输出上限。" />
          </Field>
          {fixedCompanyScript ? <p className="rounded-[11px] bg-group px-3 py-2.5 text-[13px] text-ink-secondary">固定单价由后台计算</p> : <Field label="视觉分析成本（元 / 次）"><input type="number" min="0" step="0.0001" value={form.visionCostPerRequest} onChange={(e) => onChange({ ...form, visionCostPerRequest: Math.max(0, Number(e.target.value) || 0) })} className="input-field" /></Field>}
        </>
      )}

      {category === 'video' && (
        <Field label={`默认时长（${describeVideoDurationOptions(videoDurationOptions(form.type, form.model))}）`}>
          <VideoDurationInput options={videoDurationOptions(form.type, form.model)} value={form.defaultDurationSec} onChange={(value) => onChange({ ...form, defaultDurationSec: value })} className="input-field" />
        </Field>
      )}

      <div className="flex items-end pb-2">
        <label className="flex cursor-pointer items-center gap-2">
          <input type="checkbox" checked={form.enabled} onChange={(e) => onChange({ ...form, enabled: e.target.checked })} className="h-4 w-4 rounded border-hairline accent-accent" />
          <span className="text-[13px] text-ink-secondary">启用</span>
        </label>
      </div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <label className="label">{label}</label>
      {children}
    </div>
  );
}

interface TtsProviderSettings {
  id: string;
  name: string;
  type: string;
  baseUrl: string;
  model: string;
  enabled: number;
  hasApiKey: boolean;
  configured: boolean;
  costPerThousandCharacters: number;
  voices: Array<{ id: string; label: string }>;
  description: string;
}

function TtsSettingsCard() {
  const [providers, setProviders] = useState<TtsProviderSettings[]>([]);

  const load = async () => {
    const response = await fetch('/api/providers/tts');
    const rows = await response.json().catch(() => []);
    setProviders(Array.isArray(rows) ? rows as TtsProviderSettings[] : []);
  };

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, []);

  if (providers.length === 0) return <div className="card p-8 text-center text-[13px] text-ink-tertiary">正在加载口播配音设置…</div>;
  return <div className="space-y-4">
    {providers.map((provider) => <TtsProviderSettingsCard key={provider.id} provider={provider} onSaved={load} />)}
  </div>;
}

function TtsProviderSettingsCard({ provider, onSaved }: { provider: TtsProviderSettings; onSaved: () => Promise<void> }) {
  const [baseUrl, setBaseUrl] = useState(provider.baseUrl);
  const [apiKey, setApiKey] = useState(provider.hasApiKey ? KEY_PLACEHOLDER : '');
  const [enabled, setEnabled] = useState(Boolean(provider.enabled));
  const [costPerThousandCharacters, setCostPerThousandCharacters] = useState(provider.costPerThousandCharacters || 0);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const fixedPrice = isFixedDoubaoTts(provider.id, provider.type, provider.model);

  const save = async (clear = false) => {
    setSaving(true); setMessage('');
    try {
      const response = await fetch(`/api/providers/tts/${provider.id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled,
          baseUrl,
          apiKey: clear ? '' : apiKey,
          ...(fixedPrice ? {} : { costPerThousandCharacters }),
        }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.message || body.error || '保存失败');
      setApiKey(body.hasApiKey ? KEY_PLACEHOLDER : '');
      setMessage('已保存');
      await onSaved();
    } catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    finally { setSaving(false); }
  };

  const voiceExamples = provider.voices.slice(0, 3).map((voice) => voice.label).join('、');

  return <div className="card p-5">
    <div className="flex items-start justify-between gap-4">
      <div><div className="flex items-center gap-2"><h3 className="text-[15px] font-semibold text-ink">{provider.name}</h3><Tag tone={provider.configured ? 'ok' : 'warn'}>{provider.configured ? '已配置' : '未配置'}</Tag></div><p className="mt-1 text-[12px] text-ink-tertiary">{provider.description}</p></div>
      <label className="flex items-center gap-2 text-[13px] text-ink-secondary"><input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} className="accent-accent" />启用</label>
    </div>
    <div className="mt-4 grid gap-4 sm:grid-cols-2">
      <Field label="Base URL"><input className="input-field font-mono text-[12px]" value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} /></Field>
      <Field label="模型（只读）"><input className="input-field bg-group" value={provider.model} readOnly /></Field>
      <Field label="API Key"><input type="password" className="input-field font-mono" value={apiKey} onChange={(event) => setApiKey(event.target.value)} placeholder="留空则不修改" autoComplete="off" /></Field>
      {fixedPrice ? <p className="rounded-[11px] bg-group px-3 py-2.5 text-[13px] text-ink-secondary">固定单价由后台计算</p> : <Field label="成本（元 / 千字符）"><input type="number" min="0" step="0.0001" className="input-field" value={costPerThousandCharacters} onChange={(event) => setCostPerThousandCharacters(Math.max(0, Number(event.target.value) || 0))} /></Field>}
      <div><label className="label">固定音色</label><p className="rounded-[11px] bg-group px-3 py-2.5 text-[13px] text-ink-secondary">{provider.voices.length} 项 · 含 {voiceExamples} 等</p></div>
    </div>
    <div className="mt-4 flex flex-wrap items-center justify-between gap-3"><p className={`flex items-center gap-1.5 text-[13px] ${message === '已保存' ? 'text-ok' : 'text-fail'}`}>{message ? <StatusDot tone={message === '已保存' ? 'ok' : 'fail'} /> : null}{message}</p><div className="flex gap-2"><ToolbarButton onClick={() => void save(true)} disabled={saving}>清除密钥</ToolbarButton><ToolbarButton variant="primary" onClick={() => void save(false)} disabled={saving}>{saving ? '保存中…' : '保存'}</ToolbarButton></div></div>
  </div>;
}
