# 批量生产预览与素材池提速（第三期）：执行索引

**状态：** `ready-for-human`

**规格：** [批量生产预览与素材池提速（第三期）](../../specs/2026-12-03-批量生产预览与素材池提速-第三期-功能方案.md)\
**前置基线：** [第一期执行索引](../2026-12-01-团队版页面切换与响应提速-第一期/README.md) · [第二期执行索引](../2026-12-01-项目内步骤切换与媒体包装提速-第二期/README.md)\
**术语表：** [CONTEXT.md](../../../../CONTEXT.md)（已将多格划屏预览图纳入「预览缩略图」）\
**架构边界：** [ADR-0001 轻客户端与服务器统一生产边界](../../../adr/0001-轻客户端与服务器统一生产边界.md) · [ADR-0002 团队媒体分级缓存与逐次鉴权边界](../../../adr/0002-团队媒体分级缓存与逐次鉴权边界.md)

## 任务与顺序

本批拆为 7 张任务单，严格按「先立冻结基线（回环代理保留真实缓存）→ 视频流条件缓存底座 → 缩略图轻量核验与缓存下沉 → 纯雪碧图划屏 + 低优先级自动代理（可并行）→ 播放器声画对齐缓冲与切步减负 → 前后复测与全量安全/导出回归」推进。

推荐顺序：**01 → 02 → 03 →（04、05 可并行）→ 06 → 07**。

| 票 | 修改目标 | 依赖 | 主要风险 | 状态 |
| --- | --- | --- | --- | --- |
| [01 建立批量预览与素材池测速基线](01-建立批量预览与素材池测速基线.md) | 冻结隔离生产夹具与本地回环延迟代理测速脚本，采齐 0 ms / 200 ms 改前基线 | 无 | 用 `context.route()` 禁用真实 HTTP 缓存；夹具视频过小测不出读盘与通道争抢；覆盖改前原件 | `ready-for-human` |
| [02 受管预览视频流条件缓存与安全边界](02-受管预览视频流条件缓存与安全边界.md) | 放开批量与单条受管预览视频流 `private, no-cache` + 作用域强 `ETag`/`If-Range`/`304`/`206`，严守先鉴权后缓存 | 01 | 跨员工/软删/撤权误返 304/206；原片切代理后分片错拼；误缓存 `?previewInfo=1`、`202` 或导出下载 | `ready-for-human` |
| [03 批次素材池缩略图轻量核验与统一缓存预热](03-批次素材池缩略图轻量核验与统一缓存预热.md) | 视频预览缓存下沉 `lib/media-core/`；批量缩略图改轻量首尾见证核验 + 480px WebP + 导入/分析预生成 | 01、02 | `batch-production/` 反向导入 `final-edit/`；原片篡改后误放行旧缩略图；漏出 2 GiB LRU 或备份排除 | `ready-for-human` |
| [04 素材池纯雪碧图划屏预览与零隐藏视频改造](04-素材池纯雪碧图划屏预览与零隐藏视频改造.md) | 新增 10 格 × 240px WebP 划屏拼图接口与预热；彻底移除 `BatchReviewPoolDock` 卡片内隐藏 `<video>` | 03 | 极短视频或图片素材抽帧异常；未纳入 2 GiB LRU 与物理删文清理；1024×720 卡片布局回归 | `ready-for-human` |
| [05 团队版低优先级自动代理与磁盘上限淘汰](05-团队版低优先级自动代理与磁盘上限淘汰.md) | 团队版对进批次视频低优先级自动入队 `proxy_generate`（跳过轻量兼容原片）；调度降级不抢主生产；新增 10 GiB 自动 LRU 淘汰 | 01 | 代理任务抢占配音/语义/导出位；淘汰误删正在读取的代理文件；本地版被误默认开启自动代理 | `ready-for-human` |
| [06 批量实时预览声画缓冲等待与换片段预热及切步减负](06-批量实时预览声画缓冲等待与换片段预热及切步减负.md) | `BatchTimelinePreview` 声画同步缓冲等待 + 角落轻提示；换片段/暂停仅预热当前+下一段；代理就绪不打断播；切子步骤保留轻状态 | 02、04、05 | 缓冲等待死锁导致无法续播或无法暂停；后台代理就绪强行打断播放；切回子步骤回显陈旧修订 | `ready-for-human` |
| [07 前后对比复测与全量安全导出回归验收](07-前后对比复测与全量安全导出回归验收.md) | 用 01 同套回环延迟基准复测前后对比，全量安全/权限/换号/导出保真/一二期回归与双内核界面尺寸验收 | 01–06 | 改写 01 基线；遗漏跨员工 `If-Range` / 软删视频流测试；未验证正式导出仍严格走原片完整指纹 | `ready-for-human` |

## 开工入口

接手每一票前按顺序阅读：

1. 仓库 `AGENTS.md`
2. 本索引 `README.md`
3. [第三期功能方案](../../specs/2026-12-03-批量生产预览与素材池提速-第三期-功能方案.md) 对应章节
4. [批量生产模块参考](../../../reference/批量生产模块.md) 与 [媒体预览缓存参考](../../../reference/媒体预览缓存.md)
5. 当前任务单及其引用的既有测试

## 共同红线

- **模块边界不可破**：`lib/batch-production/` **只从 `lib/media-core/` 导入，绝不从 `lib/final-edit/` 导入**。
- **严守逐次鉴权**：受管预览视频流、缩略图与划屏拼图一律先完成身份认证、资源归属授权与受管文件读授权，再比对 `If-None-Match` / `If-Range`；跨员工、未登录、软删或撤权资源一律返回 `401`/`404`（带 `no-store`），绝不返回 `304` 或 `206`。
- **动态数据与导出下载一律 `no-store`**：JSON API、`?previewInfo=1`、`202 preview_pending`、正式导出下载、`attachment` 附件响应、鉴权与所有报错继续严格 `no-store` / `private, no-store`。
- **正式导出保真零妥协**：缩略图、划屏拼图、轻量见证与**代理文件**绝不进入正式导出渲染链路；正式导出与代理生成前仍严格核验原片完整 SHA-256。
- **不阻塞主生产、不破坏轻客户端边界**：`proxy_generate` 严格低于配音/语义/渲染/分析；不落 `localStorage` / `IndexedDB` 业务库；多账号客户端隔离拆出后续另期，本期保持换号清缓存。
- **严禁覆盖改前基线**：改前与改后测速输出分目录存放于 `outputs/`（gitignored），并记录 SHA-256。

## 收尾流程

- 每完成一票，在对应票末尾 `## Comments` 记录改动 commit、文件清单、逐项验收结果、运行的测试命令与退出码，并将该票状态改为 `ready-for-human`。
- 07 票全部验收通过后，在本索引下方补充最终前后对比数据表与回归证据汇总。

## 07 最终 v6 验收（2026-12-04）

07 已完成并置为 `ready-for-human`。构建源码 `fd33a22ce1e00b89d74d8618b0d7284898101351` 已含最新 integration `efdbd39f`；相对 v5 source `0f385317` 仅 README 变化，全部运行时及测试/构建 blob 一致。最终 BUILD_ID 为 `uNOm7jpJXnXWI_9Y4iWjR`，完整 `npm run build` 实际退出 0。验收只运行新的独立分发副本，共 11949 文件 / 1785233992B，全部路径、尺寸及 SHA 与原构建一致，manifest SHA `3e3a75aa0c710e59c815608ab522fdb3ef76c7b9ad103d59129b40427526fc81`。[构建对象](I:\m7-studio\outputs\2026-12-04-phase3-execution\ticket07/build-object-v6.json)、[复制清单](I:\m7-studio\outputs\2026-12-04-phase3-execution\ticket07/standalone-copy-v6-manifest.json)、[运行中实际 HTTP BUILD_ID/进程路径](I:\m7-studio\outputs\2026-12-04-phase3-execution\ticket07/ui-production-v6-service-identity.json)。

最终原件：[v6 local-after](I:\m7-studio\outputs\2026-12-04-phase3-execution\ticket07/after-v6/local-after.json)，SHA-256 `fcf4a344fbfadf36115064ecefb76a5cd26c7b06f5cba0da08ee7c48883dbff8`；[canonical local-after](I:/m7-studio/outputs/2026-12-03-batch-preview-speed-after/local-after.json)、[完整 comparison](I:/m7-studio/outputs/2026-12-03-batch-preview-speed-after/comparison.md)、[机器表](I:/m7-studio/outputs/2026-12-03-batch-preview-speed-after/comparison.json) 为原件独占复制，逐 SHA 相同，[发布核验](I:\m7-studio\outputs\2026-12-04-phase3-execution\ticket07/canonical-publication-v6.json)。before 仍只读，SHA `a316fb7f1c5e05ca057a5aa15a9de90c48a16684cd5b025e05861f5eb22a0a24`；collector SHA `47d63f966bf438e27c3fdd96d1fc68ee56a083da3354ee8ec3faaf2258a785c1` 与冻结版一致。冻结媒体绝对路径保持 `I:/m7-studio/outputs/2026-12-03-batch-preview-speed-baseline/fixture-media-v1`，12 素材 / 4 计划×5 片段 / 3:4。一次 Chromium launch → 原 RTT/五场景顺序 → 各20 fresh context，200/200 有效，所有首冷样本进入分布；真实 HTTP 回环 proxy，无 context.route、DEBUG/profiler、额外采集 observer、人工预热或裁样本。`full200-v6` 与 `comparison-v6` 均实际退出 0，严格 **29/29 PASS**。

| 场景 | RTT | 样本 | p50 before→after ms | p95 before→after ms | max before→after ms | p50下降 | 总传输 before→after B | 字节下降 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
|素材池打开|0|20|3190.57→219.09|3288.09→843.89|3675.69→3459.51|93.13%|872432078→78437669|91.01%|
|素材池划屏|0|20|1225.97→1186.04|1348.62→1203.04|1522.21→1234.25|3.26%|159137751→1220000|99.23%|
|重播/替换/切回|0|20|1163.61→560.07|1404.14→735.75|1525.57→748.14|51.87%|213880303→32482207|84.81%|
|审片步骤切回|0|20|673.36→240.70|799.14→254.79|808.38→264.18|64.25%|220311772→829380|99.62%|
|受管媒体重复读取|0|20|251.17→165.82|330.65→180.83|342.42→182.90|33.98%|276227020→13783000|95.01%|
|素材池打开|200|20|3703.85→988.66|3754.42→1028.53|3757.66→1043.73|73.31%|480948458→76536660|84.09%|
|素材池划屏|200|20|1281.60→1189.09|1327.62→1220.21|1329.87→1226.91|7.22%|334503554→1387840|99.59%|
|重播/替换/切回|200|20|2253.82→2093.87|2319.00→2312.18|2338.63→2468.34|7.10%|303929533→31251271|89.72%|
|审片步骤切回|200|20|943.55→228.78|1001.61→253.05|1012.57→256.98|75.75%|67934671→829380|98.78%|
|受管媒体重复读取|200|20|2301.12→2202.76|2359.78→2231.83|2389.10→2235.56|4.27%|276227020→13783000|95.01%|

其余硬门槛均按每组真实 wire 判定：两档卡片 video 元素/请求均 0；每张 WebP 最大 21252B（上限 **100000B**）；每档三张卡×20 组的二次划过全部实际304/0B，共各60次，新增视频流0，指针切格 p95均0.60ms≤30ms。两档 return 缩略图正文均0B；replay-replace 每档20组真实 A→B→A帧身份通过，视频正文下降87.23%/91.07%；managed-repeat 每档20个二次视频全部真实304/0B，较 baseline 二次字节下降100%。播放器槽位复用而无新HTTP时不冒称304。

**warm 口径与 raw 计数：** 0ms pool-open 全20组 raw 合计 SHA20次/119239500B、FFmpeg19、ffprobe HTTP窗口12；200ms为0/0/0，原表完整保留。正常历史补齐、非可见素材、中央播放器与自动 proxy 安全核验均没有减写为零。spec warm-zero 只约束已预热首批可见 thumbnail：同BUILD_ID独立public API四素材冷前置后，两轮共8次并发热读均实际304/0B，SHA/FFmpeg/ffprobe=0/0/0；0/200ms各3个跨context已实际解码可见4素材窗口，按真实URL/请求开始时间/文件归因均0/0/0。该独立服务未预热正式测量根。实际链接：[final-warmed-public-api-v6](I:\m7-studio\outputs\2026-12-04-phase3-execution\ticket07/final-warmed-public-api-v6.json)、[final-warm-origin-v6-0](I:\m7-studio\outputs\2026-12-04-phase3-execution\ticket07/final-warm-origin-v6-0.json)、[final-warm-origin-v6-200](I:\m7-studio\outputs\2026-12-04-phase3-execution\ticket07/final-warm-origin-v6-200.json)、[qualified-warm-v6](I:\m7-studio\outputs\2026-12-04-phase3-execution\ticket07/qualified-warm-v6.json)。

| 验收范围 | 实际结果与证据 |
| --- | --- |
| 生产安全 | [security-production-v6](I:\m7-studio\outputs\2026-12-04-phase3-execution\ticket07/security-production-v6.result.json) 实际退出0，14 pass / 0 fail / 0 skip；[146行真实wire](I:\m7-studio\outputs\2026-12-04-phase3-execution\ticket07/security-production-v6-wire.json)覆盖 A/B/匿名五路媒体正向304/206、跨员工/软删/撤权旧与伪造校验头禁304/206、原片→代理旧If-Range完整200、已填充缓存logout/swap Clear-Site-Data与零复用、JSON/previewInfo/202/attachment/正式ZIP no-store、租约释放/活跃读保护。另造真实frozen输入池，经workspace自动入队和真实worker完成proxy，未改冻结测速fixture。 |
| 真实准备/统一审片 UI | 标准入口 `node scripts/team-server/acceptance.mjs --level ui`，选择 `phase3-batch-prepare,batch-sticker-panel`，Chromium/WebKit ×1024×720/1536×864 ×浅深主题 **16/16 passed**、无blocked/knownFailure，实际退出0。[测量及截图索引](I:\m7-studio\outputs\2026-12-04-phase3-execution\ticket07/ui-production-v6/prep-review/ui-acceptance.json)。准备页8例等真实受管缩略图解码；审片8例各有1个实测主媒体框、真实视频身份/包装/贴纸和真实自动layout引擎，双核同一暂停封面图片态，所有required几何阈值保留。53屏静态owner/规则检查通过，不宣称53屏动态全测。 |
| 最终静态/主流程/发布边界 | 直接 `node node_modules/typescript/bin/tsc --noEmit --incremental false`、changed ESLint `--max-warnings 0`、`npm run check:main-path`、standalone/Windows/Python/company startup均实际0；最终70个batch TS文件零final-edit导入。[21个最终实际命令/日志与覆盖账本](I:\m7-studio\outputs\2026-12-04-phase3-execution\ticket07/final-required-coverage-v6.json)。NFT whole-project warning未作为忽略依据，实际副本forbidden路径为空，Sharp/SQLite原生加载与FFmpeg/ffprobe/打包关键文件存在均通过。 |
| 代理/导出/本地兼容/一二期 | 复用实际退出0的原始结果并核对原始log/result SHA、逐scope source blobs；优先级/10GiB LRU读写租约/local默认关闭、真实proxy生命周期、export preflight/完整SHA原片保真/正式renderer/ZIP/身份、本地batch flow与一期keepalive/view-review、二期security/media-speed/conditional均有证据。最新e5c backend10项、Return8核心（含revision失败不展示旧数据、seek/packaging/layout24）、7033 LUT实际WebGL/default-visible补充5项和life双核4case通过按scope映射；明确列出变更overlay，不称旧backend/整个renderer无变化，也不冒充final包重跑。详见[最终覆盖源码blob账本](I:\m7-studio\outputs\2026-12-04-phase3-execution\ticket07/final-required-coverage-v6.json)。 |
| 完整 packaging 资源 | v5的409 `layout_engine_missing` 在任何UI测量前发生；已证实两资源目录为空，原因未证实。父级在package.json/lock/film-runtime字节前置一致后离线恢复5418文件/406805415B逐SHA一致，未改版本或业务代码；v6新build包含HyperFrames0.8.134/Chrome152资源。[UI/security后资源检查](I:\m7-studio\outputs\2026-12-04-phase3-execution\ticket07/packaging-boundary-v6-after-ui-security.json)与[测量后检查](I:\m7-studio\outputs\2026-12-04-phase3-execution\ticket07/packaging-boundary-v6-after-measurement.json)均实际0，main/copy保留5128依赖文件+290runtime文件，关键SHA、文件数及路径/尺寸指纹一致。HyperFrames package.json SHA `b49de8a46c2f924099152dea36af3f53fd006850b10a5080040eb62a86369c91`；Chrome exe SHA `909fa4a0d2866f5b5b6cabd0a3b3545edeaf84db361148dbc8e992e25e61e7e6`。 |

**保留的限制与历史失败：** Windows WebKit受Cookie保护的native video请求不带Cookie，仍为平台gap，不称该内核原生鉴权视频播放通过；Chromium最终包实际播放由原collector与buffer/seek覆盖。Windows asset-preparation symlink越界子例因OS权限跳过，不计pass；额外single-layout开发harness在启动阶段受Turbopack junction根与Webpack既有builtin/pure-selector CSS问题阻断，断言未开始，不计pass。详见[已知限制与旧启动失败](I:\m7-studio\outputs\2026-12-04-phase3-execution\ticket07/v4-source-unchanged-checks-map.json)、[WebKit公开差分](I:\m7-studio\outputs\2026-12-04-phase3-execution\ticket07/parent-webkit-auth-differential.json)。原worktree FFmpeg执行路径问题通过同构建全字节一致独立副本验收，未改系统安全/权限、未硬编码生产FFmpeg路径。两份incomplete、单独5-return红、v1–v5对象/全部失败报告均保留；单独return新browser与原基准60/160前序contexts不同，不能据其p50冒充同条件结论或声称暖缓存保证通过。

完整汇总为 [final-results.json](I:/m7-studio/outputs/2026-12-04-phase3-execution/ticket07/final-results.json)。最终独立双轴审查已完成，固定范围为 `44dbd822…d6db11c6`：**Standards 0 项、Spec 0 项待修问题**；两位 fresh reviewer 均核对了最终集成差异和验收证据，详见[完整审查报告](I:/m7-studio/outputs/2026-12-04-phase3-execution/final-review/final-aggregate.md)。此前发现的源操作停机排空、安排修订失效和 LUT 保帧问题均已修复并复核。

剩余 3 个任务工作树已清理，本任务列出的 14 个工作树均不再存在；清理前逐项核对归属、干净状态和已合入状态，解除全部 450 处目录链接后再移除工作树。主仓库依赖指纹、冻结基线、collector、最终 after 与用户并行的 7 个未跟踪文档均保持一致；清理后的 SQLite 内存查询、Sharp WebP 编码及 FFmpeg/ffprobe 版本检查实际退出 0。详见[清理记录](I:/m7-studio/outputs/2026-12-04-phase3-execution/cleanup-final.json)与[清理后完整性核验](I:/m7-studio/outputs/2026-12-04-phase3-execution/post-cleanup-native-integrity.json)。分支与全部测速、诊断、生产副本保留。本次收尾仅更新文档，运行时与实测构建一致；上述环境限制及 UI runner 的 L3/L4 现场、容量签收边界保留。

## Comments

- 2026-12-03：完成第三期 Q1–Q12 需求与边界对齐，同步更新 `CONTEXT.md` 与 `ADR-0002`，建立第三期功能方案与 7 张任务单，状态置为 `ready-for-agent`。
- 2026-12-04：01 票已整合至 `codex/batch-preview-speed-phase3`，合并提交 `0d4412fb19e2ab9ffbd818e4eca07221d650e87f`（`--no-ff`；源 tip `95ac8da4eae23281f962573a1d01671e45261c37`，脚本提交 `7ce273be36773e8e8543e2666c3066f2cdae585f`），状态同步为 `ready-for-human`；整合范围仅测速脚本、guard 测试与 01 票，未改生产代码，冻结改前基线保持只读。
- 2026-12-04：02 票已整合至 codex/batch-preview-speed-phase3，合并提交 a79d1d4ee291d2627a77f5d6853ed5811c2363e4（--no-ff；源 tip 0555c2618318e3f1aa7bf235b7d95245bb10bebc，代码 496db32a5254b54c27999d96d69d83b6db63aa2e），状态 ready-for-human；无冲突，保留来源 etagParts、授权先于 conditional、fd/lease 关闭及 JSON/下载 no-store。整合后 node scripts/team-video-stream-conditional-cache.test.ts 与 node scripts/team-media-conditional-cache.test.ts 均退出 0；退出码与日志见 outputs/2026-12-04-phase3-execution/integration-ticket02-05/pre05-*.json，原票证据见 ticket02/verification.json；冻结基线 SHA-256 核验一致且只读。
- 2026-12-04：05 票在 02 整合后顺序合入 codex/batch-preview-speed-phase3，合并提交 5c04ca1904a286f2abe7efd987572e774f0a70b1（--no-ff；源 tip a7482daf790c7b1b4e6dcf011b790d7fc9db1563，代码 a08a8c45ea242acdbe32a5824619efe4bb328227，源分支同步集成 ced38edcc39d3b731d0c33a0a43510bfaea47f8e），状态 ready-for-human；无冲突，两票生产代码分别与来源提交保持一致。组合验证 node scripts/team-video-stream-conditional-cache.test.ts、node scripts/batch-auto-proxy-and-lru.test.ts、node node_modules/typescript/bin/tsc --noEmit 均退出 0；退出码与日志汇总见 outputs/2026-12-04-phase3-execution/integration-ticket02-05/verification.json，原票证据见 ticket05/final-results.json。保留进程共享读写租约、访问侧车不改 mp4 mtime、原片完整指纹及低优先级契约；冻结基线 SHA-256 未变。未重跑生产构建，完整生产构建在 07 验收。
- 2026-12-04：03 票已从 `codex/phase3-ticket03` 合入 `codex/batch-preview-speed-phase3`，合并提交 `19c209886d1951352c533c07951f7480351fa40c`（`--no-ff`；合并前主树 `b8c757f5c2753806baad9607e45c26d35228c692` clean，源 tip `08dd01aa8dd57ac65d3cff223bf3a66c145e7c38`，实现 `2d33ec1bc65ebe5952909cd5e0d0ea3dc77198da`），状态同步为 `ready-for-human`；21 文件 diff scope 已核对，无冲突，合并文件树与源 tip 一致。实现覆盖 `media-core` 视频缓存下沉、批量轻量见证与 480px WebP 预热、停机排空及测试入口修复；正式导出与代理生成的完整 SHA-256 路径保持不变。来源 `ticket03/final-results.json` 的最终 25 项检查均退出 0；合并确认仅运行 `node scripts/batch-thumbnail-speed.test.ts`、`node scripts/mixcut-media-speed.test.ts`，均退出 0，未重复全套检查或生产构建。集成证据见 `outputs/2026-12-04-phase3-execution/integration-ticket03/verification.json`（含 preflight、merge、两项测试日志与退出码）；冻结基线 `local-before.json` 只读，SHA-256 仍为 `a316fb7f1c5e05ca057a5aa15a9de90c48a16684cd5b025e05861f5eb22a0a24`。本 README 更新独立文档提交；04 可基于该集成结果开工。

### 2026-12-04：04 票集成

- 04 票已从 `codex/phase3-ticket04` 以 `--no-ff` 合入 `codex/batch-preview-speed-phase3`，合并提交 `5de20eb91751983c9100aeaff5c7c822f443a6c9`；合并前主树 `fddce4709de63806a327e7d5719618e47e499871` 与源树均 clean，源 tip `e19b650aba18a51b6a7e08f43979838c8429cc60`，实现 `f0bcd5bef89a15190dd8dbccff0dd6498390f850`。20 文件范围与关键实现已核对，无冲突，合并文件树与源 tip 完全一致，04 行及票据均为 `ready-for-human`；merger 仅补本 README 记录，未重写生产代码、未操作未跟踪文件或 06/07 独立树。
- 原票证据 `outputs/2026-12-04-phase3-execution/ticket04/verification.json` 的 29 项 Node 回归、5 项检查均退出 0；真实 UI 以 `ticket04/ui-retry/ui-acceptance.json` 为准，Chromium/WebKit、1024×720、浅深色共 4 次非空测量全部通过、零已知失败。早期 `ui-acceptance`、`ui-acceptance-final`、`ui-complete` 仍记录退出 1，不计入通过。
- 合并后仅补跑 `node scripts/batch-pool-scrub-strip.test.ts` 与 `node scripts/batch-thumbnail-speed.test.ts`，均退出 0；使用短 `TEMP/TMP` 和独立测试数据根，未触及真实 runtime 或 shutdown 端点。命令、环境、退出码及日志见 `outputs/2026-12-04-phase3-execution/integration-ticket04/verification.json` 与同目录两项 `.json` / `.log`，源 diff、preflight、merge 记录也保存在该目录。冻结基线 `outputs/2026-12-03-batch-preview-speed-baseline/local-before.json` 合并前后 SHA-256 均为 `a316fb7f1c5e05ca057a5aa15a9de90c48a16684cd5b025e05861f5eb22a0a24`，只读属性、长度与修改时间均未变。
- 已知限制：原票 Windows `asset-preparation` 的 symlink 安全子例因 OS 权限按原约定跳过，不宣称通过；生产构建、冻结 0/200ms 前后性能复测及全量验收仍归 07，本次未重复。原票 layout 无贴纸包装夹具与真实开启包装的 `batch-sticker-panel` UI 分别验收，不能将前者当作后者的覆盖。

### 2026-12-04：06 票集成

- 06 票从 `codex/phase3-ticket06` 以 `--no-ff` 合入 `codex/batch-preview-speed-phase3`，合并提交 `e4683a83df7d9ffb380dfc5a11c9985df328e3a6`；合并前主树 `63b32d6fbcec4e17a2e1d04db12cce5e6278b803` 与源树均 clean，源 tip `622075da6096d8a7470ac998682b3fab6525a858`，实现 `304fbb9f1fa5a7588cc700a8c8119840b08f4585`。源已完整包含父级集成，10 文件范围及关键实现已核对，无冲突；06 行与源票据均为 `ready-for-human`。merger 仅独立提交本 README，保留来源生产与测试代码及用户文件，未操作 07 工作树。
- 集成验证采用用户确认的精确比较口径：合并提交整棵 Git tree 与源 tip 完全一致，10 个改动文件逐项 blob 一致，`git diff --check` 退出 0。原票 `ticket06/verification.json` 的 10 项 final exit 均为 0；已逐项比对独立 `*-exit.json`、命令与日志 SHA-256，layout 完整双内核／三尺寸／浅深／本地团队矩阵 24/24。Inspector 冷读同步、已编辑草稿保护与保存中切步回归均在源浏览器套件通过。
- 本次**未重跑 buffering、tsc、layout、main-path 或其他源回归，未运行生产构建**：无冲突、整树及生产／测试 blob 一致，没有新增运行风险；沿用源真实 public UI、200 ms 回环 HTTP 与媒体故障边界的通过证据。证据见 `outputs/2026-12-04-phase3-execution/integration-ticket06/verification.json`，同目录保存 preflight、merge、精确比较与实际退出记录，以及 `source-final/` 的原票汇总、10 项 exit 和日志快照。未启动服务、触及真实数据、3000、付费调用或 shutdown。
- 冻结基线 `outputs/2026-12-03-batch-preview-speed-baseline/local-before.json` 合并前后保持只读，长度和修改时间未变，SHA-256 仍为 `a316fb7f1c5e05ca057a5aa15a9de90c48a16684cd5b025e05861f5eb22a0a24`。已知限制沿用源记录：Windows Playwright WebKit 无 `requestVideoFrameCallback`，seek 套件仅该内核的暂停画布像素核验为 gap，其位置／媒体身份／网络／无闪烁检查及 Chromium 像素核验均通过；新增媒体故障套件运行 Chromium。最终生产构建与全量性能／安全／导出验收仍归 07。

### 2026-12-04：07 实测后的 performance 修复集成

- 07 实测暴露同批次重复点击清空已加载计划、等待轮询恢复，以及共享划屏拼图的原消费者取消连带中止其他消费者、预热 owner 退出后停机未等待真实共享 I/O 的缺陷。修复来源为 `codex/phase3-performance-fix`：`8a48f49860fc0d38b4068ff1c1205237870a95a2` 保留同批次状态，`38642b7f81a58a6b154707ddc40c1126286c0ab4` 隔离消费者取消并排空真实共享任务，`f5678acb3657c1573cfb0967c7685fbff8de017a` 补充媒体参考。
- 源树 clean 且包含集成父级 `d238b999b09bbd1668f3591fa5c1fc91529b3ff3`，以 `--no-ff` 合入 `codex/batch-preview-speed-phase3`，合并提交 `0e76ee1b74798e3d8938e03907bd131df26a84b9`。无冲突，合并 Git tree 与源 tip 完全一致；集成仅做 diffcheck、六文件精确 blob 比较和源证据校验，未重写生产代码或重跑已通过测试。本次不承担后续独立双轴 code-review。
- 来源 `outputs/2026-12-04-phase3-execution/performance-fix/verification.json` 的 14 项最终检查已逐项核对独立 exit 记录和日志 SHA-256，全部实际退出 0，覆盖 `browser-full`、`scrub-final`、缓存/取消/旧视频帧/FFmpeg/停机回归、`tsc-scrub`、ESLint 与 `main-path-final`；另核对 `scrub-shutdown-green-final` 实际退出 0，真实预热 owner 退出后仍等待 staging 写入与 finally 排空。保留所有早期记录：行为 red 退出 1、sandbox FFmpeg spawn EPERM 退出 1、早期 `scrub-shutdown-green` 退出 13，均不计作通过。集成证据与来源完整日志/exit 快照见 `outputs/2026-12-04-phase3-execution/integration-performance-fix/verification.json` 及同目录 `source-evidence/`。
- 冻结改前基线仍只读，SHA-256 保持 `a316fb7f1c5e05ca057a5aa15a9de90c48a16684cd5b025e05861f5eb22a0a24`；保留 07 独立树、其安全/UI helper 工作及所有失败诊断。本次仅在本 README 的 Comments 追加记录，1–6 完成态不变，07 与顶层仍为 `ready-for-agent`。07 仍需基于包含本修复的最终集成 tip 重做 production build、冻结 collector 的 0/200 ms 两档全 200 样本复测及最终 UI 验收，不能用旧构建或本次回归通过代替。

### 2026-12-04：history preview 修复集成

- 来源 `codex/phase3-history-preview-warmup`，固定 tip `785c5c1179ca9df537cfb6dc81884e6c378c511e`：`d92bfb2f` 补正常 workspace 的历史池预热，`785c5c11` 避免迟到取消清除并发合法 reader 的见证。主树从 clean 的 `f8970ee0` 执行指定 `--no-ff --no-edit`，合并提交 `cbbf9bcae0417394cc4196ec9da22d59c2f69138`；无冲突，整棵 merge tree 与固定 source 一致，6 个改动文件逐项 blob 一致，`git diff --check` 实际退出 0。
- 核对来源 12 项独立 exit JSON 与日志 SHA-256（含 red），7 项固定 tip 的 final 检查均实际退出 0；晚取消绿灯的 resolver＋test working diff 与最终代码一致，后补参考段落单独区分。历史 workspace red 为授权 200 后 12 秒仍无缓存；晚取消 red/green 的完整读取分块数为 4→0，代表一次完整 SHA-256 读取的分块，非四次独立 SHA。早期工具转录记录、collector 最初的整 diff provenance 断言失败，以及沙箱 `.git` 只读导致的 merge exit 128 均保留；后者以所需 Git 写权限重试同一命令退出 0。正式 preflight／renderer／proxy-executor 的 blob 与原 base 一致，冻结基线只读属性、长度、修改时间及 SHA-256、collector `47d63f…` 均未变。集成证据：[verification.json](I:/m7-studio/outputs/2026-12-04-phase3-execution/integration-history-preview-warmup/verification.json)（含 source 证据快照、实际命令／exit／日志哈希）。
- 本次实际重跑测试为 **0**：无冲突、整树与源码／测试 blob 一致，按授权复用来源证据；未重跑 FFmpeg／browser／tsc／main-path／build，07 负责最终集成对象的构建和完整验收。source 已由原 agent 在 clean 状态清理自身 worktree并保留分支，本 merger 未操作他人工作树、agent 或未跟踪源文件；life/frame 独立修复与后续双轴 final review 仍各自负责，顶层与 07 保持 `ready-for-agent`。

### 2026-12-04：visible-frame 修复集成

- 来源 `codex/phase3-visible-frame-fix`，固定提交 `eb1d46bc64220154614e6063c1baebbd11a3f692`；从 clean 的 `cf0ddb1b3245e272c6b99e14a08b2df228ccaae9` 执行 `git merge --no-ff --no-edit`，合并提交 `4a96f1542240cfb1cefb0ac0e5b0f0147ad2d349`。无冲突，范围仅 `BatchTimelinePreview.tsx` 与新增 public test，2 文件逐项 blob 与 source 完全一致；history 的 6 文件及原 README 在 merge 中完全保留，diffcheck 实际退出 0。本提交仅追加此记录。
- 完整视频帧直接画到可见 canvas，成功后保存离屏 last-good；未 ready／seek 或 native draw 失败在同一同步 turn 保持或恢复完整上一帧。保留冻结 collector（SHA-256 `47d63f966bf438e27c3fdd96d1fc68ee56a083da3354ee8ec3faaf2258a785c1`），无 fake marker；源 public test 的 9 次全帧像素差均为 0，原生 video draw 可被原 probe 观察，覆盖故障恢复、seek／play／replay、替换与审片返回。
- 原始 10 项 actualExit／日志 SHA 已核对，最终 public、buffering、tsc、lint、packaging、单独 WebKit seek 均退出 0；保留早期 red／失败。combined seek 实际退出 1：Chromium 通过，WebKit 在并行运行时超时；单独 WebKit 重试退出 0，原因未定，既有 rVFC 暂停像素 gap 保留。本次重跑测试为 0，未运行 FFmpeg／browser／tsc／build；冻结基线未变，顶层与 07 仍为 `ready-for-agent`，07 须对最终新 production 对象完成构建与全量验收。证据：[verification.json](I:/m7-studio/outputs/2026-12-04-phase3-execution/integration-visible-frame-fix/verification.json)。

### 2026-12-04：scrub lifecycle 与 hotpath 修复集成

- 来源 `codex/phase3-scrub-lifecycle-fix`，固定提交 `3d6745bbb2b1e65ea67b22f0cfd779964b3142e8`（含 `19cda477` 生命周期与 `34201d98` 指针事件内真实 CSS 格位更新）。父任务明确放行后，从 clean 的 `afaa9c457c9d42328161307eec173aff8cc7ec6f` 以 `--no-ff --no-edit` 合入，合并提交 `882e20a30bc614bff190b3ef6c631f417be5d019`，实际退出 0、无冲突。范围仅 PoolDock、既有 browser test、媒体预览缓存参考三文件，均与固定 source 及实际测试提交 `e7f7b1b` 的 blob 一致；history 6 个、visible-frame 2 个 source blob 完整保留，diffcheck 实际退出 0。
- 每卡保留跨 leave 的单个在途请求，新 entry 重新鉴权成功前不展示；换源／卸载 abort、Blob URL 清理与来源 key 失效保留。核对原始 27 份日志 SHA-256、25 份独立退出记录；两个历史中断仅有工具观察退出记录，未计作通过。旧 `19cda477` exclusive 实际退出 1（WebKit 浅色 p95 **31ms**），捕获的首 rAF 滞后一格回放退出 1；后来未复现该竞态的 fresh tracer 退出 0 也保留。新代码 exclusive 实际退出 **0**，双内核浅深 4/4：Chromium p95 **0.6/0.6ms**、WebKit **15/13ms**，首 rAF 真实 computed CSS **40/40**，同事件真实 CSS 格位与 React 进度均验证；来源 hotpath tsc、ESLint、core/auth 均退出 **0**，没有降低 30ms 阈值、改 collector 或只写 fake marker。
- 本次重跑测试为 **0**，未运行 FFmpeg／browser／tsc／main-path／build；冻结基线的只读属性、长度、修改时间及 SHA-256、冻结 collector 均未变。仅追加本 README 记录，保留源工作树，顶层与 07 保持 `ready-for-agent`；07 负责最终集成对象的 production build、冻结 0/200ms 全 200 样本及完整验收。证据与原始日志／exit 快照：[verification.json](I:/m7-studio/outputs/2026-12-04-phase3-execution/integration-scrub-lifecycle-fix/verification.json)。


### 2026-12-04：thumbnail consumer 修复集成

- 来源 `codex/phase3-thumbnail-consumer-fix`，固定实现提交 `a5094bdf11f592d08bfe3f07e5773f542af0e31e`；从 clean 的 `aa0d1d87` 以 `--no-ff --no-edit` 合入，merge `bb2683a83fb60673b4d39e23659e17d95790aa0b`。无冲突，整棵 merge tree 与 source 一致，10 文件逐项 blob 一致，diffcheck 退出 0；范围限媒体共享内核、shutdown、测试及参考，无 UI、collector 或正式导出改动。旧 video-frame 与 legacy materializeVideoFrame 的 30 秒信号缺口保留，history/visible/lifecycle 无关文件完整保留。
- 逐项核对 source 21 项 final 的实际退出码均为 0、34 份原始日志与结果 SHA；其中 18 项运行源码与最终 blob 一致（区分 CRLF/LF），3 项较早快照的精确差异与证据限制另列，不能宣称 21 项均在最终整树运行。追加测试／registerHooks 类型 helper、视频读取后取消检查与旧 detached-Sharp 期望修正已分开记录；早期 red、regress、type 失败均保留且不计通过。父级真实 video A 取消连带 B 的 red 已 green，image 同类 red/green、真实 held write／SQLite 关闭顺序、排队、重入及 stop generation 均有来源覆盖。
- 集成重跑测试 **0**，仅 Git/hash 校验，未运行 heavy tests、tsc、browser、main-path 或 build，保留性能独占。Windows asset-preparation 的 symlink 越界子例因权限跳过，不能算通过。source 树 clean 保留；冻结 collector `47d63f…`、只读基线 `a316fb…` 均未变。证据：[verification.json](I:/m7-studio/outputs/2026-12-04-phase3-execution/integration-thumbnail-consumer-fix/verification.json)。仅追加本 Comments，顶层与 07 仍为 `ready-for-agent`；returnfix 仍在独立树，最终 production 与全量验收归 07 v4。


### 2026-12-04：两个 P2 reviewfix 集成

- 来源 `codex/phase3-review-fixes`，固定 delivery `e5c2578fcacac1f1a6e7d40062c47323fc9a990f`（实现 `5bf4eb27` / `d067ea5b`，含测试 cast 与参考文档）。来源 clean 且包含当前 main `2806bea114f823d7635abdd7766b8006ef978592`，以 `--no-ff --no-edit` 合入，merge `73423aa252d120fe738cffae34f0f8d19734023e`，实际退出 0、无冲突；整棵 merge tree 与 source 一致，9 文件逐 blob 一致。完整批量 source 调用纳入 shutdown 取消、排空与 generation fence；修订不匹配当次隐藏旧 projection，保留未保存草稿。
- 核对来源 18 项独立 command / actualExit 与日志 SHA，全部实际退出 0；恢复后 tsc、main-path、完整 browser、seek 与四模板 packaging 均有最终 exit 0。6 次早期失败原件保留、不计通过；runner 未记录逐次源码哈希，不能宣称所有回归均在最终整树执行。Windows WebKit 缺少 rVFC 的暂停像素 gap 保留。父级误穿 nested junction 的依赖事故及 offline exact 7 包 / 165 文件 parity、native 恢复证据均保留，本次未修复或清理。
- 本次测试重跑 **0**，仅 Git/hash/小读取；main 仅追加此记录，运行时代码与 pinned source 一致。source 工作树保留供最终 review；冻结 collector `47d63f…`、只读 baseline `a316fb…` 均未变，未操作真实数据、storage、密钥或 3000。顶层与 07 仍为 `ready-for-agent`；Return 最终回归、最终不可变 tip review、新 production build 与冻结 0/200ms 全 200 样本等门槛仍待父级与 07 完成。证据：[verification.json](I:/m7-studio/outputs/2026-12-04-phase3-execution/integration-review-fixes/verification.json)。

- 2026-12-04：Return fix 固定 source `2b8dbb15a03df24656eadc3a47a061b64c7dee32` 已以 `--no-ff --no-edit` 合入，merge `0fbc83eee85abe9c1eea508218c082ae5ee3ceb7`，无冲突、整树与 7 文件逐 blob 一致（4 运行时 + 2 回归 + 1 参考，即 6 个非参考文件）；复用并核对 source 最终 8 项核心检查 actualExit 0、日志 SHA 与命令来源，layout 24/24，两次额外 single-layout 启动失败保留、不计通过。merger 重跑测试为 0；helper 的 0/200ms 各 5 rows、p50 220.1271/230.7656ms 只是 pre-merge fixture preflight，同源旧 449.6382/610.8067ms red 及 type-only erased-JS parity 原件保留；07 v4 build 0 / verified copy 后真实 production original public-return 0ms p50 约 542ms 仍红，全 200 样本未执行，最终性能与 fresh review 均未完成。main 对 07 prepared `d81aed52f496205ffd990fed4be588e7938c67ea` 的 2,651 项运行时条目 blob parity 已核对（文档与 07 验收脚本差异另列）；冻结只读 baseline `a316fb7f1c5e05ca057a5aa15a9de90c48a16684cd5b025e05861f5eb22a0a24` 与 collector `47d63f966bf438e27c3fdd96d1fc68ee56a083da3354ee8ec3faaf2258a785c1` 不变。顶层与 07 保持 `ready-for-agent`，07 独占 heavy 诊断；证据：[verification.json](I:/m7-studio/outputs/2026-12-04-phase3-execution/integration-review-return-fix/verification.json) 与同目录 `mainRuntimeBlobParity.json`，保留全部失败和工作树，本记录独立文档提交。

### 2026-12-04：LUT 保留帧 P2 修复集成

- v4 Standards／Spec 的同一个 LUT P2 已从固定 source `7033c8e0264a2f35c7867e01b18626c45a6996df` 以 `--no-ff --no-edit` 合入，merge `173e7da309ee4a4bc3c9936746b6ec6a5bebf7d5`；两树合并前 clean，source 包含原 main `15d0a57f`。仅三文件，产品差异五行，在已初始化 LUT 的 readiness early return 前恢复 last-good；整棵 merge tree、三文件 blob 与 source 完全一致，既有来源及工作树保留。
- 已核对来源八次命令、独立 actualExit 与日志 SHA：source red 1→green 0，真实 LUT browser red 1→最终默认 visible-frame green 0，types／target lint 0；早期 focused-green-01 实际为 fixture 失败 1，保留且不计通过。merger 重跑测试／构建均为 0，仅做 Git、哈希与小读取；证据见 [verification.json](I:/m7-studio/outputs/2026-12-04-phase3-execution/integration-lut-retained-frame/verification.json)。
- 更正前条历史进度：v4 original 全 200 已 valid complete，strict comparison 实际退出 0；`after-v4/local-after.json` SHA-256 为 `4b5d355a9d27d7f00bb4912d1a7746006d758276f64763f887649aeae6e85e12`，0／200ms 审片切回 p50 为 242.34／253.21ms，两档达标。旧 v4 仍含本 LUT 缺陷，不作为最终闭环；v5 全 200、security 14、UI 16 与 final fresh review 仍 pending，顶层／07 保持 `ready-for-agent`。
- main 与 07 固定 v5 build source `0f385317b5180d683b1da0669f1378b256bda148` 的 1,639 项运行时 blob 全同，运行时及测试／构建 sourceSnapshot 哈希均匹配；四个 07 自有验收脚本差异单列，未合入。冻结只读 baseline `a316fb…`、collector `47d63f…` 未变，全部失败产物及 nested reparse 保留，未执行清理。

- 2026-12-04：07 固定 source 9ed63da084f0da1af844b1bf6b47ec6fea66531f 以 --no-ff 合入，merge 24e8b74795aa3ed07d359cb9777aead6339c7a81；索引与07保留 ready-for-human。
- 整棵 merge tree、7文件 source blob、runtime/test/build parity 与 git diff --check 均通过；构建 fd33a22c / BUILD_ID uNOm7jpJXnXWI_9Y4iWjR，source相对build仅3份文档，冻结baseline与collector不变。
- 本次未重跑build/heavy/test，用户untracked与tree/junction全部保留；FINAL fresh Standards+Spec review pending，由parent接手。证据：outputs/2026-12-04-phase3-execution/integration-ticket07-final/verification.json。
