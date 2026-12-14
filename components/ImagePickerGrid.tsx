'use client';

import { toPreviewThumbnailUrl } from '@/lib/media-core/preview-thumbnail-url';

import { useState } from 'react';
import { Icon } from '@/components/ui/Icon';

export interface ImagePickerItem {
  id: string;
  label: string;
  filename?: string;
  imageUrl?: string;
  disabled?: boolean;
}

interface Props {
  items: ImagePickerItem[];
  team?: boolean;
  selectedId?: string;
  selectedIds?: string[];
  onSelect: (id: string) => void;
  emptyText: string;
}

export default function ImagePickerGrid({ items, team = false, selectedId, selectedIds, onSelect, emptyText }: Props) {
  const [preview, setPreview] = useState<{ item: ImagePickerItem; x: number; y: number } | null>(null);
  const multiSelect = Array.isArray(selectedIds);
  const previewSrc = (url: string) => team ? toPreviewThumbnailUrl(url) : url;

  if (items.length === 0) {
    return <p className="text-sm text-ink-tertiary">{emptyText}</p>;
  }

  const left = preview ? Math.min(preview.x + 16, window.innerWidth - 340) : 0;
  const top = preview ? Math.min(preview.y + 16, window.innerHeight - 300) : 0;

  return (
    <div className="relative">
      <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 gap-3">
        {items.map((item) => {
          const selectedIndex = multiSelect ? selectedIds.indexOf(item.id) : (item.id === selectedId ? 0 : -1);
          const selected = selectedIndex >= 0;
          return (
            <button
              key={item.id}
              type="button"
              disabled={item.disabled}
              aria-pressed={selected}
              onClick={() => onSelect(item.id)}
              onMouseEnter={(e) => setPreview({ item, x: e.clientX, y: e.clientY })}
              onMouseMove={(e) => setPreview({ item, x: e.clientX, y: e.clientY })}
              onMouseLeave={() => setPreview(null)}
              className={`relative overflow-hidden rounded-lg border-2 bg-surface text-left transition-all ${
                selected
                  ? 'border-accent ring-2 ring-accent/20'
                  : 'border-hairline hover:border-accent/40'
              } ${item.disabled ? 'opacity-40 cursor-not-allowed' : 'cursor-pointer'}`}
            >
              <div className="relative aspect-square bg-surface-subtle">
                {item.imageUrl ? (
                  <img src={previewSrc(item.imageUrl)} alt={item.label} className="w-full h-full object-cover" />
                ) : (
                  <div className="flex h-full w-full items-center justify-center text-xs text-ink-tertiary">
                    无预览
                  </div>
                )}
                {multiSelect && selected ? (
                  <span
                    className="absolute right-1.5 top-1.5 inline-flex h-5 w-5 items-center justify-center rounded-full bg-accent text-accent-foreground"
                    aria-hidden="true"
                  >
                    <Icon name="check" size={12} />
                  </span>
                ) : null}
              </div>
              <div className="p-2">
                <div className="text-xs font-medium truncate">{item.label}</div>
                {item.filename && <div className="truncate text-[10px] text-ink-tertiary">{item.filename}</div>}
              </div>
            </button>
          );
        })}
      </div>

      {preview?.item.imageUrl && (
        <div
          className="theme-preview-popover"
          style={{ left, top, width: 320 }}
        >
          <img
            src={previewSrc(preview.item.imageUrl)}
            alt={preview.item.label}
            className="max-h-[260px] w-full object-contain rounded"
          />
          <div className="theme-preview-caption text-[11px]">{preview.item.label}</div>
        </div>
      )}
    </div>
  );
}
