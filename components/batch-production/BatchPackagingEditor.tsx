'use client';

import { useRef, useState } from 'react';
import type { FinalEditPackagingConfig } from '@/lib/media-core/packaging-vars';
import { PackagingAppearanceControls } from '@/components/packaging/PackagingAppearanceControls';
import type { StickerAssetChoice } from '@/components/mixcut/StickerPanel';
import BatchStickerPanel, { type BatchAutoLayoutCandidatePayload, type BatchAutoLayoutCommandResult, type BatchStickerPanelView, type BatchPackagingLayoutCommand } from './BatchStickerPanel';
import styles from '@/components/mixcut/mixcut-content.module.css';

type PackagingTab = 'settings' | 'stickers';

const RECOVERY_MESSAGE = {
  disabled: undefined,
  short: '正文不足 6 秒，无需自动布置贴纸。',
  handled: '已保留当前贴纸设置。',
  stopped: '批次已停止。',
  paused: '贴纸布置已暂停。',
  reviewed: '已通过审核。如需补齐贴纸，请先标为返工。',
  missing: '尚未布置首次贴纸。',
  failed: '首次贴纸布置未完成，可单条补齐。',
  infeasible: '当前空间无法完成首次布置，请调整后补齐贴纸。',
  stale: '包装预览需要更新，现有内容和手动位置会保留。',
};

export default function BatchPackagingEditor({
  view,
  onSave,
  onJumpToCover,
  draft = false,
  commandPending = false,
  stickerSelection = null,
  playheadSec = 0,
  onAddSticker,
  onStickerDragStart,
  onStickerDragEnd,
  onPlaySticker,
  onCopyStickers,
  onLayoutCommand,
}: {
  view: BatchStickerPanelView;
  onSave: (config: FinalEditPackagingConfig, reextract?: boolean) => Promise<boolean>;
  onJumpToCover?: () => void;
  draft?: boolean;
  commandPending?: boolean;
  stickerSelection?: { stickerId?: string } | null;
  playheadSec?: number;
  onAddSticker?: (choice: StickerAssetChoice) => void;
  onStickerDragStart?: (choice: StickerAssetChoice) => void;
  onStickerDragEnd?: () => void;
  onPlaySticker?: (stickerId: string) => void;
  onCopyStickers?: () => void;
  onLayoutCommand?: (type: BatchPackagingLayoutCommand, candidatePayload?: BatchAutoLayoutCandidatePayload) => Promise<BatchAutoLayoutCommandResult>;
}) {
  const config = view.packaging;
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const [message, setMessage] = useState('');
  const disabled = busy || commandPending || !view.editable;
  const [activeTab, setActiveTab] = useState<PackagingTab>('settings');
  const [previousStickerSelection, setPreviousStickerSelection] = useState<typeof stickerSelection>(null);
  const recovery = draft ? undefined : view.stickerRecovery;
  const lastCandidate = useRef<{ revision: number | undefined; value: BatchAutoLayoutCandidatePayload } | null>(null);
  if (stickerSelection?.stickerId && stickerSelection !== previousStickerSelection) {
    setPreviousStickerSelection(stickerSelection);
    setActiveTab('stickers');
  }
  if (!config) return <p role="status" className="text-xs text-ink-tertiary">正在读取包装设置…</p>;

  const save = async (next: FinalEditPackagingConfig, reextract = false) => {
    if (saving.current || !view.editable) return;
    saving.current = true; setBusy(true); setMessage('');
    try { if (!await onSave(next, reextract)) setMessage('保存未成功，请刷新当前成片后重试'); }
    catch (error) { setMessage(error instanceof Error ? error.message : '保存失败'); }
    finally { saving.current = false; setBusy(false); }
  };
  async function recoverLayout() {
    if (!recovery?.action || !onLayoutCommand || disabled || saving.current) return;
    saving.current = true;
    setBusy(true);
    setMessage('');
    try {
      const previous = lastCandidate.current;
      const candidate = previous && previous.revision === view.editRevision ? previous.value : undefined;
      const result = await onLayoutCommand(recovery.action, candidate);
      lastCandidate.current = result.status !== 'resolved' && result.candidatePayload
        ? { revision: view.editRevision, value: result.candidatePayload }
        : null;
      if (result.status !== 'resolved') setMessage(result.message || '布局未完成，请调整后重试');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '布局恢复失败');
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  const recoveryMessage = recovery?.reason === 'reviewed' && recovery.action === 'revalidate_packaging_layout'
    ? '已通过审核，可更新预览。更新不会添加贴纸或撤销审核。'
    : recovery?.status === 'completed' ? '贴纸布局已就绪'
    : recovery?.reason ? RECOVERY_MESSAGE[recovery.reason]
      : recovery?.status === 'waiting' ? '正在布置首次贴纸…' : undefined;
  return <section className="space-y-3 text-xs text-ink" aria-label="视频包装设置">
    <div className="flex items-center justify-between gap-2">
      <strong>视频包装</strong>
      <button type="button" className={`${styles.pkSwitch} ${config.enabled ? styles.pkSwitchOn : ''}`} role="switch" aria-checked={config.enabled} aria-label="启用视频包装" disabled={disabled} onClick={() => void save({ ...config, enabled: !config.enabled })}>
        <span className={styles.pkSwitchLabel}>{config.enabled ? '已开启' : '已关闭'}</span><span className={styles.pkSwitchKnob} />
      </button>
    </div>
    {recoveryMessage && <p role="status" className="text-ink-tertiary">{recoveryMessage}</p>}
    {recovery?.action && onLayoutCommand && <button type="button" className="btn-secondary px-2 py-1" disabled={disabled}
      onClick={() => void recoverLayout()}>
      {recovery.action === 'recover_initial_stickers' ? '补齐贴纸' : '重试布局'}
    </button>}
    {!draft && <>
      <div
        className={`${styles.previewModeTabs} ${styles.packagingTabs}`}
        role="tablist"
        aria-label="包装编辑页面"
        onKeyDown={(event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
          event.preventDefault();
          const next = activeTab === 'settings' ? 'stickers' : 'settings';
          setActiveTab(next);
          event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next === 'settings' ? 0 : 1]?.focus();
        }}
      >
        {(['settings', 'stickers'] as const).map((tab) => <button
          key={tab}
          type="button"
          role="tab"
          id={`batch-packaging-${tab}-tab`}
          aria-controls={`batch-packaging-${tab}-panel`}
          aria-selected={activeTab === tab}
          tabIndex={activeTab === tab ? 0 : -1}
          className={`${styles.previewModeTab} ${activeTab === tab ? styles.previewModeTabActive : ''}`}
          onClick={() => setActiveTab(tab)}
        >{tab === 'settings' ? '包装设置' : '贴纸'}</button>)}
      </div>
      <div id="batch-packaging-stickers-panel" role="tabpanel" aria-labelledby="batch-packaging-stickers-tab" hidden={activeTab !== 'stickers'}>
        {activeTab === 'stickers' && <BatchStickerPanel
          active
          view={{ ...view, editable: !disabled, packaging: config }}
          playheadSec={playheadSec}
          selectedStickerId={stickerSelection?.stickerId ?? ''}
          onSave={(next) => onSave(next)}
          onAdd={(choice) => onAddSticker?.(choice)}
          onDragStart={(choice) => onStickerDragStart?.(choice)}
          onDragEnd={() => onStickerDragEnd?.()}
          onPlaySticker={(stickerId) => onPlaySticker?.(stickerId)}
          onCopyToOtherFilms={onCopyStickers}
          onAutoLayout={onLayoutCommand ? (candidatePayload) => onLayoutCommand('auto_layout_stickers', candidatePayload) : undefined}
        />}
      </div>
    </>}
    {(draft || activeTab === 'settings') && <div id={draft ? undefined : 'batch-packaging-settings-panel'} role={draft ? undefined : 'tabpanel'} aria-labelledby={draft ? undefined : 'batch-packaging-settings-tab'}>
    {!config.enabled && <p className="text-ink-tertiary">开启后可选择模板、字体，包装层直接叠加在预览窗口并同步播放。</p>}
    {config.enabled && <>
      <PackagingAppearanceControls config={config} disabled={disabled} inlinePanel={draft}
        onChange={patch => save({ ...config, ...patch })} />
      <p className="text-ink-tertiary">{draft ? '双击封面中的标题或卖点直接改字；拖动调整文字位置，角点可缩放和旋转。' : '双击中央预览中的标题或卖点直接改字；拖动调整位置。正片卖点在时间轴上调整时间。'}</p>
      <div className="flex flex-wrap gap-2">
        {onJumpToCover && <button type="button" className="btn-secondary px-2 py-1" disabled={disabled} onClick={onJumpToCover}>跳到封面</button>}
        <button type="button" className="btn-secondary px-2 py-1" disabled={disabled} onClick={() => void save({ ...config, layouts: { ...config.layouts, [config.template]: draft ? { ...config.layouts?.[config.template], cover: {} } : {} } })}>恢复默认版式</button>
        {!draft && <button type="button" className="btn-secondary px-2 py-1" disabled={disabled} onClick={() => void save(config, true)}>重新提取卖点</button>}
        <button type="button" className="btn-secondary px-2 py-1" disabled={disabled} onClick={() => void save({ ...config, varsOverrides: {} })}>恢复默认文案</button>
      </div>
      <p className="text-ink-tertiary">{draft ? '点击「应用封面」一起保存。模板与字体也作用于正片；正片卖点时序保持不变。' : '修改自动保存；预览为近似效果，最终以导出渲染为准。'}</p>
    </>}
    </div>}
    {message && <p role="alert" className="text-fail">{message}</p>}
  </section>;
}
