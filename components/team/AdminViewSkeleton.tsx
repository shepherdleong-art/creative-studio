'use client';

import type { CSSProperties } from 'react';
import PageToolbar from './PageToolbar';
import { ADMIN_VIEW_PATHS, workspacePageTitle, type AdminViewKind, type WorkspaceRole } from '@/lib/workspace-navigation';
import styles from './admin-view-skeleton.module.css';

function Block({ className = '', style }: { className?: string; style?: CSSProperties }) {
  return <span className={`${styles.block} ${className}`} style={style} />;
}

function StatGrid({ count }: { count: number }) {
  return <div className={styles.stats}>
    {Array.from({ length: count }, (_, index) => <div key={index} className={styles.stat}>
      <Block className={styles.label} />
      <Block className={styles.value} />
      <Block className={styles.note} />
    </div>)}
  </div>;
}

function Rows({ count, compact = false }: { count: number; compact?: boolean }) {
  return <div className={styles.rows}>
    {Array.from({ length: count }, (_, index) => <div key={index} className={compact ? styles.compactRow : styles.row}>
      <Block className={styles.rowMain} />
      <Block className={styles.rowMeta} />
      <Block className={styles.rowAction} />
    </div>)}
  </div>;
}

export default function AdminViewSkeleton({ view, role }: { view: AdminViewKind; role: WorkspaceRole }) {
  const title = workspacePageTitle(ADMIN_VIEW_PATHS[view], role) ?? '管理页';
  return <div className="min-w-0 space-y-4" data-testid="team-view-skeleton" data-view={view} aria-busy="true">
    <PageToolbar role={role} subtitle="正在准备最新数据…" />
    <div className={styles.body} aria-hidden="true">
      {view === 'usage' ? <>
        <StatGrid count={4} />
        <div className={styles.card}><Block className={styles.heading} /><div className={styles.filters}><Block /><Block /><Block /></div></div>
        <div className={`${styles.card} ${styles.chartCard}`}>
          <div className={styles.split}>
            <div className={styles.chart}>
              {[34, 58, 44, 76, 63, 86, 71].map((height, index) => <Block key={index} className={styles.bar} style={{ height: `${height}%` }} />)}
            </div>
            <Rows count={5} compact />
          </div>
        </div>
        <div className={styles.card}><Block className={styles.heading} /><Rows count={7} /></div>
      </> : null}
      {view === 'members' ? <>
        <StatGrid count={4} />
        <div className={styles.card}><Block className={styles.heading} /><div className={styles.filters}><Block /><Block /></div><Rows count={8} /></div>
      </> : null}
      {view === 'pools' ? <>
        <StatGrid count={3} />
        <div className={styles.card}><Block className={styles.heading} /><Rows count={6} /></div>
        <div className={styles.card}><Block className={styles.heading} /><Rows count={4} compact /></div>
      </> : null}
      {view === 'resources' ? <>
        <div className={styles.card}><Block className={styles.heading} /><div className={styles.filters}><Block /><Block /></div><Rows count={7} /></div>
      </> : null}
      {view === 'providers' ? <>
        <div className={styles.tabs}>{Array.from({ length: 7 }, (_, index) => <Block key={index} className={styles.tab} />)}</div>
        <div className={styles.providerGrid}>{Array.from({ length: 4 }, (_, index) => <div key={index} className={styles.card}>
          <Block className={styles.heading} />
          <Block className={styles.providerLine} />
          <Block className={styles.providerLineShort} />
        </div>)}</div>
      </> : null}
    </div>
    <span className="sr-only" role="status">正在加载{title}</span>
  </div>;
}
