# 团队生产超时与批量视频包装修复 · 执行索引

**状态：** `ready-for-human`

[功能方案与验收矩阵](../../specs/2026-12-16-团队生产超时与批量视频包装修复-功能方案.md) · [仓库约定](../../../../AGENTS.md) · [领域词汇](../../../../CONTEXT.md)

## 给 DeepSeek 的任务说明

> 先读本索引、功能方案和仓库约定，依次完成 01 至 08。先复现，再做最小修复和回归。产品规则保持普通封面默认无标题、新成片自动开启视频包装，脚本主副标题由包装呈现。分别验证可灵失败原因、用量查询取消、包装开关和贴纸漏补，不能把待证原因当成事实。每票在 Comments 记录修前修后证据、命令和未覆盖项。只改仓库及隔离测试环境，交付正式服配置变更说明，不操作正式服、不发付费请求。最后按验收编号汇总。

## 工单与依赖

| 工单 | 依赖 | 验收 | 交付 | 状态 |
| --- | --- | --- | --- | --- |
| [01 对齐详情页识图与代理超时](01-对齐详情页识图与代理超时.md) | 无 | A1 | 长请求隔离、假上游实测、运维变更与回退 | `ready-for-human` |
| [02 修正识图超时后的卖点提示](02-修正识图超时后的卖点提示.md) | 无 | A2 | 失败页、真实零条及部分结果对照 | `ready-for-human` |
| [03 区分可灵生成失败与轮询异常](03-区分可灵生成失败与轮询异常.md) | 无 | B1、B2 | 终态判定与脱敏诊断 | `ready-for-human` |
| [04 区分用量查询取消与服务异常](04-区分用量查询取消与服务异常.md) | 无 | C1、C2 | 取消不误报、真实异常仍可追踪 | `ready-for-human` |
| [05 核查包装开关与脚本标题传递](05-核查包装开关与脚本标题传递.md) | 无 | D1 | 开关变更证据与标题回归 | `ready-for-human` |
| [06 修复精调封面后首次贴纸漏补](06-修复精调封面后首次贴纸漏补.md) | 无 | D2、D3 | 首次贴纸迟到后的安全补齐 | `ready-for-human` |
| [07 补齐布局恢复与审片反馈](07-补齐布局恢复与审片反馈.md) | 05、06 | D3、D4 | 有界补试、显式恢复和状态提示 | `ready-for-human` |
| [08 联调回归与交付核验](08-联调回归与交付核验.md) | 01 至 07 | A1–D5 | 审片至导出验收、回归与交接 | `ready-for-human` |

单人按编号顺序做即可。多人可并行处理 01–06。01 负责代理和请求预算，02 负责进度呈现。05 与 06 共享批量模块，先对齐标题与开关的保护用例，合并时共同复跑。07 在两者完成后接续。08 汇总各组证据，不要求四组一起上线。

## 开工前

- 全部工单遵循 [ADR-0001](../../../adr/0001-轻客户端与服务器统一生产边界.md) 与 [ADR-0002](../../../adr/0002-团队媒体分级缓存与逐次鉴权边界.md)。以当前源码为准，现场记录来自 2026-12-15 PR 44 版本。规格中的时间、数量和失败顺序已足够制作测试数据，不需要生产数据库、员工账号或用户原图。
- 01–04 按票内模块先读 [公司网关](../../../reference/公司网关与COS中转.md)、[供应商与队列](../../../reference/供应商与队列.md)、[详情页智能脚本生成](../../../reference/详情页智能脚本生成.md)、[团队统一模型调度](../../../reference/团队统一模型调度.md)。
- 05–08 先读 [批量生产模块](../../../reference/批量生产模块.md)、[视频包装](../../../reference/视频包装.md)、[统一审片 PRD](../../specs/2026-09-25-批量统一审片-PRD.md) 与 [执行文档](../2026-09-25-批量统一审片-执行文档.md)，遵循冻结 v14。批量后端仅从共享媒体能力取用，不依赖单条剪辑状态。
- 涉及界面先读 [界面尺寸验收](../../../reference/界面尺寸验收.md) 和 [界面外观规范](../../../reference/界面外观规范.md)。Node 22+，先设临时数据根再动态导入业务模块。使用临时 SQLite、假上游和回环端口。浏览器脚本按文件头准备，脚本进度用例先执行 `npm run build` 并确保命中新构建。团队测试用隔离实例。
- 每票完成后把状态更新为 `ready-for-human` 并同步本表。未复现项明确区分可验证的现状与推测，不以跳过测试代替通过。工单中的文件按所在模块目录定位，代码移动后以导出函数和行为为准。测试产物统一存入 `outputs/04-测试与验收/2026-12-16-团队生产超时与批量视频包装修复/`，不提交临时产物。

## 交付边界

代理时限需要实际运维配置配合。只有隔离测试通过时，注明“正式服待应用与核验”。如后续另行授权上线，遵守北京时间 22:00 后至次日 08:00 前的发版和核验窗口。不得修改用户既有脚本、包装、审核状态、计费记录或历史诊断来让验收通过。

## Comments

- 2026-12-16 已完成规格及工单拆分。现场核对、取消误报复现及首次贴纸漏补实验见功能方案。尚未实施修复。

## 联调验收与正式服交接

隔离联调基点为 `429e4566`，前序已归档各票记录。以下文件名相对于本任务的忽略产物目录 `outputs/04-测试与验收/2026-12-16-团队生产超时与批量视频包装修复/`。浏览器、代理和媒体均使用隔离环境，正式服待应用与核验。

| 验收 | 通过的命令或既有证据 | 实测及待证 |
| --- | --- | --- |
| A1 | `node scripts/litellm-router-timeout.test.mjs`、`script-provider-execution.test.ts`。联跑 `01-04-integration.log` | LiteLLM 1.89.2 加回环假上游。缩时对照为普通 408 约 1114 ms、长预算成功约 1744 ms、长预算超时约 3241 ms。五次测量各一次上游调用。主动取消后上游连接约 3207 ms 才关闭。正式服版本、配置和自然流量待核验 |
| A2 | `script-studio-detail-status.test.ts`、`script-studio-direct-vision.test.ts`、`script-studio-runtime.test.ts`、`script-studio-progress.playwright.test.mjs` | 假上游两次 408、重试成功、主动取消、真实零候选和可信部分结果覆盖，旧卖点库保留。Chromium 核验刷新、浅色／深色窄屏及原模型重试 |
| B1、B2 | `openai-video-adapter.test.ts`、`video-queue-resume.test.ts`、`team-diagnostics.test.ts`、`team-error-automation.test.ts`、`unified-kling-queue.test.ts`。通用 UI 为 `team-error-resolution.playwright.test.mjs` | 可灵特定结论由假 COS、假网关、真实队列及诊断 API 核验。先受理再 100% 失败时仅一次提交、一次查询，无下载，另验证轮询异常、未知、备用和新轮次。未证实现场 302 有本地缺陷，具体含义、失败媒体和费用待证。通用诊断 UI 在短 I 盘临时目录复跑，36 次布局测量和 A–G 剪贴板／授权／下载全过。首次较深临时路径在隔离库首管理员备份报 `backup_failed`。证据 `03-诊断浏览器复跑/ui-acceptance.json` 与同名日志 |
| C1、C2 | `team-usage-routes.test.ts`、`team-diagnostics-restart-suppression.test.ts`、`team-task-pagination.test.ts`、`TEAM_USAGE_PRODUCTION=1 node scripts/team-usage-pagination.playwright.test.mjs` | 当前信号取消返回空 499、无故障记录，旧响应不覆盖新筛选。真实错误保留 500／503 和脱敏编号，权限和参数保留 403／400。Chromium 通过，WebKit 独立复跑覆盖原 100 ms 门槛及取消。历史四条的各自触发条件不可证。证据 `04-团队用量/webkit-repeat/result.json` |
| D1 | `batch-packaging-extraction.test.ts`、`batch-cover-title.test.ts`、`batch-output-restore-arrangement.test.ts`、`batch-review-interactions.playwright.test.mjs`、`packaging-stickers-editor.playwright.test.mjs --batch-cover-only` | 两份手动脚本各自首次分配、普通封面无标题、包装标题单层显示、精调、关闭／开启与留空后重读。05 复现旧撤销快照省略字段导致开关被关闭，并添加实际开关切换日志。现场哪次操作关闭开关仍未复现 |
| D2、D3、D4 | `batch-allocation-store.test.ts`、`batch-cover-team-edit.test.ts`、`batch-cover-contract.test.ts`、`batch-scheduler.test.ts`、`batch-task-level-control.test.ts`、`batch-task-request-key.test.ts`、`batch-packaging-preview-stability.playwright.test.mjs` 及批量封面用例 | 受控迟到顺序覆盖精调与原封面取消、反向先布置、143／144 帧、审核和手动清空。实测跨重启预算、重复请求、确定无解、显式恢复及按片隔离。浏览器另验证真实 v2 布局、保留手调和状态反馈 |
| D5 | `batch-export-layout.test.ts`、`batch-export-concurrency.test.ts`、`batch-output-export-freshness.test.ts`、`batch-cover-team-edit.test.ts`、团队 standalone 的 `batch-stickers-editor.playwright.test.mjs --review-export-only` | Node 回归覆盖布局失败／取消、过期契约、换版、审核变化、封面和整片身份以及旧正式产物不变。独立媒体用例的修前对照在 `b92dc2b4` 通过封面保存和真实封面任务后以 `undefined !== 6` 失败。新构建精调后补足六张，审核先提交的另一条保持零贴纸和原修订。两条正式 MP4 分别解码 236／308 帧、24 fps，核对 20 帧片头、零贴纸正文、六张贴纸的像素及两个 ZIP 的 SHA-256。空贴纸成片重复提交复用单个整片任务，返工后旧正式视频和封面仍可下载。隔离降级重启后旧 ZIP 两项哈希一致 |

完整检查通过 `npm.cmd run build`、`node node_modules/typescript/bin/tsc --noEmit --incremental false`、对修复范围定向 ESLint、`npm.cmd run check:main-path` 和 `git diff --check`。ESLint 有两处既有的 `ScriptStudioPanel.tsx` 图片告警。D5 构建、修前和修后记录在 `08-联调/`。

完整 `packaging-stickers-editor.playwright.test.mjs` 的单条段落在新版和基线都于原 iframe 不重载断言得到 `Frame was detached`。保留断言。该断言后的单条编辑和正式媒体待验，`--batch-cover-only` 只记批量封面与恢复覆盖。对照见 `05-full-before-change.log` 和 `05-full-standalone-repeat.log`。

独立完整 `batch-stickers-editor.playwright.test.mjs` 在相同团队 standalone 配置做了对照。新版首跑的新增贴纸 iframe 等待依赖旧面板自动重算。按 07 已有入口显式重算后，原 iframe、编辑和来源冲突断言通过。完整套件仍未通过。一次新版跑到双目标复制成功后，整体撤销请求未出现。第二次新版和原版 `b92dc2b4` 均在双目标复制返回布局未完成的 409，完整套件的后续整体历史、卖点字体及三条正式媒体未全验。独立 D5 的媒体结果见上表。

### 正式服计划与独立回退

- A1 使用通过核验的 LiteLLM 1.89.2 及外置 YAML，默认 110 秒、零代理重试。仅符合预算的长请求传 230 秒覆盖，应用等待 240 秒。先核对实际 WinSW 路径和别名，再遵循 22:00 至次日 08:00 窗口切换。应用可独立回退，已另行批准的外置配置修正可按 YAML 和 ACL 备份独立恢复。详见 [识图代理时限变更与回滚](../../../2026-12-16-详情页识图代理超时变更与回滚.md)。
- A2 的识图终态、B 的视频诊断与 C 的用量读取可分别回退应用改动，保留旧任务、费用、诊断与卖点库。B 退回旧应用时，仍按原远端 ID 核查未知任务。
- D 的包装改动回退前用新版排空布局工作或保持暂停。07 的隔离结果表明旧 worker 会将可领取的 `output_version_stickers` 记为 `failed / executor_error`，已有贴纸、封面及尝试记录仍可读取。恢复到支持该类型的版本后按任务控制恢复未运行的暂停任务。需要重新布置的输出按单条显式恢复处理，已审核先返工。详见 [批量生产模块](../../../reference/批量生产模块.md#首次贴纸生产与降级)。

## 最终集成验收

集成功能提交 `685fc9a51291a23ac4f2172e9e7e243fe98096d8`。01–08 均已更新为 `ready-for-human`。真实根因与现场待证项、各票红绿步骤及完整命令分别记录于工单和交付说明。 [实施与独立审查入口](https://github.com/shepherdleong-art/creative-studio/pull/48)

- A1–C2。最终集成跑通 31 个 Node 回归脚本、两项隔离维护回切脚本及同一项目从上传到创意 ZIP 的主流程。LiteLLM 1.89.2 回环缩时实测约 1.13 秒默认 408、1.73 秒覆盖后成功、3.10 秒覆盖后 408，五次测量各到上游一次。主动取消后上游连接约 3.03 秒关闭。团队用量 Chromium 通过，联合运行时 WebKit 登录等待超时，独立 WebKit 复跑通过原 100 毫秒及取消断言。
- D1–D4。批量审片、四种模板的预览稳定性、两条定向封面路径和真实双目标撤销／重做已通过。最后普通历史的聚焦用例证明刷新中按钮禁用且快捷键不写，刷新后大写重做保留六张贴纸和布局，旧修订重放返回 409。完整批量编辑器通过复制、整体撤销／重做、刷新持久化和三次真实媒体导出，分别解码 308、164、236 帧。
- D5。真实团队定向复跑解码 236 和 308 帧成片，均为 24 fps，核对 20 帧片头、逐片主副标题、六张贴纸中点和贴纸区间以外画面。独立旧版重启后两条正式成片的四份 JPG、MP4 均与新版发布清单的字节数和 SHA-256 相同。
- 最终合入后重新运行 Git 差异检查、改动文件 ESLint、完整 TypeScript 和 `npm run check:main-path`。集成生产构建通过。最后两行普通历史门禁调整的生产快照构建也通过，并对照集成合并树逐文件核验了 1,738 个受版本控制的运行时与包装文件。ESLint 保留两处既有 `img` 告警。
- 保留的失败与缺口。完整单条贴纸套件在基线及集成版均在原有“不重载 iframe”断言处得到 `Frame was detached`，末段未到达。通用诊断完整浏览器矩阵曾通过 36 项，审查后的完整复跑 36 项尺寸均通过，但一次 WebKit 会话请求访问检查异常使套件退出失败，双内核 12 项定向复跑及剪贴板／授权下载通过。上述用例的断言均保留。
- 隔离验收未使用正式服务、正式素材、用户数据库或付费供应商。正式配置和业务流量待后续核验。现场可灵 302 的含义、素材和扣费、历史用量四条故障的原因，以及现场那次包装开关关闭的触发路径仍待证。

证据在本机 `outputs/04-测试与验收/2026-12-16-团队生产超时与批量视频包装修复/codex-implement-spec/`。部署前置、预检和回切见[正式服核验与回滚说明](../../../2026-12-16-详情页识图代理超时变更与回滚.md)。
