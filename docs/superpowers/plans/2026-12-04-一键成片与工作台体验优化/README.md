# 一键成片与工作台体验优化：执行索引

**状态：** `ready-for-human`

产品依据见[功能方案](../../specs/2026-12-04-一键成片与工作台体验优化-功能方案.md)。经两轮需求对齐（含真实共享盘曲库目录结构核验）后拆分为两波共 8 张独立任务单，待确认后开工。

## 任务与执行顺序

按两波推进：
- **第一波（01–07）**：先清理首页报错与重启假报错、补首页缩略图、打通删图重生成与分析容错、修审片跳转并去冗余包装栏、拆分封面主副标题、上线曲库分类与风格智能配乐、补齐成片配对封面导出。
  - 01、02、03、04、05 可并行；06 建议在 04 之后合入（减少旧面板改动冲突）；07 依赖 05（`ONE_CLICK_FILM_MIGRATIONS` 依次占 v18 → v19）。
- **第二波（08）**：集中升级一键成片审片时间轴切割工具与全局快捷键（依赖 04、05）。

| 波次 | 票 | 对应反馈 | 修改目标 | 依赖 | 数据库迁移 | 状态 |
| --- | --- | --- | --- | --- | --- | --- |
| 一 | [01 首页报错清理与重启假报错抑制](01-首页报错清理与重启假报错抑制.md) | 问题 1 | 首页去「出错的任务」区块；抑制重启/发版假报错且不复活旧报错；独立报错页补「全部标记已处理」 | 无 | 无 | `ready-for-human` |
| 一 | [02 一键成片首页与列表缩略图](02-一键成片首页与列表缩略图.md) | 问题 2 | 首页「接着做」与「我的项目」为一键成片展示低清缩略图（场景图优先，详情页兜底） | 无 | 无 | `ready-for-human` |
| 一 | [03 一键成片删图重生成与分析容错](03-一键成片删图重生成与分析容错.md) | 问题 3 | 删图后自动切换有效参考图；生成页可见可换参考图；400 明确提示且不盲目重试；重分析失败保留旧成功版本并支持勾选素材分析 | 无 | 无 | `ready-for-human` |
| 一 | [04 审片与导出导航修复与移除冗余包装设置](04-审片与导出导航修复与移除冗余包装设置.md) | 问题 4 | 修复切到「审片与导出」误跳单片 Bug；移除左侧冗余「包装设置」栏，成片卡片全宽展示 | 无 | 无 | `ready-for-human` |
| 一 | [05 封面主副标题拆分与脚本双字段](05-封面主副标题拆分与脚本双字段.md) | 问题 5 | 脚本分开生成/编辑主标题与副标题；封面直填两行；未手改老稿自动按标点拆行 | 无 | `one-click-film` **v18** | `ready-for-human` |
| 一 | [06 曲库分类与一键成片按风格智能配乐](06-曲库分类与一键成片按风格智能配乐.md) | 问题 6 | 曲库加分类字段；后台支持共享盘文件夹分类导入与批量改分类；下拉框分组；一键成片按风格动态匹配且同批不撞曲 | 建议在 04 后 | `final-edit` **v18** | `ready-for-human` |
| 一 | [07 一键成片单个导出与ZIP打包配对封面](07-一键成片单个导出与ZIP打包配对封面.md) | 问题 8 | 渲染保留 `cover.jpg`（关片头封面也保留干净底图）；单个导出加「下载封面」；ZIP 成对打包 `.mp4` 与 `-封面.jpg` | 05（迁移顺序） | `one-click-film` **v19** | `ready-for-human` |
| 二 | [08 一键成片审片时间轴切割工具与快捷键](08-一键成片审片时间轴切割工具与快捷键.md) | 问题 7 | 工具栏与全局快捷键（`Space/V/B/Ctrl+B/←→/Del/+-/Ctrl+Z`）；`B` 切字幕/花字/镜头；合并与增删字幕花字；双击改字；修点字幕跳开头 | 04、05 | 无 | `ready-for-human` |

## 开工入口

每票开工前只需读取：`AGENTS.md` → 本索引 → [功能方案](../../specs/2026-12-04-一键成片与工作台体验优化-功能方案.md)对应章节 → 该票本身；动到一键成片先读 `docs/reference/一键成片.md`，动到包装/封面先读 `docs/reference/视频包装.md`，动到 UI 先读 `docs/reference/界面外观规范.md`。

## 共同约束

- **迁移编号严格对齐**：`ONE_CLICK_FILM_MIGRATIONS` 由 05 占 v18、07 占 v19；`FINAL_EDIT_MIGRATIONS` 由 06 占 v18。三者均只追加不改旧版本，走 `lib/schema-upgrade/` 共享备份/锁/审计 gate。
- **模块边界红线**：`lib/one-click-film/` 不得导入 `lib/final-edit/` 的成片状态或渲染代码；08 票共享字幕切割与超长检测必须先上提到 `lib/media-core/`。
- **团队路由与权限红线**：新增或扩充方法的 API（`POST /api/team/errors/resolve-all`、`PATCH /api/team/public-resources/bgm`、导出封面下载）必须同步登记 `lib/team-service/route-policy.ts` 并通过 `team-api-auth-matrix.test.ts`；导出封面须调用 `registerManagedFile` 登记 `image/jpeg`。
- **常规项目选曲不回归**：06 票仅在「一键成片」启用按分类自动选曲，常规项目（单条精准混剪、批量生产）仅共享分类字段、后台分类管理与下拉框分组展示，不改既有分配算法。
- **外观与深浅双主题**：全部新增 UI 走设计令牌，零硬编码浅色值，过三档窗口（1536 / 1280 / 1024）与浅深两色校验。

## 最终验证（两波收口）

每票完成后先跑各票「验证」命令并将结果记录到票末 `## Comments`；全部合入后统一执行：

- `npx tsc --noEmit`
- `node scripts/ui-appearance-tokens.test.mjs`
- `node scripts/ui-14-dark-appearance-contract.test.mjs`
- `node scripts/team-api-auth-matrix.test.ts`
- `node scripts/team-delete-coverage.test.ts`
- `node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/one-click-film-domain.test.ts`
- `node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/one-click-film-generation.test.ts`
- `node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/one-click-film-rework.test.ts`
- `node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/one-click-film-delivery.test.ts`
- `node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/one-click-film-timeline-ops.test.ts`
- `node scripts/team-diagnostics-restart-suppression.test.ts`
- `node scripts/one-click-film-thumbnail.test.ts`
- `node scripts/bgm-category-and-matching.test.ts`
- `npm run check:main-path`
- `npm run build`
- `node scripts/one-click-film-employee.playwright.test.mjs`
- `node scripts/one-click-film-timeline-shortcuts.playwright.test.mjs`
- `node scripts/team-workbench-pages.playwright.test.mjs`
- `node scripts/team-error-resolution.playwright.test.mjs`

## Comments

- 2026-12-04：完成全部 8 项问题根因核实、两轮需求对齐、功能方案编写与 8 张任务单拆分；尚未改动业务代码，待审核后按波次启动。
- 2026-12-04：02 票已无冲突合入集成分支；`npx tsc --noEmit` 与四项指定测试全部通过。
- 2026-12-04：03 票已合入集成分支；`npx tsc --noEmit`、generation/domain 与两项 UI 外观测试全部通过（generation 需沙箱外启动 FFmpeg）。05 的主副标题改动与 03 的分析/生成流程改动已同时保留。
- 2026-12-04：05 票已无冲突合入集成分支；`npx tsc --noEmit` 与五项指定测试全部通过（generation 需沙箱外启动 FFmpeg）。
- 2026-12-04：01 票已无冲突合入集成分支（merge `424fa252d53a0ac48cfdbe05b92847113e6c5f26`）。`npx tsc --noEmit`、六项诊断/授权/外观测试、`npm run build`、`team-workbench-pages`（15 条断言，Chromium + WebKit）与 `team-error-resolution` 全矩阵（24/24，Chromium + WebKit × 1536/1280/1024 × 浅深）均通过；Playwright 同步修复了 1024 图标轨角标隐藏与双工具栏首帧的测试竞态。
- 2026-12-04：04 票已无冲突合入集成分支（merge `249352f0`，实现 `e4977ebd`）。`npx tsc --noEmit`、`one-click-film-delivery.test.ts`、两项界面令牌/深色契约和 `npm run build` 均通过。完整员工 E2E 已通过导航、审片、包装、高清与导出链路，随后在非归属会话下载 URL 的 404 鉴权检查（脚本第 1255 行）因 `ECONNRESET` 中断；运行期间其他代理启动了构建与 `batch-pool-scrub-strip` 浏览器测试，最终收口需在无并发时重跑完整 E2E。
- 2026-12-04：06 票已无冲突合入集成分支（merge `be4c9202`，实现 `8e978da4`）。仅追加 `FINAL_EDIT_MIGRATIONS` v18，常规项目选曲算法不变，`lib/one-click-film/` 未导入 `final-edit`；团队 PATCH 为 admin + CSRF，配乐下拉按分类分组，同批避重与英文未分类兜底由单测覆盖。`npx tsc --noEmit`、`bgm-category-and-matching`、`team-api-auth-matrix`、`one-click-film-delivery`、两项 UI 契约全部通过（BGM 扫描需沙箱外启动 FFprobe）；额外 `final-edit-schema-migrations`、`final-edit-bgm-import`、`one-click-film-generation`、`batch-m2-narration-bgm` 通过。
- 2026-12-04：07 票已无冲突合入集成分支（merge `c1e9bb72`，实现 `b6c07e88`）。仅追加 `ONE_CLICK_FILM_MIGRATIONS` v19，05 的 v18 未改；导出在同一事务内登记 MP4/JPEG 并在失败时清理成对文件，封面下载同时校验项目读权限与受管文件授权，ZIP 按记录成对输出且历史无封面记录仅回退 MP4。`npx tsc --noEmit`、`one-click-film-delivery`、`team-api-auth-matrix`、两项 UI 外观测试全部通过；完整员工 E2E 已在实施分支覆盖开/关封面、单图鉴权、ZIP 配对与历史兼容，最终统一回归再复跑。
- 2026-12-04：08 票已干净合入集成分支（merge `b41c016c`，实现 `c3be0d0b`）。实现分支已先合入当前集成分支，故交叉文件无冲突；06 的配乐分组下拉与 07 的配对封面重渲染逻辑均保留，`lib/one-click-film/` 无 `final-edit` 导入，共享字幕纯函数由旧路径兼容转出。`npx tsc --noEmit`、`one-click-film-timeline-ops`、`one-click-film-delivery`、两项 UI 外观测试全部通过。
- 2026-12-04：代码评审修复已合入（merge `4ed8566d`，修复 `8bb4ab6d`）。高风险修复类别：团队 scope 隔离、诊断去重、事件时间桶、缩略图门控。验证：`npx tsc --noEmit`、`team-delete-coverage`、`team-diagnostics-restart-suppression`、`one-click-film-thumbnail`、`one-click-film-timeline-ops`、`ui-appearance-tokens`、`ui-14-dark-appearance-contract` 全部通过。
