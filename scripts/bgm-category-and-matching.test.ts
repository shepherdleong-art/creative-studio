import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const { pickBatchFilmBgm } = await import('../lib/one-click-film/bgm-matcher.ts');
const { FINAL_EDIT_MIGRATIONS, initFinalEditSchema, upgradeFinalEditSchema } = await import('../lib/final-edit/schema.ts');
const { runWithAccessContext } = await import('../lib/media-core/access-context.ts');
const { scanBgmTracks } = await import('../lib/media-core/bgm-catalog.ts');
const {
  cleanBgmCategory,
  importFinalEditBgmFiles,
} = await import('../lib/final-edit/bgm-import.ts');
const {
  importFinalEditBgmFromFormData,
  resolveBgmUploadCategories,
} = await import('../lib/final-edit/bgm-import-http.ts');
const { teamRoutePolicy } = await import('../lib/team-service/route-policy.ts');
const { groupBgmTracksByCategory } = await import('../lib/media-core/bgm-category.ts');

const tracks = [
  { id: 'warm-1', name: '亲子时光.mp3', category: '温馨童趣' },
  { id: 'warm-2', name: '软软云朵.mp3', category: '温馨童趣' },
  { id: 'lazy-1', name: '客厅慢拍.mp3', category: '慵懒情调' },
  { id: 'lazy-2', name: '真皮沙发爵士.mp3', category: '慵懒情调' },
  { id: 'energetic-1', name: '开箱快乐.mp3', category: '活泼活力' },
  { id: 'energetic-2', name: '清新种草.mp3', category: '活泼活力' },
  { id: 'tech-1', name: '智能未来.mp3', category: '科技未来' },
  { id: 'tech-2', name: '电动新品.mp3', category: '科技未来' },
  { id: 'funny-1', name: '反转吐槽.mp3', category: '滑稽搞笑' },
  { id: 'funny-2', name: '趣味挑战.mp3', category: '滑稽搞笑' },
  { id: 'epic-1', name: '大片开场.mp3', category: '史诗震撼' },
  { id: 'epic-2', name: '高端全景.mp3', category: '史诗震撼' },
] as const;

const categoryOf = (id: string | null) => tracks.find((track) => track.id === id)?.category;

assert.equal(
  categoryOf(pickBatchFilmBgm(tracks, new Set(), {
    productName: '儿童沙发',
    sceneClues: '亲子客厅，宝宝在柔软沙发上玩',
    appearance: '温馨童趣的云朵造型',
    sellingPoints: ['亲肤柔软', '安全圆角'],
    structure: 'scene',
    entryCode: 'F01',
  })),
  '温馨童趣',
);
assert.equal(
  categoryOf(pickBatchFilmBgm(tracks, new Set(), {
    productName: '真皮客厅沙发',
    sceneClues: '大平层客厅，居家质感',
    sellingPoints: ['舒适坐深', '优质真皮'],
    structure: 'scene',
    entryCode: 'F02',
  })),
  '慵懒情调',
);
assert.equal(
  categoryOf(pickBatchFilmBgm(tracks, new Set(), {
    productName: '智能电动功能沙发',
    sceneClues: '一键躺平，电动调节',
    sellingPoints: ['智能控制', 'USB 充电'],
    structure: 'result',
    entryCode: 'F03',
  })),
  '科技未来',
);
assert.equal(
  categoryOf(pickBatchFilmBgm(tracks, new Set(), {
    productName: '云朵沙发',
    sceneClues: '年轻博主开箱种草',
    sellingPoints: ['轻松开箱', '活力搭配'],
    structure: 'result',
    entryCode: 'F04',
  })),
  '活泼活力',
);
assert.equal(
  categoryOf(pickBatchFilmBgm(tracks, new Set(), {
    productName: '变形沙发',
    sceneClues: '趣味反转剧情，吐槽传统沙发',
    sellingPoints: ['一秒变形', '搞笑挑战'],
    structure: 'problem',
    entryCode: 'F05',
  })),
  '滑稽搞笑',
);
assert.equal(
  categoryOf(pickBatchFilmBgm(tracks, new Set(), {
    productName: '高端真皮大沙发',
    sceneClues: '大场景全景，电影感大片',
    sellingPoints: ['史诗级质感', '震撼空间'],
    structure: 'result',
    entryCode: 'F06',
  })),
  '史诗震撼',
);

const used = new Set<string>();
const batch = Array.from({ length: 6 }, (_, index) => {
  const id = pickBatchFilmBgm(tracks, used, {
    productName: '儿童沙发',
    sceneClues: '亲子客厅',
    sellingPoints: ['安全柔软'],
    structure: 'scene',
    entryCode: `F0${index + 1}`,
  });
  assert.ok(id);
  used.add(id!);
  return id!;
});
assert.equal(new Set(batch).size, 6, '同批已分配曲目必须优先去重');

const uncategorized = [
  { id: 'chill', name: 'Keep It Chill.mp3', category: '' },
  { id: 'fresh', name: 'Fresh Start.mp3', category: '' },
  { id: 'dramatic', name: 'Dramatic Rise.mp3', category: '' },
] as const;
assert.equal(
  pickBatchFilmBgm(uncategorized, new Set(), {
    productName: '客厅沙发',
    sceneClues: '慵懒居家',
    sellingPoints: ['舒适'],
    structure: 'scene',
    entryCode: 'F07',
  }),
  'chill',
  '未分类曲目也要按文件名风格词兜底',
);

const migration = FINAL_EDIT_MIGRATIONS.find((entry) => entry.version === 18);
assert.ok(migration, '必须追加 FINAL_EDIT_MIGRATIONS v18');
assert.match(migration!.sql, /ALTER TABLE final_edit_bgm_tracks ADD COLUMN category TEXT NOT NULL DEFAULT ''/);

function wavBytes(amplitude: number): Buffer {
  const sampleRate = 8_000;
  const sampleCount = 800;
  const dataSize = sampleCount * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataSize, 40);
  for (let index = 0; index < sampleCount; index += 1) {
    buffer.writeInt16LE(index % 2 ? amplitude : -amplitude, 44 + index * 2);
  }
  return buffer;
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-bgm-category-'));
const storageRoot = path.join(root, 'storage');
const bgmRoot = path.join(storageRoot, 'bgm');
fs.mkdirSync(path.join(bgmRoot, '温馨童趣', '子目录'), { recursive: true });
fs.writeFileSync(path.join(bgmRoot, '根目录散曲.wav'), wavBytes(100));
fs.writeFileSync(path.join(bgmRoot, '温馨童趣', '子目录', '亲子音乐.wav'), wavBytes(900));

const db = new Database(path.join(root, 'workbench.db'));
initFinalEditSchema(db);
assert.equal((await upgradeFinalEditSchema(db, root)).available, true);
const columns = db.prepare('PRAGMA table_info(final_edit_bgm_tracks)').all() as Array<{ name: string; notnull: number; dflt_value: string }>;
const categoryColumn = columns.find((column) => column.name === 'category');
assert.deepEqual(
  categoryColumn && { notnull: categoryColumn.notnull, defaultValue: categoryColumn.dflt_value },
  { notnull: 1, defaultValue: "''" },
);
assert.equal(
  (db.prepare('SELECT COUNT(*) AS count FROM final_edit_schema_migrations WHERE version = 18')
    .get() as { count: number }).count,
  1,
);

try {
  const local = await scanBgmTracks(db, storageRoot);
  assert.deepEqual(
    Object.fromEntries(local.map((track) => [track.relativePath, track.category])),
    {
      'bgm/根目录散曲.wav': '',
      'bgm/温馨童趣/子目录/亲子音乐.wav': '温馨童趣',
    },
  );

  const teamEverythingVisible = {
    kind: 'team' as const,
    actor: { userId: 'admin', role: 'admin' as const },
    assertAccess() {},
    resolveOwner() { return 'admin'; },
    registerRootScope() {},
    registerInheritedScope() {},
    registerTaskPrincipal() {},
  };
  const teamRows = await runWithAccessContext(teamEverythingVisible, () => scanBgmTracks(db, storageRoot));
  assert.equal(
    teamRows.find((track) => track.relativePath.endsWith('亲子音乐.wav'))?.category,
    '温馨童趣',
    '团队读取也必须返回分类',
  );
} finally {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
}

assert.equal(cleanBgmCategory('  温馨   童趣  '), '温馨 童趣');
assert.equal(Array.from(cleanBgmCategory('分类'.repeat(30))).length, 40, '分类最多保留 40 字');
assert.deepEqual(
  {
    category: teamRoutePolicy('/api/team/public-resources/bgm', 'PATCH').category,
    csrf: teamRoutePolicy('/api/team/public-resources/bgm', 'PATCH').csrf,
  },
  { category: 'admin', csrf: true },
  'BGM 批量改分类必须限管理员并校验 CSRF',
);
assert.deepEqual(
  groupBgmTracksByCategory([
    { id: 'root', category: '' },
    { id: 'warm', category: '温馨童趣' },
    { id: 'lively', category: '活泼活力' },
    { id: 'warm-2', category: '温馨童趣' },
  ]).map((group) => [group.category, group.label, group.tracks.map((track) => track.id)]),
  [
    ['活泼活力', '活泼活力', ['lively']],
    ['温馨童趣', '温馨童趣', ['warm', 'warm-2']],
    ['', '未分类', ['root']],
  ],
  '分类按名称排序，未分类统一放底部',
);

const importRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-bgm-category-import-'));
const importStorage = path.join(importRoot, 'storage');
const uploadRoot = path.join(importRoot, 'uploads');
fs.mkdirSync(importStorage, { recursive: true });
fs.mkdirSync(uploadRoot, { recursive: true });
const importDb = new Database(path.join(importRoot, 'workbench.db'));
initFinalEditSchema(importDb);
assert.equal((await upgradeFinalEditSchema(importDb, importRoot)).available, true);
let uploadIndex = 0;
const upload = (filename: string, bytes: string, category?: string) => {
  const temporaryPath = path.join(uploadRoot, `upload-${uploadIndex++}`);
  fs.writeFileSync(temporaryPath, bytes);
  return {
    filename,
    mimeType: 'audio/mpeg',
    temporaryPath,
    size: fs.statSync(temporaryPath).size,
    ...(category === undefined ? {} : { category }),
  };
};
const importDependencies = {
  db: importDb,
  storageRoot: importStorage,
  probeDurationSec: async () => 8,
};

try {
  const imported = await importFinalEditBgmFiles(importDependencies, [
    upload('温柔沙发.mp3', 'same-audio', '  温馨   童趣  '),
  ]);
  assert.equal(imported.imported[0]?.category, '温馨 童趣');

  const reused = await importFinalEditBgmFiles(importDependencies, [
    upload('另一个名字.mp3', 'same-audio', '慵懒情调'),
  ]);
  assert.equal(reused.reused[0]?.id, imported.imported[0]?.id);
  assert.equal(reused.reused[0]?.category, '慵懒情调', '复用已有音频时必须补写本次分类');

  const retained = await importFinalEditBgmFiles(importDependencies, [
    upload('第三个名字.mp3', 'same-audio'),
  ]);
  assert.equal(retained.reused[0]?.category, '慵懒情调', '未传分类时不得清空已有分类');

  const aligned = new FormData();
  aligned.append('files', new File(['a'], 'a.mp3', { type: 'audio/mpeg' }));
  aligned.append('files', new File(['b'], 'b.mp3', { type: 'audio/mpeg' }));
  aligned.append('category', '温馨童趣');
  aligned.append('category', '慵懒情调');
  assert.deepEqual(resolveBgmUploadCategories(aligned, 2), ['温馨童趣', '慵懒情调']);

  const shared = new FormData();
  shared.append('category', '活泼活力');
  assert.deepEqual(resolveBgmUploadCategories(shared, 3), ['活泼活力', '活泼活力', '活泼活力']);

  const malformed = new FormData();
  malformed.append('category', '甲');
  malformed.append('category', '乙');
  assert.throws(
    () => resolveBgmUploadCategories(malformed, 3),
    (error: unknown) => error instanceof Error && (error as Error & { code?: string }).code === 'invalid_category_metadata',
  );

  const uploadForm = new FormData();
  uploadForm.append('files', new File(['http-a'], '甲.mp3', { type: 'audio/mpeg' }));
  uploadForm.append('files', new File(['http-b'], '乙.mp3', { type: 'audio/mpeg' }));
  uploadForm.append('category', '温馨童趣');
  uploadForm.append('category', '科技未来');
  const passedCategories: string[] = [];
  await importFinalEditBgmFromFormData(
    new Request('http://local/api/final-edit-bgm', { method: 'POST', body: uploadForm }),
    async (uploads) => {
      passedCategories.push(uploads[0]?.category ?? 'missing');
      return {
        firstSuccessfulTrackId: `http-${passedCategories.length}`,
        imported: [{
          id: `http-${passedCategories.length}`,
          filename: uploads[0]!.filename,
          relativePath: `bgm/${uploads[0]!.filename}`,
          durationUs: 1_000_000,
          category: uploads[0]!.category ?? '',
        }],
        reused: [],
        errors: [],
      };
    },
  );
  assert.deepEqual(passedCategories, ['温馨童趣', '科技未来'], 'HTTP 层必须逐文件透传分类');
} finally {
  importDb.close();
  fs.rmSync(importRoot, { recursive: true, force: true });
}

console.log('PASS: BGM category matching, scanning and import');
