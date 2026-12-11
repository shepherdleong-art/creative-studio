import type Database from 'better-sqlite3';
import { readHistoricalModelOptionsCached } from './model-option-cache.ts';
import { executionModelIdentity } from '../media-core/execution/pools.ts';

export interface TeamModelOption { model: string; label: string; category: string }

/**
 * Admin-only catalog: project no credentials or endpoint configuration.
 *
 * 02 号票：历史模型枚举原先对**每一行** `execution_operations` 各做一次 `JSON.parse`。
 * 模型配置变更时成员页搜索会反复触发这条读，历史越长越慢。这里先在 SQL 层
 * `SELECT DISTINCT providerSnapshotJson` 去重（重复快照只解析一次），语义不变
 * （同样只按解析出的模型身份去重），把解析成本从「历史记录数」降到「不同快照数」。
 */
export function listTeamModelOptions(db: Database.Database): TeamModelOption[] {
  const options = new Map<string, TeamModelOption>();
  const add = (model: string | null, label: string, category: string) => {
    if (model?.trim() && !options.has(model.trim())) {
      options.set(model.trim(), { model: model.trim(), label, category });
    }
  };
  for (const [table, category] of [
    ['providers', '图片'], ['video_providers', '视频'], ['script_providers', '文本 / 视觉'],
    ['final_edit_tts_providers', '配音'],
  ]) {
    const columns = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(row => row.name));
    if (!columns.size) continue;
    const fields = ['name', 'model', 'defaultModel', 'modelEnv'].filter(field => columns.has(field));
    const rows = db.prepare(`SELECT ${fields.join(', ')} FROM ${table}`).all() as Array<Record<string, string>>;
    for (const row of rows) {
      add(row.model || (row.modelEnv ? process.env[row.modelEnv]?.trim() : '') || row.defaultModel || null, row.name, category);
    }
  }
  // Alignment is also an external model call, even though it has no provider picker.
  add('whisper-1', '字幕对齐', '语音识别');
  add(process.env.CREATIVE_STUDIO_VOLC_ASR_RESOURCE_ID?.trim() || 'volc.seedasr.auc', '豆包语音识别', '语音识别');
  const historical = readHistoricalModelOptionsCached(db, 'member-historical-models', () => {
    const models = new Set<string>();
    for (const row of db.prepare('SELECT DISTINCT providerSnapshotJson FROM execution_operations').iterate() as Iterable<{ providerSnapshotJson: string }>) {
      try {
        const identity = executionModelIdentity(JSON.parse(row.providerSnapshotJson));
        if (identity) models.add(identity);
      } catch {
        // 旧快照可能缺少有效 JSON，其余历史模型仍可使用。
      }
    }
    return [...models];
  });
  for (const model of historical) add(model, '曾使用的模型', '其他');
  return [...options.values()].sort((a, b) => a.category.localeCompare(b.category, 'zh-CN') || a.model.localeCompare(b.model));
}
