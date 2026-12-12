import fs from 'fs';
import path from 'path';
import type Database from 'better-sqlite3';

export interface UsagePrefixInfo {
  filePrefix: string;
  outputUsage: string;
}

/**
 * Maps an input image's usage role to a filename prefix and output usage tag.
 * Centralized so adding a new usage type only requires one edit.
 */
export function getUsagePrefix(usage: string, inheritResult = false): UsagePrefixInfo {
  switch (usage) {
    case 'scene_seed': return { filePrefix: '场景-', outputUsage: 'scene_gen' };
    case 'shot_source': return { filePrefix: '分镜-', outputUsage: 'shot_gen' };
    case 'scene_gen':
    case 'shot_gen':
      return { filePrefix: 'output-', outputUsage: inheritResult ? usage : '' };
    default: return { filePrefix: 'output-', outputUsage: '' };
  }
}

/** 旧版「以当前结果重做」没有写用途。只沿同项目的输入→输出关系补读，UNION 也能终止环。 */
export function readLegacyResultUsages(db: Database.Database, projectId: string): Map<string, string> {
  const rows = db.prepare(`
    WITH RECURSIVE lineage(id, usage) AS (
      SELECT id, usage FROM image_assets
      WHERE projectId = @projectId AND usage IN ('scene_gen', 'shot_gen')
      UNION
      SELECT result.id, lineage.usage
      FROM lineage
      JOIN jobs j ON j.inputImageId = lineage.id AND j.projectId = @projectId
      JOIN image_assets result ON result.id = j.outputImageId AND result.projectId = @projectId
      WHERE result.role = 'output' AND COALESCE(result.usage, '') = ''
        AND COALESCE(j.creationSource, 'project_regenerate') = 'project_regenerate'
    )
    SELECT lineage.id, lineage.usage FROM lineage
    JOIN image_assets a ON a.id = lineage.id WHERE COALESCE(a.usage, '') = ''
  `).all({ projectId }) as Array<{ id: string; usage: string }>;
  return new Map(rows.map(({ id, usage }) => [id, usage]));
}

export function sanitizeFilenameBase(filePathOrName: string): string {
  const parsed = path.parse(filePathOrName);
  return parsed.name
    .trim()
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, '_')
    .replace(/-+/g, '-')
    .slice(0, 80) || 'image';
}

export function ensureUniqueFilename(dir: string, filename: string, fallbackSuffix: string): string {
  const ext = path.extname(filename);
  const base = path.basename(filename, ext);
  const direct = path.join(dir, filename);
  if (!fs.existsSync(direct)) return filename;

  const withSuffix = `${base}-${fallbackSuffix}${ext}`;
  if (!fs.existsSync(path.join(dir, withSuffix))) return withSuffix;

  let i = 2;
  while (true) {
    const candidate = `${base}-${fallbackSuffix}-${i}${ext}`;
    if (!fs.existsSync(path.join(dir, candidate))) return candidate;
    i += 1;
  }
}
