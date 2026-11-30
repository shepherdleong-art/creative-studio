'use client';

import { useEffect, useEffectEvent, useState, type ReactNode } from 'react';
import { EmptyState, GroupHeading, StatusDot } from '@/components/ui/Appearance';

interface Provider {
  id: string;
  name: string;
  model: string;
  type: string;
  enabled: number;
  defaultCostPerImage?: number;
  hasApiKey: boolean;
}

interface Props {
  selectedId?: string;
  onSelect: (provider: Provider) => void;
  canManageProviders?: boolean;
}

export default function ProviderSettings({ selectedId, onSelect, canManageProviders = true }: Props) {
  const [providers, setProviders] = useState<Provider[]>([]);
  const [loading, setLoading] = useState(true);

  const selectDefaultProvider = useEffectEvent((data: Provider[]) => {
    const firstSelectable = data.find((provider) => provider.enabled && provider.hasApiKey);
    if (!selectedId && firstSelectable) onSelect(firstSelectable);
  });

  useEffect(() => {
    const request = new AbortController();
    void fetch('/api/team/models?kind=image', { signal: request.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error('无法加载图片供应商');
        const data = await response.json() as Provider[];
        if (request.signal.aborted) return;
        setProviders(data);
        selectDefaultProvider(data);
      })
      .catch((error) => {
        if (!request.signal.aborted) console.error(error);
      })
      .finally(() => {
        if (!request.signal.aborted) setLoading(false);
      });
    return () => request.abort();
  }, []);

  const enabledProviders = providers.filter((provider) => provider.enabled);
  const hasSelectableProvider = enabledProviders.some((provider) => provider.hasApiKey);

  let content: ReactNode;
  if (loading) {
    content = <p className="py-4 text-input text-ink-secondary">正在加载供应商列表…</p>;
  } else if (!hasSelectableProvider && !canManageProviders) {
    content = <EmptyState icon="alert" title="当前没有可用图片模型，请联系管理员在控制台配置" />;
  } else if (enabledProviders.length === 0) {
    content = (
      <EmptyState
        icon="alert"
        title="当前没有启用的供应商"
        description="请先到供应商配置里启用 GeekAI、Packy 或其他 API。"
        action={<a className="cap" href="/settings">去供应商配置</a>}
      />
    );
  } else if (!hasSelectableProvider) {
    content = (
      <EmptyState
        icon="key"
        title="已启用供应商，但还没有可用 API Key"
        description="请先到供应商配置里填写 Key。"
        action={<a className="cap" href="/settings">去填写 Key</a>}
      />
    );
  } else {
    content = (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {enabledProviders.map((p) => (
          <button
            key={p.id}
            type="button"
            disabled={!p.hasApiKey}
            onClick={() => onSelect(p)}
            aria-pressed={selectedId === p.id}
            className={`min-w-0 rounded-[11px] border p-4 text-left wrap-anywhere transition-colors ${
              selectedId === p.id
                ? 'border-accent bg-run-tint'
                : p.hasApiKey
                ? 'border-hairline bg-surface hover:border-accent/40'
                : 'border-hairline-soft bg-group opacity-70'
            }`}
          >
            <div className="text-input font-medium text-ink">{p.name}</div>
            <div className="mt-0.5 text-label text-ink-secondary">{p.model}</div>
            {canManageProviders && <div className="mt-0.5 text-label text-ink-tertiary">类型: {p.type}</div>}
            {p.defaultCostPerImage != null && (
              <div className="tnum mt-0.5 text-label text-ink-tertiary">
                预估成本: ¥{p.defaultCostPerImage}/张
              </div>
            )}
            {!p.hasApiKey && (
              <div className="mt-1 flex items-center gap-1 text-label text-warn">
                <StatusDot tone="warn" />{canManageProviders ? '未配置 Key，请到管理供应商设置' : '当前不可用，请联系管理员配置'}
              </div>
            )}
          </button>
        ))}
      </div>
    );
  }

  return (
    <section className="min-w-0 space-y-2">
      <GroupHeading action={canManageProviders ? (
        <a href="/settings" className="link-accent text-input">管理供应商</a>
      ) : undefined}>
        <h2>供应商 / 模型</h2>
      </GroupHeading>
      {content}
    </section>
  );
}
