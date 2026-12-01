'use client';

import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Icon, type IconName } from '@/components/ui/Icon';
import styles from './mixcut-shell.module.css';

export interface MixcutStepDef {
  label: string;
  hint: string;
  icon: IconName;
  enabled?: boolean;
}

export interface MixcutShellPreviewControls {
  repOff: boolean;
  rgtOff: boolean;
  onRepCollapse: (value: boolean) => void;
  onRgtCollapse: (value: boolean) => void;
  onResizeStart: (side: 'rep' | 'rgt') => (event: React.PointerEvent<HTMLDivElement>) => void;
}

export interface MixcutShellProps {
  active?: boolean;
  steps: MixcutStepDef[];
  activeStep: number;
  onStepSelect: (index: number) => void;
  stepDisabled?: (index: number, step: MixcutStepDef) => boolean;
  /** 顶栏左侧内容(当前上下文);右侧内容可选 */
  topbarLeft: ReactNode;
  topbarRight?: ReactNode;
  /** 左辅栏内容(步骤概览/最近会话等) */
  sidebar: ReactNode;
  /** 主区内容。预览态(第 3 步双栏)时由调用方渲染预览组件并接收折叠/拖拽控制 */
  main: (controls: MixcutShellPreviewControls) => ReactNode;
  /** 预览态:骨架切换为双栏网格并隐藏左辅栏 */
  previewActive: boolean;
  /** shell 根元素附加 data 属性(如分镜组 id) */
  dataAttributes?: Record<string, string>;
  /** 布局记忆的 localStorage key(单条模式沿用 mixcut-layout-v2) */
  layoutStorageKey?: string;
  /** 所有步骤使用固定的顶部导航与全宽工作区，避免切换时布局跳动。 */
  stepsInTopbar?: boolean;
  /** 步骤条的无障碍标签 */
  stepsAriaLabel?: string;
  /** 覆盖层(对话框等),渲染在 shell 根元素内、body 之后 */
  children?: ReactNode;
  /** 进入该步骤时自动收起左辅栏(用户可再展开);统一审片等同屏工作台需要全宽 */
  collapseSidebarOnStep?: number;
  /** 进入该步骤时定位到工作区并按视口定高；小窗口保留最小可操作高度，允许页面滚动。 */
  fitViewportOnStep?: number;
  /** 此步骤随页面滚动；内部工作区自行使用视口高度，顶部信息不挤占编辑空间。 */
  pageScrollOnStep?: number;
  /** 专注编辑：占满页面主区，只让业务面板内部滚动。 */
  focusMode?: boolean;
}

/**
 * 窄窗口（<1280）默认收起「素材调整」：规格「小窗口与画面尺寸」。
 *
 * 只在**团队版**生效（`html[data-deployment-mode='server']`）：个人本地版的破格宽度
 * 与按窗口高度撑满是 8 月为小屏监看定的有意设计，不能顺手改掉。
 *
 * 只影响当前显示，不写进布局记忆：`repOff` 仍是用户自己的选择，从窄窗口回到宽窗口时
 * 不会把用户原本展开的素材调整永久收起；窄窗口下点 › 展开也不会被下一次渲染抹掉。
 */
const NARROW_QUERY = '(max-width: 1279px)';

function subscribeNarrow(onChange: () => void): () => void {
  const query = window.matchMedia(NARROW_QUERY);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}

function readNarrow(): boolean {
  return window.matchMedia(NARROW_QUERY).matches
    && document.documentElement.dataset.deploymentMode === 'server';
}

/** 服务端渲染时不知道窗口宽度：一律按宽窗口渲染，水合后再按实际宽度收（不会闪空）。 */
const readNarrowOnServer = () => false;
const subscribeDeployment = () => () => {};
const readTeamDeployment = () => document.documentElement.dataset.deploymentMode === 'server';

/**
 * 混剪工作台共用骨架:顶栏 + 左步骤条 + 左辅栏 + 主区。
 * 持有折叠/拖拽布局状态与 localStorage 记忆(--navw/--repw/--rgtw 变量),
 * 单条与批量向导共用;内容与步骤组件全部由调用方注入。
 */
export default function MixcutShell({
  active = true,
  steps,
  activeStep,
  onStepSelect,
  stepDisabled,
  topbarLeft,
  topbarRight,
  sidebar,
  main,
  previewActive,
  dataAttributes,
  layoutStorageKey = 'mixcut-layout-v2',
  stepsAriaLabel = '创作步骤',
  stepsInTopbar = false,
  children,
  collapseSidebarOnStep,
  fitViewportOnStep,
  pageScrollOnStep,
  focusMode = false,
}: MixcutShellProps) {
  const [navOff, setNavOff] = useState(false);
  const [colOffA, setColOffA] = useState(false);
  const [repOff, setRepOff] = useState(false);
  const [rgtOff, setRgtOff] = useState(false);
  const [repW, setRepW] = useState(244);
  const [rgtW, setRgtW] = useState(320);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        const saved = JSON.parse(localStorage.getItem(layoutStorageKey) || 'null') as Record<string, unknown> | null;
        if (saved) {
          setNavOff(Boolean(saved.navOff));
          setColOffA(Boolean(saved.colOffA));
          setRepOff(Boolean(saved.repOff));
          setRgtOff(Boolean(saved.rgtOff));
          if (typeof saved.repW === 'number') setRepW(saved.repW);
          if (typeof saved.rgtW === 'number') setRgtW(saved.rgtW);
        }
      } catch { /* 忽略损坏的布局记忆 */ }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [layoutStorageKey]);
  useEffect(() => {
    try { localStorage.setItem(layoutStorageKey, JSON.stringify({ navOff, colOffA, repOff, rgtOff, repW, rgtW })); } catch { /* 隐私模式等场景忽略 */ }
  }, [navOff, colOffA, repOff, rgtOff, repW, rgtW, layoutStorageKey]);

  // 同屏工作台步骤(如批量统一审片)进入时自动收起左辅栏让出全宽;
  // 不写入布局记忆,离开步骤后恢复;用户在该步点 › 可临时展开。
  const [autoExpandOverride, setAutoExpandOverride] = useState(false);
  // 渲染期随步骤切换重置覆盖标记(避免 effect 级联渲染)。
  const [prevStep, setPrevStep] = useState(activeStep);
  if (activeStep !== prevStep) {
    setPrevStep(activeStep);
    if (activeStep !== collapseSidebarOnStep) setAutoExpandOverride(false);
  }
  const effectiveColOffA = colOffA || (collapseSidebarOnStep !== undefined && activeStep === collapseSidebarOnStep && !autoExpandOverride);
  const narrow = useSyncExternalStore(subscribeNarrow, readNarrow, readNarrowOnServer);
  // 窄窗口下「素材调整」默认收起；用户点 › 就地展开，切回宽窗口后回到用户自己的选择。
  const [narrowRepOpen, setNarrowRepOpen] = useState(false);
  const [prevNarrow, setPrevNarrow] = useState(narrow);
  if (narrow !== prevNarrow) {
    setPrevNarrow(narrow);
    if (!narrow) setNarrowRepOpen(false);
  }
  const effectiveRepOff = repOff || (narrow && !narrowRepOpen);
  const handleRepCollapse = (collapsed: boolean) => {
    if (!narrow) { setRepOff(collapsed); return; }
    setNarrowRepOpen(!collapsed);
  };

  // 顶部导航模式的四个步骤使用同一工作区高度与滚动锚点。
  const pageScroll = activeStep === pageScrollOnStep;
  const fitViewport = !focusMode && !pageScroll && (stepsInTopbar || (fitViewportOnStep !== undefined && activeStep === fitViewportOnStep));
  const canLayout = useEffectEvent(() => active);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const [viewportFitH, setViewportFitH] = useState<number | null>(null);
  const previousViewportMode = useRef({ activeStep, focusMode });
  useEffect(() => {
    const leavingFocus = previousViewportMode.current.activeStep === activeStep
      && previousViewportMode.current.focusMode && !focusMode;
    previousViewportMode.current = { activeStep, focusMode };
    if (!fitViewport) return;
    // 审片是独立工作区。进入时滚到工作区，再按实际落点实测高度——顶部全局头/
    // 滚动余量是多少就扣多少，底部固定留 12px 呼吸位，不在窗口底部留死白边。
    // 小视口保留可用最小高度，允许页面滚动，不裁掉编辑操作。
    const measure = () => {
      if (!canLayout()) return;
      const el = shellRef.current;
      if (!el) return;
      const top = Math.max(0, el.getBoundingClientRect().top);
      setViewportFitH(Math.max(860, Math.round(window.innerHeight - top - 12)));
    };
    const raf = window.requestAnimationFrame(() => {
      if (!canLayout()) return;
      if (leavingFocus) window.scrollTo({ top: 0 });
      else shellRef.current?.scrollIntoView({ block: 'start' });
      measure();
    });
    window.addEventListener('resize', measure);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', measure);
    };
  }, [activeStep, fitViewport, focusMode]);
  useEffect(() => {
    if (fitViewport) return;
    // 离开同屏步骤后恢复 CSS 高度;渲染期置空会触发级联渲染告警,故放在独立 effect。
    const raf = window.requestAnimationFrame(() => setViewportFitH(null));
    return () => window.cancelAnimationFrame(raf);
  }, [activeStep, fitViewport]);

  // 预览双栏拖拽调宽:宽度由 JS 写入 --repw/--rgtw(不与 class 折叠机制混用)
  const beginResize = (side: 'rep' | 'rgt') => (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startW = side === 'rep' ? repW : rgtW;
    const [min, max] = side === 'rep' ? [180, 440] : [240, 500];
    const move = (pointer: PointerEvent) => {
      const dx = pointer.clientX - startX;
      const width = Math.min(max, Math.max(min, side === 'rep' ? startW + dx : startW - dx));
      if (side === 'rep') { setRepW(width); setRepOff(false); setNarrowRepOpen(true); } else { setRgtW(width); setRgtOff(false); }
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up, { once: true });
  };

  const bodyClass = [
    styles.body,
    previewActive ? styles.bodyPreview : '',
    effectiveColOffA ? styles.colOffA : '',
    navOff ? styles.navOff : '',
  ].filter(Boolean).join(' ');
  const bodyAttrs: Record<string, string> = {
    'data-layout': previewActive ? 'preview' : 'normal',
    'data-rep-off': effectiveRepOff ? '1' : '0',
    'data-rgt-off': rgtOff ? '1' : '0',
  };

  const teamSingle = useSyncExternalStore(subscribeDeployment, readTeamDeployment, readNarrowOnServer)
    && dataAttributes?.['data-mixcut-shot-set-id'] !== undefined;
  useEffect(() => {
    if (!teamSingle || !previewActive) return;
    // 预览独占一屏：把项目与模式栏滚出视野，给完整画面和时间轴让出高度。
    const raf = window.requestAnimationFrame(() => {
      if (canLayout()) shellRef.current?.scrollIntoView({ block: 'start' });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [teamSingle, previewActive]);
  const topSteps = teamSingle || stepsInTopbar || (fitViewportOnStep !== undefined && activeStep === fitViewportOnStep);
  const stepNavigation = (
    <nav className={styles.stepNav} aria-label={stepsAriaLabel}>
      <div className={styles.navRow}>
        <p className={styles.eyebrow}>创作步骤</p>
        <button type="button" className={styles.navToggle} title={navOff ? '展开步骤条' : '收起步骤条'} onClick={() => setNavOff((value) => !value)}>{navOff ? '›' : '‹'}</button>
      </div>
      {steps.map((step, index) => (
        <button
          type="button"
          key={step.label}
          className={`${styles.snav} ${index === activeStep ? styles.snavOn : ''} ${index < activeStep ? styles.snavDone : ''}`}
          disabled={step.enabled === false || Boolean(stepDisabled?.(index, step))}
          onClick={() => onStepSelect(index)}
          aria-label={step.label}
          title={step.label}
          aria-current={index === activeStep ? 'step' : undefined}
        >
          <span className={styles.snavBar} />
          <span className={styles.snavIco}><Icon name={index < activeStep ? 'check-circle' : step.icon} size={16} /></span>
          <span className={styles.snavTx}><span className={styles.snavLb}>{step.label}</span><span className={styles.snavHint}>{step.hint}</span></span>
        </button>
      ))}
      <p className={styles.stepNavFoot}><Icon name="lock" size={12} /><span>本地保存</span></p>
    </nav>
  );

  return (
    <div
      ref={shellRef}
      className={`${styles.shell} ${topSteps ? styles.topStepsShell : ''} ${teamSingle ? styles.teamSingleShell : ''} ${active && pageScroll ? styles.pageScrollShell : ''} ${active && focusMode ? styles.reviewFocusShell : ''}`}
      data-active-step={activeStep}
      data-testid="mixcut-shell"
      style={fitViewport && viewportFitH != null ? { height: viewportFitH, maxHeight: viewportFitH } : undefined}
      {...dataAttributes}
    >
      <header className={styles.topbar}>
        {!teamSingle && topbarLeft}
        {topSteps && stepNavigation}
        {topSteps && (
          <button
            type="button"
            className={styles.overviewToggle}
            aria-expanded={!effectiveColOffA}
            onClick={() => {
              setColOffA(!effectiveColOffA);
              setAutoExpandOverride(effectiveColOffA);
            }}
          >{teamSingle ? '素材与会话' : '批次概览'}</button>
        )}
        {topbarRight && <div className={styles.topbarRight}>{topbarRight}</div>}
      </header>
      <div
        className={bodyClass}
        style={{ '--repw': `${effectiveRepOff ? 36 : repW}px`, '--rgtw': `${rgtOff ? 36 : rgtW}px` } as React.CSSProperties}
        {...bodyAttrs}
      >
        {!topSteps && stepNavigation}

        <div className={styles.sideCol}>
          <button type="button" className={styles.collapseBtn} title="隐藏辅栏" onClick={() => setColOffA(true)}>‹</button>
          <button type="button" className={styles.expandBtn} title="展开辅栏" onClick={() => { setColOffA(false); setAutoExpandOverride(true); }}>›</button>
          {sidebar}
        </div>

        {main({ repOff: effectiveRepOff, rgtOff, onRepCollapse: handleRepCollapse, onRgtCollapse: setRgtOff, onResizeStart: beginResize })}
      </div>
      {children}
    </div>
  );
}
