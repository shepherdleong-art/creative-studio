# 07 一键成片单个导出与ZIP打包配对封面

**状态：** `ready-for-human`

**依赖：** 05（`ONE_CLICK_FILM_MIGRATIONS` 版本顺序：05 占 v18，本票固定占 **v19**）。

**规格：** [功能方案](../../specs/2026-12-04-一键成片与工作台体验优化-功能方案.md)第 3.7 节。

## 目标

让一键成片的单个导出与 ZIP 批量导出像常规项目一样同时交付成片视频与配对封面图（`<基名>.mp4` + `<基名>-封面.jpg`）：渲染完成时保留已生成的封面 JPG（关闭片头 20 帧封面开关时也保留一张干净的裁切底图封面），在单个导出记录旁提供「下载封面」按钮，并在 ZIP 打包时自动把视频与封面成对打入压缩包。

## 修改范围

| 文件 | 工作 |
| --- | --- |
| `lib/one-click-film/schema.ts` | 追加 `ONE_CLICK_FILM_MIGRATIONS` **v19**：`one_click_film_packaging` 追加 `coverRelativePath TEXT`；`one_click_film_exports` 追加 `coverRelativePath TEXT`、`coverFilename TEXT`、`coverChecksum TEXT` |
| `lib/one-click-film/packaging-render.ts` | 渲染完成后在删除临时 `work/` 前，原子保存 `cover.jpg` 到正式包装目录并写入 `one_click_film_packaging.coverRelativePath`；当 `record.options.cover === false` 时，仍调用 `writeFilmCover` 输出干净底图 `cover.jpg`（无封面文字叠加） |
| `lib/one-click-film/packaging.ts` | `PackagingRecord` 与读写逻辑同步维护 `coverRelativePath` |
| `lib/one-click-film/exports.ts` | 导出时同步复制封面为 `<baseName>-封面.jpg`，计算 SHA-256 校验和并在同一事务内写入 `one_click_film_exports` + 调用 `registerManagedFile({ mimeType: 'image/jpeg', references: [...] })`；`ExportRecord` 返回 `coverFilename`、`coverUrl`、`coverChecksum`；`exportZipEntries` 成对返回 `.mp4` 与 `-封面.jpg`（历史无封面记录兼容仅返回 `.mp4`） |
| `app/api/one-click-film/[projectId]/exports/route.ts` | 扩展 `GET` 支持 `?exportId=<id>&asset=cover`（或单独校验后流式返回 `image/jpeg` 附件，带团队项目读权限 + `authorizeManagedFileRead` 校验与 `Content-Disposition: attachment`），无需破坏旧列表返回格式 |
| `components/one-click-film/PackagingStage.tsx` | 交付记录区在「下载 MP4」旁增加「下载封面」下载按钮（有 `record.coverUrl` 时显示，历史无封面记录自动隐藏） |
| `scripts/one-click-film-delivery.test.ts` | 补充开启封面开关（带模板文字封面）与关闭封面开关（干净底图封面）的导出校验、受管文件登记、单图下载鉴权与 ZIP 成对打包及校验和单测 |
| `scripts/one-click-film-employee.playwright.test.mjs` | 补充验证成片交付后出现「下载封面」按钮、单图可下载有效 JPEG、ZIP 内同时包含 `.mp4` 与 `-封面.jpg` |

先读 `docs/reference/一键成片.md` 与 `docs/reference/视频包装.md`；**只追加 v19 迁移，不改 v1–v18；封面下载走现有已登记路由 `/api/one-click-film/[projectId]/exports`（若新增独立子路由则须同步登记 `route-policy.ts` 与 `team-api-auth-matrix.test.ts`）**。

## 实现步骤

1. **数据库迁移 v19**：在 `lib/one-click-film/schema.ts` 末尾追加版本 `19`：
   - `ALTER TABLE one_click_film_packaging ADD COLUMN coverRelativePath TEXT;`
   - `ALTER TABLE one_click_film_exports ADD COLUMN coverRelativePath TEXT;`
   - `ALTER TABLE one_click_film_exports ADD COLUMN coverFilename TEXT;`
   - `ALTER TABLE one_click_film_exports ADD COLUMN coverChecksum TEXT;`
2. **包装渲染保留封面 JPG**：
   - 在 `lib/one-click-film/packaging-render.ts`：
     - 开启封面（`record.options.cover !== false`）时，HyperFrames 渲染完成后 `work/cover.jpg` 已是带文字与模板的合成封面；
     - 关闭封面（`record.options.cover === false`）时，确保已执行 `writeFilmCover` 产出不带文字叠加的干净裁切底图 `work/cover.jpg`（不调用封面叠加覆盖它）。
     - 在 `await fs.rm(work)` 之前，将 `work/cover.jpg` 原子重命名保存到正式包装路径（例如同目录下 `<stem>-cover.jpg`），并把相对路径写进 `one_click_film_packaging.coverRelativePath`。
3. **成对导出与受管文件登记**：
   - 修改 `lib/one-click-film/exports.ts`：
     - 由 MP4 文件名派生封面文件名：`filename.replace(/\.mp4$/i, '') + '-封面.jpg'`（与常规项目 `<基名>-封面.jpg` 一致）。
     - 复制封面 JPG 到交付目录并计算 `coverChecksum`；在同一 SQLite 事务内写入 `one_click_film_exports` 并对视频（`video/mp4`）和封面（`image/jpeg`）分别调用 `registerManagedFile`。失败时 `catch` 同时清理两个文件。
     - `ExportRecord` 增加 `coverFilename: string | null`、`coverUrl: string | null`、`coverChecksum: string | null`（历史旧导出记录三项为 `null`）。
     - `exportZipEntries` 遍历交付记录，有 `coverRelativePath` 且文件存在时紧随 `.mp4` 之后追加 `{ filePath: filmStoragePath(row.coverRelativePath), filename: row.coverFilename }`。
4. **受控封面下载与前端按钮**：
   - 在 `app/api/one-click-film/[projectId]/exports/route.ts` 的 `GET` 中检测 `?exportId=<id>&asset=cover`：校验项目读权限、校验 `exportId` 归属当前 `run`、校验 `authorizeManagedFileRead` 后，以 `Content-Type: image/jpeg`、`Cache-Control: no-store`、`Content-Disposition: attachment; filename*=UTF-8''...` 流式返回封面图。
   - 在 `components/one-click-film/PackagingStage.tsx` 的交付记录操作行，为有 `record.coverUrl` 的记录渲染「下载封面」按钮（与「下载 MP4」并列，浅深两色一致）。
5. **补齐单测与端到端回归**：验证开启/关闭封面两种路径、单图下载与跨项目越权拒绝（403/404）、ZIP 完整性及历史无封面记录兼容。

## 验收标准

- [x] 开启「封面」开关导出成片后，交付记录旁同时出现「下载 MP4」和「下载封面」按钮；下载的 `<基名>-封面.jpg` 为有效 JPEG，包含模板样式与封面文字。
- [x] 关闭「封面」开关（无 20 帧片头封面）导出成片后，仍生成并可下载一张干净底图的 `<基名>-封面.jpg`。
- [x] 点击「打包下载 ZIP」后，压缩包内同时包含每条所选成片的 `<基名>.mp4` 与 `<基名>-封面.jpg`，可正常解压打开。
- [x] 改版前已导出的历史记录（无封面字段）仍可正常展示「下载 MP4」并打包 ZIP，不报错。
- [x] 团队版非项目成员无法通过 `exportId` 越权下载他人封面图。

## 验证

- `npx tsc --noEmit`
- `node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/one-click-film-delivery.test.ts`
- `node scripts/team-api-auth-matrix.test.ts`
- `node scripts/ui-appearance-tokens.test.mjs`
- `node scripts/ui-14-dark-appearance-contract.test.mjs`
- `node scripts/one-click-film-employee.playwright.test.mjs`（需先 `npm run build`）

## Comments

- 2026-12-04：经需求对齐后拆票建立，待确认开动。
- 2026-12-04：完成 v19 追加迁移、包装渲染封面原子落盘、关闭片头时干净底图封面、成对导出事务与 `registerManagedFile`、受管单图下载、ZIP 成对及历史无封面兼容。已合并最新 `feat/one-click-film-ux-20261204`（`5813b029`）后复测：`npx tsc --noEmit`、delivery、team API matrix、两套 UI 外观测试、`npm run build`、员工端 Playwright 全部通过；员工验收真实覆盖 24 fps / 380 帧、带封面、关闭片头封面、单图鉴权与 ZIP 配对。最新并入仅文档收口，未改运行源码。合并期间另跑 `npm run check:main-path` 与 BGM 分类匹配测试通过。本票改动文件 ESLint 通过；全仓 `npm run lint` 仍有既有错误，与本票无关。
