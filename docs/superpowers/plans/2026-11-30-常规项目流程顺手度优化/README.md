# 常规项目流程顺手度优化（第一批）：执行索引

**状态：** `ready-for-human`

产品依据见[功能方案](../../specs/2026-11-30-常规项目流程顺手度优化-功能方案.md)。01 至 06 已合入 `integration/workbench-flow-2026-11-30`，各票 Comments 记录了实现和验证结果。

## 任务与顺序

本批拆为 6 张任务单，按基础设施 → 入口 → 第 1~5 步推进。推荐顺序：**01 → 02 → 03 → 04 → 05 → 06**（其中 02、05、06 在 01 落地共用 Toast 与顶部框架后可按需并行，04 依赖 03 的参考图状态同步）。

| 票 | 修改目标 | 依赖 | 主要风险 | 实现交付 |
| --- | --- | --- | --- | --- |
| [01 轻提示与工作台顶部框架](01-轻提示与工作台顶部框架.md) | 共用 Toast、顶部五步进度提示、图片队列栏限第 1/2 步、工作台页去原生弹窗 | 无 | 窄窗口顶栏折行；改动 tab 可访问名导致既有测试失败 | 已实现 · `ready-for-human` |
| [02 首页直达与新建项目顺手度](02-首页直达与新建项目顺手度.md) | 首页卡片带 `?tab=` 直达当前步；新建页先模型后参数；员工端隐藏管理入口与技术类型；删项目改 `<Dialog>` | 01（Toast/Dialog 约定） | 换供应商与受控参数同步回归；管理员/本地版误隐藏配置入口 | 已实现 · `ready-for-human` |
| [03 场景图一键参考图与取消](03-场景图一键参考图与取消.md) | `PATCH /api/scene-references/[id]` 补团队写权限；第 1 步一键设/取消参考图（自动起名）；下一步去分镜 | 01 | 取消参考图误伤历史分镜组；默认名重名或空场景名兜底缺失 | 已实现 · `ready-for-human` |
| [04 分镜建组一步生成与去重](04-分镜建组一步生成与去重.md) | 新建分镜组弹窗合并选参考图并支持「创建并开始生成」；右栏/底栏去重按钮；全部标为可用；下一步去写脚本 | 01、03 | 建组成功但生成失败时状态不一致；既有分镜契约测试需同步更新 | 已实现 · `ready-for-human` |
| [05 脚本步清晰度与引导](05-脚本步清晰度与引导.md) | 移除第 3 步误导空态；子步骤加中文名；修复 5 项落 4 列错行；员工端隐藏后台词；下一步去视频 | 01 | 爆文模板改写模式下第 2 步三种子状态文案混淆 | 已实现 · `ready-for-human` |
| [06 视频步直达默认组与混剪文案统一](06-视频步直达默认组与混剪文案统一.md) | 第 4 步自动选首组、无组双按钮引导、批量入口改名提权与分镜状态、员工端去环境变量词、下一步去混剪；第 5 步前台「模块 4」改人话 | 01 | 误改第 5 步布局/高度断言；自动选组与 `localStorage` 记忆冲突 | 已实现 · `ready-for-human` |

## 开工入口

每票只需读取：仓库 `AGENTS.md` → 本索引 → 功能方案对应章节 → 该票本身；外观改动先读 `docs/reference/界面外观规范.md`，跑浏览器尺寸验收前先读 `docs/reference/界面尺寸验收.md`。

## 共同约束

- **不碰第 5 步混剪骨架与交互**：06 号票只改第 5 步文案，不得修改 `MixcutWorkspace.tsx` 顶栏高度（`py-1.5` 几何约束）或任何轨道/审片操作。
- **不新增数据库迁移**：取消场景参考图直接复用 `scene_references.status = 'archived'`。
- **深浅两色与令牌红线**：新增 Toast、徽标、引导卡一律使用 `app/globals.css` 令牌，不得写死浅色值。
- **保持权限边界**：`PATCH /api/scene-references/[id]` 补齐项目写权限校验；员工端脱敏不得影响管理员与个人本地版。

## 测试与收尾

- 每票跑完对应单元测试与 Playwright 行为验收，在票末尾 `## Comments` 记录改动文件、逐条验收结果、运行命令与退出码。
- 本批全部完成后统一执行：
  - `npx tsc --noEmit`
  - `node scripts/ui-appearance-tokens.test.mjs`
  - `node scripts/ui-14-dark-appearance-contract.test.mjs`
  - `npm run check:main-path`
  - `node scripts/workbench-scene-shots.playwright.test.mjs`（需先 `npm run build`）
  - `node scripts/ui-acceptance.playwright.test.mjs` 尺寸验收，`TEAM_ACCEPTANCE_UI_SCREENS=home,projects-new,project-scene,project-storyboard,project-storyboard-grid,project-storyboard-new-set,project-script,project-empty-script,project-video,project-empty-video,mixcut-single,mixcut-batch`。使用 Chromium 和 WebKit，分别覆盖 1536×900、1280×720、1024×720 与浅深两种主题。
- 每票完成后状态改为 `ready-for-human` 待审。

## 集成审查

### 规范

- 视频到混剪的交接携带当前分镜组。视频轮询丢弃旧组的迟到响应，并在等待供应商名额时继续刷新。
- 参考图在写入事务内分配默认名并复用同图的活跃记录。取消处理同图的旧版重复记录。项目写权限检查由正常请求和团队软删共用。
- 删除分镜组后刷新顶部计数。整组生成使用共用 `Dialog`，脚本选中态使用现有外观令牌。尺寸验收使用已注册的屏幕 ID。

### 规格

- 首页续做覆盖独立脚本、自由工位任务和团队回收站数据。个人本地版首页与团队首页共用步骤映射。
- 新的生成提交会拒绝已归档参考图。路由回归同时核验历史分镜组仍能读取原关联。
- 视频接力回归覆盖混剪实际请求的分镜组，保留现有混剪布局。

审查修正提交为 `583bbeaf`。

## 最终验证

| 命令或检查项 | 退出码 | 结果 |
| --- | --- | --- |
| `npx tsc --noEmit` | 0 | TypeScript 通过 |
| 各票 Comments 所列定向测试和两个外观契约 | 0 | 24 项通过，覆盖进度、表单、权限、参考图、脚本、视频与布局 |
| `npm run check:main-path` | 0 | 同一项目完成上传、场景、分镜、脚本、视频、混剪发布和 ZIP。真实付费调用为 0 |
| `npm run build` | 0 | 正式生产构建与 standalone 静态资源同步通过 |
| `node scripts/workbench-scene-shots.playwright.test.mjs` | 0 | 第 1/2 步行为验收通过（含一键设/取消参考图、建组一步生成、全部标为可用、去重按钮与 V1/V3 切版；修复了「全部标为可用」置入 `MainHead` 导致窄主栏折行挤掉底栏的回归，改为放在右栏「这一组」） |
| `node scripts/script-studio-progress.playwright.test.mjs` | 0 | 脚本步行为验收通过 |
| `node scripts/video-step-settings.playwright.test.mjs` | 0 | 视频步与交接混剪行为验收通过 |
| `node scripts/ui-acceptance.playwright.test.mjs` | 0 | 12 屏全矩阵（Chromium/WebKit × 1536×864、1280×720、1024×720 × 浅深两色，清除代理环境变量 + 重定向 `TEMP`/`TMP`）：**144 次测量，通过 144，已知失败 0，失败 0，真实付费调用 0 次**，证据在 `outputs/ui-acceptance-local/ui-acceptance.json`，临时数据根已清理 |

另行核对的旧尺寸检查器测试在基线也会因 `tasks-employee` 的票号断言退出 1。

## Comments

- 2026-11-30：经两轮需求对齐后完成功能方案与 6 张任务单拆分；尚无代码改动。
- 2026-11-30 六票实现和审查修正已合入，任务状态统一为 `ready-for-human`。上表记录集成版命令与实际退出码。
- 2026-11-30（本机补跑浏览器与尺寸验收）：已清理 `outputs/workbench-flow*` 临时目录；修复 `components/workbench/ShotSetStep.tsx` 窄主栏下 `MainHead` 折行顶出底栏的问题（将「全部标为可用」移至右栏「这一组」批量操作区）；正式 `npm run build`、`npx tsc --noEmit`、两项外观契约、`workbench-shots.test.ts`、3 套 Playwright 行为验收及 12 屏全矩阵 144 次界面尺寸验收均以退出码 0 通过。
