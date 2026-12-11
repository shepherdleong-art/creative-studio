# 团队工作台八项修复 · 实施记录

**集成分支：** `codex/team-client-eight-fixes`（基于 `main` 8f873ac6 与规格/工单提交）

**结论：** 02–14 的代码修复已完成并通过集成回归；01、15、16、17 依赖网关权限、V 真机自然样本或运维记录，未伪造现场证据。

## 代码工单

| 工单 | 状态 | 主要改动 | 验证 |
| --- | --- | --- | --- |
| 02 高清失败原因 | 完成 | 已知 400 映射 `provider_draft_task_rejected`；错误中心关联 task/operation/attempt；日志脱敏；不再引导重复提交 | `submission-evidence.test.ts`、`legacy-media-execution.test.ts` |
| 03 口播识别与历史重试 | 完成 | 过滤空白占位词；实际台词非法时间仍拒绝；`retryFailed` 重置同键失败操作并保留旧 attempt/回执；成功结果复用 | `volc-asr.test.ts`、`execution-operations.test.ts`、`execution-attempts.test.ts` |
| 04 字幕与口播对时 | 部分完成 | 已对时字幕重开不再重新分句；人工编辑保留；面板区分时间轴与画面位置 | `one-click-film-delivery.test.ts`；真实 F01 音轨仍待现场复核 |
| 05 内置贴纸封面预览 | 完成 | `packaging-preview` 仅豁免 `config.stickers[].assetId`；顶层素材/其他嵌套/跨员工/软删仍鉴权 | `team-api-auth-matrix.test.ts`、`batch-cover-team-edit.test.ts` |
| 06 自定义脚本回车 | 完成 | input Enter 不提交；textarea 可换行；IME 组词/229 放行；同步提交锁只发一次 | `batch-manual-script-route.test.ts`、`batch-script-import-dialog.playwright.test.mjs` |
| 07 单条剪辑即时预览 | 完成 | 本地乐观预览先上屏；精排后原地同步；token/串行队列丢弃旧回包；布局按完整输入缓存 | `packaging-preview-template-switch.test.ts`、`packaging-preview-text-sync.playwright.test.mjs`、`packaging-auto-layout-lifecycle.test.ts` |
| 08 分镜放大预览 | 完成 | 弹窗先显示已授权 1280 预览；原图解码后替换；切镜/关闭隔离旧响应；失败保留预览与状态 | `image-preview-zoom-placeholder.playwright.test.mjs`、`workbench-scene-shots.playwright.test.mjs` |
| 09 批量审片按条刷新 | 完成 | 按 planId 比较修订；只重读变化成片；播放器/播放位置保留；失败可重试；撤权/换号清投影 | `batch-arrangement-loader.test.ts`、`batch-review-interactions.playwright.test.mjs`、`batch-preview-buffering-and-swap.playwright.test.mjs` |
| 10 删包装保持位置 | 完成 | 删除图层改为隐藏而非移除 DOM，撤销可原地恢复；三方合并采用服务端权威 revision/status；连续删除不复活旧元素 | `one-click-film-packaging-draft-merge.test.ts`；删除交互浏览器用例受既有 fixture 布局阻塞 |
| 11 批量首屏分步就绪 | 完成 | readiness 后四路并行落地；按项目一次建立来源索引并批量核验；非关键接口失败只提示；切项目丢弃旧响应 | `batch-prepare.test.ts`、`batch-preparation-load.test.ts`、`batch-production-prepare-route.test.mjs`、`check:main-path` |
| 12 空闲交付退避 | 完成 | 清单 1/2/4/8/16/30 秒退避；有交付回 1 秒；失败 5/10/20/30 秒；会话只在启动/Cookie/401 重读；心跳每设备 5 分钟写一次、15 分钟离线 | `team-client-remote-host.test.mjs`、`team-client-remote-transfer.test.mjs`、`team-devices.test.ts` |
| 13 执行记录校验缓存 | 完成 | 按 segment 缓存已验证前缀；文件身份/大小/时间指纹失效；追加加跨进程锁；保留篡改/轮转/尾部修复/重启冷校验 | `execution-journal.test.ts`（21,671 条：约 171ms → 1.8ms） |
| 14 脚本首份可用 | 完成 | 首份脚本落库即记录 `firstPersistedAt`/`firstPersistedScriptId`；面板继续按 succeededCount 刷新；部分成功/取消/恢复可继续使用 | `script-studio-runner.test.ts`、`script-studio-progress.playwright.test.mjs` |

## 集成验证

- `node node_modules/typescript/bin/tsc --noEmit --incremental false -p tsconfig.json`：通过。
- `npm run check:main-path`：通过（真实付费调用 0 次）。
- `npm run build`：通过（Turbopack + standalone 资源同步）。
- 改动文件定向 ESLint：0 error；仅 `PreviewStep.tsx` 既有 `<img>` 警告。
- 浏览器回归：`batch-script-import-dialog`、`packaging-preview-text-sync`、`image-preview-zoom-placeholder`、`batch-review-interactions`、`batch-preview-buffering-and-swap`、`script-studio-progress`、`workbench-scene-shots` 全部通过。

## 代码评审修复

- 包装草稿合并改用服务端回包的 `revision/status/canExport`，避免保存后继续用旧 revision。
- 删除花字/贴纸改为隐藏 DOM，撤销时原地恢复；不再出现同 id 同内容无法重建。
- 执行记录追加增加跨进程锁，防止两个进程算出相同 seq 破坏哈希链。
- readiness 失败复位批次/模型加载态；v1 包装预览不再永久停留「正在完成精确排版」。
- 审片修订变化在详情到达前先置 loading，避免旧画面短暂可编辑。
- 终态 `ready` 下载不再算活跃交付，空闲退避不会被固定回 1 秒。
- 原样片通道不可用时不再提供 `retry_submit`，引导联系管理员。

## 待现场/运维

- 01：需网关维护人核对原样片绑定、凭据与路由，并用原 F01 做线上转正式验收。
- 15：需 V 在原账号/原目录安装专用包后自然产生样本，按 `verify-v-perf-window.ps1` 只读核验。
- 16：需对齐 12 月 10 日 14:33–14:36 与 12 月 7 日白天的代理/服务启停记录。
- 17：需 07/08/15 的可验收版本与自然样本按服务版本对照；无慢记录不判定通过。
